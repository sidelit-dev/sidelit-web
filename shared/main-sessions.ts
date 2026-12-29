// Groups sessions by the coordinator that launched them, and their turns into rounds launched together.
import type { Session, TurnSummary, Usage } from './contract.ts'
import { estimateCost, sumUsage } from './pricing.ts'

/** How a run ended, or that it is running; the reply plays no part in it. */
export type Tone = 'live' | 'good' | 'warn' | 'bad'

/** One turn of a session. `continuedFrom` is the number of the round holding the session's previous turn. */
export interface Run extends TurnSummary {
  session: Session
  cost: ReturnType<typeof estimateCost>
  running: boolean
  stalled: boolean
  tone: Tone
  updatedAt: string
  totalTurns: number
  continuedFrom: number | null
}

export interface Round {
  key: string
  number: number
  title: string
  tag: string
  coordinator?: string
  runs: Run[]
  running: boolean
  tone: Tone
  updatedAt: string
  estimatedUsd: number
}

/** Its rounds are ordered newest first; its tone is how its sessions stand now. */
export interface MainSession {
  key: string
  title: string
  subtitle: string
  /** True when `title` came from an exact server-joined host coordinator title (`ownerKey` match). */
  hasHostTitle?: boolean
  project: string
  cwd: string
  rounds: Round[]
  agents: string[]
  running: boolean
  tone: Tone
  updatedAt: string
  usage: Usage | null
  estimatedUsd: number
}

export interface Project {
  key: string
  name: string
  cwd: string
  sessions: MainSession[]
  running: boolean
  updatedAt: string
}

const PARALLEL_WINDOW_MS = 10 * 60 * 1000
const MAX_TITLE_CHARS = 88
const URGENCY = ['bad', 'warn', 'live', 'good'] as const

const latest = (items: Array<{ updatedAt: string }>): string =>
  items.map((item) => item.updatedAt).sort()[items.length - 1]
const newestFirst = (a: { updatedAt: string }, b: { updatedAt: string }): number =>
  b.updatedAt.localeCompare(a.updatedAt)

/** Several runs are together as urgent as the most urgent of them. */
const mostUrgent = (runs: Run[]): Tone => URGENCY.find((tone) => runs.some((run) => run.tone === tone)) ?? 'good'

export const needsAttention = ({ tone }: { tone: Tone }): boolean => tone === 'bad' || tone === 'warn'

/** Namespaces a session across local and WSL environments so cache and continuation lookups never collide. */
export const sessionKey = ({ id, env }: Pick<Session, 'id' | 'env'>): string => (env ? `${env}:${id}` : id)

/** One spelling per directory, including WSL `/mnt/<drive>/...` paths, so sessions from any shell meet. */
function normalizeCwd(cwd: string): string {
  const wsl = cwd.match(/^\/mnt\/([a-z])(?:\/(.*))?$/i)
  const raw = wsl ? `${wsl[1]}:/${wsl[2] ?? ''}` : cwd
  const path = raw.replaceAll('\\', '/').replace(/\/+$/, '')
  return /^[a-z]:/i.test(path) ? path.toLowerCase() : path
}

const withoutMarkup = (line: string): string => line.replace(/^\s*#{1,6}\s+/, '').replace(/\*\*|`/g, '')

/** The first line that says something, for one-line context next to a title. */
export function briefHeadline(brief = ''): string {
  return withoutMarkup(brief.split('\n').find((line) => /[\p{L}\p{N}]/u.test(line)) ?? '').trim()
}

/** Splits "[Aurora] Upload Audit (Codex)" into tag and subject. */
function titleOf({ id, title, turns }: Session): { tag: string; subject: string } {
  const raw = withoutMarkup(title || briefHeadline(turns[0].brief).slice(0, MAX_TITLE_CHARS) || id)
  const [prefix = '', tag = ''] = raw.match(/^\s*\[([^\]]{1,60})\]\s*/) ?? []
  const subject = raw.slice(prefix.length).replace(/\s*\([^()]{1,40}\)\s*$/, '')
  return { tag: tag.trim(), subject: subject.trim() || raw.trim() }
}

