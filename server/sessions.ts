// Lists sidelit and native sessions together, deduplicating by (env, selfKey) and reading event logs lazily.
import crypto from 'node:crypto'
import type {
  EventPage,
  HistoryProgress,
  ListedSession,
  ParentLink,
  Session,
  SessionDetail,
  SessionEvent,
  SessionListPayload,
  SessionOrigin,
  SessionsPending,
  TurnSummary,
} from '../shared/contract.ts'
import type { ListedNativeSession, ShellLinkHint } from '../shared/local-logs.ts'
import { buildTurns, type Turn } from '../shared/turns.ts'
import {
  boundProse,
  boundStr,
  isRecord,
  nonNegNumber,
  projectContext,
  projectPage,
  projectUsage,
  redactConversationLinks,
  safeTurnNumber,
  sanitizeErrorMessage,
} from './dto.ts'
import { identityDigest, SESSION_ID_RE } from './identity.ts'

export { projectDetail, projectPage } from './dto.ts'

/** One enabled read-only environment. Sources own their transport. */
export interface SessionSource {
  env: string
  list(limit: number): Promise<{ sessions: ListedSession[] }>
  read(id: string): Promise<SessionDetail>
  readEvents(id: string, since: number): Promise<EventPage>
  readTurns?(ids: string[]): Promise<Map<string, TurnSummary[]> | null>
}

export interface SessionServiceOptions {
  /** Optional native sessions from the local-logs SQLite catalog (empty when localLogs is disabled). */
  getNativeSessions?: () => ListedNativeSession[]
  /** Optional archived/internal native selfKeys used to transitively hide descendant sessions. */
  getArchivedSelfKeys?: () => readonly string[]
  /** Optional shell-link hints harvested from native logs for attributing sidelit sessions. */
  getShellLinks?: () => readonly ShellLinkHint[]
  /** Optional local-logs scan progress used to coordinate non-blocking initial hydration. */
  getHistoryStatus?: () => { ready: boolean; scanning: boolean; done: number; total: number } | null
  /** Optional trigger to start background local-logs hydration before waiting on CLI sources. */
  warmHistory?: () => void
  /** Maximum time `list()` waits for in-flight sources or warm history before returning partial results. */
  sourceWaitMs?: number
  /** Minimum interval before a previously answered source is re-queried by `list()`. */
  sourceStaleMs?: number
}

const LIST_LIMIT = 500
const EVENT_READ_LIMIT = 80
const MAX_CACHED_LOGS = 500
const READ_CONCURRENCY = 6
const BRIEF_CHARS = 240
const MAX_EVENT_PAGES = 100
const MAX_EVENTS = 20_000
const SHELL_LINK_PRE_MS = 15_000
const SHELL_LINK_POST_MS = 60_000
const DEFAULT_SOURCE_WAIT_MS = 400
const DEFAULT_SOURCE_STALE_MS = 2_500
const HISTORY_POLL_STEP_MS = 20
const VALID_STATUSES = new Set(['starting', 'running', 'idle'])
const PARENT_VIAS = new Set<ParentLink['via']>(['sidelit', 'subagent', 'shell', 'reported'])

interface SourceItem {
  session: ListedSession
  env: string
  logged: TurnSummary[]
}

interface SourceState {
  gen: number
  hasAnswered: boolean
  items: SourceItem[]
  lastCompletedAt: number
  lastError?: string
  inFlight: Promise<void> | null
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref()
  })
}

async function waitForAll(promises: Promise<unknown>[], ms: number): Promise<void> {
  if (promises.length === 0 || ms <= 0) return
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      Promise.all(promises),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms)
        timer.unref()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function forEachConcurrently<T>(items: T[], run: (item: T) => Promise<void>): Promise<void> {
  const queue = items.values()
  const work = async () => {
    for (const item of queue) await run(item)
  }
  await Promise.all(Array.from({ length: READ_CONCURRENCY }, work))
}

