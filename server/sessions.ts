// Lists sessions together with a summary of every turn, reading each event log only when it has something new.
import crypto from 'node:crypto'
import type {
  ContextFill,
  EventPage,
  ListedSession,
  Session,
  SessionDetail,
  SessionEvent,
  TurnSummary,
  Usage,
} from '../shared/contract.ts'
import { buildTurns, type Turn } from '../shared/turns.ts'

/** One enabled environment. Sources own their transport and may be read-only. */
export interface SessionSource {
  env: string
  list(limit: number): Promise<{ sessions: ListedSession[] }>
  read(id: string): Promise<SessionDetail>
  readEvents(id: string, since: number): Promise<EventPage>
  stop?(id: string): Promise<Record<string, unknown>>
}

export interface SessionServiceOptions {
  /** Optional allowlisted host-title lookup keyed by exact `ownerKey`. */
  getHostTitles?: (ownerKeys: string[]) => Record<string, string>
}

const SESSION_LIMIT = 80
const MAX_CACHED_LOGS = 500
const READ_CONCURRENCY = 6
const BRIEF_CHARS = 240
const MAX_TEXT_CHARS = 256 * 1024
const MAX_FIELD_CHARS = 16 * 1024
const MAX_TURN_NUMBER = 1_000_000
const MAX_EVENT_PAGES = 100
const MAX_EVENTS = 20_000
const SESSION_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/i
const VALID_STATUSES = new Set(['starting', 'running', 'idle'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function boundString(value: unknown, maxChars = MAX_FIELD_CHARS): string | undefined {
  if (typeof value !== 'string') return undefined
  return value.length > maxChars ? value.slice(0, maxChars) : value
}

function nonNegNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function safeTurnNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_TURN_NUMBER
    ? value
    : undefined
}

async function forEachConcurrently<T>(items: T[], run: (item: T) => Promise<void>): Promise<void> {
  const queue = items.values()
  const work = async () => {
    for (const item of queue) await run(item)
  }
  await Promise.all(Array.from({ length: READ_CONCURRENCY }, work))
}

/** Only declared accounting fields may cross the browser boundary, including inside lastTurn. */
function projectUsage(usage: unknown): Usage | undefined {
  if (!isRecord(usage)) return undefined
  const inputTokens = nonNegNumber(usage.inputTokens)
  const outputTokens = nonNegNumber(usage.outputTokens)
  if (inputTokens === undefined || outputTokens === undefined) return undefined
  const cachedInputTokens = nonNegNumber(usage.cachedInputTokens)
  const cacheWriteInputTokens = nonNegNumber(usage.cacheWriteInputTokens)
  const cacheWrite1hInputTokens = nonNegNumber(usage.cacheWrite1hInputTokens)
  const costUsd = nonNegNumber(usage.costUsd)
  return {
    inputTokens,
    outputTokens,
    ...(cachedInputTokens !== undefined && { cachedInputTokens }),
    ...(cacheWriteInputTokens !== undefined && { cacheWriteInputTokens }),
    ...(cacheWrite1hInputTokens !== undefined && { cacheWrite1hInputTokens }),
    ...(costUsd !== undefined && { costUsd }),
  }
}

function projectContext(raw: unknown): ContextFill | undefined {
  if (!isRecord(raw)) return undefined
  const { used, size } = raw
  if (
    typeof used !== 'number' ||
    typeof size !== 'number' ||
    !Number.isInteger(used) ||
    !Number.isInteger(size) ||
    used < 0 ||
    size <= 0
  ) {
    return undefined
  }
  return { used, size }
}

/** Session reads may contain CLI metadata alongside the conversation. */
export function projectDetail(raw: SessionDetail): SessionDetail {
  if (!isRecord(raw)) return {}
  const replyTurn = isRecord(raw.reply) ? safeTurnNumber(raw.reply.turn) : undefined
  const reply =
    isRecord(raw.reply) && replyTurn !== undefined && typeof raw.reply.text === 'string'
      ? { turn: replyTurn, text: boundString(raw.reply.text, MAX_TEXT_CHARS) ?? '' }
      : undefined
  const live = isRecord(raw.live)
    ? {
        ...(boundString(raw.live.preview, MAX_TEXT_CHARS) !== undefined && {
          preview: boundString(raw.live.preview, MAX_TEXT_CHARS),
        }),
        ...(boundString(raw.live.thinking, MAX_TEXT_CHARS) !== undefined && {
          thinking: boundString(raw.live.thinking, MAX_TEXT_CHARS),
        }),
      }
    : undefined
  const notices = Array.isArray(raw.notices)
    ? raw.notices
        .filter(
          (item): item is { kind: string; text: string } =>
            isRecord(item) && typeof item.kind === 'string' && typeof item.text === 'string',
        )
        .map(({ kind, text }) => ({
          kind: boundString(kind, 128) ?? '',
          text: boundString(text, MAX_FIELD_CHARS) ?? '',
        }))
    : undefined
  return {
    ...(reply && { reply }),
    ...(live && Object.keys(live).length > 0 && { live }),
    ...(notices && { notices }),
  }
}

function projectEvent(raw: unknown): SessionEvent | undefined {
  if (!isRecord(raw) || typeof raw.type !== 'string' || typeof raw.ts !== 'string') return undefined
  const ts = boundString(raw.ts, 64)
  if (!ts) return undefined
  switch (raw.type) {
    case 'input': {
      const turn = safeTurnNumber(raw.turn)
      const text = boundString(raw.text, MAX_TEXT_CHARS)
      return turn !== undefined && text !== undefined ? { type: 'input', ts, turn, text } : undefined
    }
    case 'text': {
      const text = boundString(raw.text, MAX_TEXT_CHARS)
      if (text === undefined) return undefined
      return { type: 'text', ts, text, ...(raw.commentary === true && { commentary: true }) }
    }
    case 'notice': {
      const kind = boundString(raw.kind, 128)
      const text = boundString(raw.text, MAX_FIELD_CHARS)
      return kind !== undefined && text !== undefined ? { type: 'notice', ts, kind, text } : undefined
    }
    case 'handshake_failed': {
      const kind = boundString(raw.kind, 128)
      const detail = boundString(raw.detail, MAX_FIELD_CHARS)
      return {
        type: 'handshake_failed',
        ts,
        ...(kind !== undefined && { kind }),
        ...(detail !== undefined && { detail }),
      }
    }
    case 'tool': {
      const key = boundString(raw.key, 256)
      const name = boundString(raw.name, 256)
      const status = boundString(raw.status, 64)
      if (key === undefined || name === undefined || status === undefined) return undefined
      const detail = boundString(raw.detail, MAX_FIELD_CHARS)
      const ms = nonNegNumber(raw.ms)
      return {
        type: 'tool',
        ts,
        key,
        name,
        status,
        ...(detail !== undefined && { detail }),
        ...(ms !== undefined && { ms }),
      }
    }
    case 'turn_end': {
      const outcome = boundString(raw.outcome, 64)
      if (outcome === undefined) return undefined
      const kind = boundString(raw.kind, 128)
      const detail = boundString(raw.detail, MAX_FIELD_CHARS)
      const model = boundString(raw.model, 256)
      const usage = projectUsage(raw.usage)
      const context = projectContext(raw.context)
      return {
        type: 'turn_end',
        ts,
        outcome,
        ...(kind !== undefined && { kind }),
        ...(detail !== undefined && { detail }),
        ...(model !== undefined && { model }),
        ...(usage && { usage }),
        ...(context && { context }),
      }
    }
    default:
      return undefined
  }
}

/** Ignore future or malformed event types while advancing through the original page. */
export function projectPage(raw: EventPage): EventPage {
  const events = Array.isArray(raw?.events)
    ? raw.events.map(projectEvent).filter((event): event is SessionEvent => event !== undefined)
    : []
  const nextSeq =
    typeof raw?.nextSeq === 'number' && Number.isInteger(raw.nextSeq) && raw.nextSeq >= 0 ? raw.nextSeq : 0
  return { events, nextSeq, ...(raw?.more === true && { more: true }) }
}

function summarize(turn: Turn): TurnSummary {
  const brief = turn.brief.trim()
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
      brief: brief.length > BRIEF_CHARS ? `${brief.slice(0, BRIEF_CHARS).trimEnd()}…` : brief,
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
    const startedAt = boundString(lastTurn.startedAt, 64)
    const tools = nonNegNumber(lastTurn.tools)
    const endedAt = boundString(lastTurn.endedAt, 64)
    const outcome = boundString(lastTurn.outcome, 64)
    const kind = boundString(lastTurn.kind, 128)
    const model = boundString(lastTurn.model, 256)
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

function projectSession(
  session: ListedSession,
  env: string,
  logged: TurnSummary[],
  canStop: boolean,
  hostTitle?: string,
): Session | null {
  if (!isRecord(session)) return null
  const id = boundString(session.id, 128)
  const agent = boundString(session.agent, 64)
  const cwd = boundString(session.cwd, 4096)
  const createdAt = boundString(session.createdAt, 64)
  const updatedAt = boundString(session.updatedAt, 64)
  if (!id || !SESSION_ID.test(id) || !agent || cwd === undefined || !createdAt || !updatedAt) return null
  const status = VALID_STATUSES.has(session.status) ? session.status : 'idle'
  const title = boundString(session.title, 512)
  const ownerKey = boundString(session.ownerKey, 64)
  const coordinator = boundString(session.coordinator, 64)
  const model = boundString(session.model, 256)
  const effort = boundString(session.effort, 64)
  const permission = boundString(session.permission, 64)
  const stalled = typeof session.stalled === 'boolean' ? session.stalled : undefined

  return {
    id,
    agent,
    cwd,
    status,
    createdAt,
    updatedAt,
    ...(title !== undefined && { title }),
    ...(ownerKey !== undefined && { ownerKey }),
    ...(coordinator !== undefined && { coordinator }),
    ...(model !== undefined && { model }),
    ...(effort !== undefined && { effort }),
    ...(permission !== undefined && { permission }),
    ...(stalled !== undefined && { stalled }),
    ...(env !== 'local' && { env }),
    ...(hostTitle ? { hostTitle } : {}),
    canStop,
    turns: turnsOf(session, logged),
  }
}

export function createSessionService(getSources: () => SessionSource[], options: SessionServiceOptions = {}) {
  /** `readAt` is the `updatedAt` of the finished state that `turns` describes; null while a turn was still open. */
  const cache = new Map<string, { turns: TurnSummary[]; readAt: string | null }>()
  const inFlight = new Map<string, Promise<void>>()

  const cacheKeyOf = (id: string, source: SessionSource): string => `${source.env}:${id}`

  const isStale = ({ id, status, updatedAt, lastTurn }: ListedSession, source: SessionSource): boolean => {
    const known = cache.get(cacheKeyOf(id, source))
    if (!known) return true
    const turnCount = (isRecord(lastTurn) ? safeTurnNumber(lastTurn.n) : undefined) ?? 1
    return status === 'idle' ? known.readAt !== updatedAt : turnCount > known.turns.length
  }

  /** Reads a log page by page; deduplicates concurrent polls and never clobbers a newer finished snapshot. */
  const readLog = async (session: ListedSession, source: SessionSource): Promise<void> => {
    const { id, status, updatedAt, lastTurn } = session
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
      const turns = buildTurns(events).map(summarize)
      // A session that has only just started may not have logged its prompt yet.
      if (turns.length === 0 && status !== 'idle') return
      const existing = cache.get(key)
      if (existing?.readAt && existing.readAt >= updatedAt) return
      cache.delete(key)
      cache.set(key, { turns, readAt: status === 'idle' ? updatedAt : null })
      const [oldest] = cache.keys()
      if (cache.size > MAX_CACHED_LOGS && oldest !== undefined) cache.delete(oldest)
    })()
    inFlight.set(key, job)
    try {
      await job
    } finally {
      if (inFlight.get(key) === job) inFlight.delete(key)
    }
  }

  const listTarget = async (
    source: SessionSource,
  ): Promise<Array<{ session: ListedSession; env: string; canStop: boolean; logged: TurnSummary[] }>> => {
    const result = await source.list(SESSION_LIMIT)
    const listed = Array.isArray(result?.sessions)
      ? result.sessions
          .filter(
            (item): item is ListedSession => isRecord(item) && typeof item.id === 'string' && SESSION_ID.test(item.id),
          )
          .slice(0, SESSION_LIMIT)
      : []
    // An unreadable log costs its session the details, and is tried again on the next poll.
    await forEachConcurrently(
      listed.filter((session) => isStale(session, source)),
      (session) => readLog(session, source).catch(() => {}),
    )
    const canStop = typeof source.stop === 'function'
    return listed.map((session) => ({
      session,
      env: source.env,
      canStop,
      logged: cache.get(cacheKeyOf(session.id, source))?.turns ?? [],
    }))
  }

  return {
    async list(): Promise<Session[]> {
      // An offline secondary environment must not hide local sessions.
      const batches = await Promise.all(
        getSources().map((source) =>
          source.env === 'local' ? listTarget(source) : listTarget(source).catch(() => []),
        ),
      )
      const items = batches.flat()
      const ownerKeys = items
        .map(({ session }) => session.ownerKey)
        .filter((key): key is string => typeof key === 'string' && key.length > 0)
      const hostTitles = ownerKeys.length > 0 && options.getHostTitles ? options.getHostTitles(ownerKeys) : {}

      const projected: Session[] = []
      for (const { session, env, canStop, logged } of items) {
        const matchedTitle =
          typeof session.ownerKey === 'string' &&
          Object.hasOwn(hostTitles, session.ownerKey) &&
          typeof hostTitles[session.ownerKey] === 'string'
            ? boundString(hostTitles[session.ownerKey], 256)
            : undefined
        const entry = projectSession(session, env, logged, canStop, matchedTitle)
        if (entry) projected.push(entry)
      }
      return projected
    },
  }
}
