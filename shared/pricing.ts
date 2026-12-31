// Per-turn CLI costs and API list-price estimates from reported usage.
import type { PriceTier, Usage } from './contract.ts'

// Standard USD rates per million tokens. Turn totals can span multiple requests, so
// they cannot establish whether an individual request crossed a long-context threshold.
const RATES = new Map<string, [input: number, cached: number, output: number]>([
  ['gpt-6.3-astra', [8, 0.4, 40]],
  ['gpt-6.2-astra', [8, 0.4, 40]],
  ['gpt-6.2-sol', [2, 0.1, 10]],
  ['gpt-6.1-sol', [2, 0.1, 10]],
  ['gpt-6.1-terra', [1, 0.05, 5]],
  ['gpt-6-luna', [0.1, 0.01, 0.5]],
  ['gpt-5.4', [2.5, 0.25, 15]],
  ['gpt-5.3-codex', [1.75, 0.175, 14]],
  ['gpt-5.2-codex', [1.75, 0.175, 14]],
  ['gemini-4-carbon', [4, 0.2, 20]],
  ['gemini-4-neon', [3, 0.15, 15]],
  ['gemini-helium', [1.5, 0.075, 7.5]],
  ['gemini-4-hydrogen', [1.5, 0.075, 7.5]],
  ['gemini-3.1-pro-preview', [2, 0.2, 12]],
  ['gemini-3.1-pro', [2, 0.2, 12]],
  ['gemini-2.5-pro', [1.25, 0.125, 10]],
  ['gemini-2.5-flash', [0.3, 0.03, 2.5]],
  ['claude-opus-5-6', [4, 0.2, 20]],
  ['claude-opus-5-5', [4, 0.2, 20]],
  ['claude-sonnet-5-6', [2, 0.1, 10]],
  ['claude-sonnet-5-5', [2, 0.1, 10]],
  ['claude-fable-5-2', [8, 0.2, 40]],
  ['claude-haiku-5-5', [0.1, 0.01, 0.5]],
  ['claude-opus-4-6', [5, 0.5, 25]],
  ['claude-opus-4-5', [5, 0.5, 25]],
  ['claude-sonnet-4-6', [3, 0.3, 15]],
  ['claude-sonnet-4-5', [3, 0.3, 15]],
  ['claude-haiku-4-5', [1, 0.1, 5]],
])

// Single-request prompt-tier overrides (e.g. Haiku > HAIKU_HIGH_TIER_TOKENS input tokens billed at 5x).
const HIGH_TIER_RATES = new Map<string, [input: number, cached: number, output: number]>([
  ['claude-haiku-5-5', [0.5, 0.05, 2.5]],
])

const KNOWN_CLOUD_PREFIX = /^(?:(?:(?:us|eu|global)\.)?anthropic\.|vertex\/)/
const EFFORT_SUFFIX = /-(?:low|medium|high|xhigh)$/
const CLAUDE_DATE_SUFFIX = /-20\d{6}$/
const BEDROCK_VERSION_SUFFIX = /-v\d+:\d+$/

/**
 * Normalizes known cloud prefixes, `[1m]` context tags, effort suffixes on known families,
 * and dated Claude snapshot suffixes without silently mapping unknown models to a fallback.
 */
export function normalizeModelId(raw: string): string {
  let id = raw.trim().toLowerCase()
  if (!id) return ''
  id = id.replace(KNOWN_CLOUD_PREFIX, '')
  id = id.replace(/\[1m\]$/, '')
  if (id.startsWith('claude-')) id = id.replace(BEDROCK_VERSION_SUFFIX, '')
  if (id.startsWith('gemini-') || id.startsWith('claude-')) {
    id = id.replace(EFFORT_SUFFIX, '')
    id = id.replace(/\[1m\]$/, '')
  }
  if (id.startsWith('gemini-')) {
    id = id.replace(/-tiered$/, '')
  }
  if (id.startsWith('claude-')) {
    id = id.replace(CLAUDE_DATE_SUFFIX, '')
  }
  return id
}

/** Cache hits as a percentage of input, or null when none were reported. */
export function cacheHitPercent(usage?: Usage | null): number | null {
  if (!usage?.inputTokens || !usage.cachedInputTokens) return null
  return Math.min(100, Math.round((usage.cachedInputTokens / usage.inputTokens) * 100))
}

