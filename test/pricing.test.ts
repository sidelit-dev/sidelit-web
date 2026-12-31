// Unit tests for cache-aware API-equivalent USD cost estimation and token aggregation.
import assert from 'node:assert/strict'
import test from 'node:test'
import type { Usage } from '../shared/contract.ts'
import { cacheHitPercent, costStatement, estimateCost, normalizeModelId, sumUsage } from '../shared/pricing.ts'

test('standard USD prices per million fresh, cached and output tokens match each listed model', () => {
  const rates: Array<[string, number, number, number]> = [
    ['gpt-6.3-astra', 8, 0.4, 40],
    ['gpt-6.2-astra', 8, 0.4, 40],
    ['gpt-6.2-sol', 2, 0.1, 10],
    ['gpt-6.1-sol', 2, 0.1, 10],
    ['gpt-6.1-terra', 1, 0.05, 5],
    ['gpt-6-luna', 0.1, 0.01, 0.5],
    ['gpt-5.4', 2.5, 0.25, 15],
    ['gpt-5.3-codex', 1.75, 0.175, 14],
    ['gpt-5.2-codex', 1.75, 0.175, 14],
    ['gemini-4-carbon', 4, 0.2, 20],
    ['gemini-4-neon', 3, 0.15, 15],
    ['gemini-helium', 1.5, 0.075, 7.5],
    ['gemini-4-hydrogen', 1.5, 0.075, 7.5],
    ['gemini-3.1-pro-preview', 2, 0.2, 12],
    ['gemini-3.1-pro', 2, 0.2, 12],
    ['gemini-2.5-pro', 1.25, 0.125, 10],
    ['gemini-2.5-flash', 0.3, 0.03, 2.5],
    ['claude-opus-5-6', 4, 0.2, 20],
    ['claude-opus-5-5', 4, 0.2, 20],
    ['claude-sonnet-5-6', 2, 0.1, 10],
    ['claude-sonnet-5-5', 2, 0.1, 10],
    ['claude-fable-5-2', 8, 0.2, 40],
    ['claude-haiku-5-5', 0.1, 0.01, 0.5],
    ['claude-opus-4-6', 5, 0.5, 25],
    ['claude-opus-4-5', 5, 0.5, 25],
    ['claude-sonnet-4-6', 3, 0.3, 15],
    ['claude-sonnet-4-5', 3, 0.3, 15],
    ['claude-haiku-4-5', 1, 0.1, 5],
  ]
  for (const [model, input, cached, output] of rates) {
    const usage = { inputTokens: 1_000_000, outputTokens: 0 }
    assert.equal(estimateCost(usage, model)?.usd, input, model)
    assert.equal(estimateCost({ ...usage, cachedInputTokens: 1_000_000 }, model)?.usd, cached, model)
    assert.equal(estimateCost({ inputTokens: 0, outputTokens: 1_000_000 }, model)?.usd, output, model)
  }
})

test('cache creation is included in input and the 1h subset replaces the 5m charge', () => {
  const model = 'claude-opus-5-6'
  const usage = {
    inputTokens: 1_000_000,
    outputTokens: 10_000,
    cachedInputTokens: 400_000,
    cacheWriteInputTokens: 500_000,
  }
  // 0.1M fresh + 0.4M read + 0.5M written for 5m + 0.01M output.
  assert.equal(estimateCost(usage, model)?.usd, 0.4 + 0.08 + 2.5 + 0.2)
  const mixed = { ...usage, cacheWrite1hInputTokens: 200_000 }
  assert.equal(estimateCost(mixed, model)?.usd, 3.78)
  assert.equal(estimateCost(mixed, model)?.uncachedUsd, 4.2)
  const total = sumUsage([usage, mixed])
  assert.equal(total?.cacheWriteInputTokens, 1_000_000)
  assert.equal(total?.cacheWrite1hInputTokens, 200_000)
})

test('reported cost wins even at zero or with no rates, and incomplete native costs are never summed', () => {
  const usage = { inputTokens: 1_000_000, outputTokens: 0, costUsd: 0 }
  const known = estimateCost(usage, 'gemini-4-carbon')
  assert.equal(known?.usd, 0)
  assert.equal(known?.uncachedUsd, 4)
  const other = { ...usage, costUsd: 2.75 }
  assert.equal(estimateCost(other, 'argon')?.usd, 2.75)
  assert.equal(estimateCost(other, 'argon')?.uncachedUsd, null)
  assert.equal(sumUsage([usage, other])?.costUsd, 2.75)
  assert.equal(sumUsage([other, { inputTokens: 1, outputTokens: 0 }])?.costUsd, undefined)
})

