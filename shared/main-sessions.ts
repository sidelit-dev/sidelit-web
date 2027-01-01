// Groups native and orchestrated sessions by proven multi-depth lineage, and turns into rounds launched together.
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
  /** The coordinator's own native conversation when present in the session list. */
  root?: Session
  /** Maps a depth-1 worker's `selfKey` to its depth>=2 descendant sessions (empty `{}` when none). */
  helpers: Record<string, Session[]>
  /** Built-in vendor subagents attached to this main conversation (excluded from Collaboration Stream rounds, included in totals and Swarm lookups). */
  subagents: Session[]
  project: string
  cwd: string
  rounds: Round[]
  /** Deduplicated runs that contribute to `usage` and `estimatedUsd` across the whole session tree. */
  billableRuns: Run[]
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
const MAX_LINEAGE_HOPS = 8
const URGENCY = ['bad', 'warn', 'live', 'good'] as const
const WIN_EXTENDED_PREFIX = /^\\\\\?\\/
const CODEX_SCRATCH_CWD = /(?:^|\/)documents\/codex\/\d{4}-\d{2}-\d{2}\/[^/]+$/i
const AGY_SCRATCH_CWD = /(?:^|\/)\.gemini\/antigravity\/(?:playground|scratch)(?:\/[^/]+)?$/i

const latest = (items: Array<{ updatedAt: string }>): string =>
  items.map((item) => item.updatedAt).sort()[items.length - 1]
const newestFirst = (a: { updatedAt: string }, b: { updatedAt: string }): number =>
  b.updatedAt.localeCompare(a.updatedAt)

/** Several runs are together as urgent as the most urgent of them. */
const mostUrgent = (runs: Run[]): Tone => URGENCY.find((tone) => runs.some((run) => run.tone === tone)) ?? 'good'

export const needsAttention = ({ tone }: { tone: Tone }): boolean => tone === 'bad' || tone === 'warn'

/** Namespaces a session across local and WSL environments so cache and continuation lookups never collide. */
export const sessionKey = ({ id, env }: Pick<Session, 'id' | 'env'>): string => (env ? `${env}:${id}` : id)

function stripWinPrefix(cwd: string): string {
  return cwd.replace(WIN_EXTENDED_PREFIX, '')
}

/** One spelling per directory, including WSL `/mnt/<drive>/...` and Windows `\\?\` paths, so sessions meet. */
function normalizeCwd(cwd: string): string {
  const clean = stripWinPrefix(cwd)
  const wsl = clean.match(/^\/mnt\/([a-z])(?:\/(.*))?$/i)
  const raw = wsl ? `${wsl[1]}:/${wsl[2] ?? ''}` : clean
  const normalized = raw.replaceAll('\\', '/').replace(/\/+$/, '')
  return /^[a-z]:/i.test(normalized) ? normalized.toLowerCase() : normalized
}

