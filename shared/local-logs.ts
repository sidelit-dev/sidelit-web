// Shared wire contract for the opt-in local-log usage and host-title scanner child process.
import type { Agent, Usage, WslTarget } from './contract.ts'

export const LOCAL_LOGS_PROTOCOL_VERSION = 1 as const
/** Present only when a single request exceeds a tiered model prompt threshold (e.g., Haiku >100K). */
export type PriceTier = 'high'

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

export interface LocalLogsSnapshot {
  version: typeof LOCAL_LOGS_PROTOCOL_VERSION
  scannedAt: string
  /** True when soft scan time budget expired before older files finished; checkpoint saved for next pass. */
  partial: boolean
  buckets: UsageBucket[]
  /** Strictly filtered to requested `ownerKeys` (never dumps unrelated machine titles). */
  titles: Record<string, string>
  coverage: Partial<Record<Agent, AgentCoverage>>
  warnings?: string[]
}

export interface LocalLogsRequest {
  version: typeof LOCAL_LOGS_PROTOCOL_VERSION
  includeUsage: boolean
  includeTitles: boolean
  /** Allowlist of 16-char ownerKeys to match titles against. Empty/omitted returns {}. */
  ownerKeys?: string[]
  /** Exact per-distro AND per-agent consent from settings.wslDistros. */
  wslTargets?: WslTarget[]
  /** Soft scan budget in ms before checkpointing and returning partial:true (default 15_000). */
  budgetMs?: number
}

export type LocalLogsResponse =
  | { version: typeof LOCAL_LOGS_PROTOCOL_VERSION; ok: true; data: LocalLogsSnapshot }
  | { version: typeof LOCAL_LOGS_PROTOCOL_VERSION; ok: false; error: string }
