// Pure timezone-aware rollup of 15-minute UTC usage buckets into daily, per-agent, and per-model analytics.
import { AGENTS, type Agent, type Session, type Usage } from './contract.ts'
import type { UsageBucket } from './local-logs.ts'
import { estimateCost } from './pricing.ts'

export const SLOT_MS = 900_000
const DAY_MS = 86_400_000
const MAX_EPOCH_MS = 8_640_000_000_000_000
const MAX_ALL_FILL_DAYS = 365

const AGENT_ORDER = new Map<Agent, number>(AGENTS.map((agent, index) => [agent, index]))
const KNOWN_AGENTS = new Set<string>(AGENTS)
const dateFormatters = new Map<string, Intl.DateTimeFormat>()

/** Distinguishes API requests logged natively by CLIs from coarse `sidelit` user turns. */
export type UsageMeasurement = 'requests' | 'turns'

export interface DailyAgentUsage {
  agent: Agent
  inputTokens: number
  freshInputTokens: number
  cachedInputTokens: number
  cacheWriteInputTokens: number
  cacheWrite1hInputTokens: number
  outputTokens: number
  totalTokens: number
  requests: number
  unpricedRequests: number
  usd: number
  uncachedUsd: number
  cacheSavingsUsd: number
}

export interface DailyUsageRow {
  /** Local calendar date (`YYYY-MM-DD`) in the effective IANA timezone. */
  date: string
  byAgent: Partial<Record<Agent, DailyAgentUsage>>
  inputTokens: number
  freshInputTokens: number
  cachedInputTokens: number
  cacheWriteInputTokens: number
  cacheWrite1hInputTokens: number
  outputTokens: number
  totalTokens: number
  requests: number
  unpricedRequests: number
  usd: number
  uncachedUsd: number
  cacheSavingsUsd: number
}

export interface ModelUsageSummary {
  agent: Agent
  model: string
  inputTokens: number
  freshInputTokens: number
  cachedInputTokens: number
  cacheWriteInputTokens: number
  cacheWrite1hInputTokens: number
  outputTokens: number
  totalTokens: number
  requests: number
  unpricedRequests: number
  /** Estimated or CLI-reported USD total, or `null` when every item for this model was unpriced. */
  usd: number | null
  uncachedUsd: number | null
  cacheSavingsUsd: number
}

export interface UsageTotals {
  inputTokens: number
  freshInputTokens: number
  cachedInputTokens: number
  cacheWriteInputTokens: number
  cacheWrite1hInputTokens: number
  outputTokens: number
  totalTokens: number
  requests: number
  activeDays: number
  unpricedRequests: number
  usd: number
  uncachedUsd: number
  cacheSavingsUsd: number
}

export interface UsageRollup {
  /** Effective IANA timezone applied (falls back to `'UTC'` when invalid). */
  timeZone: string
  /** Whether counts represent native API requests or `sidelit` user turns. */
  measurement: UsageMeasurement
  daily: DailyUsageRow[]
  byAgent: DailyAgentUsage[]
  byModel: ModelUsageSummary[]
  totals: UsageTotals
}

export interface RollupOptions {
  timeZone: string
  /** Contiguous calendar days ending at `nowMs` in `timeZone`. Omit or pass `0` to include all dates. */
  days?: number
  /** Reference epoch timestamp in ms (defaults to `Date.now()`). */
  nowMs?: number
  /** Unit label carried through into `UsageRollup.measurement` (defaults to `'requests'`). */
  measurement?: UsageMeasurement
}

function getDateFormatter(timeZone: string): { timeZone: string; format: Intl.DateTimeFormat } {
  const requested = timeZone.trim() || 'UTC'
  const cached = dateFormatters.get(requested)
  if (cached) return { timeZone: requested, format: cached }
  try {
    const format = new Intl.DateTimeFormat('en-US', {
      timeZone: requested,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    })
    if (dateFormatters.size > 64) dateFormatters.clear()
    dateFormatters.set(requested, format)
    return { timeZone: requested, format }
  } catch {
    const utc =
      dateFormatters.get('UTC') ??
      new Intl.DateTimeFormat('en-US', {
        timeZone: 'UTC',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      })
    dateFormatters.set('UTC', utc)
    return { timeZone: 'UTC', format: utc }
  }
}