function projectParentLink(raw: unknown): ParentLink | undefined {
  if (!isRecord(raw)) return undefined
  const selfKey = boundStr(raw.selfKey, 64)
  const via = typeof raw.via === 'string' && PARENT_VIAS.has(raw.via as ParentLink['via']) ? raw.via : undefined
  if (!selfKey || !via) return undefined
  const turn = safeTurnNumber(raw.turn)
  return { selfKey, via: via as ParentLink['via'], ...(turn !== undefined && { turn }) }
}

export function truncateBrief(brief: string): string {
  if (brief.length <= BRIEF_CHARS) return brief
  let cut = brief.slice(0, BRIEF_CHARS).trimEnd()
  const backtickCount = (cut.match(/`/g) ?? []).length
  if (backtickCount % 2 === 1) {
    const lastTick = cut.lastIndexOf('`')
    // Trim a sliced trailing inline code span before its opening backtick, or close longer spans cleanly.
    if (lastTick > 0 && cut.length - lastTick <= 32) {
      cut = cut.slice(0, lastTick).trimEnd()
    } else {
      cut = `${cut}\``
    }
  }
  return `${cut}…`
}

function summarize(turn: Turn): TurnSummary {
  const brief = redactConversationLinks(turn.brief.trim())
  const usage = projectUsage(turn.usage)
  const context = projectContext((turn as { context?: unknown }).context)
  return {
    n: turn.n,
    startedAt: turn.startedAt,
    ...(turn.endedAt && { endedAt: turn.endedAt }),
    ...(turn.outcome && { outcome: turn.outcome }),
    ...(turn.kind && { kind: turn.kind }),
    tools: turn.toolCount,
    ...(turn.failedTools > 0 && { failedTools: turn.failedTools }),
    ...(usage && { usage }),
    ...(context && { context }),
    ...(turn.model && { model: turn.model }),
    ...(brief && {
      brief: truncateBrief(brief),
      briefId: crypto.hash('sha256', brief).slice(0, 16),
    }),
  }
}

/** The list knows the newest turn best: its progress while it runs, and how it ended when a dead worker logged nothing. */
function turnsOf({ createdAt, lastTurn }: ListedSession, logged: TurnSummary[]): TurnSummary[] {
  // A session has no turn yet while it starts, and never gets one when that fails.
  const listedN = isRecord(lastTurn) ? safeTurnNumber(lastTurn.n) : undefined
  const n = (listedN && listedN > 0 ? listedN : undefined) ?? logged.at(-1)?.n ?? 1
  const known = logged.find((turn) => turn.n === n)
  const latest: TurnSummary = { startedAt: createdAt, tools: 0, ...known, n }
  if (lastTurn && isRecord(lastTurn)) {
    const startedAt = boundStr(lastTurn.startedAt, 64)
    const tools = nonNegNumber(lastTurn.tools)
    const endedAt = boundStr(lastTurn.endedAt, 64)
    const outcome = boundStr(lastTurn.outcome, 64)
    const kind = boundStr(lastTurn.kind, 128)
    const model = boundStr(lastTurn.model, 256)
    const usage = projectUsage(lastTurn.usage)
    const context = projectContext(lastTurn.context)
    if (startedAt) latest.startedAt = startedAt
    if (tools !== undefined) latest.tools = tools
    if (endedAt) latest.endedAt = endedAt
    if (outcome) latest.outcome = outcome
    if (kind) latest.kind = kind
    // A completed event can carry richer accounting than the list's snapshot.
    if (!latest.model && model) latest.model = model
    if (usage) latest.usage = { ...usage, ...latest.usage }
    if (!latest.context && context) latest.context = context
  }
  return [...logged.filter((turn) => turn.n < n), latest]
}

function projectCommonFields(raw: Record<string, unknown>) {
  const id = boundStr(raw.id, 128)
  const agent = boundStr(raw.agent, 64)
  const cwd = boundStr(raw.cwd, 4096)
  const createdAt = boundStr(raw.createdAt, 64)
  const updatedAt = boundStr(raw.updatedAt, 64)
  if (!id || !SESSION_ID_RE.test(id) || !agent || cwd === undefined || !createdAt || !updatedAt) return null
  const selfKey = boundStr(raw.selfKey, 64)
  const branch = boundStr(raw.branch, 256)
  const parent = projectParentLink(raw.parent)
  const forkedFrom = boundStr(raw.forkedFrom, 64)
  const hasSwarm = raw.hasSwarm === true ? true : undefined
  const openTurn = raw.openTurn === true ? true : undefined
  const title = boundProse(raw.title, 512)
  const model = boundStr(raw.model, 256)
  const effort = boundStr(raw.effort, 64)
  return {
    id,
    agent,
    cwd,
    createdAt,
    updatedAt,
    ...(selfKey !== undefined && { selfKey }),
    ...(branch !== undefined && { branch }),
    ...(parent !== undefined && { parent }),
    ...(forkedFrom !== undefined && { forkedFrom }),
    ...(hasSwarm !== undefined && { hasSwarm }),
    ...(openTurn !== undefined && { openTurn }),
    ...(title !== undefined && { title }),
    ...(model !== undefined && { model }),
    ...(effort !== undefined && { effort }),
  }
}

function projectSession(session: ListedSession, env: string, logged: TurnSummary[]): Session | null {
  if (!isRecord(session)) return null
  const base = projectCommonFields(session)
  if (!base) return null
  const status = VALID_STATUSES.has(session.status) ? session.status : 'idle'
  const origin: SessionOrigin = env.startsWith('ext:') ? (env as SessionOrigin) : 'sidelit'
  const ownerKey = boundStr(session.ownerKey, 64)
  const coordinator = boundStr(session.coordinator, 64)
  const permission = boundStr(session.permission, 64)
  const stalled = typeof session.stalled === 'boolean' ? session.stalled : undefined

  return {
    ...base,
    origin,
    status,
    ...(ownerKey !== undefined && { ownerKey }),
    ...(coordinator !== undefined && { coordinator }),
    ...(permission !== undefined && { permission }),
    ...(stalled !== undefined && { stalled }),
    ...(env !== 'local' && { env }),
    turns: turnsOf(session, logged),
  }
}

function projectNativeSession(native: ListedNativeSession): Session | null {
  if (!isRecord(native)) return null
  const base = projectCommonFields(native)
  if (!base?.selfKey) return null

  const env = boundStr(native.env, 128)
  const status = native.status === 'running' ? 'running' : 'idle'
  const usage = projectUsage(native.usage)

  const summaryTurn: TurnSummary = {
    n: 1,
    startedAt: base.createdAt,
    ...(status === 'idle' && { endedAt: base.updatedAt, outcome: 'done' }),
    tools: 0,
    ...(usage && { usage }),
    ...(base.model !== undefined && { model: base.model }),
  }

  return {
    ...base,
    ...(env && env !== 'local' && { env }),
    origin: 'native',
    status,
    turns: [summaryTurn],
  }
}

export function createSessionService(getSources: () => SessionSource[], options: SessionServiceOptions = {}) {
  const sourceWaitMs = options.sourceWaitMs ?? DEFAULT_SOURCE_WAIT_MS
  const sourceStaleMs = options.sourceStaleMs ?? DEFAULT_SOURCE_STALE_MS
  /** `readAt` is the `updatedAt` of the finished state that `turns` describes; null while a turn was still open. */
  const cache = new Map<string, { turns: TurnSummary[]; readAt: string | null }>()
  const inFlight = new Map<string, Promise<void>>()
  const sourceStates = new Map<string, SourceState>()

  const cacheKeyOf = (id: string, source: SessionSource): string => `${source.env}:${id}`

  const stateOf = (env: string): SourceState => {
    let state = sourceStates.get(env)
    if (!state) {
      state = { gen: 0, hasAnswered: false, items: [], lastCompletedAt: 0, inFlight: null }
      sourceStates.set(env, state)
    }
    return state
  }

  const pruneStates = (activeSources: SessionSource[]): void => {
    const activeEnvs = new Set(activeSources.map((source) => source.env))
    for (const env of sourceStates.keys()) {
      if (!activeEnvs.has(env)) sourceStates.delete(env)
    }
  }

  const isStale = ({ id, status, updatedAt, lastTurn }: ListedSession, source: SessionSource): boolean => {
    const known = cache.get(cacheKeyOf(id, source))
    if (!known) return true
    const turnCount = (isRecord(lastTurn) ? safeTurnNumber(lastTurn.n) : undefined) ?? 1
    return status === 'idle' ? known.readAt !== updatedAt : turnCount > known.turns.length
  }

  const updateCache = (session: ListedSession, source: SessionSource, turns: TurnSummary[]): void => {
    // A session that has only just started may not have logged its prompt yet.
    if (turns.length === 0 && session.status !== 'idle') return
    const key = cacheKeyOf(session.id, source)
    const existing = cache.get(key)
    if (existing?.readAt && existing.readAt >= session.updatedAt) return
    cache.delete(key)
    cache.set(key, { turns, readAt: session.status === 'idle' ? session.updatedAt : null })
    const [oldest] = cache.keys()
    if (cache.size > MAX_CACHED_LOGS && oldest !== undefined) cache.delete(oldest)
  }

  /** Reads a log page by page; deduplicates concurrent polls and never clobbers a newer finished snapshot. */
  const readLog = async (session: ListedSession, source: SessionSource): Promise<void> => {
    const { id, status, lastTurn } = session
    const key = cacheKeyOf(id, source)
    const active = inFlight.get(key)
    if (active) {
      await active
      if (!isStale(session, source)) return
    }
    const job = (async () => {
      const listedN = (isRecord(lastTurn) ? safeTurnNumber(lastTurn.n) : undefined) ?? 1
      const toEnd = status === 'idle' || listedN > 1
      const events: SessionEvent[] = []
      for (
        let since = 0, pages = 0, more = true;
        more && pages < MAX_EVENT_PAGES && events.length < MAX_EVENTS;
        pages += 1
      ) {
        const page = projectPage(await source.readEvents(id, since))
        const remaining = MAX_EVENTS - events.length
        events.push(...(page.events.length > remaining ? page.events.slice(0, remaining) : page.events))
        more = toEnd && page.more === true && page.nextSeq > since
        since = page.nextSeq
      }
      updateCache(session, source, buildTurns(events).map(summarize))
    })()
    inFlight.set(key, job)
    try {
      await job
    } finally {
      if (inFlight.get(key) === job) inFlight.delete(key)
    }
  }

  const refreshSource = (source: SessionSource): Promise<void> => {
    const state = stateOf(source.env)
    if (state.inFlight) return state.inFlight
    const myGen = state.gen
    const run = async (): Promise<void> => {
      try {
        const result = await source.list(LIST_LIMIT)
        if (myGen !== state.gen) return
        state.lastError = undefined
        const listed = Array.isArray(result?.sessions)
          ? result.sessions
              .filter(
                (item): item is ListedSession =>
                  isRecord(item) && typeof item.id === 'string' && SESSION_ID_RE.test(item.id),
              )
              .slice(0, LIST_LIMIT)
          : []
        // Cap full event-log reads to the newest 80 uncached sessions while keeping all 500 for selfKey deduplication.
        const staleForRead = listed.slice(0, EVENT_READ_LIMIT).filter((session) => isStale(session, source))
        if (staleForRead.length > 0) {
          if (source.readTurns) {
            try {
              const batched = await source.readTurns(staleForRead.map((session) => session.id))
              if (myGen !== state.gen) return
              if (batched === null) {
                await forEachConcurrently(staleForRead, (session) => readLog(session, source).catch(() => {}))
              } else {
                for (const session of staleForRead) {
                  const turns = batched.get(session.id)
                  if (turns !== undefined) updateCache(session, source, turns)
                }
              }
            } catch {
              // Keep existing cached turns on transient batch errors; next refresh retries cleanly.
            }
          } else {
            await forEachConcurrently(staleForRead, (session) => readLog(session, source).catch(() => {}))
          }
        }
        if (myGen !== state.gen) return
        state.items = listed.map((session) => ({
          session,
          env: source.env,
          logged: cache.get(cacheKeyOf(session.id, source))?.turns ?? [],
        }))
      } catch (err) {
        // Keep prior items on failure (e.g. offline WSL distro) so native or other envs stay visible.
        if (myGen === state.gen && source.env === 'local') {
          state.lastError = err instanceof Error ? err.message : String(err)
        }
      } finally {
        if (myGen === state.gen) {
          state.lastCompletedAt = Date.now()
          state.hasAnswered = true
        }
      }
    }
    const job = run().finally(() => {
      if (state.inFlight === job) state.inFlight = null
    })
    state.inFlight = job
    return job
  }

  const triggerStaleRefreshes = (activeSources: SessionSource[]): Promise<void>[] => {
    const now = Date.now()
    const inFlightJobs: Promise<void>[] = []
    for (const source of activeSources) {
      const state = stateOf(source.env)
      if (!state.inFlight && (!state.hasAnswered || now - state.lastCompletedAt >= sourceStaleMs)) {
        refreshSource(source)
      }
      if (state.inFlight) inFlightJobs.push(state.inFlight)
    }
    return inFlightJobs
  }

  const assembleSessions = (activeSources: SessionSource[]): Session[] => {
    const shellLinksByTarget = new Map<string, ShellLinkHint[]>()
    for (const link of options.getShellLinks?.() ?? []) {
      const key = `${link.targetAgent}\0${link.targetSelfKey}`
      const list = shellLinksByTarget.get(key)
      if (list) list.push(link)
      else shellLinksByTarget.set(key, [link])
    }

    const projected: Session[] = []
    const sidelitByEnvSelfKey = new Map<string, Session>()
    for (const source of activeSources) {
      for (const { session, env, logged } of stateOf(source.env).items) {
        const entry = projectSession(session, env, logged)
        if (!entry) continue
        if (entry.origin === 'sidelit' && !entry.ownerKey && !entry.parent) {
          const candidates = shellLinksByTarget.get(`${entry.agent}\0${identityDigest(entry.id.toLowerCase())}`)
          if (candidates) {
            const createdMs = Date.parse(entry.createdAt)
            const updatedMs = Date.parse(entry.updatedAt)
            if (Number.isFinite(createdMs) && Number.isFinite(updatedMs)) {
              const match = candidates.find(
                (link) =>
                  link.toolEndMs >= createdMs - SHELL_LINK_PRE_MS && link.toolStartMs <= updatedMs + SHELL_LINK_POST_MS,
              )
              if (match) entry.parent = { selfKey: match.parentSelfKey, via: 'shell' }
            }
          }
        }
        projected.push(entry)
        if (entry.origin === 'sidelit' && entry.selfKey) {
          const dedupKey = `${entry.env ?? ''}\0${entry.selfKey}`
          if (!sidelitByEnvSelfKey.has(dedupKey)) sidelitByEnvSelfKey.set(dedupKey, entry)
        }
      }
    }

    const scopeKey = (env: string | undefined, selfKey: string): string => {
      const normEnv = env && env !== 'local' ? env : ''
      return normEnv ? `${normEnv}\0${selfKey}` : selfKey
    }

    const hiddenKeys = new Set<string>(options.getArchivedSelfKeys?.() ?? [])
    const nativeSessions = options.getNativeSessions?.() ?? []
    for (const native of nativeSessions) {
      const nativeEnv = native.env && native.env !== 'local' ? native.env : ''
      const existing = sidelitByEnvSelfKey.get(`${nativeEnv}\0${native.selfKey}`)
      if (existing) {
        const branch = boundStr(native.branch, 256)
        const title = boundProse(native.title, 512)
        if (!existing.branch && branch) existing.branch = branch
        if (!existing.title && title) existing.title = title
        if (native.hasSwarm) existing.hasSwarm = true
        if (native.openTurn) existing.openTurn = true
        continue
      }
      if (native.headlessRoot === true) {
        hiddenKeys.add(scopeKey(nativeEnv, native.selfKey))
        continue
      }
      const projectedNative = projectNativeSession(native)
      if (projectedNative) projected.push(projectedNative)
    }

    if (hiddenKeys.size > 0) {
      const isHiddenKey = (env: string | undefined, selfKey: string | undefined): boolean => {
        if (!selfKey) return false
        const normEnv = env && env !== 'local' ? env : ''
        const scoped = normEnv ? `${normEnv}\0${selfKey}` : selfKey
        if (hiddenKeys.has(scoped)) return true
        if (normEnv !== '' && hiddenKeys.has(selfKey)) {
          const hasIndependentSameEnv = projected.some(
            (s) =>
              (s.env && s.env !== 'local' ? s.env : '') === normEnv &&
              s.selfKey === selfKey &&
              !hiddenKeys.has(`${normEnv}\0${selfKey}`),
          )
          return !hasIndependentSameEnv
        }
        return false
      }

      let changed = true
      while (changed) {
        changed = false
        for (const s of projected) {
          if (!s.selfKey) continue
          const scopedSelf = scopeKey(s.env, s.selfKey)
          if (hiddenKeys.has(scopedSelf)) continue
          const hiddenByParent = isHiddenKey(s.env, s.ownerKey) || isHiddenKey(s.env, s.parent?.selfKey)
          if (hiddenByParent) {
            hiddenKeys.add(scopedSelf)
            changed = true
          }
        }
      }
      return projected.filter(
        (s) =>
          !(isHiddenKey(s.env, s.selfKey) || isHiddenKey(s.env, s.ownerKey) || isHiddenKey(s.env, s.parent?.selfKey)),
      )
    }

    return projected
  }

  return {
    warm(): void {
      options.warmHistory?.()
      const activeSources = getSources()
      pruneStates(activeSources)
      triggerStaleRefreshes(activeSources)
    },

    invalidate(env?: string): void {
      const reset = (state: SourceState) => {
        state.gen += 1
        state.lastCompletedAt = 0
        state.inFlight = null
      }
      if (env !== undefined) {
        const state = sourceStates.get(env)
        if (state) reset(state)
        return
      }
      for (const state of sourceStates.values()) {
        reset(state)
      }
    },

    async findSelfKey(id: string, env = 'local'): Promise<string> {
      const state = sourceStates.get(env)
      const fromItems = (items: SourceItem[]): string => {
        const matched = items.find((entry) => entry.session.id === id)
        return typeof matched?.session.selfKey === 'string' ? matched.session.selfKey : ''
      }
      if (state) {
        const cached = fromItems(state.items)
        if (cached) return cached
        if (state.hasAnswered) return ''
        if (state.inFlight) {
          await state.inFlight
          return fromItems(state.items)
        }
      }
      const source = getSources().find((candidate) => candidate.env === env)
      if (!source) return ''
      const { sessions: listed } = await source.list(LIST_LIMIT)
      const matched = Array.isArray(listed) ? listed.find((item) => isRecord(item) && item.id === id) : undefined
      return typeof matched?.selfKey === 'string' ? matched.selfKey : ''
    },

    async list(): Promise<SessionListPayload> {
      options.warmHistory?.()
      const activeSources = getSources()
      pruneStates(activeSources)

      const deadline = Date.now() + sourceWaitMs
      const inFlightJobs = triggerStaleRefreshes(activeSources)
      await waitForAll(inFlightJobs, deadline - Date.now())

      // Give a warm SQLite snapshot a short window to land inside the initial response without delaying cold scans.
      while (Date.now() < deadline) {
        const status = options.getHistoryStatus?.() ?? null
        if (!status || status.ready || !status.scanning) break
        const step = Math.min(HISTORY_POLL_STEP_MS, deadline - Date.now())
        if (step <= 0) break
        await sleep(step)
      }

      const sessions = assembleSessions(activeSources)
      const envs = activeSources.filter((source) => !stateOf(source.env).hasAnswered).map((source) => source.env)
      const historyStatus = options.getHistoryStatus?.() ?? null
      const history: HistoryProgress | undefined =
        historyStatus && (!historyStatus.ready || historyStatus.scanning)
          ? { ready: historyStatus.ready, done: historyStatus.done, total: historyStatus.total }
          : undefined
      const pending: SessionsPending | null = history || envs.length > 0 ? { ...(history && { history }), envs } : null
      const localError = sourceStates.get('local')?.lastError
      return { sessions, pending, ...(localError ? { error: sanitizeErrorMessage(localError) } : {}) }
    },
  }
}
