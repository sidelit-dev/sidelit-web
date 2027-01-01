// HTTP boundary DTO projection helpers: strip undeclared fields, redact conversation UUIDs, and bound text sizes.
import type {
  ContextFill,
  DoctorCheck,
  EventPage,
  QuotaReport,
  QuotaSpendLimit,
  QuotaWindow,
  SessionDetail,
  SessionEvent,
  SwarmMember,
  SwarmPlan,
  SwarmPlanThread,
  SwarmPost,
  SwarmSnapshot,
  Usage,
  UsageSlice,
} from '../shared/contract.ts'
import { identityDigest } from './identity.ts'

const MAX_TEXT_CHARS = 200_000
export const MAX_FIELD_CHARS = 16 * 1024
const MAX_SWARM_POST_CHARS = 32_768
const MAX_TURN_NUMBER = 1_000_000
const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const CONVERSATION_UUID_LINK = /conversation:\/\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi
// Any line suffix starting at an absolute, home-relative, dot-relative, UNC, or file:/// path is redacted to EOL.
const PATH_TO_EOL =
  /["'\x60]?(?:file:\/\/\/|\\\\[A-Za-z0-9._-]+\\|(?<![A-Za-z])[A-Za-z]:[\\/](?![\\/])|(?<![A-Za-z0-9._-])~[\\/]|(?<![A-Za-z0-9._-])\.{1,2}[\\/]|(?<![:/A-Za-z0-9._-])\/(?![/\s])[^/\r\n]*(?<!:)\/)[^\r\n]*/gi
const ANY_UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi
const DOCTOR_PROBES = new Set(['auth', 'handshake'])
const WRITE_BOUNDARIES = new Set(['workspace-sandbox', 'auto-mode', 'unrestricted'])
const SWARM_ROLES = new Set<SwarmMember['role']>(['coordinator', 'worker'])

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function bool(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

function nonNegInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined
}

export function nonNegNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

export function safeTurnNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_TURN_NUMBER
    ? value
    : undefined
}

export function boundStr(value: unknown, maxChars = MAX_FIELD_CHARS): string | undefined {
  if (typeof value !== 'string') return undefined
  return value.length > maxChars ? value.slice(0, maxChars) : value
}

/** Rewrites raw `conversation://<uuid>` links into non-reversible `conversation://<selfKey>` links. */
export function redactConversationLinks(text: string): string {
  return text.replace(
    CONVERSATION_UUID_LINK,
    (_, uuid: string) => `conversation://${identityDigest(uuid.toLowerCase())}`,
  )
}

export function boundProse(value: unknown, maxChars = MAX_FIELD_CHARS): string | undefined {
  if (typeof value !== 'string') return undefined
  const redacted = redactConversationLinks(value)
  return redacted.length > maxChars ? redacted.slice(0, maxChars) : redacted
}

/** Redacts conversation UUID links, host filesystem paths, and raw UUIDs from error messages crossing the HTTP boundary. */
export function sanitizeErrorMessage(text: string): string {
  return redactConversationLinks(text).replace(PATH_TO_EOL, '<redacted-path>').replace(ANY_UUID, '<redacted-id>')
}

function projectBaseUsage(raw: unknown): Omit<Usage, 'costUsd' | 'breakdown'> | undefined {
  if (!isRecord(raw)) return undefined
  const inputTokens = nonNegNumber(raw.inputTokens)
  const outputTokens = nonNegNumber(raw.outputTokens)
  if (inputTokens === undefined || outputTokens === undefined) return undefined
  const cachedInputTokens = nonNegNumber(raw.cachedInputTokens)
  const cacheWriteInputTokens = nonNegNumber(raw.cacheWriteInputTokens)
  const cacheWrite1hInputTokens = nonNegNumber(raw.cacheWrite1hInputTokens)
  return {
    inputTokens,
    outputTokens,
    ...(cachedInputTokens !== undefined && { cachedInputTokens }),
    ...(cacheWriteInputTokens !== undefined && { cacheWriteInputTokens }),
    ...(cacheWrite1hInputTokens !== undefined && { cacheWrite1hInputTokens }),
  }
}