const withoutMarkup = (line: string): string => line.replace(/^\s*#{1,6}\s+/, '').replace(/\*\*|`/g, '')

/** The first line that says something, for one-line context next to a title. */
export function briefHeadline(brief = ''): string {
  return withoutMarkup(brief.split('\n').find((line) => /[\p{L}\p{N}]/u.test(line)) ?? '').trim()
}

/** Splits "[Aurora] Upload Audit (Codex)" into tag and subject. Never falls back to opaque `nat-*` IDs. */
function titleOf({ id, agent, title, turns }: Session): { tag: string; subject: string } {
  const fallback = id.startsWith('nat-') ? agent : id
  const raw = withoutMarkup(title || briefHeadline(turns[0]?.brief).slice(0, MAX_TITLE_CHARS) || fallback)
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
    const running = !next && session.status !== 'idle' && !turn.outcome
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
function buildRounds(sessions: Session[], runsOf: (session: Session) => Run[] = sessionRuns): Round[] {
  const runs = sessions.flatMap(runsOf).sort((a, b) => a.startedAt.localeCompare(b.startedAt))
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

/** Identifies ephemeral Codex Desktop / Antigravity scratch directories that should group under "Other". */
export function isScratchCwd(cwd: string): boolean {
  const norm = normalizeCwd(cwd)
  return CODEX_SCRATCH_CWD.test(norm) || AGY_SCRATCH_CWD.test(norm)
}

function projectNameOf(cwd: string): string {
  if (!cwd || isScratchCwd(cwd)) return ''
  return stripWinPrefix(cwd).split(/[\\/]/).filter(Boolean).at(-1) ?? ''
}

/** Identifies built-in vendor subagents (e.g. Claude Task / Antigravity subagents) as distinct from cross-agent CLI delegations. */
export function isInternalSubagent(session: Session): boolean {
  return session.origin === 'native' && session.parent?.via === 'subagent'
}

function parentSelfKeyOf(session: Session): string | null {
  return session.parent?.selfKey ?? session.ownerKey ?? null
}

/**
 * Groups sessions by proven multi-depth parent/owner lineage (`parent.selfKey` or `ownerKey`):
 * - Built-in vendor subagents (`isInternalSubagent`) stay attached to their top ancestor's `subagents` list
 *   (excluded from `rounds` and never leaking into the sidebar, while remaining counted in totals and Swarm lookups).
 * - Cross-agent collaboration sessions build `rounds` (or roll into `helpers[topCollabAncestor.selfKey]` when nested under another collab session).
 * - Standalone native sessions form a `MainSession` with `root` and `rounds: []`.
 * - Unowned `sidelit`/`ext:*` sessions stand alone as `session:<id>` (never merged by `cwd`).
 */
export function buildMainSessions(sessions: Session[]): MainSession[] {
  const runsCache = new Map<Session, Run[]>()
  const runsOf = (session: Session): Run[] => {
    let runs = runsCache.get(session)
    if (!runs) {
      runs = sessionRuns(session)
      runsCache.set(session, runs)
    }
    return runs
  }

  const byEnvSelfKey = new Map<string, Session>()
  const bySelfKeyAll = new Map<string, Session[]>()
  for (const session of sessions) {
    if (!session.selfKey) continue
    const scoped = `${session.env ?? ''}\0${session.selfKey}`
    if (!byEnvSelfKey.has(scoped)) byEnvSelfKey.set(scoped, session)
    const list = bySelfKeyAll.get(session.selfKey)
    if (list) list.push(session)
    else bySelfKeyAll.set(session.selfKey, [session])
  }

  const resolveBySelfKey = (key: string, env?: string): Session | undefined => {
    const exact = byEnvSelfKey.get(`${env ?? ''}\0${key}`)
    if (exact) return exact
    const globalMatches = bySelfKeyAll.get(key)
    return globalMatches?.length === 1 ? globalMatches[0] : undefined
  }

  /** Walks parentSelfKeyOf up to MAX_LINEAGE_HOPS to locate topOwnerKey and its resolved root. */
  const resolveLineage = (session: Session): { topOwnerKey: string; topRoot?: Session } | null => {
    const directParent = parentSelfKeyOf(session)
    if (!directParent || directParent === session.selfKey) return null

    const visited = new Set<string>()
    if (session.selfKey) visited.add(session.selfKey)

    let curKey = directParent
    let env = session.env

    for (let hop = 0; hop < MAX_LINEAGE_HOPS; hop += 1) {
      if (visited.has(curKey)) break
      visited.add(curKey)
      const parentSession = resolveBySelfKey(curKey, env)
      if (!parentSession) break
      const nextParent = parentSelfKeyOf(parentSession)
      if (!nextParent || nextParent === curKey || visited.has(nextParent)) break
      curKey = nextParent
      env = parentSession.env
    }

    const topRoot = resolveBySelfKey(curKey, env)
    return { topOwnerKey: curKey, topRoot }
  }

  const groupsByOwner = new Map<string, { ownerKey: string; root?: Session; children: Session[] }>()
  const unownedSessions: Session[] = []
  const attachedRoots = new Set<Session>()

  for (const session of sessions) {
    const lineage = resolveLineage(session)
    if (lineage) {
      const { topOwnerKey, topRoot } = lineage
      const groupKey = `${topRoot?.env ?? ''}\0${topOwnerKey}`
      const group = groupsByOwner.get(groupKey)
      if (group) group.children.push(session)
      else groupsByOwner.set(groupKey, { ownerKey: topOwnerKey, root: topRoot, children: [session] })
      if (topRoot) attachedRoots.add(topRoot)
    } else {
      unownedSessions.push(session)
    }
  }

  const ancestorCoversChildCost = (ancestor: Session, child: Session): boolean => {
    if (!ancestor.turns.some((t) => t.usage?.costUsd !== undefined)) return false
    if (ancestor.origin === 'native') return ancestor.turns.every((t) => t.usage?.costUsd !== undefined)
    const childCreatedMs = Date.parse(child.createdAt)
    if (!Number.isFinite(childCreatedMs)) return false
    // 1. Prefer exact interval containment [startMs, endMs ?? +Infinity].
    let exactTurn: TurnSummary | undefined
    let bestExactStart = Number.NEGATIVE_INFINITY
    // 2. Fall back to closest turn boundary within 5s tolerance only when no turn contains childCreatedMs.
    let nearTurn: TurnSummary | undefined
    let bestNearDist = 5_001
    for (const turn of ancestor.turns) {
      const startMs = Date.parse(turn.startedAt)
      if (!Number.isFinite(startMs)) continue
      const parsedEnd = turn.endedAt ? Date.parse(turn.endedAt) : Number.NaN
      const endMs = Number.isFinite(parsedEnd) ? parsedEnd : null
      if (startMs <= childCreatedMs && (endMs === null || childCreatedMs <= endMs)) {
        if (startMs >= bestExactStart) {
          bestExactStart = startMs
          exactTurn = turn
        }
        continue
      }
      const dist = childCreatedMs < startMs ? startMs - childCreatedMs : childCreatedMs - (endMs ?? childCreatedMs)
      if (dist <= 5_000 && dist < bestNearDist) {
        bestNearDist = dist
        nearTurn = turn
      }
    }
    const matched = exactTurn ?? nearTurn
    return matched?.usage?.costUsd !== undefined
  }

  const results: MainSession[] = []

  // 1. Owned/parented groups (with optional native coordinator `root`, cross-agent `rounds`/`helpers`, and built-in `subagents`).
  for (const { ownerKey, root, children: allChildren } of groupsByOwner.values()) {
    const subagents: Session[] = []
    const collabChildren: Session[] = []
    for (const child of allChildren) {
      if (isInternalSubagent(child)) subagents.push(child)
      else collabChildren.push(child)
    }
    subagents.sort(newestFirst)

    const allChildSet = new Set(allChildren)
    const collabSet = new Set(collabChildren)
    const roundMembers: Session[] = []
    const helpers: Record<string, Session[]> = {}

    for (const child of collabChildren) {
      const visited = new Set<string>()
      if (child.selfKey) visited.add(child.selfKey)
      let curKey = parentSelfKeyOf(child)
      let curEnv = child.env
      let topCollabAncestor: Session | undefined
      for (let hop = 0; hop < MAX_LINEAGE_HOPS && curKey; hop += 1) {
        if (visited.has(curKey)) break
        visited.add(curKey)
        const ancestor = resolveBySelfKey(curKey, curEnv)
        if (!ancestor || !allChildSet.has(ancestor)) break
        if (collabSet.has(ancestor)) topCollabAncestor = ancestor
        curKey = parentSelfKeyOf(ancestor)
        curEnv = ancestor.env
      }

      if (topCollabAncestor?.selfKey) {
        const list = helpers[topCollabAncestor.selfKey]
        if (list) list.push(child)
        else helpers[topCollabAncestor.selfKey] = [child]
      } else {
        roundMembers.push(child)
      }
    }
    for (const list of Object.values(helpers)) list.sort(newestFirst)

    const rounds = buildRounds(roundMembers, runsOf).reverse()
    const allMembers = root ? [root, ...allChildren] : allChildren
    const localCwds = allMembers.filter((s) => !s.env && s.cwd).map((s) => s.cwd)
    const cwd = stripWinPrefix(root?.cwd || mostCommon(localCwds.length > 0 ? localCwds : allMembers.map((s) => s.cwd)))
    const project = projectNameOf(cwd)
    const tag = mostCommon(rounds.map((round) => round.tag))
    const single = rounds.length === 1
    const latestRoundTitle = rounds[0]?.title ?? ''
    const rootTitle = root?.title?.trim() || ''
    const derivedTitle = single
      ? [tag, latestRoundTitle].filter(Boolean).join(' · ')
      : tag || project || latestRoundTitle
    const title = rootTitle || derivedTitle || root?.agent || ''
    const subtitle = rootTitle
      ? latestRoundTitle === rootTitle
        ? ''
        : latestRoundTitle
      : single
        ? ''
        : latestRoundTitle

    // Avoid double-counting same-vendor subagent descendants when a covering ancestor turn already carries CLI `costUsd`.
    const allMemberSet = new Set(allMembers)
    const isCoveredByAncestorNativeCost = (child: Session): boolean => {
      if (child.parent?.via !== 'subagent') return false
      const visited = new Set<string>()
      if (child.selfKey) visited.add(child.selfKey)
      let curKey = parentSelfKeyOf(child)
      let curEnv = child.env
      for (let hop = 0; hop < MAX_LINEAGE_HOPS && curKey; hop += 1) {
        if (visited.has(curKey)) break
        visited.add(curKey)
        const candidate = resolveBySelfKey(curKey, curEnv)
        const ancestor = candidate && allMemberSet.has(candidate) ? candidate : undefined
        if (!ancestor) break
        if (ancestor.agent === child.agent && ancestorCoversChildCost(ancestor, child)) return true
        // Never climb past a separate CLI shell boundary when checking whole-tree subagent cost coverage.
        if (ancestor.parent?.via !== 'subagent') break
        curKey = parentSelfKeyOf(ancestor)
        curEnv = ancestor.env
      }
      return false
    }
    const rootRuns = root ? runsOf(root) : []
    const childRuns = allChildren.filter((child) => !isCoveredByAncestorNativeCost(child)).flatMap(runsOf)
    const billableRuns = [...rootRuns, ...childRuns]

    const latestRuns = allMembers.flatMap((s) => runsOf(s).slice(-1))
    results.push({
      key: root?.env ? `owner:${root.env}:${ownerKey}` : `owner:${ownerKey}`,
      title,
      subtitle,
      ...(root && { root }),
      helpers,
      subagents,
      project,
      cwd,
      rounds,
      billableRuns,
      agents: [...new Set(allMembers.map((s) => s.agent))].sort(),
      running: allMembers.some((s) => s.status !== 'idle') || rounds.some((round) => round.running),
      tone: mostUrgent(latestRuns),
      updatedAt: latest(allMembers),
      usage: sumUsage(billableRuns.map((run) => run.usage)),
      estimatedUsd: billableRuns.reduce((sum, run) => sum + (run.cost?.usd ?? 0), 0),
    })
  }

  // 2. Remaining sessions not attached as a child or already serving as a group's `root`.
  for (const session of unownedSessions) {
    if (attachedRoots.has(session)) continue
    const key = `session:${sessionKey(session)}`
    const cleanCwd = stripWinPrefix(session.cwd)
    const project = projectNameOf(cleanCwd)

    if (session.origin === 'native') {
      const runs = runsOf(session)
      results.push({
        key,
        title: session.title?.trim() || project || session.agent,
        subtitle: '',
        root: session,
        helpers: {},
        subagents: [],
        project,
        cwd: cleanCwd,
        rounds: [],
        billableRuns: runs,
        agents: [session.agent],
        running: session.status === 'running',
        tone: session.status === 'running' ? 'live' : 'good',
        updatedAt: session.updatedAt,
        usage: sumUsage(runs.map((run) => run.usage)),
        estimatedUsd: runs.reduce((sum, run) => sum + (run.cost?.usd ?? 0), 0),
      })
      continue
    }

    // Unowned sidelit or ext:* session stands on its own instead of merging unrelated sessions by cwd.
    const rounds = buildRounds([session], runsOf).reverse()
    const tag = mostCommon(rounds.map((round) => round.tag))
    const latestTitle = rounds[0]?.title ?? ''
    const single = rounds.length === 1
    const billableRuns = rounds.flatMap((round) => round.runs)
    results.push({
      key,
      title: single ? [tag, latestTitle].filter(Boolean).join(' · ') : tag || project || latestTitle,
      subtitle: single ? '' : latestTitle,
      helpers: {},
      subagents: [],
      project,
      cwd: cleanCwd,
      rounds,
      billableRuns,
      agents: [session.agent],
      running: rounds.some((round) => round.running),
      tone: mostUrgent(runsOf(session).slice(-1)),
      updatedAt: latest(rounds),
      usage: sumUsage(billableRuns.map((run) => run.usage)),
      estimatedUsd: billableRuns.reduce((sum, run) => sum + (run.cost?.usd ?? 0), 0),
    })
  }

  return results.sort(newestFirst)
}

/** Groups Main Sessions by directory, newest activity first. Scratch/projectless sessions share the `''` bucket. */
export function buildProjects(mainSessions: MainSession[]): Project[] {
  return [...Map.groupBy(mainSessions, (main) => (main.project === '' ? '' : normalizeCwd(main.cwd)))]
    .map(([key, sessions]) => ({
      key,
      name: key === '' ? '' : sessions[0].project,
      cwd: key === '' ? '' : sessions[0].cwd,
      sessions,
      running: sessions.some((main) => main.running),
      updatedAt: latest(sessions),
    }))
    .sort(newestFirst)
}

export interface SelectionMemory {
  key: string
  memberId: string
  scopedOwner: string
}

export const EMPTY_SELECTION_MEMORY: SelectionMemory = { key: '', memberId: '', scopedOwner: '' }

const normEnvOf = (env: string | undefined): string => (env && env !== 'local' ? env : '')

/** Environment-scoped owner reference (`owner:<env>:<selfKey>`) so local and WSL identities never collide. */
export function scopedOwnerRefOf(session: Session | undefined): string {
  return session?.selfKey ? `owner:${normEnvOf(session.env)}:${session.selfKey}` : ''
}

function matchesSessionSelectionRef(session: Session, ref: string): boolean {
  if (session.id === ref || ref === `session:${sessionKey(session)}`) return true
  if (session.selfKey === undefined) return false
  if (scopedOwnerRefOf(session) === ref) return true
  const env = normEnvOf(session.env)
  return env ? ref === `owner:${env}:${session.selfKey}` : ref === `owner:${session.selfKey}`
}

export function matchesMainSelectionRef(main: MainSession, ref: string | null): boolean {
  if (!ref) return false
  if (main.key === ref) return true
  if (main.root && matchesSessionSelectionRef(main.root, ref)) return true
  for (const round of main.rounds) {
    if (round.runs.some((run) => matchesSessionSelectionRef(run.session, ref))) return true
  }
  for (const list of Object.values(main.helpers)) {
    if (list.some((helper) => matchesSessionSelectionRef(helper, ref))) return true
  }
  return main.subagents.some((sub) => matchesSessionSelectionRef(sub, ref))
}

/** Resolves the active MainSession and heals stale selection keys across progressive `native -> sidelit` deduplication. */
export function resolveMainSelection(input: {
  mainSessions: MainSession[]
  filteredMainSessions: MainSession[]
  selectedKey: string | null
  memory: SelectionMemory
  historyNotReady: boolean
}): {
  activeSession: MainSession | null
  focusedKey: string
  nextMemory: SelectionMemory
  healedSelectedKey: string | null
} {
  const { mainSessions, filteredMainSessions, selectedKey, memory, historyNotReady } = input
  const direct = selectedKey ? mainSessions.find((m) => m.key === selectedKey || m.root?.id === selectedKey) : undefined
  let focused: Round | undefined
  if (!direct && selectedKey) {
    for (const main of mainSessions) {
      focused =
        main.rounds.find((round) => round.key === selectedKey) ??
        main.rounds.find((round) =>
          round.runs.some((r) => r.session.id === selectedKey || selectedKey === `session:${sessionKey(r.session)}`),
        )
      if (focused) break
    }
  }
  const explicit =
    direct ??
    (selectedKey
      ? mainSessions.find(
          (m) => matchesMainSelectionRef(m, selectedKey) || (focused !== undefined && m.rounds.includes(focused)),
        )
      : undefined)
  const matchesShown = (m: MainSession) =>
    matchesMainSelectionRef(m, memory.key) ||
    matchesMainSelectionRef(m, memory.memberId) ||
    (memory.scopedOwner !== '' && matchesMainSelectionRef(m, memory.scopedOwner))
  const holdAutoOpen = !selectedKey && !memory.key && !memory.memberId && !memory.scopedOwner && historyNotReady
  const shownMatch = explicit ? undefined : (filteredMainSessions.find(matchesShown) ?? mainSessions.find(matchesShown))
  const activeSession =
    explicit ??
    shownMatch ??
    (holdAutoOpen
      ? undefined
      : (filteredMainSessions.find((m) => m.running) ?? filteredMainSessions[0] ?? mainSessions[0])) ??
    null
  const primary = activeSession?.root ?? activeSession?.rounds[0]?.runs[0]?.session
  const nextMemory: SelectionMemory = activeSession
    ? { key: activeSession.key, memberId: primary?.id ?? '', scopedOwner: scopedOwnerRefOf(primary) }
    : EMPTY_SELECTION_MEMORY
  const healedSelectedKey =
    selectedKey && !explicit && shownMatch && shownMatch.key !== selectedKey ? shownMatch.key : null
  return {
    activeSession,
    focusedKey: focused?.key ?? '',
    nextMemory,
    healedSelectedKey,
  }
}