test('unknown vendors have no price, and sumUsage and cacheHitPercent handle edge cases cleanly', () => {
  assert.equal(estimateCost({ inputTokens: 1, outputTokens: 1 }, 'unknown-model'), null)
  assert.equal(estimateCost(undefined, 'claude-opus-5-6'), null)
  assert.equal(cacheHitPercent({ inputTokens: 1000, outputTokens: 10 }), null)
  assert.equal(cacheHitPercent({ inputTokens: 1000, cachedInputTokens: 800, outputTokens: 10 }), 80)
  assert.equal(cacheHitPercent({ inputTokens: 1000, cachedInputTokens: 1200, outputTokens: 10 }), 100)

  const total = sumUsage([
    { inputTokens: 1000, cachedInputTokens: 800, outputTokens: 50 },
    undefined,
    { inputTokens: 500, cachedInputTokens: 200, outputTokens: 25 },
  ])
  assert.deepEqual(total, { inputTokens: 1500, cachedInputTokens: 1000, outputTokens: 75 })
  assert.equal(sumUsage([undefined]), null)
})

test('costStatement breaks usage down per agent, and tells what the same tokens cost without a cache', () => {
  const opus = { agent: 'claude', model: 'claude-opus-5-6' }
  const { agents, total } = costStatement([
    { session: { agent: 'codex', model: 'gpt-6.3-astra' }, usage: { inputTokens: 1_000_000, outputTokens: 0 } },
    { session: opus, usage: { inputTokens: 1_000_000, cachedInputTokens: 800_000, outputTokens: 20_000 } },
    { session: opus, usage: { inputTokens: 1_000_000, cachedInputTokens: 1_000_000, outputTokens: 0 } },
    // Still running, so nothing is reported yet.
    { session: opus },
  ])
  assert.deepEqual(
    agents.map(({ agent, runs, reported, freshTokens, cachedTokens, outputTokens }) => [
      agent,
      [runs, reported],
      [freshTokens, cachedTokens, outputTokens],
    ]),
    [
      ['codex', [1, 1], [1_000_000, 0, 0]],
      ['claude', [3, 2], [200_000, 1_800_000, 20_000]],
    ],
  )
  assert.deepEqual([total.runs, total.reported], [4, 3])
  // Opus at $1.36 + $0.20 and Astra at $8. All-fresh cost is $8.40 + $8.
  assert.ok(Math.abs(total.usd - 9.56) < 1e-9, `got ${total.usd}`)
  assert.ok(Math.abs(total.uncachedUsd - 16.4) < 1e-9, `got ${total.uncachedUsd}`)
})

test('costStatement of no runs is empty, and runs without a known price still count their tokens', () => {
  assert.deepEqual(costStatement([]).agents, [])
  const { total } = costStatement([
    { session: { agent: 'other', model: 'unknown' }, usage: { inputTokens: 10, outputTokens: 5 } },
  ])
  assert.deepEqual([total.reported, total.freshTokens, total.usd, total.uncachedUsd], [1, 10, 0, 0])
})

test('unlisted models have no vendor fallback and statements distinguish unpriced runs from missing usage', () => {
  const usage = { inputTokens: 1_000_000, outputTokens: 0 }
  for (const model of ['argon', 'orchestrator', 'claude-unknown', 'third-party/gpt-6.3-astra', 'gemini-4', undefined]) {
    assert.equal(estimateCost(usage, model), null)
  }
  const session = { agent: 'agy', model: 'gemini-4-carbon' }
  const { total, agents } = costStatement([
    { session, model: 'argon', usage },
    { session, model: 'gemini-4-neon', usage },
    { session, usage },
    { session, model: 'argon', usage: { ...usage, costUsd: 0.5 } },
    { session },
  ])
  assert.deepEqual([total.runs, total.reported, total.unpriced, total.native, total.usd], [5, 4, 1, 1, 7.5])
  assert.equal(agents[0].unpriced, 1)
})

