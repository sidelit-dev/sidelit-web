// The data that crosses a boundary: what sidelit and local-logs report, and what the server sends the browser.
import type { LocalLogsSnapshot } from './local-logs.ts'

/** Every CLI sidelit can drive, in display order. */
export const AGENTS = ['codex', 'agy', 'claude'] as const

export type Agent = (typeof AGENTS)[number]

export type SessionOrigin = 'sidelit' | 'native' | `ext:${string}`

export interface ParentLink {
  selfKey: string
  via: 'sidelit' | 'subagent' | 'shell' | 'reported'
  turn?: number
}

/** Present only when a single request exceeds a tiered model prompt threshold (e.g., Haiku >100K). */
export type PriceTier = 'high'

export interface UsageSlice {
  model: string
  tier?: PriceTier
  usage: Omit<Usage, 'costUsd' | 'breakdown'>
}

export interface Usage {
  inputTokens: number
  outputTokens: number
  cachedInputTokens?: number
  /** Total cache-creation input tokens (included in inputTokens). */
  cacheWriteInputTokens?: number
  /** Subset of cacheWriteInputTokens billed at the 1h (2x) tier; remainder is 5m (1.25x). */
  cacheWrite1hInputTokens?: number
  /** CLI's own whole-tree USD cost delta for this turn (including subagents), when reliably known. */
  costUsd?: number
  /** Per-(model, tier) token breakdown when a turn or native session spans multiple models or prompt tiers. */
  breakdown?: UsageSlice[]
}

export interface ContextFill {
  used: number
  size: number
}

/**
 * One turn as the timeline shows it; full prompts and replies are only read when someone opens the session.
 * A turn without an `outcome` has not ended.
 * `brief` is an excerpt; `briefId` tells whether two full prompts are the same.
 */
export interface TurnSummary {
  n: number
  startedAt: string
  endedAt?: string
  outcome?: string
  kind?: string
  tools: number
  failedTools?: number
  usage?: Usage
  context?: ContextFill
  model?: string
  brief?: string
  briefId?: string
}

/** What sidelit or a session source lists about a session. */
export interface ListedSession {
  id: string
  agent: string
  cwd: string
  /** Optional environment tag for non-local sessions (e.g. `wsl:Ubuntu-24.04`). */
  env?: string
  /** Origin of this session; defaults to `'sidelit'` when omitted by CLI. */
  origin?: SessionOrigin
  /** 16-char deterministic ownerKey digest of this session's own vendor conversation ID. */
  selfKey?: string
  branch?: string
  parent?: ParentLink
  forkedFrom?: string
  /** True when an Antigravity session has a companion `.system_generated/swarm/` directory. */
  hasSwarm?: boolean
  /** True when the session's final turn is still open (live or interrupted before final reply). */
  openTurn?: boolean
  status: 'starting' | 'running' | 'idle'
  createdAt: string
  updatedAt: string
  title?: string
  ownerKey?: string
  coordinator?: string
  model?: string
  effort?: string
  permission?: string
  stalled?: boolean
  lastTurn?: Omit<TurnSummary, 'brief' | 'briefId' | 'failedTools'>
}

/** Always has at least one turn. */
export type Session = Omit<ListedSession, 'lastTurn'> & {
  turns: TurnSummary[]
}

export interface HistoryProgress {
  ready: boolean
  done: number
  total: number
}

export interface SessionsPending {
  history?: HistoryProgress
  envs: string[]
}

export interface SessionListPayload {
  sessions: Session[]
  pending: SessionsPending | null
  error?: string
}

export interface SwarmPlanThread {
  id: string
  title: string
  goal?: string
  tasks: string[]
}

export interface SwarmPlan {
  goalTitle: string
  goalLine?: string
  tasks: Record<string, string>
  threads: SwarmPlanThread[]
}

export interface SwarmMember {
  name: string
  role: 'coordinator' | 'worker'
  /** 16-char hashed selfKey of conversation_id (never raw UUID). */
  selfKey?: string
  model?: string
  phase?: string
  wakeMode?: string
  waitSince?: number
  lastReadSeq?: number
  killed?: boolean
}

export interface SwarmPost {
  seq: number
  agent: string
  text: string
  time?: string
}

