// Contract tests for unified local-log scanning, zstd/fork dedup, WAL-safe titles, privacy allowlists, budgets, and IPC.
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import zlib from 'node:zlib'
import {
  clearLocalLogsCache,
  createLocalLogsClient,
  execLocalLogsRequest,
  type LocalLogsClient,
} from '../server/local-logs/client.ts'
import { handleLocalLogsRequest } from '../server/local-logs/index.ts'
import { discoverRoots } from '../server/local-logs/paths.ts'
import { ownerKey, scanLocalLogs } from '../server/local-logs/scanner.ts'
import { createLocalLogsService } from '../server/local-logs/service.ts'
import { LOCAL_LOGS_PROTOCOL_VERSION, type LocalLogsSnapshot } from '../shared/local-logs.ts'

const SLOT_MS = 900_000
const slotOf = (iso: string): number => Math.floor(Date.parse(iso) / SLOT_MS)
const expectedOwnerKey = (rawId: string): string =>
  crypto.createHash('sha256').update(`sidelit-owner-v1:${rawId}`).digest('hex').slice(0, 16)

function makeTempDir(t: test.TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelit-local-logs-test-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function writeJsonl(filePath: string, rows: unknown[]): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8')
}

function writeJsonlZst(filePath: string, rows: unknown[]): Buffer {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const raw = Buffer.from(`${rows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8')
  const compressed = zlib.zstdCompressSync(raw)
  fs.writeFileSync(filePath, compressed)
  return compressed
}

function isolatedChildEnv(dirs: {
  home: string
  claude: string
  codex: string
  agy: string
  cacheFile: string
}): NodeJS.ProcessEnv {
  const parsed = path.parse(dirs.home)
  return {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    ComSpec: process.env.ComSpec,
    TEMP: os.tmpdir(),
    TMP: os.tmpdir(),
    HOME: dirs.home,
    USERPROFILE: dirs.home,
    ...(process.platform === 'win32'
      ? {
          HOMEDRIVE: parsed.root.slice(0, 2),
          HOMEPATH: dirs.home.slice(2),
        }
      : {}),
    XDG_CONFIG_HOME: path.join(dirs.home, '.config'),
    CLAUDE_CONFIG_DIR: dirs.claude,
    CODEX_HOME: dirs.codex,
    ANTIGRAVITY_DATA_DIR: dirs.agy,
    SIDELIT_WEB_LOCAL_LOGS_CACHE: dirs.cacheFile,
  }
}

test('Claude JSONL deduplicates streaming/subagent rows, skips synthetic rows, preserves cache-write tiers, and tags Haiku >100K high tier', (t) => {
  const tmp = makeTempDir(t)
  const claudeRoot = path.join(tmp, 'claude')
  const ts = '2026-10-05T10:02:00.000Z'

  const earlyStreamRow = {
    type: 'assistant',
    timestamp: ts,
    requestId: 'req-dup-1',
    message: {
      id: 'msg-dup-1',
      model: 'claude-opus-5-6',
      usage: {
        input_tokens: 100,
        cache_read_input_tokens: 400,
        cache_creation_input_tokens: 300,
        cache_creation: { ephemeral_5m_input_tokens: 200, ephemeral_1h_input_tokens: 100 },
        output_tokens: 5,
      },
    },
  }
  const finalStreamRow = {
    type: 'assistant',
    timestamp: ts,
    requestId: 'req-dup-1',
    message: {
      id: 'msg-dup-1',
      model: 'claude-opus-5-6',
      usage: {
        input_tokens: 100,
        cache_read_input_tokens: 400,
        cache_creation_input_tokens: 300,
        cache_creation: { ephemeral_5m_input_tokens: 200, ephemeral_1h_input_tokens: 100 },
        output_tokens: 50,
      },
    },
  }
  const secondRequest = {
    type: 'assistant',
    timestamp: ts,
    requestId: 'req-unique-2',
    message: {
      id: 'msg-unique-2',
      model: 'claude-opus-5-6',
      usage: {
        input_tokens: 200,
        cache_read_input_tokens: 50,
        cache_creation_input_tokens: 150,
        cache_creation: { ephemeral_5m_input_tokens: 150, ephemeral_1h_input_tokens: 0 },
        output_tokens: 25,
      },
    },
  }
  const syntheticRow = {
    type: 'assistant',
    timestamp: ts,
    requestId: 'req-synth',
    message: {
      id: 'msg-synth',
      model: '<synthetic>',
      usage: { input_tokens: 99_999, output_tokens: 9_999 },
    },
  }
  const haikuStandard = {
    type: 'assistant',
    timestamp: ts,
    requestId: 'req-haiku-std',
    message: {
      id: 'msg-haiku-std',
      model: 'claude-haiku-5-5',
      usage: { input_tokens: 50_000, output_tokens: 100 },
    },
  }
  const haikuHigh = {
    type: 'assistant',
    timestamp: ts,
    requestId: 'req-haiku-high',
    message: {
      id: 'msg-haiku-high',
      model: 'claude-haiku-5-5',
      usage: { input_tokens: 60_000, cache_read_input_tokens: 60_000, output_tokens: 200 },
    },
  }

  writeJsonl(path.join(claudeRoot, 'projects', 'proj-a', 'session-main.jsonl'), [
    earlyStreamRow,
    finalStreamRow,
    syntheticRow,
    secondRequest,
    haikuStandard,
    haikuHigh,
  ])
  writeJsonl(path.join(claudeRoot, 'projects', 'proj-a', 'subagents', 'agent-fork.jsonl'), [finalStreamRow])

  const cachePath = path.join(tmp, 'claude-cache.json')
  for (const snapshot of [
    scanLocalLogs({ includeUsage: true, includeTitles: false, roots: { claude: [{ dir: claudeRoot }] }, cachePath }),
    scanLocalLogs({ includeUsage: true, includeTitles: false, roots: { claude: [{ dir: claudeRoot }] }, cachePath }),
  ]) {
    assert.equal(snapshot.version, LOCAL_LOGS_PROTOCOL_VERSION)
    assert.equal(snapshot.partial, false)

    const opus = snapshot.buckets.find((b) => b.model === 'claude-opus-5-6')
    assert.ok(opus)
    assert.equal(opus.agent, 'claude')
    assert.equal(opus.slot, slotOf(ts))
    assert.equal(opus.requests, 2)
    assert.equal(opus.usage.inputTokens, 1200)
    assert.equal(opus.usage.cachedInputTokens, 450)
    assert.equal(opus.usage.cacheWriteInputTokens, 450)
    assert.equal(opus.usage.cacheWrite1hInputTokens, 100)
    assert.equal(opus.usage.outputTokens, 75)

    const stdHaiku = snapshot.buckets.find((b) => b.model === 'claude-haiku-5-5' && b.tier === undefined)
    const highHaiku = snapshot.buckets.find((b) => b.model === 'claude-haiku-5-5' && b.tier === 'high')
    assert.ok(stdHaiku)
    assert.ok(highHaiku)
    assert.equal(stdHaiku.usage.inputTokens, 50_000)
    assert.equal(highHaiku.usage.inputTokens, 120_000)
  }
})

test('Codex supports .jsonl.zst decompression, cross-file fork dedup, alternating baseline reconciliation, and midnight splits', (t) => {
  const tmp = makeTempDir(t)
  const codexRoot = path.join(tmp, 'codex')
  const beforeMidnight = '2026-10-01T23:50:00.000Z'
  const afterMidnight = '2026-10-02T00:05:00.000Z'
  const parentId = 'codex-parent-thread-1111'
  const forkId = 'codex-forked-thread-2222'

  const sharedTurn1 = {
    timestamp: beforeMidnight,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        last_usage_includes_reasoning: true,
        last_token_usage: {
          input_tokens: 1000,
          cached_input_tokens: 600,
          cache_write_input_tokens: 100,
          output_tokens: 120,
          reasoning_output_tokens: 80,
        },
        total_token_usage: {
          input_tokens: 1000,
          cached_input_tokens: 600,
          cache_write_input_tokens: 100,
          output_tokens: 120,
          reasoning_output_tokens: 80,
        },
      },
    },
  }

  // Parent rollout compressed as .jsonl.zst with null-info heartbeat, duplicate total snapshot, and alternating baseline jump (1000 -> 1250 with last=50).
  writeJsonlZst(path.join(codexRoot, 'sessions', '2026', '10', '01', 'rollout-parent.jsonl.zst'), [
    { timestamp: '2026-10-01T23:49:00.000Z', type: 'session_meta', payload: { id: parentId } },
    { timestamp: '2026-10-01T23:49:10.000Z', type: 'turn_context', payload: { model: 'gpt-6.3-astra' } },
    { timestamp: '2026-10-01T23:49:30.000Z', type: 'event_msg', payload: { type: 'token_count', info: null } },
    sharedTurn1,
    // Duplicate snapshot with identical total_token_usage must not double-count.
    { ...sharedTurn1, timestamp: '2026-10-01T23:50:05.000Z' },
    // Cumulative total advances from 1000 -> 1250 (+250) even though last_token_usage only shows 50 -> baseline must reconcile the full +250 delta.
    {
      timestamp: afterMidnight,
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          last_usage_includes_reasoning: true,
          last_token_usage: { input_tokens: 50, cached_input_tokens: 0, output_tokens: 10 },
          total_token_usage: {
            input_tokens: 1250,
            cached_input_tokens: 650,
            cache_write_input_tokens: 100,
            output_tokens: 160,
            reasoning_output_tokens: 90,
          },
        },
      },
    },
  ])

  // Forked rollout copies sharedTurn1 from parent and adds one new turn after fork.
  writeJsonl(path.join(codexRoot, 'sessions', '2026', '10', '02', 'rollout-fork.jsonl'), [
    {
      timestamp: '2026-10-02T00:10:00.000Z',
      type: 'session_meta',
      payload: { id: forkId, forked_from_id: parentId },
    },
    { timestamp: '2026-10-02T00:10:01.000Z', type: 'turn_context', payload: { model: 'gpt-6.3-astra' } },
    sharedTurn1,
    {
      timestamp: '2026-10-02T00:20:00.000Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          last_usage_includes_reasoning: true,
          last_token_usage: { input_tokens: 400, cached_input_tokens: 100, output_tokens: 50 },
          total_token_usage: {
            input_tokens: 1400,
            cached_input_tokens: 700,
            cache_write_input_tokens: 100,
            output_tokens: 170,
          },
        },
      },
    },
  ])

  const snapshot = scanLocalLogs({
    includeUsage: true,
    includeTitles: false,
    roots: { codex: [{ dir: codexRoot }] },
    cachePath: null,
  })
  const buckets = [...snapshot.buckets].sort((a, b) => a.slot - b.slot)
  assert.equal(buckets.length, 3)

  // Slot 1 (2026-10-01 23:50Z): sharedTurn1 counted ONCE (not doubled by forked thread), reasoning not double-billed.
  assert.equal(buckets[0].slot, slotOf(beforeMidnight))
  assert.equal(buckets[0].requests, 1)
  assert.equal(buckets[0].usage.inputTokens, 1000)
  assert.equal(buckets[0].usage.cachedInputTokens, 600)
  assert.equal(buckets[0].usage.cacheWriteInputTokens, 100)
  assert.equal(buckets[0].usage.outputTokens, 120)

  // Slot 2 (2026-10-02 00:05Z): baseline delta 1250-1000 = 250 input, 160-120 = 40 output.
  assert.equal(buckets[1].slot, slotOf(afterMidnight))
  assert.equal(buckets[1].requests, 1)
  assert.equal(buckets[1].usage.inputTokens, 250)
  assert.equal(buckets[1].usage.cachedInputTokens, 50)
  assert.equal(buckets[1].usage.outputTokens, 40)

  // Slot 3 (2026-10-02 00:20Z): post-fork turn counted cleanly.
  assert.equal(buckets[2].slot, slotOf('2026-10-02T00:20:00.000Z'))
  assert.equal(buckets[2].requests, 1)
  assert.equal(buckets[2].usage.inputTokens, 400)
  assert.equal(buckets[2].usage.outputTokens, 50)

  // Midnight split crosses two UTC calendar dates.
  assert.equal(new Date(buckets[0].slot * SLOT_MS).toISOString().slice(0, 10), '2026-10-01')
  assert.equal(new Date(buckets[1].slot * SLOT_MS).toISOString().slice(0, 10), '2026-10-02')
})

test('Antigravity transcript.jsonl parses PLANNER_RESPONSE tokens and tracks rowsWithoutTokens', (t) => {
  const tmp = makeTempDir(t)
  const agyRoot = path.join(tmp, 'agy')
  const ts = '2026-10-05T14:20:00.000Z'

  writeJsonl(path.join(agyRoot, 'brain', 'conv-agy-1', '.system_generated', 'logs', 'transcript.jsonl'), [
    { type: 'USER_INPUT', created_at: '2026-10-05T14:19:50.000Z', text: 'secret prompt must never leak' },
    {
      type: 'PLANNER_RESPONSE',
      created_at: ts,
      model: 'gemini-4-neon-high',
      input_tokens: 300,
      cache_read_tokens: 700,
      output_tokens: 90,
    },
    { type: 'PLANNER_RESPONSE', created_at: '2026-10-05T14:21:00.000Z', model: 'gemini-4-neon-high' },
  ])

  const snapshot = scanLocalLogs({
    includeUsage: true,
    includeTitles: false,
    roots: { agy: [{ dir: agyRoot }] },
    cachePath: null,
  })
  assert.equal(snapshot.buckets.length, 1)
  const [bucket] = snapshot.buckets
  assert.equal(bucket.agent, 'agy')
  assert.equal(bucket.model, 'gemini-4-neon-high')
  assert.equal(bucket.requests, 1)
  assert.equal(bucket.usage.inputTokens, 1000)
  assert.equal(bucket.usage.cachedInputTokens, 700)
  assert.equal(bucket.usage.outputTokens, 90)
  assert.equal(snapshot.coverage.agy?.rowsWithoutTokens, 1)
  assert.equal(JSON.stringify(snapshot).includes('secret prompt'), false)
})

test('WAL-mode SQLite writes zero side files in vendor dir, titles obey strict ownerKeys allowlist, and cache hides raw paths/UUIDs', (t) => {
  const tmp = makeTempDir(t)
  const agyGoodRoot = path.join(tmp, 'agy-good')
  const agyCorruptRoot = path.join(tmp, 'agy-corrupt')
  const codexRoot = path.join(tmp, 'codex')
  const claudeRoot = path.join(tmp, 'claude')
  const cachePath = path.join(tmp, 'cache', 'local-logs-v2.json')

  const agyAllowedUuid = '11111111-2222-3333-4444-555555555555'
  const agyUnrequestedUuid = '66666666-7777-8888-9999-aaaaaaaaaaaa'
  const codexAllowedUuid = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff'
  const claudeAllowedUuid = '99999999-8888-7777-6666-555555555555'
  const claudeSummaryOnlyUuid = '77777777-6666-5555-4444-333333333333'

  // Create a real WAL-mode SQLite DB and verify clean vendor directory before scanning.
  fs.mkdirSync(agyGoodRoot, { recursive: true })
  const dbPath = path.join(agyGoodRoot, 'conversation_summaries.db')
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT)')
    const insert = db.prepare('INSERT INTO conversation_summaries (conversation_id, title) VALUES (?, ?)')
    insert.run(agyAllowedUuid, 'Release v0.2.0 Planning')
    insert.run(agyUnrequestedUuid, 'Private Unrequested Conversation')
  } finally {
    db.close()
  }
  const filesBeforeScan = fs.readdirSync(agyGoodRoot).sort()

  // Corrupted SQLite DB must record a non-fatal warning without crashing.
  fs.mkdirSync(agyCorruptRoot, { recursive: true })
  fs.writeFileSync(path.join(agyCorruptRoot, 'conversation_summaries.db'), 'NOT A VALID SQLITE DATABASE!!!', 'utf8')

  // Codex session_index.jsonl: last entry wins.
  writeJsonl(path.join(codexRoot, 'session_index.jsonl'), [
    { id: codexAllowedUuid, thread_name: 'Draft Thread' },
    { id: codexAllowedUuid, thread_name: 'Final Renamed Thread' },
    { id: agyUnrequestedUuid, thread_name: 'Should Be Filtered Out' },
  ])

  // Claude custom-title vs summary-only session.
  writeJsonl(path.join(claudeRoot, 'projects', 'proj-secret-name', `${claudeAllowedUuid}.jsonl`), [
    { type: 'custom-title', sessionId: claudeAllowedUuid, customTitle: 'Refactor Pricing Engine' },
  ])
  writeJsonl(path.join(claudeRoot, 'projects', 'proj-secret-name', `${claudeSummaryOnlyUuid}.jsonl`), [
    { type: 'summary', sessionId: claudeSummaryOnlyUuid, summary: 'Confidential Summary Text' },
  ])

  const allowlist = [
    expectedOwnerKey(agyAllowedUuid),
    expectedOwnerKey(codexAllowedUuid),
    expectedOwnerKey(claudeAllowedUuid),
    expectedOwnerKey(claudeSummaryOnlyUuid),
  ]

  const roots = {
    claude: [{ dir: claudeRoot }],
    codex: [{ dir: codexRoot }],
    agy: [{ dir: agyGoodRoot }, { dir: agyCorruptRoot }],
  }

  // (a) With includeTitles: false, ZERO titles may be written to the cache file.
  scanLocalLogs({ includeUsage: true, includeTitles: false, roots, cachePath })
  const usageOnlyCache = fs.readFileSync(cachePath, 'utf8')
  for (const titleText of [
    'Release v0.2.0 Planning',
    'Private Unrequested Conversation',
    'Final Renamed Thread',
    'Refactor Pricing Engine',
  ]) {
    assert.equal(usageOnlyCache.includes(titleText), false, `usage-only cache leaked title: ${titleText}`)
  }

  // (b) With includeTitles: true and allowlist, ONLY matched titles appear in snapshot and cache file.
  const snapshot = scanLocalLogs({ includeUsage: false, includeTitles: true, ownerKeys: allowlist, roots, cachePath })

  // Scanning WAL-mode SQLite MUST NOT leave -wal or -shm side files in the vendor directory.
  const filesAfterScan = fs.readdirSync(agyGoodRoot).sort()
  assert.deepEqual(filesAfterScan, filesBeforeScan)
  assert.equal(
    filesAfterScan.some((name) => name.endsWith('-wal') || name.endsWith('-shm')),
    false,
  )

  assert.equal(ownerKey(agyAllowedUuid), expectedOwnerKey(agyAllowedUuid))
  assert.deepEqual(snapshot.titles, {
    [expectedOwnerKey(agyAllowedUuid)]: 'Release v0.2.0 Planning',
    [expectedOwnerKey(codexAllowedUuid)]: 'Final Renamed Thread',
    [expectedOwnerKey(claudeAllowedUuid)]: 'Refactor Pricing Engine',
  })
  assert.ok((snapshot.warnings?.length ?? 0) >= 1)

  // Omitted/empty ownerKeys must return empty titles object.
  const emptyTitles = scanLocalLogs({ includeUsage: false, includeTitles: true, roots, cachePath })
  assert.deepEqual(emptyTitles.titles, {})

  // Privacy invariant: snapshot AND cache MUST NEVER leak raw UUIDs, unrequested titles, Claude summaries, or raw paths.
  const serialized = JSON.stringify(snapshot)
  for (const forbidden of [
    agyAllowedUuid,
    agyUnrequestedUuid,
    codexAllowedUuid,
    claudeAllowedUuid,
    claudeSummaryOnlyUuid,
    'Private Unrequested Conversation',
    'Confidential Summary Text',
    'proj-secret-name',
  ]) {
    assert.equal(serialized.includes(forbidden), false, `snapshot leaked: ${forbidden}`)
  }

  const rawCache = fs.readFileSync(cachePath, 'utf8')
  for (const forbidden of [
    agyAllowedUuid,
    agyUnrequestedUuid,
    codexAllowedUuid,
    claudeAllowedUuid,
    claudeSummaryOnlyUuid,
    'Private Unrequested Conversation',
    'Should Be Filtered Out',
    'Confidential Summary Text',
    'proj-secret-name',
    'conversation_summaries.db',
    'session_index.jsonl',
  ]) {
    assert.equal(rawCache.includes(forbidden), false, `cache leaked: ${forbidden}`)
  }

  // (c) Expanding ownerKeys to include a previously unrequested key still discovers its title cleanly.
  const expanded = scanLocalLogs({
    includeUsage: false,
    includeTitles: true,
    ownerKeys: [...allowlist, expectedOwnerKey(agyUnrequestedUuid)],
    roots,
    cachePath,
  })
  assert.equal(expanded.titles[expectedOwnerKey(agyUnrequestedUuid)], 'Private Unrequested Conversation')
})

test('temporary read failure is never cached permanently as zero and recovers when readable with same (mtimeMs, size)', (t) => {
  const tmp = makeTempDir(t)
  const codexRoot = path.join(tmp, 'codex')
  const cachePath = path.join(tmp, 'cache', 'recovery-cache.json')
  const filePath = path.join(codexRoot, 'sessions', '2026', '10', '06', 'rollout.jsonl.zst')
  const ts = '2026-10-06T09:00:00.000Z'

  const validBuf = writeJsonlZst(filePath, [
    { timestamp: ts, type: 'turn_context', payload: { model: 'gpt-6.3-astra' } },
    {
      timestamp: ts,
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          last_usage_includes_reasoning: true,
          last_token_usage: { input_tokens: 888, output_tokens: 44 },
          total_token_usage: { input_tokens: 888, output_tokens: 44 },
        },
      },
    },
  ])
  const fixedTime = new Date('2026-10-06T09:05:00.000Z')

  // Simulate unreadable/corrupt file with the EXACT same byte length and mtimeMs as the valid file.
  fs.writeFileSync(filePath, Buffer.alloc(validBuf.length, 0xff))
  fs.utimesSync(filePath, fixedTime, fixedTime)

  const roots = { codex: [{ dir: codexRoot }] }
  const failed = scanLocalLogs({ includeUsage: true, includeTitles: false, roots, cachePath })
  assert.equal(failed.buckets.length, 0)
  assert.equal(failed.coverage.codex?.filesSkipped, 1)
  assert.ok((failed.warnings?.length ?? 0) >= 1)

  // Restore valid file with identical (size, mtimeMs): must NOT hit a poisoned zero-usage cache entry!
  fs.writeFileSync(filePath, validBuf)
  fs.utimesSync(filePath, fixedTime, fixedTime)

  const recovered = scanLocalLogs({ includeUsage: true, includeTitles: false, roots, cachePath })
  assert.equal(recovered.coverage.codex?.filesSkipped, 0)
  assert.equal(recovered.buckets.length, 1)
  assert.equal(recovered.buckets[0].usage.inputTokens, 888)
  assert.equal(recovered.buckets[0].usage.outputTokens, 44)
})

test('time-budgeted scan checkpoints progress with partial: true and converges on subsequent pass', (t) => {
  const tmp = makeTempDir(t)
  const agyRoot = path.join(tmp, 'agy')
  const cachePath = path.join(tmp, 'cache', 'budget-cache.json')

  for (let i = 0; i < 4; i += 1) {
    const file = path.join(agyRoot, 'brain', `conv-${i}`, '.system_generated', 'logs', 'transcript.jsonl')
    writeJsonl(file, [
      {
        type: 'PLANNER_RESPONSE',
        created_at: `2026-10-06T1${i}:00:00.000Z`,
        model: 'gemini-4-carbon',
        input_tokens: 100,
        cache_read_tokens: 0,
        output_tokens: 10,
      },
    ])
  }

  const roots = { agy: [{ dir: agyRoot }] }
  const first = scanLocalLogs({ includeUsage: true, includeTitles: false, roots, cachePath, budgetMs: 0 })
  assert.equal(first.partial, true)
  // Budget-deferred files MUST be counted in filesRemaining, NEVER misclassified as unreadable filesSkipped.
  assert.ok((first.coverage.agy?.filesRemaining ?? 0) > 0)
  assert.equal(first.coverage.agy?.filesSkipped, 0)

  const second = scanLocalLogs({ includeUsage: true, includeTitles: false, roots, cachePath, budgetMs: 15_000 })
  assert.equal(second.partial, false)
  assert.equal(second.coverage.agy?.filesRemaining ?? 0, 0)
  assert.equal(second.coverage.agy?.filesSkipped, 0)
  assert.equal(
    second.buckets.reduce((sum, b) => sum + b.requests, 0),
    4,
  )
  assert.equal(
    second.buckets.reduce((sum, b) => sum + b.usage.inputTokens, 0),
    400,
  )
})

test('createLocalLogsService auto-continues partial scans until complete and cancels pending passes on opt-out', async () => {
  let passes = 0
  const makeSnapshot = (partial: boolean, remaining: number): LocalLogsSnapshot => ({
    version: LOCAL_LOGS_PROTOCOL_VERSION,
    scannedAt: '2026-10-10T00:00:00.000Z',
    partial,
    buckets: [],
    titles: {},
    coverage: {
      agy: {
        filesSeen: 3,
        filesRead: 3 - remaining,
        filesSkipped: 0,
        ...(remaining > 0 ? { filesRemaining: remaining } : {}),
      },
    },
  })

  const convergingClient: LocalLogsClient = {
    request: async () => {
      throw new Error('unused')
    },
    scan: async () => {
      passes += 1
      return passes < 3 ? makeSnapshot(true, 3 - passes) : makeSnapshot(false, 0)
    },
    abortAll: async () => {},
    clearCache: () => {},
  }

  const service = createLocalLogsService(convergingClient, { continueDelayMs: 10, refreshWaitMs: 0 })
  const initial = await service.getUsage(false, [])
  assert.equal(initial.enabled, true)
  assert.equal(initial.scanning, true)

  // Wait for auto-continuation passes to converge cleanly to partial: false without manual refresh calls.
  let latest = initial
  for (let i = 0; i < 40; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 15))
    latest = await service.getUsage(false, [])
    if (!latest.scanning && latest.snapshot?.partial === false) break
  }
  assert.equal(passes, 3)
  assert.equal(latest.scanning, false)
  assert.equal(latest.snapshot?.partial, false)

  // Opt-out while a continuation timer is scheduled MUST cancel further passes and wipe disk cache.
  let optOutScans = 0
  let optOutClears = 0
  const optOutClient: LocalLogsClient = {
    request: async () => {
      throw new Error('unused')
    },
    scan: async () => {
      optOutScans += 1
      return makeSnapshot(true, 2)
    },
    abortAll: async () => {},
    clearCache: () => {
      optOutClears += 1
    },
  }
  const cancellable = createLocalLogsService(optOutClient, { continueDelayMs: 50, refreshWaitMs: 0 })
  await cancellable.getUsage(false, [])
  // Wait for pass 1 to finish and schedule pass 2, then opt out before pass 2 fires.
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(optOutScans, 1)
  await cancellable.onSettingsChanged({ localLogsUsage: false, localLogsTitles: false })
  await new Promise((resolve) => setTimeout(resolve, 90))
  assert.equal(optOutScans, 1)
  assert.equal(optOutClears, 1)
})

test('Codex fork with re-stamped timestamps deduplicates accurately across both mtime orders and keeps earliest timestamp', (t) => {
  const parentTs1 = '2026-10-01T10:00:00.000Z'
  const parentTs2 = '2026-10-01T10:30:00.000Z'
  const restampedForkTs2 = '2026-10-01T12:30:00.000Z'
  const newForkTs3 = '2026-10-01T13:00:00.000Z'
  const parentId = 'codex-restamp-parent-1'
  const forkId = 'codex-restamp-fork-2'

  for (const order of ['parent-newer', 'fork-newer'] as const) {
    const tmp = makeTempDir(t)
    const codexRoot = path.join(tmp, 'codex')
    const parentFile = path.join(codexRoot, 'sessions', '2026', '10', '01', 'parent.jsonl')
    const forkFile = path.join(codexRoot, 'sessions', '2026', '10', '01', 'fork.jsonl')

    writeJsonl(parentFile, [
      { timestamp: parentTs1, type: 'session_meta', payload: { id: parentId } },
      { timestamp: parentTs1, type: 'turn_context', payload: { model: 'gpt-6.3-astra' } },
      {
        timestamp: parentTs1,
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            last_usage_includes_reasoning: true,
            last_token_usage: { input_tokens: 1000, output_tokens: 100 },
            total_token_usage: { input_tokens: 1000, output_tokens: 100 },
          },
        },
      },
      {
        timestamp: parentTs2,
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            last_usage_includes_reasoning: true,
            last_token_usage: { input_tokens: 250, output_tokens: 25 },
            total_token_usage: { input_tokens: 1250, output_tokens: 125 },
          },
        },
      },
    ])

    // Fork copies cumulative 1250 with a RE-STAMPED timestamp (and without the 1000 predecessor), then adds +100 -> 1350.
    writeJsonl(forkFile, [
      { timestamp: restampedForkTs2, type: 'session_meta', payload: { id: forkId, forked_from_id: parentId } },
      { timestamp: restampedForkTs2, type: 'turn_context', payload: { model: 'gpt-6.3-astra' } },
      {
        timestamp: restampedForkTs2,
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            last_usage_includes_reasoning: true,
            last_token_usage: { input_tokens: 250, output_tokens: 25 },
            total_token_usage: { input_tokens: 1250, output_tokens: 125 },
          },
        },
      },
      {
        timestamp: newForkTs3,
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            last_usage_includes_reasoning: true,
            last_token_usage: { input_tokens: 100, output_tokens: 10 },
            total_token_usage: { input_tokens: 1350, output_tokens: 135 },
          },
        },
      },
    ])

    const older = new Date('2026-10-01T14:00:00.000Z')
    const newer = new Date('2026-10-01T15:00:00.000Z')
    fs.utimesSync(parentFile, older, order === 'parent-newer' ? newer : older)
    fs.utimesSync(forkFile, older, order === 'fork-newer' ? newer : older)

    const snapshot = scanLocalLogs({
      includeUsage: true,
      includeTitles: false,
      roots: { codex: [{ dir: codexRoot }] },
      cachePath: null,
    })
    const totalIn = snapshot.buckets.reduce((sum, b) => sum + b.usage.inputTokens, 0)
    const totalOut = snapshot.buckets.reduce((sum, b) => sum + b.usage.outputTokens, 0)
    assert.equal(totalIn, 1350, `${order}: expected 1350 inputTokens, got ${totalIn}`)
    assert.equal(totalOut, 135, `${order}: expected 135 outputTokens, got ${totalOut}`)

    // Re-stamped collision slot (12:30Z) must NOT appear; earliest parent slot (10:30Z) must win.
    const slots = snapshot.buckets.map((b) => b.slot).sort((a, b) => a - b)
    assert.deepEqual(slots, [slotOf(parentTs1), slotOf(parentTs2), slotOf(newForkTs3)], order)
  }
})

test('opt-out kills an in-flight child scanner before clearing cache so the cache file is never recreated', async (t) => {
  const tmp = makeTempDir(t)
  const cacheFile = path.join(tmp, 'cache', 'active-child-cache.json')
  const slowChild = path.join(tmp, 'slow-child.mjs')
  // Child waits 150ms before attempting to write the cache file; abortAll() on opt-out must terminate it first.
  fs.writeFileSync(
    slowChild,
    [
      "import fs from 'node:fs'",
      "import path from 'node:path'",
      'setTimeout(() => {',
      '  const target = process.env.SIDELIT_WEB_LOCAL_LOGS_CACHE',
      '  if (target) {',
      '    fs.mkdirSync(path.dirname(target), { recursive: true })',
      '    fs.writeFileSync(target, JSON.stringify({ recreated: true }))',
      '  }',
      '  process.stdout.write(JSON.stringify({ version: 1, ok: true, data: { version: 1, scannedAt: new Date().toISOString(), partial: false, buckets: [], titles: {}, coverage: {} } }))',
      '}, 150)',
    ].join('\n'),
    'utf8',
  )

  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    SIDELIT_WEB_LOCAL_LOGS_CACHE: cacheFile,
  }
  const client = createLocalLogsClient({ entryPath: slowChild, timeoutMs: 5_000 })
  const service = createLocalLogsService(client, { refreshWaitMs: 0, env })

  const started = await service.getUsage(true, [])
  assert.equal(started.scanning, true)
  // Opt out while the child process is still running.
  await service.onSettingsChanged({ localLogsUsage: false, localLogsTitles: false })
  // Wait past the child's 150ms timer to prove it was killed and did not recreate the cache.
  await new Promise((resolve) => setTimeout(resolve, 250))
  assert.equal(fs.existsSync(cacheFile), false)
})

test('revoking WSL targets in onSettingsChanged immediately clears stale WSL usage buckets and titles', async () => {
  const wslTarget = { distro: 'D', agents: ['codex' as const] }
  const key = expectedOwnerKey('wsl-session-uuid-1')
  const fakeClient: LocalLogsClient = {
    request: async () => {
      throw new Error('unused')
    },
    scan: async (input) => {
      const hasWsl = (input?.wslTargets?.length ?? 0) > 0
      return {
        version: LOCAL_LOGS_PROTOCOL_VERSION,
        scannedAt: '2026-10-10T00:00:00.000Z',
        partial: false,
        buckets: hasWsl
          ? [
              {
                slot: slotOf('2026-10-10T00:00:00.000Z'),
                agent: 'codex',
                model: 'gpt-6.3-astra',
                env: 'wsl:D',
                usage: { inputTokens: 500, outputTokens: 50 },
                requests: 1,
              },
            ]
          : [],
        titles: hasWsl ? { [key]: 'WSL Distro D Thread' } : {},
        coverage: {},
      }
    },
    clearCache: () => {},
    abortAll: async () => {},
  }

  const service = createLocalLogsService(fakeClient, { refreshWaitMs: 200 })
  const withWsl = await service.getUsage(true, [wslTarget])
  assert.equal(withWsl.snapshot?.buckets.length, 1)
  assert.equal(withWsl.snapshot?.buckets[0].env, 'wsl:D')

  // Populate matched WSL titles via background title scan.
  service.getMatchedTitles([key], [wslTarget])
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(service.getMatchedTitles([key], [wslTarget])[key], 'WSL Distro D Thread')

  // Revoke WSL distro D -> stale WSL buckets and titles must vanish immediately.
  await service.onSettingsChanged({ localLogsUsage: true, localLogsTitles: true, wslDistros: [] })
  assert.deepEqual(service.getMatchedTitles([key], []), {})
  const afterRevoke = await service.getUsage(false, [])
  assert.equal(afterRevoke.snapshot?.buckets.some((b) => b.env === 'wsl:D') ?? false, false)
})

test('usage-only scan preserves cached titles and UTF-8 BOM on line 1 is parsed cleanly', (t) => {
  const tmp = makeTempDir(t)
  const codexRoot = path.join(tmp, 'codex')
  const agyRoot = path.join(tmp, 'agy')
  const cachePath = path.join(tmp, 'cache', 'preserve-titles.json')
  const codexId = 'codex-preserve-1111'
  const key = expectedOwnerKey(codexId)
  const ts = '2026-10-12T10:00:00.000Z'

  writeJsonl(path.join(codexRoot, 'session_index.jsonl'), [{ id: codexId, thread_name: 'Preserved Host Title' }])

  // Prefix line 1 of transcript.jsonl with a UTF-8 BOM (\uFEFF).
  const bomFile = path.join(agyRoot, 'brain', 'conv-bom', '.system_generated', 'logs', 'transcript.jsonl')
  fs.mkdirSync(path.dirname(bomFile), { recursive: true })
  fs.writeFileSync(
    bomFile,
    `\uFEFF${JSON.stringify({
      type: 'PLANNER_RESPONSE',
      created_at: ts,
      model: 'gemini-4-neon',
      input_tokens: 321,
      cache_read_tokens: 100,
      output_tokens: 45,
    })}\n`,
    'utf8',
  )

  const roots = { codex: [{ dir: codexRoot }], agy: [{ dir: agyRoot }] }
  const firstTitles = scanLocalLogs({ includeUsage: false, includeTitles: true, ownerKeys: [key], roots, cachePath })
  assert.equal(firstTitles.titles[key], 'Preserved Host Title')
  assert.equal(fs.readFileSync(cachePath, 'utf8').includes('Preserved Host Title'), true)

  // Routine usage-only scan MUST NOT strip cached titles, and MUST parse the BOM-prefixed line 1.
  const usageSnap = scanLocalLogs({ includeUsage: true, includeTitles: false, roots, cachePath })
  assert.equal(usageSnap.buckets.length, 1)
  assert.equal(usageSnap.buckets[0].usage.inputTokens, 421)
  assert.equal(usageSnap.buckets[0].usage.outputTokens, 45)
  assert.equal(fs.readFileSync(cachePath, 'utf8').includes('Preserved Host Title'), true)

  const secondTitles = scanLocalLogs({ includeUsage: false, includeTitles: true, ownerKeys: [key], roots, cachePath })
  assert.equal(secondTitles.titles[key], 'Preserved Host Title')
})

test('concurrent usage and title client scans serialize cache writes without clobbering each other, and disabling usage alone purges cached usage', async (t) => {
  const tmp = makeTempDir(t)
  const fakeHome = path.join(tmp, 'home')
  const claudeDir = path.join(tmp, 'claude')
  const codexDir = path.join(tmp, 'codex')
  const agyDir = path.join(tmp, 'agy')
  const cacheFile = path.join(tmp, 'cache', 'serialized-v2.json')
  fs.mkdirSync(fakeHome, { recursive: true })
  fs.mkdirSync(claudeDir, { recursive: true })
  fs.mkdirSync(codexDir, { recursive: true })
  fs.mkdirSync(agyDir, { recursive: true })

  const codexId = 'aaaaaaaa-1111-2222-3333-444444444444'
  const key = expectedOwnerKey(codexId)
  const ts = '2026-10-12T11:00:00.000Z'

  writeJsonl(path.join(codexDir, 'sessions', '2026', '10', '12', 'rollout.jsonl'), [
    { timestamp: ts, type: 'turn_context', payload: { model: 'gpt-6.3-astra' } },
    {
      timestamp: ts,
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          last_usage_includes_reasoning: true,
          last_token_usage: { input_tokens: 654, output_tokens: 32 },
          total_token_usage: { input_tokens: 654, output_tokens: 32 },
        },
      },
    },
  ])
  writeJsonl(path.join(codexDir, 'session_index.jsonl'), [{ id: codexId, thread_name: 'Concurrent Serialized Title' }])

  const env = isolatedChildEnv({ home: fakeHome, claude: claudeDir, codex: codexDir, agy: agyDir, cacheFile })
  const client = createLocalLogsClient()

  const [usageSnap, titlesSnap] = await Promise.all([
    client.scan({ includeUsage: true, includeTitles: false }, { env }),
    client.scan({ includeUsage: false, includeTitles: true, ownerKeys: [key] }, { env }),
  ])
  assert.equal(usageSnap.buckets.length, 1)
  assert.equal(usageSnap.buckets[0].usage.inputTokens, 654)
  assert.equal(titlesSnap.titles[key], 'Concurrent Serialized Title')

  // Both cached usage and cached title must coexist intact in local-logs-v2.json.
  const combinedCache = fs.readFileSync(cacheFile, 'utf8')
  assert.equal(combinedCache.includes('Concurrent Serialized Title'), true)
  assert.equal(combinedCache.includes('654'), true)

  // Disabling ONLY localLogsUsage (while localLogsTitles stays true) purges cached usage while preserving titles.
  const service = createLocalLogsService(client, { env })
  await service.onSettingsChanged({ localLogsUsage: false, localLogsTitles: true })
  const afterPurge = fs.readFileSync(cacheFile, 'utf8')
  const parsedCache = JSON.parse(afterPurge) as { entries?: Record<string, { kind?: string }> }
  assert.equal(
    Object.values(parsedCache.entries ?? {}).some((entry) => entry.kind === 'codex' || entry.kind === 'agy'),
    false,
  )
  assert.equal(afterPurge.includes('Concurrent Serialized Title'), true)
})

test('LocalLogsService.close() aborts active child scans and cancels scheduled continuation passes', async (t) => {
  const tmp = makeTempDir(t)
  const cacheFile = path.join(tmp, 'cache', 'close-cache.json')
  const slowChild = path.join(tmp, 'slow-close.mjs')
  fs.writeFileSync(
    slowChild,
    [
      "import fs from 'node:fs'",
      "import path from 'node:path'",
      'setTimeout(() => {',
      '  const target = process.env.SIDELIT_WEB_LOCAL_LOGS_CACHE',
      '  if (target) {',
      '    fs.mkdirSync(path.dirname(target), { recursive: true })',
      '    fs.writeFileSync(target, JSON.stringify({ orphaned: true }))',
      '  }',
      '  process.stdout.write(JSON.stringify({ version: 1, ok: true, data: { version: 1, scannedAt: new Date().toISOString(), partial: true, buckets: [], titles: {}, coverage: {} } }))',
      '}, 150)',
    ].join('\n'),
    'utf8',
  )

  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    SIDELIT_WEB_LOCAL_LOGS_CACHE: cacheFile,
  }
  const childClient = createLocalLogsClient({ entryPath: slowChild, timeoutMs: 5_000 })
  const childService = createLocalLogsService(childClient, { refreshWaitMs: 0, env })
  await childService.getUsage(true, [])
  await childService.close?.()
  await new Promise((resolve) => setTimeout(resolve, 250))
  assert.equal(fs.existsSync(cacheFile), false)

  // Also verify scheduled continuation timer is cancelled on close().
  let scanCount = 0
  const partialClient: LocalLogsClient = {
    request: async () => {
      throw new Error('unused')
    },
    scan: async () => {
      scanCount += 1
      return {
        version: LOCAL_LOGS_PROTOCOL_VERSION,
        scannedAt: '2026-10-12T00:00:00.000Z',
        partial: true,
        buckets: [],
        titles: {},
        coverage: {},
      }
    },
    abortAll: async () => {},
    clearCache: () => {},
  }
  const contService = createLocalLogsService(partialClient, { continueDelayMs: 50, refreshWaitMs: 0 })
  await contService.getUsage(false, [])
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(scanCount, 1)
  await contService.close?.()
  await new Promise((resolve) => setTimeout(resolve, 90))
  assert.equal(scanCount, 1)
})

test('title-only scan on Claude JSONL never caches usage records while still returning allowlisted titles', (t) => {
  const tmp = makeTempDir(t)
  const claudeRoot = path.join(tmp, 'claude')
  const cachePath = path.join(tmp, 'cache', 'claude-title-only.json')
  const sessionId = 'claude-privacy-uuid-1234'
  const key = expectedOwnerKey(sessionId)

  writeJsonl(path.join(claudeRoot, 'projects', 'proj-p', `${sessionId}.jsonl`), [
    {
      type: 'assistant',
      timestamp: '2026-10-12T12:00:00.000Z',
      requestId: 'req-priv-1',
      message: {
        id: 'msg-priv-1',
        model: 'claude-opus-5-6',
        usage: { input_tokens: 7_654_321, output_tokens: 98_765 },
      },
    },
    { type: 'custom-title', sessionId, customTitle: 'Privacy Checked Title' },
  ])

  const snapshot = scanLocalLogs({
    includeUsage: false,
    includeTitles: true,
    ownerKeys: [key],
    roots: { claude: [{ dir: claudeRoot }] },
    cachePath,
  })
  assert.equal(snapshot.titles[key], 'Privacy Checked Title')
  assert.equal(snapshot.buckets.length, 0)

  const rawCache = fs.readFileSync(cachePath, 'utf8')
  assert.equal(rawCache.includes('7654321'), false)
  assert.equal(rawCache.includes('98765'), false)
  const parsed = JSON.parse(rawCache) as {
    entries?: Record<string, { kind?: string; records?: unknown[]; usagePurged?: boolean }>
  }
  for (const entry of Object.values(parsed.entries ?? {})) {
    if (entry.kind === 'claude') {
      assert.deepEqual(entry.records, [])
      assert.equal(entry.usagePurged, true)
    }
  }
})

test('unrelated settings edits in standalone mode do not abort an active Usage scan', async () => {
  let abortCalls = 0
  let releaseScan!: () => void
  const gate = new Promise<void>((resolve) => {
    releaseScan = resolve
  })
  const fakeClient: LocalLogsClient = {
    request: async () => {
      throw new Error('unused')
    },
    scan: async () => {
      await gate
      return {
        version: LOCAL_LOGS_PROTOCOL_VERSION,
        scannedAt: '2026-10-12T12:00:00.000Z',
        partial: false,
        buckets: [
          {
            slot: slotOf('2026-10-12T12:00:00.000Z'),
            agent: 'claude',
            model: 'claude-opus-5-6',
            usage: { inputTokens: 1000, outputTokens: 100 },
            requests: 1,
          },
        ],
        titles: {},
        coverage: {},
      }
    },
    abortAll: async () => {
      abortCalls += 1
    },
    clearCache: () => {},
  }

  const service = createLocalLogsService(fakeClient, { refreshWaitMs: 0 })
  // Establish standalone baseline (usage ON, titles OFF).
  await service.onSettingsChanged({ localLogsUsage: true, localLogsTitles: false, wslDistros: [] })

  const started = await service.getUsage(true, [])
  assert.equal(started.scanning, true)

  // Theme/lang edit sends unchanged localLogsUsage/localLogsTitles/wslDistros -> MUST NOT abort active scan.
  await service.onSettingsChanged({ localLogsUsage: true, localLogsTitles: false, wslDistros: [] })
  assert.equal(abortCalls, 0)

  releaseScan()
  await new Promise((resolve) => setTimeout(resolve, 20))
  const finished = await service.getUsage(false, [])
  assert.equal(finished.scanning, false)
  assert.equal(finished.snapshot?.buckets.length, 1)
  assert.equal(finished.snapshot?.buckets[0].usage.inputTokens, 1000)
})

test('discoverRoots skips symlinks in WSL /home so a link cannot escape outside /home', (t) => {
  const tmp = makeTempDir(t)
  const emptyHome = path.join(tmp, 'empty-home')
  const wslBase = path.join(tmp, 'wsl-unc')
  const wslHomeDir = path.join(wslBase, 'Ubuntu-24.04', 'home')
  const outsideTarget = path.join(tmp, 'outside-root')

  fs.mkdirSync(emptyHome, { recursive: true })
  fs.mkdirSync(wslHomeDir, { recursive: true })
  fs.mkdirSync(path.join(outsideTarget, '.gemini', 'antigravity'), { recursive: true })

  // Use a directory junction on win32 (works without elevated privileges) and dir symlink on POSIX.
  fs.symlinkSync(outsideTarget, path.join(wslHomeDir, 'evil'), process.platform === 'win32' ? 'junction' : 'dir')

  const roots = discoverRoots({
    platform: 'win32',
    homeDir: emptyHome,
    env: {},
    username: 'evil',
    wslUncBases: [wslBase],
    wslTargets: [{ distro: 'Ubuntu-24.04', agents: ['agy'] }],
  })
  assert.deepEqual(roots.agy, [])
})

test('wslTargets enforces per-distro and per-agent consent and never scans /root', (t) => {
  const tmp = makeTempDir(t)
  const emptyHome = path.join(tmp, 'empty-home')
  const wslBase = path.join(tmp, 'wsl-unc')
  const userHome = path.join(wslBase, 'Ubuntu-24.04', 'home', 'devuser')
  const rootHome = path.join(wslBase, 'Ubuntu-24.04', 'root')

  fs.mkdirSync(emptyHome, { recursive: true })
  fs.mkdirSync(path.join(userHome, '.claude'), { recursive: true })
  fs.mkdirSync(path.join(userHome, '.codex'), { recursive: true })
  fs.mkdirSync(path.join(userHome, '.gemini', 'antigravity'), { recursive: true })
  fs.mkdirSync(path.join(rootHome, '.gemini', 'antigravity'), { recursive: true })

  const roots = discoverRoots({
    platform: 'win32',
    homeDir: emptyHome,
    env: {},
    username: 'devuser',
    wslUncBases: [wslBase],
    wslTargets: [{ distro: 'Ubuntu-24.04', agents: ['agy'] }],
  })

  assert.equal(roots.claude.length, 0)
  assert.equal(roots.codex.length, 0)
  assert.equal(roots.agy.length, 1)
  assert.equal(roots.agy[0].env, 'wsl:Ubuntu-24.04')
  assert.equal(roots.agy[0].dir.includes('devuser'), true)
  assert.equal(roots.agy[0].dir.includes(`${path.sep}root${path.sep}`), false)
})

test('malformed and out-of-range timestamps are skipped safely without crashing', (t) => {
  const tmp = makeTempDir(t)
  const agyRoot = path.join(tmp, 'agy')
  const validTs = '2026-10-06T12:00:00.000Z'

  writeJsonl(path.join(agyRoot, 'brain', 'conv-bad-ts', '.system_generated', 'logs', 'transcript.jsonl'), [
    { type: 'PLANNER_RESPONSE', created_at: 1e17, model: 'gemini-4-neon', input_tokens: 50, output_tokens: 5 },
    { type: 'PLANNER_RESPONSE', created_at: -1000, model: 'gemini-4-neon', input_tokens: 50, output_tokens: 5 },
    { type: 'PLANNER_RESPONSE', created_at: Number.NaN, model: 'gemini-4-neon', input_tokens: 50, output_tokens: 5 },
    { type: 'PLANNER_RESPONSE', created_at: 'not-a-date', model: 'gemini-4-neon', input_tokens: 50, output_tokens: 5 },
    {
      type: 'PLANNER_RESPONSE',
      created_at: '1999-12-31T00:00:00.000Z',
      model: 'gemini-4-neon',
      input_tokens: 50,
      output_tokens: 5,
    },
    {
      type: 'PLANNER_RESPONSE',
      created_at: '2099-01-01T00:00:00.000Z',
      model: 'gemini-4-neon',
      input_tokens: 50,
      output_tokens: 5,
    },
    {
      type: 'PLANNER_RESPONSE',
      created_at: validTs,
      model: 'gemini-4-neon',
      input_tokens: 123,
      cache_read_tokens: 0,
      output_tokens: 7,
    },
  ])

  const snapshot = scanLocalLogs({
    includeUsage: true,
    includeTitles: false,
    roots: { agy: [{ dir: agyRoot }] },
    cachePath: null,
  })
  assert.equal(snapshot.buckets.length, 1)
  assert.equal(snapshot.buckets[0].slot, slotOf(validTs))
  assert.equal(snapshot.buckets[0].usage.inputTokens, 123)
  assert.equal(snapshot.buckets[0].usage.outputTokens, 7)
})

test('child-process IPC round-trips unified LocalLogsRequest via SIDELIT_WEB_LOCAL_LOGS_CACHE and supports clearCache', async (t) => {
  const tmp = makeTempDir(t)
  const fakeHome = path.join(tmp, 'home')
  const claudeDir = path.join(tmp, 'claude')
  const codexDir = path.join(tmp, 'codex')
  const agyDir = path.join(tmp, 'agy')
  const cacheFile = path.join(tmp, 'cache', 'ipc-v2.json')
  fs.mkdirSync(fakeHome, { recursive: true })
  fs.mkdirSync(claudeDir, { recursive: true })
  fs.mkdirSync(codexDir, { recursive: true })
  fs.mkdirSync(agyDir, { recursive: true })

  const codexSessionId = '12345678-aaaa-bbbb-cccc-1234567890ab'
  const ts = '2026-10-07T12:00:00.000Z'

  writeJsonl(path.join(codexDir, 'sessions', '2026', '10', '07', 'rollout.jsonl'), [
    { timestamp: ts, type: 'turn_context', payload: { model: 'gpt-6.3-astra' } },
    {
      timestamp: ts,
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          last_usage_includes_reasoning: true,
          last_token_usage: { input_tokens: 777, cached_input_tokens: 222, output_tokens: 33 },
          total_token_usage: { input_tokens: 777, cached_input_tokens: 222, output_tokens: 33 },
        },
      },
    },
  ])
  writeJsonl(path.join(codexDir, 'session_index.jsonl'), [{ id: codexSessionId, thread_name: 'IPC Verified Thread' }])

  const env = isolatedChildEnv({ home: fakeHome, claude: claudeDir, codex: codexDir, agy: agyDir, cacheFile })
  const key = expectedOwnerKey(codexSessionId)

  const res = await execLocalLogsRequest(
    {
      version: LOCAL_LOGS_PROTOCOL_VERSION,
      includeUsage: true,
      includeTitles: true,
      ownerKeys: [key],
    },
    { env },
  )
  assert.equal(res.version, LOCAL_LOGS_PROTOCOL_VERSION)
  assert.equal(res.ok, true)
  if (!res.ok) assert.fail('expected ok response')
  assert.equal(res.data.partial, false)
  assert.equal(res.data.buckets.length, 1)
  assert.equal(res.data.buckets[0].usage.inputTokens, 777)
  assert.equal(res.data.buckets[0].requests, 1)
  assert.equal(res.data.titles[key], 'IPC Verified Thread')
  assert.equal(JSON.stringify(res.data).includes(codexSessionId), false)
  assert.equal(fs.existsSync(cacheFile), true)

  const client = createLocalLogsClient()
  const viaClient = await client.scan({ includeUsage: true, includeTitles: true, ownerKeys: [key] }, { env })
  assert.equal(viaClient.titles[key], 'IPC Verified Thread')

  clearLocalLogsCache(env)
  assert.equal(fs.existsSync(cacheFile), false)

  // Unsupported protocol version returns a structured error envelope without throwing.
  const badRes = handleLocalLogsRequest({ version: 99, includeUsage: true, includeTitles: false })
  assert.equal(badRes.version, LOCAL_LOGS_PROTOCOL_VERSION)
  assert.equal(badRes.ok, false)
})
