// Contract tests for timezone-aware 15-minute UTC usage rollup, pricing honesty, and session fallback conversion.
import assert from 'node:assert/strict'
import test from 'node:test'
import type { Session } from '../shared/contract.ts'
import type { UsageBucket } from '../shared/local-logs.ts'
import { bucketsFromSessions, formatDateInTimeZone, rollupUsage, SLOT_MS } from '../shared/usage-rollup.ts'

const slotOf = (iso: string): number => Math.floor(Date.parse(iso) / SLOT_MS)

const approx = (actual: number | null, expected: number, msg?: string) => {
  assert.notEqual(actual, null, msg ?? `expected ${expected}, got null`)
  assert.ok(Math.abs((actual ?? 0) - expected) < 1e-9, msg ?? `expected ${expected}, got ${actual}`)
}

test('15-minute UTC slots re-bucket across UTC+8, UTC-8/DST, and UTC+5:45 fractional offsets', () => {
  // 18:00Z vs 18:15Z straddles midnight in Asia/Kathmandu (UTC+5:45: 23:45 vs 00:00 next day).
  const beforeKathmanduMidnight = '2026-10-01T18:00:00.000Z'
  const atKathmanduMidnight = '2026-10-01T18:15:00.000Z'

  assert.equal(formatDateInTimeZone(Date.parse(beforeKathmanduMidnight), 'UTC'), '2026-10-01')
  assert.equal(formatDateInTimeZone(Date.parse(beforeKathmanduMidnight), 'Asia/Shanghai'), '2026-10-02')
  assert.equal(formatDateInTimeZone(Date.parse(beforeKathmanduMidnight), 'Asia/Kathmandu'), '2026-10-01')
  assert.equal(formatDateInTimeZone(Date.parse(atKathmanduMidnight), 'Asia/Kathmandu'), '2026-10-02')

  // America/Los_Angeles observes PDT (UTC-7) in October and PST (UTC-8) in January.
  const pdtBeforeMidnight = '2026-10-02T06:45:00.000Z' // 2026-10-01 23:45 PDT
  const pdtAtMidnight = '2026-10-02T07:00:00.000Z' // 2026-10-02 00:00 PDT
  const pstBeforeMidnight = '2026-01-15T07:45:00.000Z' // 2026-01-14 23:45 PST
  const pstAtMidnight = '2026-01-15T08:00:00.000Z' // 2026-01-15 00:00 PST

  assert.equal(formatDateInTimeZone(Date.parse(pdtBeforeMidnight), 'America/Los_Angeles'), '2026-10-01')
  assert.equal(formatDateInTimeZone(Date.parse(pdtAtMidnight), 'America/Los_Angeles'), '2026-10-02')
  assert.equal(formatDateInTimeZone(Date.parse(pstBeforeMidnight), 'America/Los_Angeles'), '2026-01-14')
  assert.equal(formatDateInTimeZone(Date.parse(pstAtMidnight), 'America/Los_Angeles'), '2026-01-15')

  const buckets: UsageBucket[] = [
    {
      slot: slotOf(beforeKathmanduMidnight),
      agent: 'claude',
      model: 'claude-sonnet-5-6',
      usage: { inputTokens: 1000, outputTokens: 100 },
      requests: 1,
    },
    {
      slot: slotOf(atKathmanduMidnight),
      agent: 'codex',
      model: 'gpt-6.3-astra',
      usage: { inputTokens: 2000, outputTokens: 200 },
      requests: 2,
    },
  ]

  const utc = rollupUsage(buckets, { timeZone: 'UTC' })
  assert.equal(utc.measurement, 'requests')
  assert.deepEqual(
    utc.daily.map((row) => [row.date, row.requests]),
    [['2026-10-01', 3]],
  )

  const shanghai = rollupUsage(buckets, { timeZone: 'Asia/Shanghai' })
  assert.deepEqual(
    shanghai.daily.map((row) => [row.date, row.requests]),
    [['2026-10-02', 3]],
  )

  const kathmandu = rollupUsage(buckets, { timeZone: 'Asia/Kathmandu' })
  assert.deepEqual(
    kathmandu.daily.map((row) => [row.date, row.requests]),
    [
      ['2026-10-01', 1],
      ['2026-10-02', 2],
    ],
  )
  assert.equal(kathmandu.totals.activeDays, 2)

  // Los Angeles shifts a 06:45Z PDT bucket back to the previous calendar day.
  const la = rollupUsage(
    [
      {
        slot: slotOf(pdtBeforeMidnight),
        agent: 'agy',
        model: 'gemini-4-neon',
        usage: { inputTokens: 500, outputTokens: 50 },
        requests: 1,
      },
      {
        slot: slotOf(pdtAtMidnight),
        agent: 'agy',
        model: 'gemini-4-neon',
        usage: { inputTokens: 500, outputTokens: 50 },
        requests: 1,
      },
    ],
    { timeZone: 'America/Los_Angeles' },
  )
  assert.deepEqual(
    la.daily.map((row) => [row.date, row.requests]),
    [
      ['2026-10-01', 1],
      ['2026-10-02', 1],
    ],
  )
})