export interface SwarmSnapshot {
  title?: string
  plan?: SwarmPlan
  members: SwarmMember[]
  posts: SwarmPost[]
}

/** A session read in full; `live` exists only while it runs. */
export interface SessionDetail {
  reply?: { turn: number; text: string }
  live?: { preview?: string; thinking?: string }
  notices?: Array<{ kind: string; text: string }>
}

/** One page of a session's event log. Unknown event types must be ignored. */
export type SessionEvent =
  | { type: 'input'; ts: string; turn: number; text: string }
  | { type: 'text'; ts: string; text: string; commentary?: true }
  | { type: 'notice'; ts: string; kind: string; text: string }
  | { type: 'handshake_failed'; ts: string; kind?: string; detail?: string }
  | { type: 'tool'; ts: string; key: string; name: string; status: string; detail?: string; ms?: number }
  | {
      type: 'turn_end'
      ts: string
      outcome: string
      kind?: string
      detail?: string
      usage?: Usage
      context?: ContextFill
      model?: string
    }

export interface EventPage {
  events: SessionEvent[]
  nextSeq: number
  more?: boolean
}

export interface QuotaWindow {
  label: string
  usedPercent?: number
  leftPercent?: number
  remaining?: number
  scope?: string
  severity?: string
  active?: boolean
  resetsAt?: string
}

export interface QuotaSpendLimit {
  used?: number
  limit?: number
  unlimited?: boolean
  unit: string
  usedPercent?: number
  limitReached?: boolean
  resetsAt?: string
}

/** `missing` means the CLI is not installed. `checkedAt` is unset when the check itself never ran. */
export interface QuotaReport {
  ok: boolean
  missing?: boolean
  plan?: string
  workspace?: string
  windows?: QuotaWindow[]
  credits?: {
    balance?: number
    unlimited?: boolean
    unit?: string
    used?: number
    limit?: number
    usedPercent?: number
    limitReached?: boolean
    resetsAt?: string
  }
  spendLimit?: QuotaSpendLimit
  note?: string
  errorCode?: 'not_installed'
  error?: string
  checkedAt?: string
}

export interface DoctorCheck {
  check: string
  ok: boolean
  agent?: string
  version?: string
  probe?: 'auth' | 'handshake'
  writeBoundary?: 'workspace-sandbox' | 'auto-mode' | 'unrestricted'
  status?: string
  warning?: string
  path?: string
  file?: string
  dir?: string
  problem?: string
  fix?: string
}

export interface DoctorReport {
  checks: DoctorCheck[]
  checkedAt?: string
  error?: string
}

export interface CleanReport {
  days: number
  dryRun: boolean
  removed: string[]
  skipped: Array<{ id: string }>
}

export interface CoreConfig {
  configPath: string
  exists: boolean
  raw: string
  hash: string
  configError?: string
}

export interface ModelOption {
  id: string
  name?: string
  efforts?: string[]
  default?: boolean
  defaultEffort?: string
}

export interface AgentModelsReport {
  ok: boolean
  models?: ModelOption[]
  error?: string
  syncedAt?: string
}

export interface WslTarget {
  distro: string
  agents: Agent[]
}

export type SkillTargetId = 'claude' | 'agents'

export interface SkillTargetStatus {
  id: SkillTargetId
  folder: string
  path: string
  state: 'absent' | 'installed' | 'outdated' | 'newer' | 'linked' | 'blocked'
  installedVersion?: string
  stamp: string
  reason?: string
}

export interface SkillStatusPayload {
  bundledVersion: string
  targets: SkillTargetStatus[]
}

export interface WebSettings {
  theme: 'system' | 'light' | 'dark'
  lang: string
  wslDistros: WslTarget[]
  localLogs: boolean
}

export interface Capabilities {
  localLogs: 'on' | 'off' | 'locked'
  externalSources: string[]
}

export interface UsageApiPayload {
  enabled: boolean
  scanning: boolean
  snapshot: LocalLogsSnapshot | null
  error?: string
}

export interface SavedSettings {
  capabilities: Capabilities
  settings: WebSettings
  settingsPath: string
  engineVersion: string
}

export interface Bootstrap extends SavedSettings {
  platform: string
  settingsError: string | null
  quotaCache: Record<string, QuotaReport>
  modelsCache: Record<string, AgentModelsReport>
}