function isValidEpochMs(epochMs: number): boolean {
  return Number.isFinite(epochMs) && Math.abs(epochMs) <= MAX_EPOCH_MS
}

function formatPartsDate(formatter: Intl.DateTimeFormat, epochMs: number): string {
  let year = ''
  let month = ''
  let day = ''
  for (const part of formatter.formatToParts(epochMs)) {
    if (part.type === 'year') year = part.value
    else if (part.type === 'month') month = part.value
    else if (part.type === 'day') day = part.value
  }
  return `${year}-${month}-${day}`
}

/** Validates an IANA timezone string, falling back to `'UTC'` when unrecognized. */
export function resolveTimeZone(timeZone: string): string {
  return getDateFormatter(timeZone).timeZone
}

/** Formats an epoch timestamp as `YYYY-MM-DD` in the given IANA timezone (falling back to `'UTC'`). */
export function formatDateInTimeZone(epochMs: number, timeZone: string): string {
  if (!isValidEpochMs(epochMs)) return ''
  return formatPartsDate(getDateFormatter(timeZone).format, epochMs)
}

function parseIsoUtcDay(isoDate: string): number {
  const [y, m, d] = isoDate.split('-').map(Number)
  return Date.UTC(y, m - 1, d)
}

function daysBetween(startIso: string, endIso: string): number {
  return Math.max(0, Math.round((parseIsoUtcDay(endIso) - parseIsoUtcDay(startIso)) / DAY_MS))
}

/** Builds a contiguous list of `days` `YYYY-MM-DD` strings ending at `endDate` using pure calendar arithmetic. */
function calendarRangeEndingAt(endDate: string, days: number): string[] {
  const [year, month, day] = endDate.split('-').map(Number)
  const out: string[] = []
  for (let offset = days - 1; offset >= 0; offset -= 1) {
    out.push(new Date(Date.UTC(year, month - 1, day - offset)).toISOString().slice(0, 10))
  }
  return out
}

interface MetricAccumulator {
  inputTokens: number
  freshInputTokens: number
  cachedInputTokens: number
  cacheWriteInputTokens: number
  cacheWrite1hInputTokens: number
  outputTokens: number
  totalTokens: number
  requests: number
  pricedRequests: number
  unpricedRequests: number
  usd: number
  uncachedUsd: number
  comparableListUsd: number
  comparableUncachedUsd: number
  hasUncachedBaseline: boolean
}

function createAccumulator(): MetricAccumulator {
  return {
    inputTokens: 0,
    freshInputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    cacheWrite1hInputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    requests: 0,
    pricedRequests: 0,
    unpricedRequests: 0,
    usd: 0,
    uncachedUsd: 0,
    comparableListUsd: 0,
    comparableUncachedUsd: 0,
    hasUncachedBaseline: false,
  }
}

interface PricedBucket {
  bucket: UsageBucket
  cached: number
  fresh: number
  writes: number
  writes1h: number
  totalTokens: number
  requests: number
  cost: ReturnType<typeof estimateCost>
}

function addPricedBucket(acc: MetricAccumulator, priced: PricedBucket): void {
  const { usage } = priced.bucket
  acc.inputTokens += usage.inputTokens
  acc.freshInputTokens += priced.fresh
  acc.cachedInputTokens += priced.cached
  acc.cacheWriteInputTokens += priced.writes
  acc.cacheWrite1hInputTokens += priced.writes1h
  acc.outputTokens += usage.outputTokens
  acc.totalTokens += priced.totalTokens
  acc.requests += priced.requests

  if (priced.cost) {
    acc.pricedRequests += priced.requests
    acc.usd += priced.cost.usd
    if (priced.cost.uncachedUsd !== null) {
      acc.hasUncachedBaseline = true
      acc.uncachedUsd += priced.cost.uncachedUsd
      // Native CLI costUsd can span subagents outside token counts, so only compare list-rate buckets for savings.
      if (usage.costUsd === undefined) {
        acc.comparableListUsd += priced.cost.usd
        acc.comparableUncachedUsd += priced.cost.uncachedUsd
      }
    }
  } else {
    acc.unpricedRequests += priced.requests
  }
}