/** What a round is about. A follow-up is named by its own prompt, because its session's title describes the first one. */
export function roundHeadline({ title, runs }: Round): string {
  const followsUp = runs.every((run) => run.continuedFrom !== null)
  return (followsUp && briefHeadline(runs[0].brief)) || title
}

function mostCommon(values: string[]): string {
  const groups = [...Map.groupBy(values.filter(Boolean), (value) => value).values()]
  return groups.sort((a, b) => b.length - a.length)[0]?.[0] ?? ''
}

function toneOf(running: boolean, stalled: boolean, outcome?: string): Tone {
  if (running) return stalled ? 'bad' : 'live'
  if (outcome === 'stopped') return 'warn'
  return outcome === 'error' || outcome === 'interrupted' ? 'bad' : 'good'
}

/** A session's turns, oldest first. Only the newest one can still be running. */
export function sessionRuns(session: Session): Run[] {
  return session.turns.map((turn, i, { length }) => {
    const next = session.turns[i + 1]
    const running = !next && session.status !== 'idle'
    const stalled = running && session.stalled === true
    const model = turn.model ?? session.model
    return {
      ...turn,
      model,
      cost: estimateCost(turn.usage, model),
      session,
      running,
      stalled,
      tone: toneOf(running, stalled, turn.outcome),
      updatedAt: next ? (turn.endedAt ?? next.startedAt) : session.updatedAt,
      totalTurns: length,
      continuedFrom: null,
    }
  })
}

const launchedSoonAfter = (earlier: Run[], run: Run): boolean =>
  Date.parse(run.startedAt) - Math.max(...earlier.map((r) => Date.parse(r.startedAt))) <= PARALLEL_WINDOW_MS

/**
 * Sessions opened with the same prompt in the same directory were launched as one, even when they are the same agent.
 * Every later turn was sent on its own.
 */
function launchesOf(runs: Run[]): Run[][] {
  const openings = new Map<string, Run[]>()
  const launches: Run[][] = []
  for (const run of runs) {
    const opening = run.n === 1 && run.briefId ? `${run.briefId} ${normalizeCwd(run.session.cwd)}` : ''
    const peers = openings.get(opening)
    if (peers && launchedSoonAfter(peers, run)) {
      peers.push(run)
      continue
    }
    const launch = [run]
    launches.push(launch)
    if (opening) openings.set(opening, launch)
  }
  return launches
}

/** Launches close in time join one round, until an agent would appear in it twice. */
function buildRounds(sessions: Session[]): Round[] {
  const runs = sessions.flatMap(sessionRuns).sort((a, b) => a.startedAt.localeCompare(b.startedAt))
  const groups: Run[][] = []
  for (const launch of launchesOf(runs)) {
    const previous = groups.at(-1)
    const agents = new Set(previous?.map((run) => run.session.agent))
    if (previous && launchedSoonAfter(previous, launch[0]) && !launch.some((run) => agents.has(run.session.agent))) {
      previous.push(...launch)
    } else {
      groups.push([...launch])
    }
  }

  const lastRoundOf = new Map<string, number>()
  return groups.map((group, i) => {
    const number = i + 1
    const members = group
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt))
      .map((run) => ({ ...run, continuedFrom: lastRoundOf.get(sessionKey(run.session)) ?? null }))
    for (const { session } of members) lastRoundOf.set(sessionKey(session), number)
    const titles = members.map((run) => titleOf(run.session))
    return {
      key: `${sessionKey(members[0].session)}.${members[0].n}`,
      number,
      title: mostCommon(titles.map((title) => title.subject)),
      tag: mostCommon(titles.map((title) => title.tag)),
      coordinator: members.find((run) => run.session.coordinator)?.session.coordinator,
      runs: members,
      running: members.some((run) => run.running),
      tone: mostUrgent(members),
      updatedAt: latest(members),
      estimatedUsd: members.reduce((sum, run) => sum + (run.cost?.usd ?? 0), 0),
    }
  })
}