test('invalid timezone falls back to UTC, malformed slots are skipped, and All range fills contiguous empty days', () => {
  const buckets: UsageBucket[] = [
    {
      slot: slotOf('2026-10-01T12:00:00.000Z'),
      agent: 'claude',
      model: 'claude-opus-5-6',
      usage: { inputTokens: 100, outputTokens: 20 },
      requests: 1,
    },
    {
      slot: slotOf('2026-10-04T12:00:00.000Z'),
      agent: 'claude',
      model: 'claude-opus-5-6',
      usage: { inputTokens: 300, outputTokens: 40 },
      requests: 2,
    },
    // Out-of-range and NaN slots must be skipped without throwing RangeError.
    {
      slot: Number.NaN,
      agent: 'codex',
      model: 'gpt-6.3-astra',
      usage: { inputTokens: 500, outputTokens: 50 },
      requests: 1,
    },
    {
      slot: 1e15,
      agent: 'codex',
      model: 'gpt-6.3-astra',
      usage: { inputTokens: 500, outputTokens: 50 },
      requests: 1,
    },
    {
      slot: -1e15,
      agent: 'agy',
      model: 'gemini-4-neon',
      usage: { inputTokens: 500, outputTokens: 50 },
      requests: 1,
    },
  ]

  // "All" range (days omitted or 0) fills contiguous gap days between earliest and latest valid bucket.
  const allRange = rollupUsage(buckets, { timeZone: 'Invalid/Timezone_Name', days: 0 })
  assert.equal(allRange.timeZone, 'UTC')
  assert.deepEqual(
    allRange.daily.map((row) => [row.date, row.requests, row.inputTokens]),
    [
      ['2026-10-01', 1, 100],
      ['2026-10-02', 0, 0],
      ['2026-10-03', 0, 0],
      ['2026-10-04', 2, 300],
    ],
  )
  assert.equal(allRange.totals.requests, 3)
  assert.equal(allRange.totals.activeDays, 2)

  // Fixed window excludes buckets outside the requested days range.
  const windowed = rollupUsage(buckets, {
    timeZone: 'UTC',
    days: 2,
    nowMs: Date.parse('2026-10-04T15:00:00.000Z'),
  })
  assert.deepEqual(
    windowed.daily.map((row) => [row.date, row.requests]),
    [
      ['2026-10-03', 0],
      ['2026-10-04', 2],
    ],
  )
  assert.equal(windowed.totals.requests, 2)
  assert.equal(windowed.totals.activeDays, 1)
})

test('pricing honors native costUsd, 5m vs 1h cache writes, Haiku high tier, and keeps unpriced models honest', () => {
  const slot = slotOf('2026-10-05T10:00:00.000Z')
  const buckets: UsageBucket[] = [
    // Anthropic claude-opus-5-6 ($4/M fresh, $0.2/M cached, $5/M 5m write, $8/M 1h write, $20/M output):
    // 100k fresh ($0.40) + 400k cached ($0.08) + 300k 5m write ($1.50) + 200k 1h write ($1.60) + 10k output ($0.20) = $3.78
    {
      slot,
      agent: 'claude',
      model: 'claude-opus-5-6',
      usage: {
        inputTokens: 1_000_000,
        outputTokens: 10_000,
        cachedInputTokens: 400_000,
        cacheWriteInputTokens: 500_000,
        cacheWrite1hInputTokens: 200_000,
      },
      requests: 2,
    },
    // Haiku high tier (>100K prompt): 5x rates ($0.50/M input, $2.50/M output) -> $0.50 + $0.25 = $0.75.
    {
      slot,
      agent: 'claude',
      model: 'claude-haiku-5-5',
      tier: 'high',
      usage: { inputTokens: 1_000_000, outputTokens: 100_000 },
      requests: 1,
    },
    // Native costUsd takes precedence even on a known model (and even at $0).
    {
      slot,
      agent: 'agy',
      model: 'gemini-4-carbon',
      usage: { inputTokens: 1_000_000, outputTokens: 0, costUsd: 0 },
      requests: 1,
    },
    // Native costUsd also prices an otherwise unknown model cleanly.
    {
      slot,
      agent: 'codex',
      model: 'custom-native-priced',
      usage: { inputTokens: 500_000, outputTokens: 50_000, costUsd: 1.25 },
      requests: 1,
    },
    // Unpriced unknown model MUST increment unpricedRequests and report usd: null (never $0.00).
    {
      slot,
      agent: 'codex',
      model: 'mystery-unlisted-model',
      usage: { inputTokens: 250_000, outputTokens: 25_000 },
      requests: 3,
    },
  ]

  const rollup = rollupUsage(buckets, { timeZone: 'UTC', measurement: 'requests' })

  const opus = rollup.byModel.find((m) => m.model === 'claude-opus-5-6')
  assert.ok(opus)
  approx(opus.usd, 3.78)
  approx(opus.uncachedUsd, 4.2)
  approx(opus.cacheSavingsUsd, 0.42)
  assert.equal(opus.cacheWriteInputTokens, 500_000)
  assert.equal(opus.cacheWrite1hInputTokens, 200_000)
  assert.equal(opus.unpricedRequests, 0)

  const haikuHigh = rollup.byModel.find((m) => m.model === 'claude-haiku-5-5')
  assert.ok(haikuHigh)
  approx(haikuHigh.usd, 0.75)

  const carbon = rollup.byModel.find((m) => m.model === 'gemini-4-carbon')
  assert.ok(carbon)
  approx(carbon.usd, 0)
  assert.equal(carbon.unpricedRequests, 0)

  const nativeCustom = rollup.byModel.find((m) => m.model === 'custom-native-priced')
  assert.ok(nativeCustom)
  approx(nativeCustom.usd, 1.25)
  assert.equal(nativeCustom.unpricedRequests, 0)

  const mystery = rollup.byModel.find((m) => m.model === 'mystery-unlisted-model')
  assert.ok(mystery)
  assert.equal(mystery.usd, null)
  assert.equal(mystery.unpricedRequests, 3)
  assert.equal(mystery.requests, 3)
  assert.equal(mystery.inputTokens, 250_000)
  assert.equal(mystery.outputTokens, 25_000)

  // Pure 5m vs 1h cache-write comparison on claude-sonnet-5-6 ($2/M fresh, $2.50/M 5m write, $4/M 1h write).
  const sonnet5m = rollupUsage(
    [
      {
        slot,
        agent: 'claude',
        model: 'claude-sonnet-5-6',
        usage: { inputTokens: 1_000_000, outputTokens: 0, cacheWriteInputTokens: 800_000 },
        requests: 1,
      },
    ],
    { timeZone: 'UTC' },
  )
  approx(sonnet5m.totals.usd, 2.4)

  const sonnet1h = rollupUsage(
    [
      {
        slot,
        agent: 'claude',
        model: 'claude-sonnet-5-6',
        usage: {
          inputTokens: 1_000_000,
          outputTokens: 0,
          cacheWriteInputTokens: 800_000,
          cacheWrite1hInputTokens: 800_000,
        },
        requests: 1,
      },
    ],
    { timeZone: 'UTC' },
  )
  approx(sonnet1h.totals.usd, 3.6)

  assert.equal(rollup.totals.unpricedRequests, 3)
  assert.equal(rollup.totals.requests, 8)
  approx(rollup.totals.usd, 3.78 + 0.75 + 0 + 1.25)
})