/** Only declared accounting fields may cross the browser boundary, including inside lastTurn. */
export function projectUsage(usage: unknown): Usage | undefined {
  const base = projectBaseUsage(usage)
  if (!base || !isRecord(usage)) return undefined
  const costUsd = nonNegNumber(usage.costUsd)
  const rawBreakdown = Array.isArray(usage.breakdown)
    ? usage.breakdown.flatMap((item): UsageSlice[] => {
        if (!isRecord(item)) return []
        const model = boundStr(item.model, 256)?.trim()
        const sliceUsage = projectBaseUsage(item.usage)
        if (!model || !sliceUsage) return []
        const tier = item.tier === 'high' ? 'high' : undefined
        return [{ model, ...(tier && { tier }), usage: sliceUsage }]
      })
    : undefined
  const breakdown = rawBreakdown && rawBreakdown.length > 0 ? rawBreakdown : undefined
  return {
    ...base,
    ...(costUsd !== undefined && { costUsd }),
    ...(breakdown && { breakdown }),
  }
}

export function projectContext(raw: unknown): ContextFill | undefined {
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
      ? { turn: replyTurn, text: boundProse(raw.reply.text, MAX_TEXT_CHARS) ?? '' }
      : undefined
  const livePreview = isRecord(raw.live) ? boundProse(raw.live.preview, MAX_TEXT_CHARS) : undefined
  const liveThinking = isRecord(raw.live) ? boundProse(raw.live.thinking, MAX_TEXT_CHARS) : undefined
  const live =
    livePreview !== undefined || liveThinking !== undefined
      ? {
          ...(livePreview !== undefined && { preview: livePreview }),
          ...(liveThinking !== undefined && { thinking: liveThinking }),
        }
      : undefined
  const notices = Array.isArray(raw.notices)
    ? raw.notices
        .filter(
          (item): item is { kind: string; text: string } =>
            isRecord(item) && typeof item.kind === 'string' && typeof item.text === 'string',
        )
        .map(({ kind, text }) => ({
          kind: boundStr(kind, 128) ?? '',
          text: boundProse(text, MAX_FIELD_CHARS) ?? '',
        }))
    : undefined
  return {
    ...(reply && { reply }),
    ...(live && { live }),
    ...(notices && { notices }),
  }
}