test('model ID normalization handles effort, context, cloud prefix, and dated Claude IDs while keeping unknown models null', () => {
  const usage = { inputTokens: 1_000_000, outputTokens: 0 }
  const normalized: Array<[string, string, number]> = [
    ['gemini-4-neon-high', 'gemini-4-neon', 3],
    ['gemini-4-carbon-medium', 'gemini-4-carbon', 4],
    ['gemini-4-hydrogen-low', 'gemini-4-hydrogen', 1.5],
    ['gemini-4-hydrogen-tiered-high', 'gemini-4-hydrogen', 1.5],
    ['vertex/gemini-4-neon-xhigh', 'gemini-4-neon', 3],
    ['claude-opus-5-6[1m]', 'claude-opus-5-6', 4],
    ['claude-opus-5-6-20260401', 'claude-opus-5-6', 4],
    ['anthropic.claude-sonnet-5-6-20260401-v1:0', 'claude-sonnet-5-6', 2],
    ['us.anthropic.claude-sonnet-5-6-20260401-v1:0', 'claude-sonnet-5-6', 2],
    ['eu.anthropic.claude-opus-5-5-v1:0', 'claude-opus-5-5', 4],
    ['global.anthropic.claude-haiku-5-5-20260115-v1:0', 'claude-haiku-5-5', 0.1],
  ]
  for (const [raw, canonical, expectedInputUsd] of normalized) {
    assert.equal(normalizeModelId(raw), canonical, raw)
    assert.equal(estimateCost(usage, raw)?.usd, expectedInputUsd, raw)
  }

  for (const unknown of [
    'codex-auto-review',
    'third-party/gpt-6.3-astra',
    'claude-unknown-20260401',
    'gemini-4-high',
    'argon-high',
  ]) {
    assert.equal(estimateCost(usage, unknown), null, unknown)
  }
})

test('claude-haiku-5-5 high tier (>100K prompt) bills at 5x list rates across fresh, cached, cache-write, and output', () => {
  const fresh = { inputTokens: 1_000_000, outputTokens: 0 }
  assert.equal(estimateCost(fresh, 'claude-haiku-5-5', 'high')?.usd, 0.5)
  assert.equal(estimateCost({ ...fresh, cachedInputTokens: 1_000_000 }, 'claude-haiku-5-5', 'high')?.usd, 0.05)
  assert.equal(estimateCost({ inputTokens: 0, outputTokens: 1_000_000 }, 'claude-haiku-5-5', 'high')?.usd, 2.5)
  // Cache-write tiers scale proportionally with the 5x base input rate ($0.50/M -> 5m: $0.625/M, 1h: $1.00/M).
  const mixed = {
    inputTokens: 1_000_000,
    outputTokens: 0,
    cacheWriteInputTokens: 1_000_000,
    cacheWrite1hInputTokens: 400_000,
  }
  const mixedCost = estimateCost(mixed, 'claude-haiku-5-5', 'high')?.usd
  assert.ok(mixedCost !== undefined && Math.abs(mixedCost - (0.6 * 0.625 + 0.4 * 1.0)) < 1e-9, `got ${mixedCost}`)
})

test('estimateCost uses per-(model, tier) Usage.breakdown for Haiku >100K high tier and multi-model sessions', () => {
  const withBreakdown = (u: Usage, breakdown: Array<{ model: string; tier?: 'high'; usage: Usage }>): Usage =>
    Object.assign({}, u, { breakdown })

  const haikuTotals: Usage = { inputTokens: 1_000_000, outputTokens: 100_000 }
  const haikuHigh = withBreakdown(haikuTotals, [{ model: 'claude-haiku-5-5', tier: 'high', usage: haikuTotals }])
  assert.equal(estimateCost(haikuHigh, 'claude-haiku-5-5')?.usd, 0.75)

  const opusPart: Usage = { inputTokens: 1_000_000, outputTokens: 50_000 }
  const sonnetPart: Usage = { inputTokens: 1_000_000, outputTokens: 100_000 }
  const multiModel = withBreakdown({ inputTokens: 2_000_000, outputTokens: 150_000 }, [
    { model: 'claude-opus-5-6', usage: opusPart },
    { model: 'claude-sonnet-5-6', usage: sonnetPart },
  ])
  // Opus ($4 + $1 = $5) + Sonnet ($2 + $1 = $3) = $8 (not $11 from single-model Opus pricing).
  assert.equal(estimateCost(multiModel, 'claude-opus-5-6')?.usd, 8)
  assert.equal(estimateCost(multiModel, 'claude-opus-5-6')?.uncachedUsd, 8)
})

test('mixed known and unknown model Usage.breakdown preserves known subtotal and increments unpriced', () => {
  const usage: Usage = {
    inputTokens: 2_000_000,
    outputTokens: 0,
    breakdown: [
      { model: 'claude-sonnet-5-6', usage: { inputTokens: 1_000_000, outputTokens: 0 } },
      { model: 'unknown-future-model', usage: { inputTokens: 1_000_000, outputTokens: 0 } },
    ],
  }

  assert.equal(estimateCost(usage, 'unknown-future-model')?.usd, 2)

  const { total } = costStatement([
    {
      usage,
      model: 'unknown-future-model',
      session: { agent: 'claude', model: 'unknown-future-model' },
    },
  ])
  assert.equal(total.reported, 1)
  assert.equal(total.unpriced, 1)
  assert.equal(total.freshTokens, 2_000_000)
  assert.equal(total.usd, 2)
})