/** Matches an unowned session (e.g. launched via WSL without ownerKey) to an owned session launched together. */
function matchOwnerKey(session: Session, owned: Session[]): string | null {
  const startMs = Date.parse(session.turns[0]?.startedAt ?? session.createdAt)
  if (!Number.isFinite(startMs)) return null
  const cwd = normalizeCwd(session.cwd)
  const { tag } = titleOf(session)
  let bestKey: string | null = null
  let bestDelta = PARALLEL_WINDOW_MS + 1
  for (const peer of owned) {
    if (!peer.ownerKey) continue
    const sameCwd = normalizeCwd(peer.cwd) === cwd
    const sameTag = Boolean(tag) && titleOf(peer).tag === tag
    if (!sameCwd && !sameTag) continue
    for (const turn of peer.turns) {
      const delta = Math.abs(Date.parse(turn.startedAt) - startMs)
      if (delta <= PARALLEL_WINDOW_MS && delta < bestDelta) {
        bestDelta = delta
        bestKey = peer.ownerKey
      }
    }
  }
  return bestKey
}

/** Sessions share a Main Session when the same coordinator launched them; those without one, when they share a directory. */
export function buildMainSessions(sessions: Session[]): MainSession[] {
  const withOwner = sessions.filter((session) => Boolean(session.ownerKey))
  const owned = Map.groupBy(sessions, (session) => {
    const owner = session.ownerKey ?? matchOwnerKey(session, withOwner)
    return owner ? `owner:${owner}` : `cwd:${normalizeCwd(session.cwd)}`
  })
  return [...owned]
    .map(([key, members]) => {
      const rounds = buildRounds(members).reverse()
      const localCwds = members.filter((session) => !session.env).map((session) => session.cwd)
      const cwd = mostCommon(localCwds.length > 0 ? localCwds : members.map((session) => session.cwd))
      const project = cwd.split(/[\\/]/).filter(Boolean).at(-1) ?? ''
      const tag = mostCommon(rounds.map((round) => round.tag))
      const single = rounds.length === 1
      const [{ title }] = rounds
      // Only trust server-joined host titles on sessions with an exact ownerKey (never heuristic unowned peers).
      const hostTitle = members
        .filter((session) => Boolean(session.ownerKey) && Boolean(session.hostTitle?.trim()))
        .sort(newestFirst)[0]
        ?.hostTitle?.trim()
      const derivedTitle = single ? [tag, title].filter(Boolean).join(' · ') : tag || project || title
      return {
        key,
        title: hostTitle ?? derivedTitle,
        subtitle: hostTitle ? (title === hostTitle ? '' : title) : single ? '' : title,
        ...(hostTitle && { hasHostTitle: true }),
        project,
        cwd,
        rounds,
        agents: [...new Set(members.map((session) => session.agent))].sort(),
        running: rounds.some((round) => round.running),
        // A failure someone already followed up on is history.
        tone: mostUrgent(members.flatMap((session) => sessionRuns(session).slice(-1))),
        updatedAt: latest(rounds),
        // Runs carry their own usage, so summing them counts nothing twice.
        usage: sumUsage(rounds.flatMap((round) => round.runs.map((run) => run.usage))),
        estimatedUsd: rounds.reduce((sum, round) => sum + round.estimatedUsd, 0),
      }
    })
    .sort(newestFirst)
}

/** Groups Main Sessions by directory, newest activity first. */
export function buildProjects(mainSessions: MainSession[]): Project[] {
  return [...Map.groupBy(mainSessions, (main) => normalizeCwd(main.cwd))]
    .map(([key, sessions]) => ({
      key,
      name: sessions[0].project,
      cwd: sessions[0].cwd,
      sessions,
      running: sessions.some((main) => main.running),
      updatedAt: latest(sessions),
    }))
    .sort(newestFirst)
}