/** Returns null when no turn reported its usage. */
export function sumUsage(list: Array<Usage | undefined>): Usage | null {
  const reported = list.filter((usage): usage is Usage => usage !== undefined)
  if (reported.length === 0) return null
  const totals: Usage = {
    inputTokens: reported.reduce((sum, usage) => sum + usage.inputTokens, 0),
    cachedInputTokens: reported.reduce((sum, usage) => sum + (usage.cachedInputTokens ?? 0), 0),
    outputTokens: reported.reduce((sum, usage) => sum + usage.outputTokens, 0),
  }
  for (const key of ['cacheWriteInputTokens', 'cacheWrite1hInputTokens'] as const) {
    if (reported.some((usage) => usage[key] !== undefined))
      totals[key] = reported.reduce((sum, usage) => sum + (usage[key] ?? 0), 0)
  }
  if (reported.every((usage) => usage.costUsd !== undefined))
    totals.costUsd = reported.reduce((sum, usage) => sum + (usage.costUsd ?? 0), 0)
  return totals
}

/** A CLI cost stands on its own. Only a listed model has an all-fresh input comparison. */
export function estimateCost(
  usage: Usage | null | undefined,
  model: string | undefined,
  tier?: PriceTier,
): { usd: number; uncachedUsd: number | null; label: string; partial?: boolean } | null {
  if (!usage) return null
  if (usage.costUsd === undefined && !tier && usage.breakdown && usage.breakdown.length > 0) {
    let usd = 0
    let uncachedUsd = 0
    let lastPricedLabel = ''
    let pricedCount = 0
    let unpricedCount = 0
    for (const slice of usage.breakdown) {
      const sliceCost = estimateCost(slice.usage, slice.model, slice.tier)
      if (!sliceCost || sliceCost.partial) unpricedCount += 1
      if (!sliceCost) continue
      pricedCount += 1
      usd += sliceCost.usd
      uncachedUsd += sliceCost.uncachedUsd ?? 0
      lastPricedLabel = sliceCost.label
    }
    if (pricedCount === 0) return null
    return {
      usd,
      uncachedUsd,
      label: lastPricedLabel,
      ...(unpricedCount > 0 && { partial: true }),
    }
  }
  const label = model ? normalizeModelId(model) : ''
  const rates = (tier === 'high' ? HIGH_TIER_RATES.get(label) : undefined) ?? RATES.get(label)
  if (!rates) return usage.costUsd === undefined ? null : { usd: usage.costUsd, uncachedUsd: null, label: 'CLI' }

  const [inputRate, cachedRate, outputRate] = rates
  const output = usage.outputTokens * outputRate
  const cached = Math.min(usage.inputTokens, usage.cachedInputTokens ?? 0)
  const writes = Math.min(usage.inputTokens - cached, usage.cacheWriteInputTokens ?? 0)
  const hour = Math.min(writes, usage.cacheWrite1hInputTokens ?? 0)
  const fresh = usage.inputTokens - cached - writes
  const input = (fresh + (writes - hour) * 1.25 + hour * 2) * inputRate + cached * cachedRate
  return {
    usd: usage.costUsd ?? (input + output) / 1_000_000,
    uncachedUsd: (usage.inputTokens * inputRate + output) / 1_000_000,
    label,
  }
}

/** What a group of runs used. `freshTokens` is the input that missed the cache. */
export interface StatementLine {
  runs: number
  /** Runs that reported their usage; the other amounts cover only these. */
  reported: number
  /** Runs with usage but neither a reported cost nor a known rate. */
  unpriced: number
  native: number
  freshTokens: number
  cachedTokens: number
  outputTokens: number
  usd: number
  uncachedUsd: number
}

interface MeteredRun {
  model?: string
  usage?: Usage
  cost?: ReturnType<typeof estimateCost>
  session: { agent: string; model?: string }
}

function statementLine(runs: MeteredRun[]): StatementLine {
  const line = {
    runs: runs.length,
    reported: 0,
    unpriced: 0,
    native: 0,
    freshTokens: 0,
    cachedTokens: 0,
    outputTokens: 0,
  }
  let usd = 0
  let uncachedUsd = 0
  for (const run of runs) {
    const { usage, model, session } = run
    if (!usage) continue
    const cached = Math.min(usage.inputTokens, usage.cachedInputTokens ?? 0)
    const cost = run.cost !== undefined ? run.cost : estimateCost(usage, model ?? session.model)
    if (!cost || cost.partial) line.unpriced += 1
    if (usage.costUsd !== undefined) line.native += 1
    line.reported += 1
    line.freshTokens += usage.inputTokens - cached
    line.cachedTokens += cached
    line.outputTokens += usage.outputTokens
    usd += cost?.usd ?? 0
    uncachedUsd += cost?.uncachedUsd ?? 0
  }
  return { ...line, usd, uncachedUsd }
}

/** Usage and cost per agent, the most expensive first, and in total. */
export function costStatement(runs: MeteredRun[]): {
  agents: Array<StatementLine & { agent: string }>
  total: StatementLine
} {
  const agents = [...Map.groupBy(runs, (run) => run.session.agent)]
    .map(([agent, own]) => ({ agent, ...statementLine(own) }))
    .sort((a, b) => b.usd - a.usd)
  return { agents, total: statementLine(runs) }
}