function cacheSavingsOf(acc: MetricAccumulator): number {
  return Math.max(0, acc.comparableUncachedUsd - acc.comparableListUsd)
}

function toDailyAgentUsage(agent: Agent, acc: MetricAccumulator): DailyAgentUsage {
  return {
    agent,
    inputTokens: acc.inputTokens,
    freshInputTokens: acc.freshInputTokens,
    cachedInputTokens: acc.cachedInputTokens,
    cacheWriteInputTokens: acc.cacheWriteInputTokens,
    cacheWrite1hInputTokens: acc.cacheWrite1hInputTokens,
    outputTokens: acc.outputTokens,
    totalTokens: acc.totalTokens,
    requests: acc.requests,
    unpricedRequests: acc.unpricedRequests,
    usd: acc.usd,
    uncachedUsd: acc.uncachedUsd,
    cacheSavingsUsd: cacheSavingsOf(acc),
  }
}

function toModelSummary(agent: Agent, model: string, acc: MetricAccumulator): ModelUsageSummary {
  const allUnpriced = acc.pricedRequests === 0 && acc.unpricedRequests > 0
  return {
    agent,
    model,
    inputTokens: acc.inputTokens,
    freshInputTokens: acc.freshInputTokens,
    cachedInputTokens: acc.cachedInputTokens,
    cacheWriteInputTokens: acc.cacheWriteInputTokens,
    cacheWrite1hInputTokens: acc.cacheWrite1hInputTokens,
    outputTokens: acc.outputTokens,
    totalTokens: acc.totalTokens,
    requests: acc.requests,
    unpricedRequests: acc.unpricedRequests,
    usd: allUnpriced ? null : acc.usd,
    uncachedUsd: acc.hasUncachedBaseline ? acc.uncachedUsd : null,
    cacheSavingsUsd: cacheSavingsOf(acc),
  }
}

function priceBucket(bucket: UsageBucket): PricedBucket {
  const { usage, model, agent, tier } = bucket
  const cached = Math.min(usage.inputTokens, usage.cachedInputTokens ?? 0)
  const writes = Math.min(Math.max(0, usage.inputTokens - cached), usage.cacheWriteInputTokens ?? 0)
  const writes1h = Math.min(writes, usage.cacheWrite1hInputTokens ?? 0)
  const fresh = Math.max(0, usage.inputTokens - cached)
  const requests = Math.max(1, bucket.requests)
  return {
    bucket,
    cached,
    fresh,
    writes,
    writes1h,
    totalTokens: usage.inputTokens + usage.outputTokens,
    requests,
    cost: estimateCost(usage, model, agent, tier),
  }
}

/**
 * Re-buckets 15-minute UTC usage slots into local calendar days in `timeZone`
 * and computes daily, per-agent, per-model, and grand totals.
 */
