// Shared wire contract for the isolated local-logs catalog scanner, lazy transcript reader, and swarm board reader.
import type {
  Agent,
  ParentLink,
  PriceTier,
  SessionDetail,
  SessionEvent,
  SwarmSnapshot,
  Usage,
  WslTarget,
} from './contract.ts'

export type { PriceTier } from './contract.ts'

export const LOCAL_LOGS_PROTOCOL_VERSION = 4 as const
/** Single-request prompt token threshold above which Haiku switches to high-tier pricing. */
export const HAIKU_HIGH_TIER_TOKENS = 100_000
export type LocalLogsErrorCode = 'not_found' | 'forbidden' | 'bad_request'

export interface UsageBucket {
  slot: number // Math.floor(epochMs / 900_000)
  agent: Agent
  model: string
  tier?: PriceTier
  env?: string
  usage: Usage
  /** API requests / planner responses recorded in logs (distinct from sidelit user turns). */
  requests: number
}

export interface AgentCoverage {
  filesSeen: number
  filesRead: number
  filesSkipped: number
  filesRemaining?: number
  rowsWithoutTokens?: number
  earliestTs?: string
}

export interface ShellLinkHint {
  parentSelfKey: string
  targetAgent: Agent
  targetSelfKey: string
  toolStartMs: number
  toolEndMs: number
}

/** Lightweight native conversation metadata returned from SQLite catalog (zero raw vendor UUIDs or file paths). */
export interface ListedNativeSession {
  /** Safe public ID (`nat-<16-hex>`), valid as a URL/SESSION_ID parameter and resolved inside the child worker. */
  id: string
  /** 16-char deterministic ownerKey digest of this conversation's vendor ID. */
  selfKey: string
  agent: Agent
  env?: string
  cwd: string
  branch?: string
  /** Vendor-stored title only (never raw user prompts). */
  title?: string
  model?: string
  effort?: string
  status: 'running' | 'idle'
  createdAt: string
  updatedAt: string
  usage?: Usage
  parent?: ParentLink
  forkedFrom?: string
  hasSwarm?: boolean
  openTurn?: boolean
  headlessRoot?: boolean
}

export interface LocalLogsSnapshot {
  version: typeof LOCAL_LOGS_PROTOCOL_VERSION
  scannedAt: string
  /** True when soft scan time budget expired before older files finished; checkpoint saved for next pass. */
  partial: boolean
  buckets: UsageBucket[]
  /** Capped newest native conversations plus their parent/child closures. */
  sessions: ListedNativeSession[]
  coverage: Partial<Record<Agent, AgentCoverage>>
  archivedSelfKeys?: string[]
  shellLinks?: ShellLinkHint[]
  warnings?: string[]
}

export interface NativeTranscript {
  events: SessionEvent[]
  detail: SessionDetail
}

export type LocalLogsRequest =
  | {
      version: typeof LOCAL_LOGS_PROTOCOL_VERSION
      op: 'scan'
      /** Exact per-distro AND per-agent consent from settings.wslDistros. */
      wslTargets?: WslTarget[]
      /** Optional soft scan budget in ms before checkpointing and returning partial:true; omitted runs in one pass. */
      budgetMs?: number
    }
  | {
      version: typeof LOCAL_LOGS_PROTOCOL_VERSION
      op: 'transcript'
      /** Public `nat-<16-hex>` ID resolved inside the child against catalog-v1.sqlite. */
      publicId: string
      /** Exact per-distro AND per-agent consent used to verify root containment before reading. */
      wslTargets?: WslTarget[]
    }
  | {
      version: typeof LOCAL_LOGS_PROTOCOL_VERSION
      op: 'swarm'
      /** Public `nat-<16-hex>` ID resolved inside the child against catalog-v1.sqlite. */
      publicId: string
      /** Exact per-distro AND per-agent consent used to verify root containment before reading. */
      wslTargets?: WslTarget[]
    }

export type LocalLogsStreamFrame =
  | {
      version: typeof LOCAL_LOGS_PROTOCOL_VERSION
      kind: 'progress'
      done: number
      total: number
    }
  | {
      version: typeof LOCAL_LOGS_PROTOCOL_VERSION
      kind: 'snapshot'
      includesBuckets?: boolean
      done: number
      total: number
      data: LocalLogsSnapshot
    }

export type LocalLogsResponse =
  | { version: typeof LOCAL_LOGS_PROTOCOL_VERSION; ok: true; op: 'scan'; data: LocalLogsSnapshot }
  | { version: typeof LOCAL_LOGS_PROTOCOL_VERSION; ok: true; op: 'transcript'; data: NativeTranscript }
  | { version: typeof LOCAL_LOGS_PROTOCOL_VERSION; ok: true; op: 'swarm'; data: SwarmSnapshot | null }
  | { version: typeof LOCAL_LOGS_PROTOCOL_VERSION; ok: false; error: string; code?: LocalLogsErrorCode }