test('bucketsFromSessions converts session turns accurately, prefers per-turn model, and carries turns measurement', () => {
  const sessions: Session[] = [
    {
      id: 's-1',
      agent: 'claude',
      cwd: '/repo',
      env: 'wsl:Ubuntu-24.04',
      status: 'idle',
      createdAt: '2026-10-05T10:00:00.000Z',
      updatedAt: '2026-10-05T10:20:00.000Z',
      model: 'claude-sonnet-5-6',
      turns: [
        {
          n: 1,
          startedAt: '2026-10-05T10:01:00.000Z',
          endedAt: '2026-10-05T10:02:00.000Z',
          outcome: 'done',
          tools: 1,
          model: 'claude-opus-5-6',
          usage: {
            inputTokens: 100_000,
            cachedInputTokens: 60_000,
            cacheWriteInputTokens: 10_000,
            cacheWrite1hInputTokens: 4_000,
            outputTokens: 5_000,
          },
        },
        {
          n: 2,
          startedAt: '2026-10-05T10:16:00.000Z',
          endedAt: '2026-10-05T10:18:00.000Z',
          outcome: 'done',
          tools: 0,
          usage: { inputTokens: 50_000, outputTokens: 2_000 },
        },
        {
          n: 3,
          startedAt: '2026-10-05T10:19:00.000Z',
          tools: 0,
        },
      ],
    },
  ]

  const buckets = bucketsFromSessions(sessions)
  assert.equal(buckets.length, 2)

  const opusBucket = buckets.find((b) => b.model === 'claude-opus-5-6')
  const sonnetBucket = buckets.find((b) => b.model === 'claude-sonnet-5-6')
  assert.ok(opusBucket)
  assert.ok(sonnetBucket)

  assert.equal(opusBucket.agent, 'claude')
  assert.equal(opusBucket.env, 'wsl:Ubuntu-24.04')
  assert.equal(opusBucket.slot, slotOf('2026-10-05T10:02:00.000Z'))
  assert.equal(opusBucket.requests, 1)
  assert.equal(opusBucket.usage.cacheWrite1hInputTokens, 4_000)

  assert.equal(sonnetBucket.slot, slotOf('2026-10-05T10:18:00.000Z'))
  assert.equal(sonnetBucket.requests, 1)
  assert.equal(sonnetBucket.usage.inputTokens, 50_000)

  const rollup = rollupUsage(buckets, { timeZone: 'UTC', measurement: 'turns' })
  assert.equal(rollup.measurement, 'turns')
  assert.equal(rollup.totals.requests, 2)
  assert.equal(rollup.totals.inputTokens, 150_000)
  assert.equal(rollup.totals.outputTokens, 7_000)
  assert.deepEqual(rollup.byModel.map((m) => m.model).sort(), ['claude-opus-5-6', 'claude-sonnet-5-6'])
})