export function rollupUsage(buckets: readonly UsageBucket[], options: RollupOptions): UsageRollup {
  const { timeZone, format } = getDateFormatter(options.timeZone)
  const measurement: UsageMeasurement = options.measurement ?? 'requests'
  const rawNow = options.nowMs ?? Date.now()
  const nowMs = isValidEpochMs(rawNow) ? rawNow : Date.now()
  const windowDays = options.days && options.days > 0 ? Math.floor(options.days) : null

  const dayMap = new Map<string, { total: MetricAccumulator; agents: Map<Agent, MetricAccumulator> }>()
  let allowedDates: Set<string> | null = null

  if (windowDays !== null) {
    const endDate = formatPartsDate(format, nowMs)
    const dates = calendarRangeEndingAt(endDate, windowDays)
    allowedDates = new Set(dates)
    for (const date of dates) {
      dayMap.set(date, { total: createAccumulator(), agents: new Map() })
    }
  }

  const agentTotals = new Map<Agent, MetricAccumulator>()
  const modelTotals = new Map<string, { agent: Agent; model: string; acc: MetricAccumulator }>()
  const grandTotal = createAccumulator()

  for (const bucket of buckets) {
    const epochMs = bucket.slot * SLOT_MS
    if (!Number.isFinite(bucket.slot) || bucket.slot < 0 || !isValidEpochMs(epochMs)) continue
    const date = formatPartsDate(format, epochMs)
    if (allowedDates && !allowedDates.has(date)) continue

    const priced = priceBucket(bucket)

    let dayEntry = dayMap.get(date)
    if (!dayEntry) {
      dayEntry = { total: createAccumulator(), agents: new Map() }
      dayMap.set(date, dayEntry)
    }
    addPricedBucket(dayEntry.total, priced)

    let dayAgent = dayEntry.agents.get(bucket.agent)
    if (!dayAgent) {
      dayAgent = createAccumulator()
      dayEntry.agents.set(bucket.agent, dayAgent)
    }
    addPricedBucket(dayAgent, priced)

    let agentAcc = agentTotals.get(bucket.agent)
    if (!agentAcc) {
      agentAcc = createAccumulator()
      agentTotals.set(bucket.agent, agentAcc)
    }
    addPricedBucket(agentAcc, priced)

    const modelKey = `${bucket.agent}\0${bucket.model}`
    let modelEntry = modelTotals.get(modelKey)
    if (!modelEntry) {
      modelEntry = { agent: bucket.agent, model: bucket.model, acc: createAccumulator() }
      modelTotals.set(modelKey, modelEntry)
    }
    addPricedBucket(modelEntry.acc, priced)

    addPricedBucket(grandTotal, priced)
  }

  // For the 'All' range, fill contiguous empty days between earliest and latest bucket (capped at 365 days).
  if (windowDays === null && dayMap.size > 1) {
    const dates = [...dayMap.keys()].sort()
    const minDate = dates[0]
    const maxDate = dates[dates.length - 1]
    const fillDays = Math.min(daysBetween(minDate, maxDate) + 1, MAX_ALL_FILL_DAYS)
    for (const date of calendarRangeEndingAt(maxDate, fillDays)) {
      if (!dayMap.has(date)) {
        dayMap.set(date, { total: createAccumulator(), agents: new Map() })
      }
    }
  }

  const daily: DailyUsageRow[] = [...dayMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, entry]) => {
      const byAgent: Partial<Record<Agent, DailyAgentUsage>> = {}
      for (const [agent, acc] of entry.agents) {
        byAgent[agent] = toDailyAgentUsage(agent, acc)
      }
      return {
        date,
        byAgent,
        inputTokens: entry.total.inputTokens,
        freshInputTokens: entry.total.freshInputTokens,
        cachedInputTokens: entry.total.cachedInputTokens,
        cacheWriteInputTokens: entry.total.cacheWriteInputTokens,
        cacheWrite1hInputTokens: entry.total.cacheWrite1hInputTokens,
        outputTokens: entry.total.outputTokens,
        totalTokens: entry.total.totalTokens,
        requests: entry.total.requests,
        unpricedRequests: entry.total.unpricedRequests,
        usd: entry.total.usd,
        uncachedUsd: entry.total.uncachedUsd,
        cacheSavingsUsd: cacheSavingsOf(entry.total),
      }
    })

  const byAgent: DailyAgentUsage[] = [...agentTotals.entries()]
    .map(([agent, acc]) => toDailyAgentUsage(agent, acc))
    .sort(
      (a, b) =>
        b.usd - a.usd ||
        b.totalTokens - a.totalTokens ||
        (AGENT_ORDER.get(a.agent) ?? 99) - (AGENT_ORDER.get(b.agent) ?? 99),
    )

  const byModel: ModelUsageSummary[] = [...modelTotals.values()]
    .map(({ agent, model, acc }) => toModelSummary(agent, model, acc))
    .sort((a, b) => {
      if (a.usd === null && b.usd !== null) return 1
      if (a.usd !== null && b.usd === null) return -1
      const usdDiff = (b.usd ?? 0) - (a.usd ?? 0)
      if (usdDiff !== 0) return usdDiff
      return b.totalTokens - a.totalTokens || a.model.localeCompare(b.model)
    })

  const activeDays = daily.reduce((count, row) => count + (row.requests > 0 ? 1 : 0), 0)

  return {
    timeZone,
    measurement,
    daily,
    byAgent,
    byModel,
    totals: {
      inputTokens: grandTotal.inputTokens,
      freshInputTokens: grandTotal.freshInputTokens,
      cachedInputTokens: grandTotal.cachedInputTokens,
      cacheWriteInputTokens: grandTotal.cacheWriteInputTokens,
      cacheWrite1hInputTokens: grandTotal.cacheWrite1hInputTokens,
      outputTokens: grandTotal.outputTokens,
      totalTokens: grandTotal.totalTokens,
      requests: grandTotal.requests,
      activeDays,
      unpricedRequests: grandTotal.unpricedRequests,
      usd: grandTotal.usd,
      uncachedUsd: grandTotal.uncachedUsd,
      cacheSavingsUsd: cacheSavingsOf(grandTotal),
    },
  }
}