function projectEvent(raw: unknown): SessionEvent | undefined {
  if (!isRecord(raw) || typeof raw.type !== 'string' || typeof raw.ts !== 'string') return undefined
  const ts = boundStr(raw.ts, 64)
  if (!ts) return undefined
  switch (raw.type) {
    case 'input': {
      const turn = safeTurnNumber(raw.turn)
      const text = boundProse(raw.text, MAX_TEXT_CHARS)
      return turn !== undefined && text !== undefined ? { type: 'input', ts, turn, text } : undefined
    }
    case 'text': {
      const text = boundProse(raw.text, MAX_TEXT_CHARS)
      if (text === undefined) return undefined
      return { type: 'text', ts, text, ...(raw.commentary === true && { commentary: true }) }
    }
    case 'notice': {
      const kind = boundStr(raw.kind, 128)
      const text = boundProse(raw.text, MAX_FIELD_CHARS)
      return kind !== undefined && text !== undefined ? { type: 'notice', ts, kind, text } : undefined
    }
    case 'handshake_failed': {
      const kind = boundStr(raw.kind, 128)
      const detail = boundProse(raw.detail, MAX_FIELD_CHARS)
      return {
        type: 'handshake_failed',
        ts,
        ...(kind !== undefined && { kind }),
        ...(detail !== undefined && { detail }),
      }
    }
    case 'tool': {
      const key = boundStr(raw.key, 256)
      const name = boundStr(raw.name, 256)
      const status = boundStr(raw.status, 64)
      if (key === undefined || name === undefined || status === undefined) return undefined
      const detail = boundProse(raw.detail, MAX_FIELD_CHARS)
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
      const outcome = boundStr(raw.outcome, 64)
      if (outcome === undefined) return undefined
      const kind = boundStr(raw.kind, 128)
      const detail = boundProse(raw.detail, MAX_FIELD_CHARS)
      const model = boundStr(raw.model, 256)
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

function projectSwarmPlan(raw: unknown): SwarmPlan | undefined {
  if (!isRecord(raw)) return undefined
  const goalTitle = boundProse(raw.goalTitle, 512)
  const goalLine = boundProse(raw.goalLine, 1024)
  const tasks: Record<string, string> = {}
  if (isRecord(raw.tasks)) {
    for (const [k, v] of Object.entries(raw.tasks)) {
      const key = boundStr(k, 128)
      const val = boundProse(v, 1024)
      if (key && val !== undefined) tasks[key] = val
    }
  }
  const threads: SwarmPlanThread[] = Array.isArray(raw.threads)
    ? raw.threads.flatMap((entry): SwarmPlanThread[] => {
        if (!isRecord(entry)) return []
        const id = boundStr(entry.id, 128)
        const title = boundProse(entry.title, 512)
        if (!id || !title) return []
        const goal = boundProse(entry.goal, 1024)
        const threadTasks = Array.isArray(entry.tasks)
          ? entry.tasks.map((t) => boundStr(t, 128)).filter((t): t is string => Boolean(t))
          : []
        return [{ id, title, ...(goal !== undefined && { goal }), tasks: threadTasks }]
      })
    : []
  if (!goalTitle && threads.length === 0 && Object.keys(tasks).length === 0) return undefined
  return { goalTitle: goalTitle ?? '', ...(goalLine !== undefined && { goalLine }), tasks, threads }
}

function projectSwarmMember(raw: unknown): SwarmMember | null {
  if (!isRecord(raw)) return null
  const name = boundStr(raw.name, 128)
  const role =
    typeof raw.role === 'string' && SWARM_ROLES.has(raw.role as SwarmMember['role'])
      ? (raw.role as SwarmMember['role'])
      : undefined
  if (!name || !role) return null
  const rawSelfKey = boundStr(raw.selfKey, 64)
  const selfKey = rawSelfKey && !CANONICAL_UUID.test(rawSelfKey) ? rawSelfKey : undefined
  const model = boundStr(raw.model, 256)
  const phase = boundStr(raw.phase, 64)
  const wakeMode = boundStr(raw.wakeMode, 64)
  const waitSince = nonNegInt(raw.waitSince)
  const lastReadSeq = nonNegInt(raw.lastReadSeq)
  const killed = bool(raw.killed)
  return {
    name,
    role,
    ...(selfKey !== undefined && { selfKey }),
    ...(model !== undefined && { model }),
    ...(phase !== undefined && { phase }),
    ...(wakeMode !== undefined && { wakeMode }),
    ...(waitSince !== undefined && { waitSince }),
    ...(lastReadSeq !== undefined && { lastReadSeq }),
    ...(killed !== undefined && { killed }),
  }
}

function projectSwarmPost(raw: unknown): SwarmPost | null {
  if (!isRecord(raw)) return null
  const seq = nonNegInt(raw.seq)
  const agent = boundStr(raw.agent, 128)
  if (seq === undefined || !agent || typeof raw.text !== 'string') return null
  const redacted = redactConversationLinks(raw.text)
  const text = redacted.length > MAX_SWARM_POST_CHARS ? redacted.slice(0, MAX_SWARM_POST_CHARS) : redacted
  const time = boundStr(raw.time, 64)
  return { seq, agent, text, ...(time !== undefined && { time }) }
}

export function projectSwarmSnapshot(raw: SwarmSnapshot | null): SwarmSnapshot | null {
  const source: unknown = raw
  if (!isRecord(source)) return null
  const title = boundProse(source.title, 512)
  const plan = projectSwarmPlan(source.plan)
  const members = Array.isArray(source.members)
    ? source.members.map(projectSwarmMember).filter((m): m is SwarmMember => m !== null)
    : []
  const posts = Array.isArray(source.posts)
    ? source.posts.map(projectSwarmPost).filter((p): p is SwarmPost => p !== null)
    : []
  return {
    ...(title !== undefined && { title }),
    ...(plan !== undefined && { plan }),
    members,
    posts,
  }
}

function projectQuotaWindow(raw: unknown): QuotaWindow | null {
  if (!isRecord(raw)) return null
  const label = str(raw.label)
  if (!label) return null
  const usedPercent = num(raw.usedPercent)
  const leftPercent = num(raw.leftPercent)
  const remaining = num(raw.remaining)
  const scope = str(raw.scope)
  const severity = str(raw.severity)
  const active = bool(raw.active)
  const resetsAt = str(raw.resetsAt)
  return {
    label,
    ...(usedPercent !== undefined && { usedPercent }),
    ...(leftPercent !== undefined && { leftPercent }),
    ...(remaining !== undefined && { remaining }),
    ...(scope !== undefined && { scope }),
    ...(severity !== undefined && { severity }),
    ...(active !== undefined && { active }),
    ...(resetsAt !== undefined && { resetsAt }),
  }
}

function projectQuotaCredits(raw: unknown): QuotaReport['credits'] | undefined {
  if (!isRecord(raw)) return undefined
  const balance = num(raw.balance)
  const unlimited = bool(raw.unlimited)
  const unit = str(raw.unit)
  const used = num(raw.used)
  const limit = num(raw.limit)
  const usedPercent = num(raw.usedPercent)
  const limitReached = bool(raw.limitReached)
  const resetsAt = str(raw.resetsAt)
  const out = {
    ...(balance !== undefined && { balance }),
    ...(unlimited !== undefined && { unlimited }),
    ...(unit !== undefined && { unit }),
    ...(used !== undefined && { used }),
    ...(limit !== undefined && { limit }),
    ...(usedPercent !== undefined && { usedPercent }),
    ...(limitReached !== undefined && { limitReached }),
    ...(resetsAt !== undefined && { resetsAt }),
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function projectQuotaSpendLimit(raw: unknown): QuotaSpendLimit | undefined {
  if (!isRecord(raw)) return undefined
  const unit = str(raw.unit)
  if (!unit) return undefined
  const used = num(raw.used)
  const limit = num(raw.limit)
  const unlimited = bool(raw.unlimited)
  const usedPercent = num(raw.usedPercent)
  const limitReached = bool(raw.limitReached)
  const resetsAt = str(raw.resetsAt)
  return {
    unit,
    ...(used !== undefined && { used }),
    ...(limit !== undefined && { limit }),
    ...(unlimited !== undefined && { unlimited }),
    ...(usedPercent !== undefined && { usedPercent }),
    ...(limitReached !== undefined && { limitReached }),
    ...(resetsAt !== undefined && { resetsAt }),
  }
}

export function projectQuotaReport(raw: QuotaReport): QuotaReport {
  const source: unknown = raw
  if (!isRecord(source)) return { ok: false, error: 'Malformed quota report.' }
  const windows = Array.isArray(source.windows)
    ? source.windows.map(projectQuotaWindow).filter((w): w is QuotaWindow => w !== null)
    : undefined
  const credits = projectQuotaCredits(source.credits)
  const spendLimit = projectQuotaSpendLimit(source.spendLimit)
  const missing = bool(source.missing)
  const plan = str(source.plan)
  const workspace = str(source.workspace)
  const note = str(source.note)
  const errorCode = source.errorCode === 'not_installed' ? 'not_installed' : undefined
  const rawError = str(source.error)
  const error = rawError ? sanitizeErrorMessage(rawError) : undefined
  const checkedAt = str(source.checkedAt)
  return {
    ok: source.ok === true,
    ...(missing !== undefined && { missing }),
    ...(plan !== undefined && { plan }),
    ...(workspace !== undefined && { workspace }),
    ...(windows !== undefined && { windows }),
    ...(credits !== undefined && { credits }),
    ...(spendLimit !== undefined && { spendLimit }),
    ...(note !== undefined && { note }),
    ...(errorCode !== undefined && { errorCode }),
    ...(error !== undefined && { error }),
    ...(checkedAt !== undefined && { checkedAt }),
  }
}

export function projectQuotaCache(cache: Record<string, QuotaReport>): Record<string, QuotaReport> {
  const projected: Record<string, QuotaReport> = {}
  for (const [key, report] of Object.entries(cache)) {
    projected[key] = projectQuotaReport(report)
  }
  return projected
}

export function projectDoctorCheck(raw: unknown): DoctorCheck | null {
  if (!isRecord(raw)) return null
  const check = str(raw.check)
  if (!check || typeof raw.ok !== 'boolean') return null
  const agent = str(raw.agent)
  const version = str(raw.version)
  const probe =
    typeof raw.probe === 'string' && DOCTOR_PROBES.has(raw.probe) ? (raw.probe as DoctorCheck['probe']) : undefined
  const writeBoundary =
    typeof raw.writeBoundary === 'string' && WRITE_BOUNDARIES.has(raw.writeBoundary)
      ? (raw.writeBoundary as DoctorCheck['writeBoundary'])
      : undefined
  const status = str(raw.status)
  const warning = str(raw.warning)
  const filePath = str(raw.path)
  const file = str(raw.file)
  const dir = str(raw.dir)
  const problem = str(raw.problem)
  const fix = str(raw.fix)
  return {
    check,
    ok: raw.ok,
    ...(agent !== undefined && { agent }),
    ...(version !== undefined && { version }),
    ...(probe !== undefined && { probe }),
    ...(writeBoundary !== undefined && { writeBoundary }),
    ...(status !== undefined && { status }),
    ...(warning !== undefined && { warning }),
    ...(filePath !== undefined && { path: filePath }),
    ...(file !== undefined && { file }),
    ...(dir !== undefined && { dir }),
    ...(problem !== undefined && { problem }),
    ...(fix !== undefined && { fix }),
  }
}