function mergeUsageInto(target: Usage, incoming: Usage): void {
  target.inputTokens += incoming.inputTokens
  target.outputTokens += incoming.outputTokens
  if (incoming.cachedInputTokens !== undefined) {
    target.cachedInputTokens = (target.cachedInputTokens ?? 0) + incoming.cachedInputTokens
  }
  if (incoming.cacheWriteInputTokens !== undefined) {
    target.cacheWriteInputTokens = (target.cacheWriteInputTokens ?? 0) + incoming.cacheWriteInputTokens
  }
  if (incoming.cacheWrite1hInputTokens !== undefined) {
    target.cacheWrite1hInputTokens = (target.cacheWrite1hInputTokens ?? 0) + incoming.cacheWrite1hInputTokens
  }
  if (incoming.costUsd !== undefined) {
    target.costUsd = (target.costUsd ?? 0) + incoming.costUsd
  }
}

function cloneUsage(usage: Usage): Usage {
  const copy: Usage = {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
  }
  if (usage.cachedInputTokens !== undefined) copy.cachedInputTokens = usage.cachedInputTokens
  if (usage.cacheWriteInputTokens !== undefined) copy.cacheWriteInputTokens = usage.cacheWriteInputTokens
  if (usage.cacheWrite1hInputTokens !== undefined) copy.cacheWrite1hInputTokens = usage.cacheWrite1hInputTokens
  if (usage.costUsd !== undefined) copy.costUsd = usage.costUsd
  return copy
}

/**
 * Converts `sidelit --json` sessions into 15-minute UTC `UsageBucket[]` so the Usage page
 * works cleanly when opt-in local-log scanning is turned off (use `measurement: 'turns'`).
 */
export function bucketsFromSessions(sessions: readonly Session[]): UsageBucket[] {
  const grouped = new Map<string, UsageBucket>()

  for (const session of sessions) {
    if (!KNOWN_AGENTS.has(session.agent)) continue
    const agent = session.agent as Agent

    for (const turn of session.turns) {
      if (!turn.usage) continue
      const parsedEnded = turn.endedAt ? Date.parse(turn.endedAt) : Number.NaN
      const parsedStarted = Date.parse(turn.startedAt)
      const epochMs = Number.isFinite(parsedEnded) ? parsedEnded : parsedStarted
      if (!isValidEpochMs(epochMs) || epochMs < 0) continue

      const slot = Math.floor(epochMs / SLOT_MS)
      const model = turn.model ?? session.model ?? 'unknown'
      const hasNativeCost = turn.usage.costUsd !== undefined ? '1' : '0'
      // Keep native-cost turns separate from list-estimated turns so costUsd is never diluted or dropped.
      const key = `${slot}\0${agent}\0${model}\0${session.env ?? ''}\0${hasNativeCost}`
      const existing = grouped.get(key)
      if (existing) {
        mergeUsageInto(existing.usage, turn.usage)
        existing.requests += 1
      } else {
        grouped.set(key, {
          slot,
          agent,
          model,
          ...(session.env ? { env: session.env } : {}),
          usage: cloneUsage(turn.usage),
          requests: 1,
        })
      }
    }
  }

  return [...grouped.values()].sort((a, b) => a.slot - b.slot || a.agent.localeCompare(b.agent))
}
