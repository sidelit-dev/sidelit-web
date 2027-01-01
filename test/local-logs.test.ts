// Contract tests for unified SQLite local-logs catalog, privacy, proven call chains, lazy transcripts, and IPC.
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import zlib from 'node:zlib'
import { purgeLocalLogsCache } from '../server/local-logs/cache.ts'
import { createLocalLogsClient, type LocalLogsClient } from '../server/local-logs/client.ts'
import { handleLocalLogsRequest } from '../server/local-logs/index.ts'
import { discoverRoots } from '../server/local-logs/paths.ts'
import * as scannerModule from '../server/local-logs/scanner.ts'
import { createLocalLogsService } from '../server/local-logs/service.ts'
import { cleanAgyUserInput, readNativeSwarm, readNativeTranscript } from '../server/local-logs/transcripts.ts'
import type { WslTarget } from '../shared/contract.ts'
import {
  type ListedNativeSession,
  LOCAL_LOGS_PROTOCOL_VERSION,
  type LocalLogsSnapshot,
  type LocalLogsStreamFrame,
} from '../shared/local-logs.ts'
import { estimateCost } from '../shared/pricing.ts'
import { buildTurns } from '../shared/turns.ts'

const { ownerKey, scanLocalLogs } = scannerModule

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
  webHome: string
  claude: string
  codex: string
  agy: string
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
    SIDELIT_WEB_HOME: dirs.webHome,
    CLAUDE_CONFIG_DIR: dirs.claude,
    CODEX_HOME: dirs.codex,
    ANTIGRAVITY_DATA_DIR: dirs.agy,
  }
}

test('Claude JSONL deduplicates streaming/subagent rows, skips synthetic rows, preserves cache-write tiers, and tags Haiku >100K high tier', (t) => {
  const tmp = makeTempDir(t)
  const claudeRoot = path.join(tmp, 'claude')
  const catalogPath = path.join(tmp, 'cache', 'catalog-v1.sqlite')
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
    ...earlyStreamRow,
    message: { ...earlyStreamRow.message, usage: { ...earlyStreamRow.message.usage, output_tokens: 50 } },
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
    message: { id: 'msg-synth', model: '<synthetic>', usage: { input_tokens: 99_999, output_tokens: 9_999 } },
  }
  const haikuStandard = {
    type: 'assistant',
    timestamp: ts,
    requestId: 'req-haiku-std',
    message: { id: 'msg-haiku-std', model: 'claude-haiku-5-5', usage: { input_tokens: 50_000, output_tokens: 100 } },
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
  writeJsonl(path.join(claudeRoot, 'projects', 'proj-a', 'session-main', 'subagents', 'agent-fork.jsonl'), [
    finalStreamRow,
  ])

  for (const snapshot of [
    scanLocalLogs({ roots: { claude: [{ dir: claudeRoot }] }, catalogPath }),
    scanLocalLogs({ roots: { claude: [{ dir: claudeRoot }] }, catalogPath }),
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

test('Codex supports .jsonl.zst, re-stamped fork dedup across both mtime orders, baseline reconciliation, and midnight splits', (t) => {
  const parentTs1 = '2026-10-01T23:50:00.000Z'
  const parentTs2 = '2026-10-02T00:05:00.000Z'
  const restampedForkTs2 = '2026-10-02T02:05:00.000Z'
  const newForkTs3 = '2026-10-02T02:20:00.000Z'
  const parentId = '11111111-aaaa-bbbb-cccc-111111111111'
  const forkId = '22222222-aaaa-bbbb-cccc-222222222222'

  for (const order of ['parent-newer', 'fork-newer'] as const) {
    const tmp = makeTempDir(t)
    const codexRoot = path.join(tmp, 'codex')
    const parentFile = path.join(codexRoot, 'sessions', '2026', '10', '01', 'parent.jsonl.zst')
    const forkFile = path.join(codexRoot, 'sessions', '2026', '10', '02', 'fork.jsonl')

    writeJsonlZst(parentFile, [
      { timestamp: '2026-10-01T23:49:00.000Z', type: 'session_meta', payload: { id: parentId, cwd: '/repo' } },
      { timestamp: '2026-10-01T23:49:10.000Z', type: 'turn_context', payload: { model: 'gpt-6.3-astra' } },
      { timestamp: '2026-10-01T23:49:30.000Z', type: 'event_msg', payload: { type: 'token_count', info: null } },
      {
        timestamp: parentTs1,
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            last_usage_includes_reasoning: true,
            last_token_usage: { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 100 },
            total_token_usage: { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 100 },
          },
        },
      },
      // Cumulative jumps 1000 -> 1250 across UTC midnight even with last=50.
      {
        timestamp: parentTs2,
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            last_usage_includes_reasoning: true,
            last_token_usage: { input_tokens: 50, output_tokens: 10 },
            total_token_usage: { input_tokens: 1250, cached_input_tokens: 650, output_tokens: 125 },
          },
        },
      },
    ])

    writeJsonl(forkFile, [
      {
        timestamp: restampedForkTs2,
        type: 'session_meta',
        payload: { id: forkId, forked_from_id: parentId, cwd: '/repo' },
      },
      { timestamp: restampedForkTs2, type: 'turn_context', payload: { model: 'gpt-6.3-astra' } },
      {
        timestamp: restampedForkTs2,
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            last_usage_includes_reasoning: true,
            last_token_usage: { input_tokens: 50, output_tokens: 10 },
            total_token_usage: { input_tokens: 1250, cached_input_tokens: 650, output_tokens: 125 },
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
            total_token_usage: { input_tokens: 1350, cached_input_tokens: 650, output_tokens: 135 },
          },
        },
      },
    ])

    const older = new Date('2026-10-02T03:00:00.000Z')
    const newer = new Date('2026-10-02T04:00:00.000Z')
    fs.utimesSync(parentFile, older, order === 'parent-newer' ? newer : older)
    fs.utimesSync(forkFile, older, order === 'fork-newer' ? newer : older)

    const snapshot = scanLocalLogs({ roots: { codex: [{ dir: codexRoot }] }, catalogPath: null })
    const totalIn = snapshot.buckets.reduce((sum, b) => sum + b.usage.inputTokens, 0)
    const totalOut = snapshot.buckets.reduce((sum, b) => sum + b.usage.outputTokens, 0)
    assert.equal(totalIn, 1350, `${order}: got ${totalIn}`)
    assert.equal(totalOut, 135, `${order}: got ${totalOut}`)

    const slots = snapshot.buckets.map((b) => b.slot).sort((a, b) => a - b)
    assert.deepEqual(slots, [slotOf(parentTs1), slotOf(parentTs2), slotOf(newForkTs3)], order)
    assert.equal(new Date(slots[0] * SLOT_MS).toISOString().slice(0, 10), '2026-10-01')
    assert.equal(new Date(slots[1] * SLOT_MS).toISOString().slice(0, 10), '2026-10-02')
  }
})

test('catalog-v1.sqlite persists zero raw prompts, replies, or Antigravity preview while preserving explicit vendor titles and WAL safety', (t) => {
  const tmp = makeTempDir(t)
  const claudeRoot = path.join(tmp, 'claude')
  const codexRoot = path.join(tmp, 'codex')
  const agyRoot = path.join(tmp, 'agy')
  const catalogPath = path.join(tmp, 'cache', 'catalog-v1.sqlite')

  const claudeUuid = 'aaaaaaaa-1111-2222-3333-aaaaaaaaaaaa'
  const codexUuid = 'bbbbbbbb-1111-2222-3333-bbbbbbbbbbbb'
  const agyUuid = 'cccccccc-1111-2222-3333-cccccccccccc'
  const ts = '2026-10-10T10:00:00.000Z'

  writeJsonl(path.join(claudeRoot, 'projects', 'proj-privacy', `${claudeUuid}.jsonl`), [
    {
      type: 'user',
      timestamp: ts,
      sessionId: claudeUuid,
      cwd: '/repo/claude',
      message: { role: 'user', content: 'SENTINEL_CLAUDE_PROMPT_999' },
    },
    {
      type: 'assistant',
      timestamp: '2026-10-10T10:00:05.000Z',
      sessionId: claudeUuid,
      requestId: 'req-p1',
      message: {
        id: 'msg-p1',
        model: 'claude-opus-5-6',
        content: [{ type: 'text', text: 'SENTINEL_CLAUDE_REPLY_999' }],
        usage: { input_tokens: 100, output_tokens: 20 },
      },
    },
    { type: 'custom-title', sessionId: claudeUuid, customTitle: 'Vendor Claude Title' },
  ])

  writeJsonl(path.join(codexRoot, 'sessions', '2026', '10', '10', `rollout-${codexUuid}.jsonl`), [
    { timestamp: ts, type: 'session_meta', payload: { id: codexUuid, cwd: '/repo/codex' } },
    { timestamp: ts, type: 'turn_context', payload: { model: 'gpt-6.3-astra' } },
    {
      timestamp: ts,
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'SENTINEL_CODEX_PROMPT_888' }] },
    },
    {
      timestamp: '2026-10-10T10:00:04.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'SENTINEL_CODEX_REPLY_888' }],
      },
    },
    {
      timestamp: '2026-10-10T10:00:05.000Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          last_usage_includes_reasoning: true,
          last_token_usage: { input_tokens: 200, output_tokens: 30 },
          total_token_usage: { input_tokens: 200, output_tokens: 30 },
        },
      },
    },
  ])
  writeJsonl(path.join(codexRoot, 'session_index.jsonl'), [{ id: codexUuid, thread_name: 'Vendor Codex Title' }])

  fs.mkdirSync(agyRoot, { recursive: true })
  const dbPath = path.join(agyRoot, 'conversation_summaries.db')
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('PRAGMA journal_mode = WAL')
    db.exec(
      'CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, workspace_uris TEXT, parent_conversation_id TEXT)',
    )
    db.prepare(
      'INSERT INTO conversation_summaries (conversation_id, title, preview, workspace_uris, parent_conversation_id) VALUES (?, ?, ?, ?, ?)',
    ).run(agyUuid, 'Vendor Agy Title', 'SENTINEL_AGY_PREVIEW_777', JSON.stringify(['file:///tmp/agy-repo']), null)
  } finally {
    db.close()
  }
  // Prefix Antigravity transcript line 1 with UTF-8 BOM and include one row without tokens.
  const agyTranscript = path.join(agyRoot, 'brain', agyUuid, '.system_generated', 'logs', 'transcript.jsonl')
  fs.mkdirSync(path.dirname(agyTranscript), { recursive: true })
  fs.writeFileSync(
    agyTranscript,
    `\uFEFF${[
      JSON.stringify({ type: 'USER_INPUT', created_at: ts, content: 'SENTINEL_AGY_PROMPT_777' }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: '2026-10-10T10:00:05.000Z',
        model: 'gemini-4-neon',
        content: 'SENTINEL_AGY_REPLY_777',
        input_tokens: 300,
        cache_read_tokens: 100,
        output_tokens: 40,
      }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-10-10T10:00:06.000Z', model: 'gemini-4-neon' }),
    ].join('\n')}\n`,
    'utf8',
  )
  const agyFilesBefore = fs.readdirSync(agyRoot).sort()

  const snapshot = scanLocalLogs({
    roots: { claude: [{ dir: claudeRoot }], codex: [{ dir: codexRoot }], agy: [{ dir: agyRoot }] },
    catalogPath,
  })

  // WAL-safe SQLite copy must leave ZERO -wal/-shm side files in vendor dir.
  assert.deepEqual(fs.readdirSync(agyRoot).sort(), agyFilesBefore)
  assert.equal(snapshot.coverage.agy?.rowsWithoutTokens, 1)

  const bySelfKey = new Map(snapshot.sessions.map((s) => [s.selfKey, s]))
  assert.equal(bySelfKey.get(expectedOwnerKey(claudeUuid))?.title, 'Vendor Claude Title')
  assert.equal(bySelfKey.get(expectedOwnerKey(codexUuid))?.title, 'Vendor Codex Title')
  assert.equal(bySelfKey.get(expectedOwnerKey(agyUuid))?.title, 'Vendor Agy Title')
  for (const s of snapshot.sessions) {
    assert.match(s.id, /^nat-[0-9a-f]{16}$/)
  }

  // Raw bytes of catalog-v1.sqlite (+ -wal if present) MUST contain ZERO prompt/reply/preview sentinels.
  const catalogRaw =
    fs.readFileSync(catalogPath).toString('latin1') +
    (fs.existsSync(`${catalogPath}-wal`) ? fs.readFileSync(`${catalogPath}-wal`).toString('latin1') : '')
  const snapshotJson = JSON.stringify(snapshot)

  for (const secret of [
    'SENTINEL_CLAUDE_PROMPT_999',
    'SENTINEL_CLAUDE_REPLY_999',
    'SENTINEL_CODEX_PROMPT_888',
    'SENTINEL_CODEX_REPLY_888',
    'SENTINEL_AGY_PREVIEW_777',
    'SENTINEL_AGY_PROMPT_777',
    'SENTINEL_AGY_REPLY_777',
  ]) {
    assert.equal(catalogRaw.includes(secret), false, `catalog SQLite persisted raw content: ${secret}`)
    assert.equal(snapshotJson.includes(secret), false, `snapshot leaked raw content: ${secret}`)
  }
  for (const rawUuid of [claudeUuid, codexUuid, agyUuid]) {
    assert.equal(snapshotJson.includes(rawUuid), false, `snapshot leaked raw UUID: ${rawUuid}`)
  }
  for (const vendorTitle of ['Vendor Claude Title', 'Vendor Codex Title', 'Vendor Agy Title']) {
    assert.equal(catalogRaw.includes(vendorTitle), true, `expected vendor title in catalog: ${vendorTitle}`)
  }
})

test('scanner extracts all 4 proven parent-link mechanisms, separates Codex forkedFrom, and decodes Antigravity workspace_uris', (t) => {
  const tmp = makeTempDir(t)
  const claudeRoot = path.join(tmp, 'claude')
  const codexRoot = path.join(tmp, 'codex')
  const agyRoot = path.join(tmp, 'agy')

  const claudeParentUuid = '10000000-0000-4000-8000-000000000001'
  const claudeSubId = 'agent-sub-01'
  const codexParentUuid = '20000000-0000-4000-8000-000000000001'
  const codexChildUuid = '20000000-0000-4000-8000-000000000002'
  const codexForkUuid = '20000000-0000-4000-8000-000000000003'
  const shellChildCodexUuid = '30000000-0000-4000-8000-000000000099'
  const agyParentUuid = '40000000-0000-4000-8000-000000000001'
  const agyChildUuid = '40000000-0000-4000-8000-000000000002'

  // (1) Claude parent + subagent file under <parent-uuid>/subagents/agent-*.jsonl + (4) Shell Rule A launching Codex child.
  writeJsonl(path.join(claudeRoot, 'projects', 'proj-chain', `${claudeParentUuid}.jsonl`), [
    {
      type: 'user',
      timestamp: '2026-10-11T10:00:00.000Z',
      sessionId: claudeParentUuid,
      cwd: '/repo',
      message: { role: 'user', content: 'Run audit' },
    },
    {
      type: 'assistant',
      timestamp: '2026-10-11T10:00:05.000Z',
      sessionId: claudeParentUuid,
      requestId: 'req-shell-1',
      message: {
        id: 'msg-shell-1',
        model: 'claude-opus-5-6',
        content: [
          {
            type: 'tool_use',
            id: 'tu-1',
            name: 'Bash',
            input: { command: 'codex exec --json "audit"' },
          },
        ],
        usage: { input_tokens: 100, output_tokens: 20 },
      },
    },
    {
      type: 'user',
      timestamp: '2026-10-11T10:00:08.000Z',
      sessionId: claudeParentUuid,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: `started thread ${shellChildCodexUuid}` }],
      },
    },
  ])
  writeJsonl(path.join(claudeRoot, 'projects', 'proj-chain', claudeParentUuid, 'subagents', `${claudeSubId}.jsonl`), [
    {
      type: 'assistant',
      timestamp: '2026-10-11T10:00:06.000Z',
      sessionId: claudeSubId,
      cwd: '/repo',
      requestId: 'req-sub-1',
      message: { id: 'msg-sub-1', model: 'claude-sonnet-5-6', usage: { input_tokens: 50, output_tokens: 10 } },
    },
  ])

  // (2) Codex parent, Codex subagent child (parent_thread_id), Codex fork (forked_from_id), and (4) Shell Rule A child.
  writeJsonl(path.join(codexRoot, 'sessions', '2026', '10', '11', 'parent.jsonl'), [
    { timestamp: '2026-10-11T11:00:00.000Z', type: 'session_meta', payload: { id: codexParentUuid, cwd: '/repo' } },
    { timestamp: '2026-10-11T11:00:01.000Z', type: 'turn_context', payload: { model: 'gpt-6.3-astra' } },
    {
      timestamp: '2026-10-11T11:00:02.000Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          last_usage_includes_reasoning: true,
          last_token_usage: { input_tokens: 100, output_tokens: 10 },
          total_token_usage: { input_tokens: 100, output_tokens: 10 },
        },
      },
    },
  ])
  writeJsonl(path.join(codexRoot, 'sessions', '2026', '10', '11', 'child-subagent.jsonl'), [
    {
      timestamp: '2026-10-11T11:00:03.000Z',
      type: 'session_meta',
      payload: {
        id: codexChildUuid,
        cwd: '/repo',
        source: { subagent: { thread_spawn: { parent_thread_id: codexParentUuid } } },
        parent_thread_id: codexParentUuid,
      },
    },
    { timestamp: '2026-10-11T11:00:04.000Z', type: 'turn_context', payload: { model: 'gpt-6.3-astra' } },
    {
      timestamp: '2026-10-11T11:00:05.000Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          last_usage_includes_reasoning: true,
          last_token_usage: { input_tokens: 80, output_tokens: 8 },
          total_token_usage: { input_tokens: 80, output_tokens: 8 },
        },
      },
    },
  ])
  writeJsonl(path.join(codexRoot, 'sessions', '2026', '10', '11', 'forked.jsonl'), [
    {
      timestamp: '2026-10-11T11:05:00.000Z',
      type: 'session_meta',
      payload: { id: codexForkUuid, forked_from_id: codexParentUuid, cwd: '/repo' },
    },
    { timestamp: '2026-10-11T11:05:01.000Z', type: 'turn_context', payload: { model: 'gpt-6.3-astra' } },
    {
      timestamp: '2026-10-11T11:05:02.000Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          last_usage_includes_reasoning: true,
          last_token_usage: { input_tokens: 90, output_tokens: 9 },
          total_token_usage: { input_tokens: 190, output_tokens: 19 },
        },
      },
    },
  ])
  writeJsonl(path.join(codexRoot, 'sessions', '2026', '10', '11', 'shell-child.jsonl'), [
    {
      timestamp: '2026-10-11T10:00:06.000Z',
      type: 'session_meta',
      payload: { id: shellChildCodexUuid, cwd: '/repo' },
    },
    { timestamp: '2026-10-11T10:00:07.000Z', type: 'turn_context', payload: { model: 'gpt-6.3-astra' } },
    {
      timestamp: '2026-10-11T10:00:07.500Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          last_usage_includes_reasoning: true,
          last_token_usage: { input_tokens: 60, output_tokens: 6 },
          total_token_usage: { input_tokens: 60, output_tokens: 6 },
        },
      },
    },
  ])

  // (3) Antigravity conversation_summaries + conversation_parents + file:/// workspace_uris decoding.
  fs.mkdirSync(agyRoot, { recursive: true })
  const db = new DatabaseSync(path.join(agyRoot, 'conversation_summaries.db'))
  try {
    db.exec(
      'CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT, parent_conversation_id TEXT)',
    )
    db.exec('CREATE TABLE conversation_parents (conversation_id TEXT PRIMARY KEY, parent_id TEXT)')
    const wsUri = process.platform === 'win32' ? 'file:///D:/Work/My%20Project' : 'file:///tmp/My%20Project'
    db.prepare(
      'INSERT INTO conversation_summaries (conversation_id, title, workspace_uris, parent_conversation_id) VALUES (?, ?, ?, ?)',
    ).run(agyParentUuid, 'Agy Coordinator', JSON.stringify([wsUri]), null)
    db.prepare(
      'INSERT INTO conversation_summaries (conversation_id, title, workspace_uris, parent_conversation_id) VALUES (?, ?, ?, ?)',
    ).run(agyChildUuid, 'Agy Subagent', JSON.stringify([wsUri]), agyParentUuid)
    db.prepare('INSERT INTO conversation_parents (conversation_id, parent_id) VALUES (?, ?)').run(
      agyChildUuid,
      agyParentUuid,
    )
  } finally {
    db.close()
  }
  for (const id of [agyParentUuid, agyChildUuid]) {
    writeJsonl(path.join(agyRoot, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl'), [
      {
        type: 'PLANNER_RESPONSE',
        created_at: '2026-10-11T12:00:00.000Z',
        model: 'gemini-4-neon',
        input_tokens: 100,
        cache_read_tokens: 0,
        output_tokens: 10,
      },
    ])
  }

  const snapshot = scanLocalLogs({
    roots: { claude: [{ dir: claudeRoot }], codex: [{ dir: codexRoot }], agy: [{ dir: agyRoot }] },
    catalogPath: null,
  })
  const bySelfKey = new Map(snapshot.sessions.map((s) => [s.selfKey, s]))

  // 1. Claude subagent link.
  const claudeSub = snapshot.sessions.find((s) => s.agent === 'claude' && s.parent?.via === 'subagent')
  assert.ok(claudeSub)
  assert.equal(claudeSub.parent?.selfKey, expectedOwnerKey(claudeParentUuid))

  // 2. Codex subagent link vs forkedFrom separation.
  const codexChild = bySelfKey.get(expectedOwnerKey(codexChildUuid))
  assert.ok(codexChild)
  assert.deepEqual(codexChild.parent, { selfKey: expectedOwnerKey(codexParentUuid), via: 'subagent' })

  const codexFork = bySelfKey.get(expectedOwnerKey(codexForkUuid))
  assert.ok(codexFork)
  assert.equal(codexFork.forkedFrom, expectedOwnerKey(codexParentUuid))
  assert.equal(codexFork.parent, undefined)

  // 3. Antigravity parent link & decoded workspace_uris cwd.
  const agyChild = bySelfKey.get(expectedOwnerKey(agyChildUuid))
  assert.ok(agyChild)
  assert.deepEqual(agyChild.parent, { selfKey: expectedOwnerKey(agyParentUuid), via: 'subagent' })
  assert.equal(agyChild.cwd.includes('file://'), false)
  assert.equal(agyChild.cwd.includes('My Project'), true)

  // 4. Shell Rule A proven cross-CLI link.
  const shellChild = bySelfKey.get(expectedOwnerKey(shellChildCodexUuid))
  assert.ok(shellChild)
  assert.equal(shellChild.parent?.selfKey, expectedOwnerKey(claudeParentUuid))
  assert.equal(shellChild.parent?.via, 'shell')
})

test('lazy readNativeTranscript normalizes Claude, Codex .jsonl.zst, and Antigravity transcripts for buildTurns and enforces root containment', (t) => {
  const tmp = makeTempDir(t)
  const claudeRoot = path.join(tmp, 'claude')
  const codexRoot = path.join(tmp, 'codex')
  const agyRoot = path.join(tmp, 'agy')
  const catalogPath = path.join(tmp, 'cache', 'transcripts.sqlite')

  const claudeId = '55555555-1111-4000-8000-000000000001'
  const codexId = '55555555-1111-4000-8000-000000000002'
  const agyMainId = '55555555-1111-4000-8000-000000000003'
  const agySubId = '55555555-1111-4000-8000-000000000004'

  writeJsonl(path.join(claudeRoot, 'projects', 'proj-t', `${claudeId}.jsonl`), [
    {
      type: 'user',
      timestamp: '2026-10-12T10:00:00.000Z',
      sessionId: claudeId,
      cwd: '/repo',
      message: { role: 'user', content: 'Check the build' },
    },
    {
      type: 'assistant',
      timestamp: '2026-10-12T10:00:02.000Z',
      sessionId: claudeId,
      requestId: 'r-t1',
      message: {
        id: 'm-t1',
        model: 'claude-sonnet-5-6',
        content: [
          { type: 'text', text: 'Running tests now' },
          { type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'npm test' } },
        ],
        usage: { input_tokens: 100, output_tokens: 20 },
      },
    },
    {
      type: 'user',
      timestamp: '2026-10-12T10:00:04.000Z',
      sessionId: claudeId,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tool-1', is_error: true, content: 'failed' }],
      },
    },
    {
      type: 'assistant',
      timestamp: '2026-10-12T10:00:06.000Z',
      sessionId: claudeId,
      requestId: 'r-t2',
      message: {
        id: 'm-t2',
        model: 'claude-sonnet-5-6',
        content: [{ type: 'text', text: 'Found 1 failing test.' }],
        usage: { input_tokens: 150, output_tokens: 30 },
      },
    },
  ])

  writeJsonlZst(path.join(codexRoot, 'sessions', '2026', '10', '12', 'rollout.jsonl.zst'), [
    { timestamp: '2026-10-12T11:00:00.000Z', type: 'session_meta', payload: { id: codexId, cwd: '/repo' } },
    { timestamp: '2026-10-12T11:00:01.000Z', type: 'turn_context', payload: { model: 'gpt-6.3-astra' } },
    {
      timestamp: '2026-10-12T11:00:02.000Z',
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Inspect config' }] },
    },
    {
      timestamp: '2026-10-12T11:00:03.000Z',
      type: 'response_item',
      payload: { type: 'function_call', call_id: 'fc-1', name: 'Read', arguments: '{"path":"a.ts"}' },
    },
    {
      timestamp: '2026-10-12T11:00:04.000Z',
      type: 'response_item',
      payload: { type: 'function_call_output', call_id: 'fc-1', output: 'ok' },
    },
    {
      timestamp: '2026-10-12T11:00:05.000Z',
      type: 'response_item',
      payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Config looks clean.' }] },
    },
    {
      timestamp: '2026-10-12T11:00:06.000Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          last_usage_includes_reasoning: true,
          last_token_usage: { input_tokens: 400, output_tokens: 40 },
          total_token_usage: { input_tokens: 400, output_tokens: 40 },
        },
      },
    },
  ])

  writeJsonl(path.join(agyRoot, 'brain', agyMainId, '.system_generated', 'logs', 'transcript.jsonl'), [
    { type: 'USER_INPUT', created_at: '2026-10-12T12:00:00.000Z', content: 'Audit server' },
    {
      type: 'PLANNER_RESPONSE',
      created_at: '2026-10-12T12:00:01.000Z',
      model: 'gemini-4-neon',
      content: 'Checking logs',
      tool_calls: [{ id: 'tc-1', name: 'run_command', args: { CommandLine: 'npm test' } }],
      input_tokens: 200,
      cache_read_tokens: 50,
      output_tokens: 20,
    },
    { type: 'GENERIC', created_at: '2026-10-12T12:00:02.000Z', exit_code: 1, content: 'Command exited 1' },
    { type: 'CHECKPOINT', created_at: '2026-10-12T12:00:03.000Z' },
    {
      type: 'PLANNER_RESPONSE',
      created_at: '2026-10-12T12:00:04.000Z',
      model: 'gemini-4-neon',
      content: 'Audit complete.',
      tool_calls: [],
      input_tokens: 100,
      cache_read_tokens: 50,
      output_tokens: 30,
    },
  ])
  writeJsonl(path.join(agyRoot, 'brain', agySubId, '.system_generated', 'logs', 'transcript.jsonl'), [
    { type: 'SYSTEM_MESSAGE', created_at: '2026-10-12T12:10:00.000Z', content: 'Subagent task prompt' },
    {
      type: 'PLANNER_RESPONSE',
      created_at: '2026-10-12T12:10:02.000Z',
      model: 'gemini-4-neon',
      content: 'Subagent finished.',
      tool_calls: [],
      input_tokens: 80,
      cache_read_tokens: 20,
      output_tokens: 15,
    },
  ])

  const roots = { claude: [{ dir: claudeRoot }], codex: [{ dir: codexRoot }], agy: [{ dir: agyRoot }] }
  const snapshot = scanLocalLogs({ roots, catalogPath })
  const idOf = (rawId: string): string => {
    const found = snapshot.sessions.find((s) => s.selfKey === expectedOwnerKey(rawId))
    assert.ok(found, `missing session for ${rawId}`)
    return found.id
  }

  // Claude transcript -> buildTurns.
  const claudeTurns = buildTurns(readNativeTranscript(idOf(claudeId), { roots, catalogPath }).events)
  assert.equal(claudeTurns.length, 1)
  assert.equal(claudeTurns[0].brief, 'Check the build')
  assert.equal(claudeTurns[0].reply, 'Found 1 failing test.')
  assert.equal(claudeTurns[0].failedTools, 1)
  assert.equal(claudeTurns[0].usage?.inputTokens, 250)

  // Codex .jsonl.zst transcript -> buildTurns.
  const codexTurns = buildTurns(readNativeTranscript(idOf(codexId), { roots, catalogPath }).events)
  assert.equal(codexTurns.length, 1)
  assert.equal(codexTurns[0].brief, 'Inspect config')
  assert.equal(codexTurns[0].reply, 'Config looks clean.')
  assert.equal(codexTurns[0].toolCount, 1)
  assert.equal(codexTurns[0].usage?.inputTokens, 400)

  // Antigravity main transcript: commentary, failed tool from non-zero exit_code, compacted notice, final reply.
  const agyTurns = buildTurns(readNativeTranscript(idOf(agyMainId), { roots, catalogPath }).events)
  assert.equal(agyTurns.length, 1)
  assert.equal(agyTurns[0].brief, 'Audit server')
  assert.equal(agyTurns[0].reply, 'Audit complete.')
  assert.equal(agyTurns[0].failedTools, 1)
  assert.equal(
    agyTurns[0].steps.some((step) => step.kind === 'notice' && step.label === 'compacted'),
    true,
  )

  // Antigravity subagent transcript without USER_INPUT uses initial SYSTEM_MESSAGE as turn 1 input.
  const agySubTurns = buildTurns(readNativeTranscript(idOf(agySubId), { roots, catalogPath }).events)
  assert.equal(agySubTurns.length, 1)
  assert.equal(agySubTurns[0].brief, 'Subagent task prompt')
  assert.equal(agySubTurns[0].reply, 'Subagent finished.')

  // Unknown publicId and out-of-root access MUST be rejected.
  assert.throws(() => readNativeTranscript('nat-0000000000000000', { roots, catalogPath }))
  assert.throws(() => readNativeTranscript(idOf(claudeId), { roots: { claude: [], codex: [], agy: [] }, catalogPath }))
})

test('temporary read failure is never cached as zero, budgetMs tracks filesRemaining, and malformed timestamps are skipped', (t) => {
  const tmp = makeTempDir(t)
  const codexRoot = path.join(tmp, 'codex')
  const agyRoot = path.join(tmp, 'agy')
  const catalogPath = path.join(tmp, 'cache', 'resilience.sqlite')
  const filePath = path.join(codexRoot, 'sessions', '2026', '10', '06', 'rollout.jsonl.zst')
  const ts = '2026-10-06T09:00:00.000Z'

  const validBuf = writeJsonlZst(filePath, [
    { timestamp: ts, type: 'session_meta', payload: { id: '66666666-0000-4000-8000-000000000001', cwd: '/repo' } },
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

  fs.writeFileSync(filePath, Buffer.alloc(validBuf.length, 0xff))
  fs.utimesSync(filePath, fixedTime, fixedTime)

  const failed = scanLocalLogs({ roots: { codex: [{ dir: codexRoot }] }, catalogPath })
  assert.equal(failed.buckets.length, 0)
  assert.equal(failed.coverage.codex?.filesSkipped, 1)

  fs.writeFileSync(filePath, validBuf)
  fs.utimesSync(filePath, fixedTime, fixedTime)
  const recovered = scanLocalLogs({ roots: { codex: [{ dir: codexRoot }] }, catalogPath })
  assert.equal(recovered.coverage.codex?.filesSkipped, 0)
  assert.equal(recovered.buckets[0]?.usage.inputTokens, 888)

  // Budget deferral + malformed timestamps.
  for (let i = 0; i < 3; i += 1) {
    writeJsonl(path.join(agyRoot, 'brain', `conv-b-${i}`, '.system_generated', 'logs', 'transcript.jsonl'), [
      { type: 'PLANNER_RESPONSE', created_at: 1e17, model: 'gemini-4-neon', input_tokens: 50, output_tokens: 5 },
      {
        type: 'PLANNER_RESPONSE',
        created_at: 'not-a-date',
        model: 'gemini-4-neon',
        input_tokens: 50,
        output_tokens: 5,
      },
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
  const budgetCatalog = path.join(tmp, 'cache', 'budget.sqlite')
  const first = scanLocalLogs({ roots: { agy: [{ dir: agyRoot }] }, catalogPath: budgetCatalog, budgetMs: 0 })
  assert.equal(first.partial, true)
  assert.ok((first.coverage.agy?.filesRemaining ?? 0) > 0)
  assert.equal(first.coverage.agy?.filesSkipped, 0)

  const second = scanLocalLogs({ roots: { agy: [{ dir: agyRoot }] }, catalogPath: budgetCatalog, budgetMs: 15_000 })
  assert.equal(second.partial, false)
  assert.equal(second.coverage.agy?.filesRemaining ?? 0, 0)
  assert.equal(
    second.buckets.reduce((sum, b) => sum + b.usage.inputTokens, 0),
    300,
  )
})

test('wslTargets enforces per-agent consent, skips /root, and blocks WSL /home symlink escapes', (t) => {
  const tmp = makeTempDir(t)
  const emptyHome = path.join(tmp, 'empty-home')
  const wslBase = path.join(tmp, 'wsl-unc')
  const userHome = path.join(wslBase, 'Ubuntu-24.04', 'home', 'devuser')
  const rootHome = path.join(wslBase, 'Ubuntu-24.04', 'root')
  const outsideTarget = path.join(tmp, 'outside-root')

  fs.mkdirSync(emptyHome, { recursive: true })
  fs.mkdirSync(path.join(userHome, '.claude'), { recursive: true })
  fs.mkdirSync(path.join(userHome, '.codex'), { recursive: true })
  fs.mkdirSync(path.join(userHome, '.gemini', 'antigravity'), { recursive: true })
  fs.mkdirSync(path.join(rootHome, '.gemini', 'antigravity'), { recursive: true })
  fs.mkdirSync(path.join(outsideTarget, '.gemini', 'antigravity'), { recursive: true })

  const consentRoots = discoverRoots({
    platform: 'win32',
    homeDir: emptyHome,
    env: {},
    username: 'devuser',
    wslUncBases: [wslBase],
    wslTargets: [{ distro: 'Ubuntu-24.04', agents: ['agy'] }],
  })
  assert.equal(consentRoots.claude.length, 0)
  assert.equal(consentRoots.codex.length, 0)
  assert.equal(consentRoots.agy.length, 1)
  assert.equal(consentRoots.agy[0].env, 'wsl:Ubuntu-24.04')

  const symWslBase = path.join(tmp, 'wsl-sym')
  const symHomeDir = path.join(symWslBase, 'Ubuntu-24.04', 'home')
  fs.mkdirSync(symHomeDir, { recursive: true })
  fs.symlinkSync(outsideTarget, path.join(symHomeDir, 'evil'), process.platform === 'win32' ? 'junction' : 'dir')

  const symRoots = discoverRoots({
    platform: 'win32',
    homeDir: emptyHome,
    env: {},
    username: 'evil',
    wslUncBases: [symWslBase],
    wslTargets: [{ distro: 'Ubuntu-24.04', agents: ['agy'] }],
  })
  assert.deepEqual(symRoots.agy, [])
})

test('child-process IPC round-trips scan and transcript ops, and opt-out deletes catalog-v1.sqlite and legacy local-logs-v2.json', async (t) => {
  const tmp = makeTempDir(t)
  const fakeHome = path.join(tmp, 'home')
  const webHome = path.join(tmp, 'web-home')
  const claudeDir = path.join(tmp, 'claude')
  const codexDir = path.join(tmp, 'codex')
  const agyDir = path.join(tmp, 'agy')
  for (const dir of [fakeHome, webHome, claudeDir, codexDir, agyDir]) fs.mkdirSync(dir, { recursive: true })

  const codexId = '77777777-aaaa-bbbb-cccc-1234567890ab'
  const ts = '2026-10-07T12:00:00.000Z'
  writeJsonl(path.join(codexDir, 'sessions', '2026', '10', '07', 'rollout.jsonl'), [
    { timestamp: ts, type: 'session_meta', payload: { id: codexId, cwd: '/repo' } },
    { timestamp: ts, type: 'turn_context', payload: { model: 'gpt-6.3-astra' } },
    {
      timestamp: ts,
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'IPC Hello' }] },
    },
    {
      timestamp: ts,
      type: 'response_item',
      payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'IPC World' }] },
    },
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
  writeJsonl(path.join(codexDir, 'session_index.jsonl'), [{ id: codexId, thread_name: 'IPC Verified Thread' }])

  // Seed a legacy local-logs-v2.json beside catalog-v1.sqlite to verify full opt-out purge.
  const cacheDir = path.join(webHome, 'cache')
  fs.mkdirSync(cacheDir, { recursive: true })
  const legacyJson = path.join(cacheDir, 'local-logs-v2.json')
  fs.writeFileSync(legacyJson, '{"legacy":true}', 'utf8')

  const env = isolatedChildEnv({ home: fakeHome, webHome, claude: claudeDir, codex: codexDir, agy: agyDir })
  const scanRes = await createLocalLogsClient().request({ version: LOCAL_LOGS_PROTOCOL_VERSION, op: 'scan' }, { env })
  assert.equal(scanRes.ok, true)
  if (!scanRes.ok || scanRes.op !== 'scan') assert.fail('expected scan ok response')
  assert.equal(scanRes.data.buckets.length, 1)
  assert.equal(scanRes.data.buckets[0].usage.inputTokens, 777)
  assert.equal(scanRes.data.sessions.length, 1)
  assert.equal(scanRes.data.sessions[0].title, 'IPC Verified Thread')
  assert.equal(ownerKey(codexId), expectedOwnerKey(codexId))

  const publicId = scanRes.data.sessions[0].id
  const client = createLocalLogsClient()
  const transcript = await client.readTranscript(publicId, undefined, { env })
  const turns = buildTurns(transcript.events)
  assert.equal(turns.length, 1)
  assert.equal(turns[0].brief, 'IPC Hello')
  assert.equal(turns[0].reply, 'IPC World')

  const catalogFile = path.join(cacheDir, 'catalog-v1.sqlite')
  assert.equal(fs.existsSync(catalogFile), true)
  assert.equal(fs.existsSync(legacyJson), true)

  // Single-toggle opt-out via LocalLogsService deletes catalog-v1.sqlite (-wal/-shm) AND legacy local-logs-v2.json.
  const service = createLocalLogsService(client, { env })
  await service.onSettingsChanged({ localLogs: false })
  assert.equal(fs.existsSync(catalogFile), false)
  assert.equal(fs.existsSync(`${catalogFile}-wal`), false)
  assert.equal(fs.existsSync(`${catalogFile}-shm`), false)
  assert.equal(fs.existsSync(legacyJson), false)

  // Direct purgeLocalLogsCache is idempotent on missing files.
  purgeLocalLogsCache(env)

  // Unsupported protocol version returns a structured error envelope.
  const badRes = handleLocalLogsRequest({ version: 99, op: 'scan' })
  assert.equal(badRes.ok, false)
})

test('LocalLogsService streams single-pass snapshots, revokes WSL targets, and aborts active scans on opt-out or close', async (t) => {
  let scanCalls = 0
  const makeSnap = (partial: boolean, envTag?: string): LocalLogsSnapshot => ({
    version: LOCAL_LOGS_PROTOCOL_VERSION,
    scannedAt: '2026-10-12T00:00:00.000Z',
    partial,
    buckets: envTag
      ? [
          {
            slot: slotOf('2026-10-12T00:00:00.000Z'),
            agent: 'codex',
            model: 'gpt-6.3-astra',
            env: envTag,
            usage: { inputTokens: 500, outputTokens: 50 },
            requests: 1,
          },
        ]
      : [],
    sessions: envTag
      ? [
          {
            id: 'nat-1111222233334444',
            selfKey: '1111222233334444',
            agent: 'codex',
            env: envTag,
            cwd: '/repo',
            title: 'WSL Session',
            status: 'idle',
            createdAt: '2026-10-12T00:00:00.000Z',
            updatedAt: '2026-10-12T00:00:00.000Z',
          },
        ]
      : [],
    coverage: {},
  })

  const fakeClient: LocalLogsClient = {
    request: async () => {
      throw new Error('unused')
    },
    scan: async (input, opts) => {
      scanCalls += 1
      const wsl = (input?.wslTargets?.length ?? 0) > 0 ? 'wsl:D' : undefined
      opts?.onFrame?.({
        version: LOCAL_LOGS_PROTOCOL_VERSION,
        kind: 'progress',
        done: 1,
        total: 2,
      })
      opts?.onFrame?.({
        version: LOCAL_LOGS_PROTOCOL_VERSION,
        kind: 'snapshot',
        includesBuckets: false,
        done: 1,
        total: 2,
        data: { ...makeSnap(true, wsl), buckets: [] },
      })
      return makeSnap(false, wsl)
    },
    readTranscript: async () => ({ events: [], detail: {} }),
    readSwarm: async () => null,
    abortAll: async () => {},
    clearCache: () => {},
  }

  const service = createLocalLogsService(fakeClient, { refreshWaitMs: 60 })
  const latest = await service.getUsage(false, [{ distro: 'D', agents: ['codex'] }])
  assert.equal(scanCalls, 1)
  assert.equal(latest.scanning, false)
  assert.equal(latest.snapshot?.partial, false)
  assert.equal(service.getNativeSessions([{ distro: 'D', agents: ['codex'] }]).length, 1)
  assert.equal(service.getHistoryStatus([{ distro: 'D', agents: ['codex'] }]).ready, true)

  // Revoking WSL distro D immediately drops stale WSL buckets and native sessions.
  await service.onSettingsChanged({ localLogs: true, wslDistros: [] })
  assert.deepEqual(service.getNativeSessions([]), [])
  const afterRevoke = await service.getUsage(false, [])
  assert.equal(afterRevoke.snapshot?.buckets.some((b) => b.env === 'wsl:D') ?? false, false)

  // Real delayed child killed cleanly on opt-out so cache is never recreated.
  const tmp = makeTempDir(t)
  const webHome = path.join(tmp, 'web-home')
  const cacheFile = path.join(webHome, 'cache', 'catalog-v1.sqlite')
  const slowChild = path.join(tmp, 'slow-child.mjs')
  fs.writeFileSync(
    slowChild,
    [
      "import fs from 'node:fs'",
      "import path from 'node:path'",
      'setTimeout(() => {',
      '  const dir = path.join(process.env.SIDELIT_WEB_HOME, "cache")',
      '  fs.mkdirSync(dir, { recursive: true })',
      '  fs.writeFileSync(path.join(dir, "catalog-v1.sqlite"), "recreated")',
      `  process.stdout.write(JSON.stringify({ version: ${LOCAL_LOGS_PROTOCOL_VERSION}, ok: true, op: "scan", data: { version: ${LOCAL_LOGS_PROTOCOL_VERSION}, scannedAt: new Date().toISOString(), partial: false, buckets: [], sessions: [], coverage: {} } }))`,
      '}, 150)',
    ].join('\n'),
    'utf8',
  )
  const childEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    SIDELIT_WEB_HOME: webHome,
  }
  const slowClient = createLocalLogsClient({ entryPath: slowChild, timeoutMs: 5_000 })
  const slowService = createLocalLogsService(slowClient, { refreshWaitMs: 0, env: childEnv })
  await slowService.getUsage(true, [])
  await slowService.onSettingsChanged({ localLogs: false })
  await new Promise((resolve) => setTimeout(resolve, 250))
  assert.equal(fs.existsSync(cacheFile), false)
  await slowService.close()
})

test('Codex Catalog v2 excludes archived and guardian threads from sessions while retaining usage buckets, strips \\\\?\\ cwd, and never caches prompt/preview', (t) => {
  const tmp = makeTempDir(t)
  const codexRoot = path.join(tmp, 'codex')
  const catalogPath = path.join(tmp, 'cache', 'codex-v2.sqlite')
  const ts = '2026-10-15T10:00:00.000Z'

  const activeParentUuid = '10101010-1111-4000-8000-000000000001'
  const spawnedChildUuid = '10101010-1111-4000-8000-000000000002'
  const archivedDirUuid = '10101010-1111-4000-8000-000000000003'
  const archivedDbUuid = '10101010-1111-4000-8000-000000000004'
  const guardianUuid = '10101010-1111-4000-8000-000000000005'

  const tokenRow = (tokens: number) => ({
    timestamp: ts,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        last_usage_includes_reasoning: true,
        last_token_usage: { input_tokens: tokens, output_tokens: 10 },
        total_token_usage: { input_tokens: tokens, output_tokens: 10 },
      },
    },
  })

  writeJsonl(path.join(codexRoot, 'sessions', '2026', '10', '15', 'parent.jsonl'), [
    {
      timestamp: ts,
      type: 'session_meta',
      payload: { id: activeParentUuid, cwd: '\\\\?\\C:\\Users\\dev\\new-chat' },
    },
    { timestamp: ts, type: 'turn_context', payload: { model: 'gpt-6.3-astra' } },
    tokenRow(100),
  ])
  writeJsonl(path.join(codexRoot, 'sessions', '2026', '10', '15', 'child.jsonl'), [
    {
      timestamp: ts,
      type: 'session_meta',
      payload: {
        id: spawnedChildUuid,
        cwd: '\\\\?\\C:\\Users\\dev\\new-chat',
        source: { subagent: { thread_spawn: { parent_thread_id: activeParentUuid } } },
      },
    },
    { timestamp: ts, type: 'turn_context', payload: { model: 'gpt-6.3-astra' } },
    tokenRow(200),
  ])
  writeJsonl(path.join(codexRoot, 'archived_sessions', 'archived-file.jsonl'), [
    { timestamp: ts, type: 'session_meta', payload: { id: archivedDirUuid, cwd: '/repo' } },
    { timestamp: ts, type: 'turn_context', payload: { model: 'gpt-6.3-astra' } },
    tokenRow(300),
  ])
  writeJsonl(path.join(codexRoot, 'sessions', '2026', '10', '15', 'archived-in-db.jsonl'), [
    { timestamp: ts, type: 'session_meta', payload: { id: archivedDbUuid, cwd: '/repo' } },
    { timestamp: ts, type: 'turn_context', payload: { model: 'gpt-6.3-astra' } },
    tokenRow(400),
  ])
  writeJsonl(path.join(codexRoot, 'sessions', '2026', '10', '15', 'guardian.jsonl'), [
    {
      timestamp: ts,
      type: 'session_meta',
      payload: { id: guardianUuid, cwd: '/repo', source: { subagent: { other: 'guardian' } } },
    },
    { timestamp: ts, type: 'turn_context', payload: { model: 'gpt-6.3-astra' } },
    tokenRow(500),
  ])

  const stateDb = new DatabaseSync(path.join(codexRoot, 'state_5.sqlite'))
  try {
    stateDb.exec('PRAGMA journal_mode = WAL')
    stateDb.exec(
      'CREATE TABLE threads (id TEXT PRIMARY KEY, archived INTEGER, title TEXT, name TEXT, agent_nickname TEXT, agent_role TEXT, source TEXT, cwd TEXT, git_branch TEXT, first_user_message TEXT, preview TEXT)',
    )
    const ins = stateDb.prepare(
      'INSERT INTO threads (id, archived, title, name, agent_nickname, agent_role, source, cwd, git_branch, first_user_message, preview) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    )
    ins.run(
      activeParentUuid,
      0,
      'CANARY_CODEX_RAW_TITLE_777',
      'Parent Explicit Name',
      null,
      null,
      null,
      '\\\\?\\C:\\Users\\dev\\new-chat',
      'main',
      'CANARY_CODEX_FIRST_MSG_999',
      'CANARY_CODEX_PREVIEW_888',
    )
    ins.run(
      spawnedChildUuid,
      0,
      'CANARY_CODEX_CHILD_TITLE_666',
      null,
      'Planner Bot',
      'reviewer',
      null,
      '\\\\?\\C:\\Users\\dev\\new-chat',
      'main',
      'CANARY_CODEX_FIRST_MSG_999',
      'CANARY_CODEX_PREVIEW_888',
    )
    ins.run(archivedDbUuid, 1, 'Archived DB Thread', null, null, null, null, '/repo', null, null, null)
    ins.run(guardianUuid, 0, 'Guardian Internal', null, null, null, 'guardian_review', '/repo', null, null, null)
  } finally {
    stateDb.close()
  }

  const snapshot = scanLocalLogs({ roots: { codex: [{ dir: codexRoot }] }, catalogPath })
  // All 5 files' tokens (100+200+300+400+500 = 1500) MUST remain in Usage buckets.
  assert.equal(
    snapshot.buckets.reduce((sum, b) => sum + b.usage.inputTokens, 0),
    1500,
  )

  // Archived (both folder and DB) and guardian threads MUST be excluded from ListedNativeSession[].
  const keys = new Set(snapshot.sessions.map((s) => s.selfKey))
  assert.equal(keys.has(expectedOwnerKey(activeParentUuid)), true)
  assert.equal(keys.has(expectedOwnerKey(spawnedChildUuid)), true)
  assert.equal(keys.has(expectedOwnerKey(archivedDirUuid)), false)
  assert.equal(keys.has(expectedOwnerKey(archivedDbUuid)), false)
  assert.equal(keys.has(expectedOwnerKey(guardianUuid)), false)

  const parent = snapshot.sessions.find((s) => s.selfKey === expectedOwnerKey(activeParentUuid))
  assert.equal(parent?.cwd, 'C:\\Users\\dev\\new-chat')
  assert.equal(parent?.title, 'Parent Explicit Name')

  const child = snapshot.sessions.find((s) => s.selfKey === expectedOwnerKey(spawnedChildUuid))
  assert.deepEqual(child?.parent, { selfKey: expectedOwnerKey(activeParentUuid), via: 'subagent' })
  assert.equal(child?.title, 'Planner Bot · reviewer')

  const catalogRaw =
    fs.readFileSync(catalogPath).toString('latin1') +
    (fs.existsSync(`${catalogPath}-wal`) ? fs.readFileSync(`${catalogPath}-wal`).toString('latin1') : '')
  assert.equal(catalogRaw.includes('CANARY_CODEX_FIRST_MSG_999'), false)
  assert.equal(catalogRaw.includes('CANARY_CODEX_PREVIEW_888'), false)
  assert.equal(catalogRaw.includes('CANARY_CODEX_RAW_TITLE_777'), false)
  assert.equal(catalogRaw.includes('CANARY_CODEX_CHILD_TITLE_666'), false)
})

test('Antigravity Catalog v2 handles pbtxt annotations, FTS archives, agent_name fallback, subagent/swarm metadata, live open turns, XML cleaning, and readNativeSwarm', async (t) => {
  const tmp = makeTempDir(t)
  const fakeHome = path.join(tmp, 'home')
  const webHome = path.join(tmp, 'web-home')
  const claudeDir = path.join(tmp, 'claude')
  const codexDir = path.join(tmp, 'codex')
  const agyRoot = path.join(tmp, 'agy')
  for (const dir of [fakeHome, webHome, claudeDir, codexDir, agyRoot]) fs.mkdirSync(dir, { recursive: true })
  const catalogPath = path.join(tmp, 'cache', 'agy-v2.sqlite')

  const coordUuid = '20202020-1111-4000-8000-000000000001'
  const workerUuid = '20202020-1111-4000-8000-000000000002'
  const subagentUuid = '20202020-1111-4000-8000-000000000003'
  const pbArchivedUuid = '20202020-1111-4000-8000-000000000004'
  const ftsArchivedUuid = '20202020-1111-4000-8000-000000000005'
  const staleUuid = '20202020-1111-4000-8000-000000000006'
  const recentIso = new Date(Date.now() - 10_000).toISOString()
  const staleIso = '2025-01-01T10:00:00.000Z'

  // Seed annotations/*.pbtxt (custom title override + archived: true exclusion).
  const annDir = path.join(agyRoot, 'annotations')
  fs.mkdirSync(annDir, { recursive: true })
  fs.writeFileSync(path.join(annDir, `${coordUuid}.pbtxt`), 'title: "Annotated Coordinator Title"\n', 'utf8')
  fs.writeFileSync(path.join(annDir, `${pbArchivedUuid}.pbtxt`), 'archived: true\ntitle: "PB Archived"\n', 'utf8')

  // Seed conversation_summaries.db with agent_name fallback, preview canary, and conversations_fts archived = 1.
  const db = new DatabaseSync(path.join(agyRoot, 'conversation_summaries.db'))
  try {
    db.exec('PRAGMA journal_mode = WAL')
    db.exec(
      'CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, agent_name TEXT, preview TEXT, workspace_uris TEXT, parent_conversation_id TEXT)',
    )
    db.exec('CREATE TABLE conversations_fts (conversation_id TEXT, archived INTEGER)')
    const ins = db.prepare(
      'INSERT INTO conversation_summaries (conversation_id, title, agent_name, preview, workspace_uris, parent_conversation_id) VALUES (?, ?, ?, ?, ?, ?)',
    )
    ins.run(coordUuid, '', 'Coord Fallback', 'CANARY_AGY_FTS_PREVIEW_777', JSON.stringify(['file:///tmp/ws']), null)
    ins.run(
      staleUuid,
      '',
      'Agent Name Fallback',
      'CANARY_AGY_FTS_PREVIEW_777',
      JSON.stringify(['file:///tmp/ws']),
      null,
    )
    ins.run(
      ftsArchivedUuid,
      'FTS Archived',
      null,
      'CANARY_AGY_FTS_PREVIEW_777',
      JSON.stringify(['file:///tmp/ws']),
      null,
    )
    db.prepare('INSERT INTO conversations_fts (conversation_id, archived) VALUES (?, ?)').run(ftsArchivedUuid, 1)
  } finally {
    db.close()
  }

  // Seed coordinator transcript with live open turn (< 5m) and XML-wrapped USER_INPUT + pure SYSTEM_MESSAGE wakeup.
  const coordDir = path.join(agyRoot, 'brain', coordUuid, '.system_generated')
  writeJsonl(path.join(coordDir, 'logs', 'transcript.jsonl'), [
    {
      type: 'USER_INPUT',
      created_at: recentIso,
      content:
        '<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA><USER_SETTINGS_CHANGE>pref</USER_SETTINGS_CHANGE><USER_REQUEST>Build Swarm Board</USER_REQUEST>',
    },
    {
      type: 'PLANNER_RESPONSE',
      created_at: recentIso,
      model: 'gemini-4-neon',
      content: 'Spawning workers',
      tool_calls: [{ id: 'tc-s1', name: 'swarm', args: { action: 'add' } }],
      input_tokens: 100,
      cache_read_tokens: 0,
      output_tokens: 20,
    },
    {
      type: 'USER_INPUT',
      created_at: recentIso,
      content:
        'The following is a <SYSTEM_MESSAGE> not actually sent by the user. Please pay attention to.\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-31T00:00:00Z sender=sys priority=HIGH content=Worker finished task\n</SYSTEM_MESSAGE>',
    },
  ])

  // Seed .system_generated/subagents/*.json and .system_generated/swarm/{plan.json,members.json,board.jsonl}.
  fs.mkdirSync(path.join(coordDir, 'subagents'), { recursive: true })
  fs.writeFileSync(
    path.join(coordDir, 'subagents', 'sub-1.json'),
    JSON.stringify({ conversationId: subagentUuid, subagentDescriptor: { role: 'Code Reviewer' } }),
    'utf8',
  )
  const swarmDir = path.join(coordDir, 'swarm')
  fs.mkdirSync(swarmDir, { recursive: true })
  fs.writeFileSync(
    path.join(swarmDir, 'plan.json'),
    JSON.stringify({
      goalTitle: 'Ship v0.2.1',
      goalLine: 'Read-only swarm workbench',
      tasks: { 'worker-alpha': 'Build catalog v2' },
      threads: [{ id: 't1', title: 'Wave 1', tasks: ['worker-alpha'] }],
    }),
    'utf8',
  )
  fs.writeFileSync(
    path.join(swarmDir, 'members.json'),
    JSON.stringify({
      title: 'v0.2.1 Swarm',
      members: {
        coordinator: {
          role: 'coordinator',
          conversation_id: coordUuid,
          applied_model: 'gemini-4-neon',
          phase: 'RUNNING',
        },
        'worker-alpha': {
          role: 'worker',
          conversation_id: workerUuid,
          applied_model: 'gemini-4-neon',
          phase: 'RUNNING',
          wake_mode: 'working',
        },
      },
    }),
    'utf8',
  )
  // Include a valid board post with conversation://<uuid> AND a partial truncated trailing JSON line.
  fs.writeFileSync(
    path.join(swarmDir, 'board.jsonl'),
    `${JSON.stringify({
      seq: 1,
      agent: 'worker-alpha',
      text: `See conversation://${workerUuid} [done]`,
      time: recentIso,
    })}\n{"seq":2,"agent":"broken-trailing-line`,
    'utf8',
  )

  for (const [id, createdAt, tokens] of [
    [workerUuid, recentIso, 120],
    [subagentUuid, recentIso, 130],
    [pbArchivedUuid, staleIso, 140],
    [ftsArchivedUuid, staleIso, 150],
  ] as const) {
    writeJsonl(path.join(agyRoot, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl'), [
      {
        type: 'PLANNER_RESPONSE',
        created_at: createdAt,
        model: 'gemini-4-neon',
        content: 'Done.',
        tool_calls: [],
        input_tokens: tokens,
        cache_read_tokens: 0,
        output_tokens: 10,
      },
    ])
  }
  // Stale session whose final turn was left open > 5m ago -> must close with synthetic turn_end.
  writeJsonl(path.join(agyRoot, 'brain', staleUuid, '.system_generated', 'logs', 'transcript.jsonl'), [
    { type: 'USER_INPUT', created_at: staleIso, content: '<USER_REQUEST>Old unfinished turn</USER_REQUEST>' },
    {
      type: 'PLANNER_RESPONSE',
      created_at: staleIso,
      model: 'gemini-4-neon',
      content: 'Mid-tool...',
      tool_calls: [{ id: 'tc-old', name: 'read_file', args: {} }],
      input_tokens: 160,
      cache_read_tokens: 0,
      output_tokens: 10,
    },
  ])

  const roots = { agy: [{ dir: agyRoot }] }
  const snapshot = scanLocalLogs({ roots, catalogPath })

  // All 6 files' tokens (100+120+130+140+150+160 = 800) preserved in buckets.
  assert.equal(
    snapshot.buckets.reduce((sum, b) => sum + b.usage.inputTokens, 0),
    800,
  )

  const bySelfKey = new Map(snapshot.sessions.map((s) => [s.selfKey, s]))
  assert.equal(bySelfKey.has(expectedOwnerKey(pbArchivedUuid)), false)
  assert.equal(bySelfKey.has(expectedOwnerKey(ftsArchivedUuid)), false)

  const coord = bySelfKey.get(expectedOwnerKey(coordUuid))
  assert.ok(coord)
  assert.equal(coord.title, 'Annotated Coordinator Title')
  assert.equal(coord.hasSwarm, true)
  assert.equal(coord.openTurn, true)

  const worker = bySelfKey.get(expectedOwnerKey(workerUuid))
  assert.equal(worker?.title, 'worker-alpha')
  assert.deepEqual(worker?.parent, { selfKey: expectedOwnerKey(coordUuid), via: 'subagent' })

  const subagent = bySelfKey.get(expectedOwnerKey(subagentUuid))
  assert.equal(subagent?.title, 'Code Reviewer')
  assert.deepEqual(subagent?.parent, { selfKey: expectedOwnerKey(coordUuid), via: 'subagent' })

  const stale = bySelfKey.get(expectedOwnerKey(staleUuid))
  assert.equal(stale?.title, 'Agent Name Fallback')

  // Zero preview canary persisted in catalog-v1.sqlite.
  const catalogRaw =
    fs.readFileSync(catalogPath).toString('latin1') +
    (fs.existsSync(`${catalogPath}-wal`) ? fs.readFileSync(`${catalogPath}-wal`).toString('latin1') : '')
  assert.equal(catalogRaw.includes('CANARY_AGY_FTS_PREVIEW_777'), false)

  // cleanAgyUserInput contract checks.
  const cleaned = cleanAgyUserInput(
    '<ADDITIONAL_METADATA>x</ADDITIONAL_METADATA><USER_REQUEST>Hello</USER_REQUEST><USER_SETTINGS_CHANGE>y</USER_SETTINGS_CHANGE>',
  )
  assert.equal(cleaned.userText, 'Hello')
  const pureWakeup = cleanAgyUserInput(
    'The following is a <SYSTEM_MESSAGE> not actually sent by the user. Please pay attention to.\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-31T00:00:00Z sender=sys priority=HIGH content=Pinged\n</SYSTEM_MESSAGE>',
  )
  assert.equal(pureWakeup.userText, '')
  assert.equal(pureWakeup.wakeups.length, 1)
  assert.equal(pureWakeup.wakeups[0].includes('Pinged'), true)

  // Live open turn (< 5m) omits synthetic turn_end and turns pure SYSTEM_MESSAGE into wakeup notice.
  const coordTurns = buildTurns(readNativeTranscript(coord.id, { roots, catalogPath }).events)
  assert.equal(coordTurns.length, 1)
  assert.equal(coordTurns[0].brief, 'Build Swarm Board')
  assert.equal(coordTurns[0].endedAt, null)
  assert.equal(
    coordTurns[0].steps.some((step) => step.kind === 'notice' && step.label === 'wakeup'),
    true,
  )

  // Stale open turn (> 5m) closes with synthetic turn_end.
  assert.ok(stale)
  const staleTurns = buildTurns(readNativeTranscript(stale.id, { roots, catalogPath }).events)
  assert.equal(staleTurns.length, 1)
  assert.notEqual(staleTurns[0].endedAt, null)

  // Direct readNativeSwarm: hashes conversation_id & conversation://<uuid>, tolerates partial line, rejects out-of-root.
  const swarm = readNativeSwarm(coord.id, { roots, catalogPath })
  assert.ok(swarm)
  assert.equal(swarm.title, 'v0.2.1 Swarm')
  assert.equal(swarm.plan?.goalTitle, 'Ship v0.2.1')
  assert.equal(swarm.members.find((m) => m.name === 'worker-alpha')?.selfKey, expectedOwnerKey(workerUuid))
  assert.equal(swarm.posts.length, 1)
  assert.equal(swarm.posts[0].text.includes(`conversation://${expectedOwnerKey(workerUuid)}`), true)
  assert.equal(JSON.stringify(swarm).includes(workerUuid), false)
  assert.equal(JSON.stringify(swarm).includes(coordUuid), false)

  // Session without swarm/ dir returns null; out-of-root throws.
  assert.equal(readNativeSwarm(stale.id, { roots, catalogPath }), null)
  assert.throws(() => readNativeSwarm(coord.id, { roots: { claude: [], codex: [], agy: [] }, catalogPath }))

  // Child IPC op: 'swarm' round-trip.
  const env = isolatedChildEnv({ home: fakeHome, webHome, claude: claudeDir, codex: codexDir, agy: agyRoot })
  const client = createLocalLogsClient()
  const ipcScan = await client.scan({}, { env })
  const ipcCoord = ipcScan.sessions.find((s) => s.selfKey === expectedOwnerKey(coordUuid))
  assert.ok(ipcCoord)
  const ipcSwarm = await client.readSwarm(ipcCoord.id, undefined, { env })
  assert.equal(ipcSwarm?.title, 'v0.2.1 Swarm')
  assert.equal(JSON.stringify(ipcSwarm).includes(workerUuid), false)
})

test('Antigravity SYSTEM_MESSAGE cleans Turn 1 assignment, filters harness noise, emits mid-session wakeups, and skips redundant unreadable-file warnings', (t) => {
  const tmp = makeTempDir(t)
  const agyRoot = path.join(tmp, 'agy')
  const codexRoot = path.join(tmp, 'codex')
  const catalogPath = path.join(tmp, 'cache', 'batch-a.sqlite')
  const workerUuid = '30303030-1111-4000-8000-000000000001'
  const ts1 = '2026-10-20T10:00:00.000Z'
  const ts2 = '2026-10-20T10:01:00.000Z'
  const ts3 = '2026-10-20T10:02:00.000Z'

  writeJsonl(path.join(agyRoot, 'brain', workerUuid, '.system_generated', 'logs', 'transcript.jsonl'), [
    {
      step_index: 0,
      type: 'SYSTEM_MESSAGE',
      created_at: ts1,
      content:
        'The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-10-20T10:00:00Z sender=3e306fa1 priority=MESSAGE_PRIORITY_HIGH content=You have just started. Own the parser.\n</SYSTEM_MESSAGE>',
    },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: ts1,
      model: 'gemini-4-neon',
      content: 'Parser ready.',
      tool_calls: [],
      input_tokens: 100,
      cache_read_tokens: 0,
      output_tokens: 20,
    },
    // Internal harness noise must be filtered out completely.
    {
      step_index: 2,
      type: 'SYSTEM_MESSAGE',
      created_at: ts2,
      content:
        '<SYSTEM_MESSAGE>\n[board] the latest message is #12\n</SYSTEM_MESSAGE>\n<SYSTEM_MESSAGE>\n[quota] model gemini-4-neon-high is low on quota\n</SYSTEM_MESSAGE>',
    },
    // Real mid-session wakeup after Turn 1 replied must close Turn 1 and open Turn 2 wakeup notice.
    {
      step_index: 3,
      type: 'SYSTEM_MESSAGE',
      created_at: ts3,
      content:
        'The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-10-20T10:02:00Z sender=sys priority=HIGH content=Peer finished build\n</SYSTEM_MESSAGE>',
    },
    {
      step_index: 4,
      type: 'PLANNER_RESPONSE',
      created_at: ts3,
      model: 'gemini-4-neon',
      content: 'Running verification.',
      tool_calls: [],
      input_tokens: 80,
      cache_read_tokens: 0,
      output_tokens: 15,
    },
  ])

  // Corrupt Codex .jsonl.zst should increment filesSkipped without flooding snapshot.warnings with per-file English text.
  const badZst = path.join(codexRoot, 'sessions', '2026', '10', '20', 'corrupt.jsonl.zst')
  fs.mkdirSync(path.dirname(badZst), { recursive: true })
  fs.writeFileSync(badZst, Buffer.from([0xff, 0xfe, 0xfd, 0xfc]))

  const roots = { agy: [{ dir: agyRoot }], codex: [{ dir: codexRoot }] }
  const snapshot = scanLocalLogs({ roots, catalogPath })
  assert.equal(snapshot.coverage.codex?.filesSkipped, 1)
  assert.equal(
    (snapshot.warnings ?? []).some((w) => /Skipped unreadable/i.test(w)),
    false,
  )

  const worker = snapshot.sessions.find((s) => s.selfKey === expectedOwnerKey(workerUuid))
  assert.ok(worker)
  const turns = buildTurns(readNativeTranscript(worker.id, { roots, catalogPath }).events)
  assert.equal(turns.length, 2)
  assert.equal(turns[0].brief, 'You have just started. Own the parser.')
  assert.equal(turns[0].brief.includes('<SYSTEM_MESSAGE>'), false)
  assert.equal(turns[0].brief.includes('[Message]'), false)
  assert.equal(turns[0].reply, 'Parser ready.')

  assert.equal(turns[1].brief, '')
  assert.equal(turns[1].reply, 'Running verification.')
  const wakeups = turns[1].steps.filter((step) => step.kind === 'notice' && step.label === 'wakeup')
  assert.equal(wakeups.length, 1)
  assert.equal(wakeups[0].kind === 'notice' ? wakeups[0].text : '', 'Peer finished build')
})

test('transitive archive exclusion hides parent, child, and grandchild from sessions while preserving all usage buckets', (t) => {
  const tmp = makeTempDir(t)
  const agyRoot = path.join(tmp, 'agy')
  const catalogPath = path.join(tmp, 'cache', 'transitive-archive.sqlite')
  const ts = '2026-10-21T10:00:00.000Z'

  const parentUuid = '40404040-1111-4000-8000-000000000001'
  const childUuid = '40404040-1111-4000-8000-000000000002'
  const grandchildUuid = '40404040-1111-4000-8000-000000000003'

  fs.mkdirSync(path.join(agyRoot, 'annotations'), { recursive: true })
  fs.writeFileSync(
    path.join(agyRoot, 'annotations', `${parentUuid}.pbtxt`),
    'archived: true\ntitle: "Old Parent"\n',
    'utf8',
  )

  const parentSubDir = path.join(agyRoot, 'brain', parentUuid, '.system_generated', 'subagents')
  fs.mkdirSync(parentSubDir, { recursive: true })
  fs.writeFileSync(
    path.join(parentSubDir, 'child.json'),
    JSON.stringify({ conversationId: childUuid, subagentDescriptor: { role: 'Child Worker' } }),
    'utf8',
  )

  const childSubDir = path.join(agyRoot, 'brain', childUuid, '.system_generated', 'subagents')
  fs.mkdirSync(childSubDir, { recursive: true })
  fs.writeFileSync(
    path.join(childSubDir, 'grandchild.json'),
    JSON.stringify({ conversationId: grandchildUuid, subagentDescriptor: { role: 'Grandchild Helper' } }),
    'utf8',
  )

  for (const [id, tokens] of [
    [parentUuid, 100],
    [childUuid, 200],
    [grandchildUuid, 300],
  ] as const) {
    writeJsonl(path.join(agyRoot, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl'), [
      {
        type: 'PLANNER_RESPONSE',
        created_at: ts,
        model: 'gemini-4-neon',
        content: 'Done.',
        tool_calls: [],
        input_tokens: tokens,
        cache_read_tokens: 0,
        output_tokens: 10,
      },
    ])
  }

  const snapshot = scanLocalLogs({ roots: { agy: [{ dir: agyRoot }] }, catalogPath })
  assert.deepEqual(snapshot.sessions, [])
  const archived = new Set(snapshot.archivedSelfKeys ?? [])
  assert.equal(archived.has(expectedOwnerKey(parentUuid)), true)
  assert.equal(archived.has(expectedOwnerKey(childUuid)), true)
  assert.equal(archived.has(expectedOwnerKey(grandchildUuid)), true)
  assert.equal(
    snapshot.buckets.reduce((sum, b) => sum + b.usage.inputTokens, 0),
    600,
  )
})

test('orphan native subagents whose parent root is missing on disk are dropped from sessions while keeping usage buckets', (t) => {
  const tmp = makeTempDir(t)
  const codexRoot = path.join(tmp, 'codex')
  const claudeRoot = path.join(tmp, 'claude')
  const catalogPath = path.join(tmp, 'cache', 'orphan-drop.sqlite')
  const ts = '2026-10-21T11:00:00.000Z'

  const missingCodexParent = '50505050-1111-4000-8000-000000000001'
  const orphanCodexChild = '50505050-1111-4000-8000-000000000002'
  const missingClaudeParent = '50505050-1111-4000-8000-000000000003'
  const normalClaudeRoot = '50505050-1111-4000-8000-000000000004'

  writeJsonl(path.join(codexRoot, 'sessions', '2026', '10', '21', 'orphan-codex.jsonl'), [
    {
      timestamp: ts,
      type: 'session_meta',
      payload: {
        id: orphanCodexChild,
        cwd: '/repo',
        source: { subagent: { thread_spawn: { parent_thread_id: missingCodexParent } } },
      },
    },
    { timestamp: ts, type: 'turn_context', payload: { model: 'gpt-6.3-astra' } },
    {
      timestamp: ts,
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          last_usage_includes_reasoning: true,
          last_token_usage: { input_tokens: 150, output_tokens: 15 },
          total_token_usage: { input_tokens: 150, output_tokens: 15 },
        },
      },
    },
  ])

  writeJsonl(path.join(claudeRoot, 'projects', 'proj-o', missingClaudeParent, 'subagents', 'agent-orphan.jsonl'), [
    {
      type: 'assistant',
      timestamp: ts,
      sessionId: 'agent-orphan',
      cwd: '/repo',
      requestId: 'req-o1',
      message: { id: 'msg-o1', model: 'claude-sonnet-5-6', usage: { input_tokens: 250, output_tokens: 25 } },
    },
  ])
  writeJsonl(path.join(claudeRoot, 'projects', 'proj-o', `${normalClaudeRoot}.jsonl`), [
    {
      type: 'assistant',
      timestamp: ts,
      sessionId: normalClaudeRoot,
      cwd: '/repo',
      requestId: 'req-n1',
      message: { id: 'msg-n1', model: 'claude-opus-5-6', usage: { input_tokens: 100, output_tokens: 10 } },
    },
  ])

  const snapshot = scanLocalLogs({
    roots: { codex: [{ dir: codexRoot }], claude: [{ dir: claudeRoot }] },
    catalogPath,
  })
  assert.deepEqual(
    snapshot.sessions.map((s) => s.selfKey),
    [expectedOwnerKey(normalClaudeRoot)],
  )
  assert.equal(
    snapshot.buckets.reduce((sum, b) => sum + b.usage.inputTokens, 0),
    500,
  )
})

test('shell link extraction captures <agent>-<8hex> sidelit IDs from SYSTEM_MESSAGE/GENERIC while ignoring list outputs and >4 ID dumps', (t) => {
  const tmp = makeTempDir(t)
  const agyRoot = path.join(tmp, 'agy')
  const catalogPath = path.join(tmp, 'cache', 'shell-links.sqlite')
  const parentUuid = '60606060-1111-4000-8000-000000000001'
  const ts1 = '2026-10-21T12:00:00.000Z'
  const ts2 = '2026-10-21T12:02:00.000Z'
  const ts3 = '2026-10-21T12:04:00.000Z'
  const ts4 = '2026-10-21T12:06:00.000Z'

  writeJsonl(path.join(agyRoot, 'brain', parentUuid, '.system_generated', 'logs', 'transcript.jsonl'), [
    {
      step_index: 0,
      type: 'SYSTEM_MESSAGE',
      created_at: ts1,
      content: 'Track child agy-a1b2c3d4 closely.',
    },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: ts2,
      model: 'gemini-4-neon',
      content: 'Checking',
      tool_calls: [{ id: 'tc-1', name: 'run_command', args: { CommandLine: 'node sidelit.mjs start codex' } }],
      input_tokens: 100,
      cache_read_tokens: 0,
      output_tokens: 10,
    },
    {
      step_index: 2,
      type: 'GENERIC',
      created_at: ts2,
      content: 'Started session codex-deadbeef',
    },
    // List output must NOT emit shell links.
    {
      step_index: 3,
      type: 'GENERIC',
      created_at: ts3,
      content: 'node sidelit.mjs list --json -> {"sessions":[{"id":"claude-11112222"}]}',
    },
    // Dump with > 4 distinct <agent>-<8hex> IDs must NOT emit shell links.
    {
      step_index: 4,
      type: 'GENERIC',
      created_at: ts4,
      content: 'codex-00000001 codex-00000002 codex-00000003 codex-00000004 codex-00000005',
    },
  ])

  const snapshot = scanLocalLogs({ roots: { agy: [{ dir: agyRoot }] }, catalogPath })
  const links = snapshot.shellLinks ?? []
  const parentKey = expectedOwnerKey(parentUuid)

  assert.equal(
    links.some(
      (l) =>
        l.parentSelfKey === parentKey &&
        l.targetAgent === 'agy' &&
        l.targetSelfKey === expectedOwnerKey('agy-a1b2c3d4'),
    ),
    true,
  )
  assert.equal(
    links.some(
      (l) =>
        l.parentSelfKey === parentKey &&
        l.targetAgent === 'codex' &&
        l.targetSelfKey === expectedOwnerKey('codex-deadbeef'),
    ),
    true,
  )
  assert.equal(
    links.some((l) => l.targetSelfKey === expectedOwnerKey('claude-11112222')),
    false,
  )
  for (const dumped of ['codex-00000001', 'codex-00000002', 'codex-00000003', 'codex-00000004', 'codex-00000005']) {
    assert.equal(
      links.some((l) => l.targetSelfKey === expectedOwnerKey(dumped)),
      false,
      `dumped ID should be ignored: ${dumped}`,
    )
  }
})

test('unparented Antigravity transcripts under antigravity-cli are flagged headlessRoot: true while still counting usage buckets', (t) => {
  const tmp = makeTempDir(t)
  const cliRoot = path.join(tmp, 'antigravity-cli')
  const appRoot = path.join(tmp, 'antigravity')
  const catalogPath = path.join(tmp, 'cache', 'headless-root.sqlite')
  const ts = '2026-10-21T13:00:00.000Z'

  const cliUuid = '70707070-1111-4000-8000-000000000001'
  const appUuid = '70707070-1111-4000-8000-000000000002'

  writeJsonl(path.join(cliRoot, 'brain', cliUuid, '.system_generated', 'logs', 'transcript.jsonl'), [
    {
      type: 'PLANNER_RESPONSE',
      created_at: ts,
      model: 'gemini-4-neon',
      content: 'Headless output',
      tool_calls: [],
      input_tokens: 250,
      cache_read_tokens: 0,
      output_tokens: 25,
    },
  ])
  writeJsonl(path.join(appRoot, 'brain', appUuid, '.system_generated', 'logs', 'transcript.jsonl'), [
    {
      type: 'PLANNER_RESPONSE',
      created_at: ts,
      model: 'gemini-4-neon',
      content: 'Desktop output',
      tool_calls: [],
      input_tokens: 150,
      cache_read_tokens: 0,
      output_tokens: 15,
    },
  ])

  const snapshot = scanLocalLogs({
    roots: { agy: [{ dir: cliRoot }, { dir: appRoot }] },
    catalogPath,
  })
  const byKey = new Map(snapshot.sessions.map((s) => [s.selfKey, s]))
  assert.equal(byKey.get(expectedOwnerKey(cliUuid))?.headlessRoot, true)
  assert.equal(Boolean(byKey.get(expectedOwnerKey(appUuid))?.headlessRoot), false)
  assert.equal(
    snapshot.buckets.reduce((sum, b) => sum + b.usage.inputTokens, 0),
    400,
  )
})

test('readNativeSwarm truncates oversized board.jsonl posts within 32768 chars while preserving trailing ellipsis', (t) => {
  const tmp = makeTempDir(t)
  const agyRoot = path.join(tmp, 'agy')
  const catalogPath = path.join(tmp, 'cache', 'swarm-trunc.sqlite')
  const convUuid = '82828282-1111-4000-8000-000000000001'
  const ts = '2026-10-22T11:00:00.000Z'

  const genDir = path.join(agyRoot, 'brain', convUuid, '.system_generated')
  writeJsonl(path.join(genDir, 'logs', 'transcript.jsonl'), [
    {
      type: 'PLANNER_RESPONSE',
      created_at: ts,
      model: 'gemini-4-neon',
      content: 'Done.',
      tool_calls: [],
      input_tokens: 100,
      cache_read_tokens: 0,
      output_tokens: 10,
    },
  ])
  writeJsonl(path.join(genDir, 'swarm', 'board.jsonl'), [
    { seq: 1, agent: 'worker', text: 'a'.repeat(40_000), time: ts },
  ])

  const roots = { agy: [{ dir: agyRoot }] }
  const snapshot = scanLocalLogs({ roots, catalogPath })
  const session = snapshot.sessions.find((s) => s.selfKey === expectedOwnerKey(convUuid))
  assert.ok(session)

  const swarm = readNativeSwarm(session.id, { roots, catalogPath })
  assert.equal(swarm?.posts.length, 1)
  const postText = swarm.posts[0].text
  assert.ok(postText.length <= 32768, `expected post.text.length <= 32768, got ${postText.length}`)
  assert.equal(postText.endsWith('…'), true, 'expected truncated swarm post to preserve trailing ellipsis')
})

test('scanLocalLogs skips re-reading unchanged Antigravity annotations/*.pbtxt files on cache hit', (t) => {
  const tmp = makeTempDir(t)
  const agyRoot = path.join(tmp, 'agy')
  const catalogPath = path.join(tmp, 'cache', 'pbtxt-cache.sqlite')
  const convUuid = '83838383-1111-4000-8000-000000000001'
  const ts = '2026-10-22T12:00:00.000Z'

  const annDir = path.join(agyRoot, 'annotations')
  fs.mkdirSync(annDir, { recursive: true })
  fs.writeFileSync(path.join(annDir, `${convUuid}.pbtxt`), 'title: "Cached Annotation"\n', 'utf8')
  writeJsonl(path.join(agyRoot, 'brain', convUuid, '.system_generated', 'logs', 'transcript.jsonl'), [
    {
      type: 'PLANNER_RESPONSE',
      created_at: ts,
      model: 'gemini-4-neon',
      content: 'Done.',
      tool_calls: [],
      input_tokens: 100,
      cache_read_tokens: 0,
      output_tokens: 10,
    },
  ])

  const roots = { agy: [{ dir: agyRoot }] }
  const first = scanLocalLogs({ roots, catalogPath })
  assert.equal(first.sessions.find((s) => s.selfKey === expectedOwnerKey(convUuid))?.title, 'Cached Annotation')

  const readSpy = t.mock.method(fs, 'readFileSync')
  const second = scanLocalLogs({ roots, catalogPath })
  assert.equal(second.sessions.find((s) => s.selfKey === expectedOwnerKey(convUuid))?.title, 'Cached Annotation')

  const pbtxtReads = readSpy.mock.calls.filter((call) => String(call.arguments[0]).endsWith('.pbtxt'))
  assert.equal(
    pbtxtReads.length,
    0,
    `expected zero .pbtxt fs.readFileSync calls on unchanged second scan, got ${pbtxtReads.length}`,
  )
})

test('Claude equal-output streaming frames tie-break on higher inputTokens identically in scanLocalLogs and readNativeTranscript', (t) => {
  const tmp = makeTempDir(t)
  const claudeRoot = path.join(tmp, 'claude')
  const catalogPath = path.join(tmp, 'cache', 'claude-tiebreak.sqlite')
  const sessionUuid = '84848484-1111-4000-8000-000000000001'
  const ts1 = '2026-10-22T13:00:00.000Z'
  const ts2 = '2026-10-22T13:00:02.000Z'
  const ts3 = '2026-10-22T13:00:03.000Z'

  writeJsonl(path.join(claudeRoot, 'projects', 'proj-tie', `${sessionUuid}.jsonl`), [
    {
      type: 'user',
      timestamp: ts1,
      sessionId: sessionUuid,
      cwd: '/repo',
      message: { role: 'user', content: 'Check tie-break parity' },
    },
    {
      type: 'assistant',
      timestamp: ts2,
      sessionId: sessionUuid,
      requestId: 'req-tie-1',
      message: {
        id: 'msg-tie-1',
        model: 'claude-sonnet-5-6',
        content: [{ type: 'text', text: 'Working...' }],
        usage: { input_tokens: 500, output_tokens: 10 },
      },
    },
    {
      type: 'assistant',
      timestamp: ts3,
      sessionId: sessionUuid,
      requestId: 'req-tie-1',
      message: {
        id: 'msg-tie-1',
        model: 'claude-sonnet-5-6',
        content: [{ type: 'text', text: 'Done.' }],
        usage: { input_tokens: 100, output_tokens: 10 },
      },
    },
  ])

  const roots = { claude: [{ dir: claudeRoot }] }
  const snapshot = scanLocalLogs({ roots, catalogPath })
  assert.equal(snapshot.buckets.length, 1)
  assert.equal(snapshot.buckets[0].usage.inputTokens, 500)

  const session = snapshot.sessions.find((s) => s.selfKey === expectedOwnerKey(sessionUuid))
  assert.ok(session)
  assert.equal(session.usage?.inputTokens, 500)

  const transcript = readNativeTranscript(session.id, { roots, catalogPath })
  const turnEnd = transcript.events.find((ev) => ev.type === 'turn_end')
  assert.ok(turnEnd && turnEnd.type === 'turn_end')
  assert.equal(turnEnd.usage?.inputTokens, 500)
})

test('child shell command referencing an older active parent UUID in a scratch path never inverts or cycles parent lineage', (t) => {
  const tmp = makeTempDir(t)
  const agyRoot = path.join(tmp, 'agy')
  const catalogPath = path.join(tmp, 'cache', 'shell-inversion.sqlite')
  const parentUuid = '85858585-1111-4000-8000-000000000001'
  const childUuid = '85858585-1111-4000-8000-000000000002'
  const t0 = '2026-10-20T10:00:00.000Z'
  const t1 = '2026-10-22T11:00:00.000Z'
  const t2 = '2026-10-22T12:00:00.000Z'

  const parentGenDir = path.join(agyRoot, 'brain', parentUuid, '.system_generated')
  writeJsonl(path.join(parentGenDir, 'logs', 'transcript.jsonl'), [
    {
      type: 'PLANNER_RESPONSE',
      created_at: t0,
      model: 'gemini-4-neon',
      content: 'Starting coordinator work.',
      tool_calls: [],
      input_tokens: 100,
      cache_read_tokens: 0,
      output_tokens: 10,
    },
    {
      type: 'PLANNER_RESPONSE',
      created_at: t2,
      model: 'gemini-4-neon',
      content: 'Still active after child ran.',
      tool_calls: [],
      input_tokens: 100,
      cache_read_tokens: 0,
      output_tokens: 10,
    },
  ])

  fs.mkdirSync(path.join(parentGenDir, 'subagents'), { recursive: true })
  fs.writeFileSync(
    path.join(parentGenDir, 'subagents', 'sub-1.json'),
    JSON.stringify({ conversationId: childUuid, subagentDescriptor: { role: 'Verifier' } }),
    'utf8',
  )

  writeJsonl(path.join(agyRoot, 'brain', childUuid, '.system_generated', 'logs', 'transcript.jsonl'), [
    {
      type: 'PLANNER_RESPONSE',
      created_at: t1,
      model: 'gemini-4-neon',
      content: 'Checking scratch script.',
      tool_calls: [
        {
          id: 'tc-inv-1',
          name: 'run_command',
          args: { CommandLine: `agy --version && node /tmp/brain/${parentUuid}/scratch/check.mjs` },
        },
      ],
      input_tokens: 80,
      cache_read_tokens: 0,
      output_tokens: 10,
    },
  ])

  const snapshot = scanLocalLogs({ roots: { agy: [{ dir: agyRoot }] }, catalogPath })
  const bySelfKey = new Map(snapshot.sessions.map((s) => [s.selfKey, s]))

  const parent = bySelfKey.get(expectedOwnerKey(parentUuid))
  const child = bySelfKey.get(expectedOwnerKey(childUuid))
  assert.ok(parent, 'parent session must remain present in snapshot.sessions')
  assert.ok(child, 'child session must remain present in snapshot.sessions')
  assert.equal(parent.parent, undefined, 'parent must remain a top-level root and never invert into a shell child')
  assert.deepEqual(child.parent, { selfKey: expectedOwnerKey(parentUuid), via: 'subagent' })
})

test('LocalLogsService opt-out blocks stale in-flight callers from rescanning or reading transcripts until re-enabled', async () => {
  let scanCalls = 0
  let clearCalls = 0
  let transcriptCalls = 0

  const makeSnap = (): LocalLogsSnapshot => ({
    version: LOCAL_LOGS_PROTOCOL_VERSION,
    scannedAt: '2026-10-22T14:00:00.000Z',
    partial: false,
    buckets: [
      {
        slot: slotOf('2026-10-22T14:00:00.000Z'),
        agent: 'claude',
        model: 'claude-opus-5-6',
        usage: { inputTokens: 1000, outputTokens: 100 },
        requests: 1,
      },
    ],
    sessions: [
      {
        id: 'nat-1111222233334444',
        selfKey: '1111222233334444',
        agent: 'claude',
        cwd: '/repo',
        title: 'Active Native Session',
        status: 'idle',
        createdAt: '2026-10-22T14:00:00.000Z',
        updatedAt: '2026-10-22T14:00:00.000Z',
      },
    ],
    archivedSelfKeys: ['aaaa1111bbbb2222'],
    shellLinks: [
      {
        parentSelfKey: '1111222233334444',
        targetAgent: 'codex',
        targetSelfKey: '2222333344445555',
        toolStartMs: 1_000,
        toolEndMs: 2_000,
      },
    ],
    coverage: {},
  })

  const fakeClient: LocalLogsClient = {
    request: async () => {
      throw new Error('unused')
    },
    scan: async () => {
      scanCalls += 1
      return makeSnap()
    },
    readTranscript: async () => {
      transcriptCalls += 1
      return { events: [], detail: {} }
    },
    readSwarm: async () => null,
    abortAll: async () => {},
    clearCache: () => {
      clearCalls += 1
    },
  }

  const service = createLocalLogsService(fakeClient, { refreshWaitMs: 50 })
  await service.onSettingsChanged({ localLogs: true })
  const initialUsage = await service.getUsage(true, [])
  assert.equal(initialUsage.enabled, true)
  assert.equal(scanCalls, 1)
  assert.equal(service.getNativeSessions([]).length, 1)

  // Simulate an in-flight /api/sessions caller that saw localLogs: true before opt-out ran,
  // then invokes service methods AFTER onSettingsChanged({ localLogs: false }) completes.
  await service.onSettingsChanged({ localLogs: false })
  assert.equal(clearCalls, 1)
  const scansAfterOptOut = scanCalls

  assert.deepEqual(service.getNativeSessions([]), [])
  assert.equal(scanCalls, scansAfterOptOut, 'stale getNativeSessions after opt-out must not trigger a new scan')
  assert.deepEqual(service.getArchivedSelfKeys?.([]), [])
  assert.deepEqual(service.getShellLinks?.([]), [])
  const disabledUsage = await service.getUsage(true, [])
  assert.deepEqual(disabledUsage, { enabled: false, scanning: false, snapshot: null })
  assert.equal(scanCalls, scansAfterOptOut, 'opted-out getUsage must not trigger a new scan')

  await assert.rejects(
    () => service.readTranscript('nat-1111222233334444', []),
    (err: unknown) => err instanceof Error && 'code' in err && err.code === 'forbidden',
  )
  assert.equal(transcriptCalls, 0)

  // Re-enabling restores normal scanning and transcript reads.
  await service.onSettingsChanged({ localLogs: true })
  const restoredUsage = await service.getUsage(true, [])
  assert.equal(restoredUsage.enabled, true)
  assert.equal(scanCalls, scansAfterOptOut + 1)
  assert.equal(service.getNativeSessions([]).length, 1)
  await service.readTranscript('nat-1111222233334444', [])
  assert.equal(transcriptCalls, 1)
  await service.close()
})

test('native Claude Haiku >100K conversation matches Usage bucket $0.75 total via per-(model, tier) breakdown', (t) => {
  const tmp = makeTempDir(t)
  const claudeRoot = path.join(tmp, 'claude')
  const catalogPath = path.join(tmp, 'cache', 'haiku-tier-parity.sqlite')
  const sessionUuid = '86868686-1111-4000-8000-000000000001'
  const ts1 = '2026-10-22T15:00:00.000Z'
  const ts2 = '2026-10-22T15:00:05.000Z'

  writeJsonl(path.join(claudeRoot, 'projects', 'proj-haiku-tier', `${sessionUuid}.jsonl`), [
    {
      type: 'user',
      timestamp: ts1,
      sessionId: sessionUuid,
      cwd: '/repo',
      message: { role: 'user', content: 'Summarize large context' },
    },
    {
      type: 'assistant',
      timestamp: ts2,
      sessionId: sessionUuid,
      requestId: 'req-haiku-1m',
      message: {
        id: 'msg-haiku-1m',
        model: 'claude-haiku-5-5',
        content: [{ type: 'text', text: 'Done.' }],
        usage: { input_tokens: 1_000_000, output_tokens: 100_000 },
      },
    },
  ])

  for (const snapshot of [
    scanLocalLogs({ roots: { claude: [{ dir: claudeRoot }] }, catalogPath }),
    scanLocalLogs({ roots: { claude: [{ dir: claudeRoot }] }, catalogPath }),
  ]) {
    const bucketUsd = snapshot.buckets.reduce((sum, b) => sum + (estimateCost(b.usage, b.model, b.tier)?.usd ?? 0), 0)
    assert.equal(bucketUsd, 0.75)

    const nativeSession = snapshot.sessions.find((s) => s.selfKey === expectedOwnerKey(sessionUuid))
    assert.ok(nativeSession, 'expected native Haiku session in snapshot.sessions')
    assert.equal(estimateCost(nativeSession.usage, nativeSession.model)?.usd, 0.75)
  }
})

test('LocalLogsService pins authoritative WSL targets so WSL-only revocation blocks stale caller targets', async () => {
  const staleTargets: WslTarget[] = [{ distro: 'Ubuntu-24.04', agents: ['agy'] }]
  const scanTargets: Array<WslTarget[] | undefined> = []
  const transcriptTargets: Array<WslTarget[] | undefined> = []
  const swarmTargets: Array<WslTarget[] | undefined> = []

  const makeSnap = (wslTargets?: WslTarget[]): LocalLogsSnapshot => ({
    version: LOCAL_LOGS_PROTOCOL_VERSION,
    scannedAt: '2026-10-22T16:00:00.000Z',
    partial: false,
    buckets: [],
    sessions:
      (wslTargets?.length ?? 0) > 0
        ? [
            {
              id: 'nat-1234567890abcdef',
              selfKey: '1234567890abcdef',
              agent: 'agy',
              env: `wsl:${wslTargets?.[0].distro}`,
              cwd: '/repo',
              title: 'WSL Session',
              status: 'idle',
              createdAt: '2026-10-22T16:00:00.000Z',
              updatedAt: '2026-10-22T16:00:00.000Z',
            },
          ]
        : [],
    coverage: {},
  })

  const fakeClient: LocalLogsClient = {
    request: async () => {
      throw new Error('unused')
    },
    scan: async (input) => {
      scanTargets.push(input?.wslTargets ? [...input.wslTargets] : input?.wslTargets)
      return makeSnap(input?.wslTargets)
    },
    readTranscript: async (_publicId, wslTargets) => {
      transcriptTargets.push(wslTargets ? [...wslTargets] : wslTargets)
      return { events: [], detail: {} }
    },
    readSwarm: async (_publicId, wslTargets) => {
      swarmTargets.push(wslTargets ? [...wslTargets] : wslTargets)
      return null
    },
    abortAll: async () => {},
    clearCache: () => {},
  }

  const service = createLocalLogsService(fakeClient, { refreshWaitMs: 0 })
  try {
    await service.onSettingsChanged({ localLogs: true, wslDistros: staleTargets })
    scanTargets.length = 0
    await service.onSettingsChanged({ localLogs: true, wslDistros: [] })

    // Simulate stale in-flight callers still passing revoked Ubuntu-24.04 targets.
    assert.deepEqual(service.getNativeSessions(staleTargets), [])
    await service.readTranscript('nat-1234567890abcdef', staleTargets)
    await service.readSwarm('nat-1234567890abcdef', staleTargets)

    assert.ok(scanTargets.length >= 1, 'expected at least one scan call after revocation')
    for (const targets of scanTargets) {
      assert.deepEqual(targets ?? [], [], 'scan must receive [] rather than stale revoked WSL targets')
    }
    assert.equal(transcriptTargets.length, 1)
    assert.deepEqual(
      transcriptTargets[0] ?? [],
      [],
      'readTranscript must receive [] rather than stale revoked WSL targets',
    )
    assert.equal(swarmTargets.length, 1)
    assert.deepEqual(swarmTargets[0] ?? [], [], 'readSwarm must receive [] rather than stale revoked WSL targets')
  } finally {
    await service.close()
  }
})

test('selectCappedWithClosure scopes descendant closure by (env, selfKey) when capping native roots', () => {
  const maybeSelect: unknown = Reflect.get(scannerModule, 'selectCappedWithClosure')
  assert.equal(typeof maybeSelect, 'function', 'expected selectCappedWithClosure export from scanner.ts')
  const selectCappedWithClosure = maybeSelect as (
    sessions: ListedNativeSession[],
    limitPerAgent: number,
  ) => ListedNativeSession[]

  const localRoot1: ListedNativeSession = {
    id: 'nat-0000000000000001',
    selfKey: 'collide000000001',
    agent: 'claude',
    cwd: '/repo',
    status: 'idle',
    createdAt: '2026-10-22T12:00:00.000Z',
    updatedAt: '2026-10-22T12:05:00.000Z',
  }
  const localRoot2: ListedNativeSession = {
    id: 'nat-0000000000000002',
    selfKey: 'other00000000002',
    agent: 'claude',
    cwd: '/repo',
    status: 'idle',
    createdAt: '2026-10-22T11:00:00.000Z',
    updatedAt: '2026-10-22T11:05:00.000Z',
  }
  const wslRoot: ListedNativeSession = {
    id: 'nat-0000000000000003',
    selfKey: 'collide000000001',
    agent: 'claude',
    env: 'wsl:Ubuntu-24.04',
    cwd: '/repo',
    status: 'idle',
    createdAt: '2026-10-22T10:00:00.000Z',
    updatedAt: '2026-10-22T10:05:00.000Z',
  }
  const wslChild: ListedNativeSession = {
    id: 'nat-0000000000000004',
    selfKey: 'wslchild00000004',
    agent: 'claude',
    env: 'wsl:Ubuntu-24.04',
    cwd: '/repo',
    status: 'idle',
    createdAt: '2026-10-22T10:01:00.000Z',
    updatedAt: '2026-10-22T10:04:00.000Z',
    parent: { selfKey: 'collide000000001', via: 'subagent' },
  }

  const selected = selectCappedWithClosure([localRoot1, localRoot2, wslRoot, wslChild], 2)
  assert.deepEqual(selected.map((s) => s.id).sort(), ['nat-0000000000000001', 'nat-0000000000000002'])
})

test('real child-process streaming delivers warm SQLite snapshot before new files finish and enforces WSL consent on warm cache', async (t) => {
  const tmp = makeTempDir(t)
  const fakeHome = path.join(tmp, 'home')
  const webHome = path.join(tmp, 'web-home')
  const claudeDir = path.join(tmp, 'claude')
  const codexDir = path.join(tmp, 'codex')
  const agyDir = path.join(tmp, 'agy')
  for (const dir of [fakeHome, webHome, claudeDir, codexDir, agyDir]) fs.mkdirSync(dir, { recursive: true })

  const warmUuid = '91919191-1111-4000-8000-000000000001'
  const freshUuid = '91919191-1111-4000-8000-000000000002'
  const ts1 = '2026-10-23T10:00:00.000Z'
  const ts2 = '2026-10-23T11:00:00.000Z'

  writeJsonl(path.join(codexDir, 'sessions', '2026', '10', '23', 'warm.jsonl'), [
    { timestamp: ts1, type: 'session_meta', payload: { id: warmUuid, cwd: '/repo' } },
    { timestamp: ts1, type: 'turn_context', payload: { model: 'gpt-6.3-astra' } },
    {
      timestamp: ts1,
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          last_usage_includes_reasoning: true,
          last_token_usage: { input_tokens: 300, output_tokens: 30 },
          total_token_usage: { input_tokens: 300, output_tokens: 30 },
        },
      },
    },
  ])
  writeJsonl(path.join(codexDir, 'session_index.jsonl'), [{ id: warmUuid, thread_name: 'Warm Cached Thread' }])

  const env = isolatedChildEnv({ home: fakeHome, webHome, claude: claudeDir, codex: codexDir, agy: agyDir })
  const client = createLocalLogsClient()
  const seed = await client.scan({}, { env })
  assert.equal(seed.sessions.length, 1)

  // Add a brand-new conversation file and run a streaming child-process scan.
  writeJsonl(path.join(codexDir, 'sessions', '2026', '10', '23', 'fresh.jsonl'), [
    { timestamp: ts2, type: 'session_meta', payload: { id: freshUuid, cwd: '/repo' } },
    { timestamp: ts2, type: 'turn_context', payload: { model: 'gpt-6.3-astra' } },
    {
      timestamp: ts2,
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          last_usage_includes_reasoning: true,
          last_token_usage: { input_tokens: 400, output_tokens: 40 },
          total_token_usage: { input_tokens: 400, output_tokens: 40 },
        },
      },
    },
  ])

  const frames: LocalLogsStreamFrame[] = []
  let resolved = false
  let warmDeliveredBeforeResolve = false
  const finalSnap = await client.scan(
    {},
    {
      env,
      onFrame: (frame) => {
        frames.push(frame)
        if (frame.kind === 'snapshot' && frame.includesBuckets === false && !resolved) {
          warmDeliveredBeforeResolve = true
        }
      },
    },
  )
  resolved = true

  assert.equal(warmDeliveredBeforeResolve, true, 'expected warm snapshot frame before scan resolved')
  const warmFrame = frames.find(
    (f): f is Extract<LocalLogsStreamFrame, { kind: 'snapshot' }> =>
      f.kind === 'snapshot' && f.includesBuckets === false,
  )
  assert.ok(warmFrame, 'expected warm snapshot frame with includesBuckets: false')
  assert.equal(warmFrame.data.partial, true)
  assert.deepEqual(warmFrame.data.buckets, [])
  assert.equal(
    warmFrame.data.sessions.some((s) => s.selfKey === expectedOwnerKey(warmUuid) && s.title === 'Warm Cached Thread'),
    true,
  )
  assert.equal(
    warmFrame.data.sessions.some((s) => s.selfKey === expectedOwnerKey(freshUuid)),
    false,
    'warm frame must come from SQLite cache before parsing the new file',
  )
  assert.equal(finalSnap.partial, false)
  assert.equal(finalSnap.sessions.length, 2)
  assert.equal(
    finalSnap.buckets.reduce((sum, b) => sum + b.usage.inputTokens, 0),
    700,
  )

  // Consent enforcement on warm cache: revoking/omitting a WSL target hides its cached rows from the warm frame too.
  const hostRoot = path.join(tmp, 'codex-host')
  const wslRoot = path.join(tmp, 'codex-wsl')
  const consentCatalog = path.join(tmp, 'cache', 'warm-consent.sqlite')
  const hostUuid = '92929292-1111-4000-8000-000000000001'
  const wslUuid = '92929292-1111-4000-8000-000000000002'

  for (const [root, id, tokens] of [
    [hostRoot, hostUuid, 111],
    [wslRoot, wslUuid, 222],
  ] as const) {
    writeJsonl(path.join(root, 'sessions', '2026', '10', '23', `${id}.jsonl`), [
      { timestamp: ts1, type: 'session_meta', payload: { id, cwd: '/repo' } },
      { timestamp: ts1, type: 'turn_context', payload: { model: 'gpt-6.3-astra' } },
      {
        timestamp: ts1,
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            last_usage_includes_reasoning: true,
            last_token_usage: { input_tokens: tokens, output_tokens: 10 },
            total_token_usage: { input_tokens: tokens, output_tokens: 10 },
          },
        },
      },
    ])
  }

  const withWsl = scanLocalLogs({
    roots: { codex: [{ dir: hostRoot }, { dir: wslRoot, env: 'wsl:Ubuntu-24.04' }] },
    catalogPath: consentCatalog,
  })
  assert.equal(withWsl.sessions.length, 2)

  const consentFrames: LocalLogsStreamFrame[] = []
  scanLocalLogs({
    roots: { codex: [{ dir: hostRoot }] },
    catalogPath: consentCatalog,
    onFrame: (frame) => consentFrames.push(frame),
  })
  const warmAfterRevoke = consentFrames.find(
    (f): f is Extract<LocalLogsStreamFrame, { kind: 'snapshot' }> =>
      f.kind === 'snapshot' && f.includesBuckets === false,
  )
  assert.ok(warmAfterRevoke, 'expected warm snapshot for remaining consented host root')
  assert.deepEqual(
    warmAfterRevoke.data.sessions.map((s) => s.selfKey),
    [expectedOwnerKey(hostUuid)],
    'revoked WSL rows must be excluded from warm frame',
  )
})

test('cold streaming scan applies metadata before sessions and commits before publishing intermediate snapshots', (t) => {
  const tmp = makeTempDir(t)
  const agyRoot = path.join(tmp, 'agy')
  const catalogPath = path.join(tmp, 'cache', 'meta-before-sessions.sqlite')

  const archivedUuid = '93939393-1111-4000-8000-000000000001'
  const parentUuid = '93939393-1111-4000-8000-000000000002'
  const subagentUuid = '93939393-1111-4000-8000-000000000003'
  const regularUuid = '93939393-1111-4000-8000-000000000004'

  fs.mkdirSync(path.join(agyRoot, 'annotations'), { recursive: true })
  fs.writeFileSync(
    path.join(agyRoot, 'annotations', `${archivedUuid}.pbtxt`),
    'archived: true\ntitle: "Archived Should Never Flash"\n',
    'utf8',
  )
  fs.mkdirSync(path.join(agyRoot, 'brain', parentUuid, '.system_generated', 'subagents'), { recursive: true })
  fs.writeFileSync(
    path.join(agyRoot, 'brain', parentUuid, '.system_generated', 'subagents', 'sub-1.json'),
    JSON.stringify({ conversationId: subagentUuid, subagentDescriptor: { role: 'Hidden Subagent' } }),
    'utf8',
  )

  // Make archived & subagent files newest so newest-first parsing processes them BEFORE parentUuid.
  const entries: Array<[string, string, number]> = [
    [archivedUuid, '2026-10-23T12:04:00.000Z', Date.parse('2026-10-23T12:04:00.000Z')],
    [subagentUuid, '2026-10-23T12:03:00.000Z', Date.parse('2026-10-23T12:03:00.000Z')],
    [regularUuid, '2026-10-23T12:02:00.000Z', Date.parse('2026-10-23T12:02:00.000Z')],
    [parentUuid, '2026-10-23T12:01:00.000Z', Date.parse('2026-10-23T12:01:00.000Z')],
  ]
  for (const [id, ts, mtimeMs] of entries) {
    const file = path.join(agyRoot, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl')
    writeJsonl(file, [
      { type: 'USER_INPUT', created_at: ts, content: `Prompt for ${id}` },
      {
        type: 'PLANNER_RESPONSE',
        created_at: ts,
        model: 'gemini-4-neon',
        content: `Reply for ${id}`,
        tool_calls: [],
        input_tokens: 100,
        cache_read_tokens: 0,
        output_tokens: 10,
      },
    ])
    const d = new Date(mtimeMs)
    fs.utimesSync(file, d, d)
  }

  // Advance Date.now() so intermediate streaming snapshots fire deterministically during cold parsing.
  let fakeNow = Date.now()
  t.mock.method(Date, 'now', () => {
    fakeNow += 1_500
    return fakeNow
  })

  const roots = { agy: [{ dir: agyRoot }] }
  let intermediateSnapshots = 0
  let transcriptsVerified = 0

  const finalSnap = scanLocalLogs({
    roots,
    catalogPath,
    onFrame: (frame) => {
      if (frame.kind !== 'snapshot') return
      intermediateSnapshots += 1
      assert.equal(frame.includesBuckets, false)
      for (const s of frame.data.sessions) {
        assert.notEqual(s.selfKey, expectedOwnerKey(archivedUuid), 'archived session must never flash in snapshot')
        if (s.selfKey === expectedOwnerKey(subagentUuid)) {
          assert.equal(
            s.parent?.selfKey,
            expectedOwnerKey(parentUuid),
            'subagent must never flash as an unparented top-level row',
          )
        }
        // Commit-before-publish: every session published in an intermediate snapshot must be readable right away.
        const transcript = readNativeTranscript(s.id, { roots, catalogPath })
        assert.ok(transcript.events.length > 0, `readTranscript must succeed immediately for ${s.id}`)
        transcriptsVerified += 1
      }
    },
  })

  assert.ok(intermediateSnapshots > 0, 'expected at least one intermediate streaming snapshot during cold scan')
  assert.ok(transcriptsVerified > 0, 'expected at least one intermediate session transcript verified')
  assert.equal(finalSnap.partial, false)
  assert.equal(
    finalSnap.sessions.some((s) => s.selfKey === expectedOwnerKey(archivedUuid)),
    false,
  )
  const sub = finalSnap.sessions.find((s) => s.selfKey === expectedOwnerKey(subagentUuid))
  assert.deepEqual(sub?.parent, { selfKey: expectedOwnerKey(parentUuid), via: 'subagent' })
})

test('createLocalLogsService streams initial session-only frames, protects settled snapshots from bucketless rescans, and stops tight-looping on scan failure', async () => {
  const ts1 = '2026-10-23T13:00:00.000Z'
  const ts2 = '2026-10-23T13:05:00.000Z'
  const initialSession: ListedNativeSession = {
    id: 'nat-aaaa000000000001',
    selfKey: 'aaaa000000000001',
    agent: 'codex',
    cwd: '/repo',
    title: 'Initial',
    status: 'idle',
    createdAt: ts1,
    updatedAt: ts1,
  }
  const streamedSession: ListedNativeSession = {
    id: 'nat-bbbb000000000002',
    selfKey: 'bbbb000000000002',
    agent: 'claude',
    cwd: '/repo',
    title: 'Streamed Early',
    status: 'idle',
    createdAt: ts2,
    updatedAt: ts2,
  }
  const bucketlessStaleWarm: ListedNativeSession = {
    id: 'nat-cccc000000000003',
    selfKey: 'cccc000000000003',
    agent: 'agy',
    cwd: '/repo',
    title: 'Bucketless Warm Must Not Overwrite Settled',
    status: 'idle',
    createdAt: ts1,
    updatedAt: ts1,
  }

  let scanCount = 0
  let releaseFirst!: () => void
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })
  let notifyFirstFrame!: () => void
  const firstFrameEmitted = new Promise<void>((resolve) => {
    notifyFirstFrame = resolve
  })
  let releaseSecond!: () => void
  const secondGate = new Promise<void>((resolve) => {
    releaseSecond = resolve
  })
  let notifySecondFrame!: () => void
  const secondFrameEmitted = new Promise<void>((resolve) => {
    notifySecondFrame = resolve
  })

  const fakeClient: LocalLogsClient = {
    request: async () => {
      throw new Error('unused')
    },
    scan: async (_input, opts) => {
      scanCount += 1
      if (scanCount === 1) {
        // Initial scan emits an includesBuckets:false warm frame BEFORE settling.
        opts?.onFrame?.({
          version: LOCAL_LOGS_PROTOCOL_VERSION,
          kind: 'snapshot',
          includesBuckets: false,
          done: 1,
          total: 3,
          data: {
            version: LOCAL_LOGS_PROTOCOL_VERSION,
            scannedAt: ts1,
            partial: true,
            buckets: [],
            sessions: [initialSession],
            coverage: {},
          },
        })
        notifyFirstFrame()
        await firstGate
        return {
          version: LOCAL_LOGS_PROTOCOL_VERSION,
          scannedAt: ts1,
          partial: false,
          buckets: [
            {
              slot: slotOf(ts1),
              agent: 'codex',
              model: 'gpt-6.3-astra',
              usage: { inputTokens: 1234, outputTokens: 100 },
              requests: 1,
            },
          ],
          sessions: [initialSession],
          coverage: {},
        }
      }
      // Subsequent rescan emits an includesBuckets:false frame while usageSnapshot is already populated.
      opts?.onFrame?.({
        version: LOCAL_LOGS_PROTOCOL_VERSION,
        kind: 'snapshot',
        includesBuckets: false,
        done: 1,
        total: 4,
        data: {
          version: LOCAL_LOGS_PROTOCOL_VERSION,
          scannedAt: ts2,
          partial: true,
          buckets: [],
          sessions: [bucketlessStaleWarm],
          coverage: {},
        },
      })
      notifySecondFrame()
      await secondGate
      return {
        version: LOCAL_LOGS_PROTOCOL_VERSION,
        scannedAt: ts2,
        partial: false,
        buckets: [
          {
            slot: slotOf(ts2),
            agent: 'claude',
            model: 'claude-opus-5-6',
            usage: { inputTokens: 5678, outputTokens: 200 },
            requests: 2,
          },
        ],
        sessions: [initialSession, streamedSession],
        coverage: {},
      }
    },
    readTranscript: async () => ({ events: [], detail: {} }),
    readSwarm: async () => null,
    abortAll: async () => {},
    clearCache: () => {},
  }

  const service = createLocalLogsService(fakeClient, { refreshWaitMs: 20 })
  try {
    // Phase 1 (initial scan): warm session-only frame updates getNativeSessions immediately and keeps history pending.
    service.warm([])
    await firstFrameEmitted
    assert.deepEqual(
      service.getNativeSessions([]).map((s) => s.id),
      ['nat-aaaa000000000001'],
    )
    assert.deepEqual(service.getHistoryStatus([]), { ready: true, scanning: true, done: 1, total: 3 })

    releaseFirst()
    await new Promise((resolve) => setTimeout(resolve, 25))
    const firstUsage = await service.getUsage(false, [])
    assert.equal(firstUsage.scanning, false)
    assert.equal(firstUsage.snapshot?.buckets[0]?.usage.inputTokens, 1234)
    assert.equal(service.getHistoryStatus([]).scanning, false)

    // Phase 2 (subsequent rescan after initial settle):
    // - getHistoryStatus().scanning stays false (initial history already settled)
    // - getUsage().scanning reports true while rescan is in flight and preserves cached 1234 buckets
    // - bucketless includesBuckets:false frame does NOT overwrite settled getNativeSessions()
    const refreshPromise = service.getUsage(true, [])
    await secondFrameEmitted
    const midUsage = await refreshPromise

    assert.equal(midUsage.scanning, true, 'getUsage must still report scanning: true while background rescan runs')
    assert.equal(
      midUsage.snapshot?.buckets[0]?.usage.inputTokens,
      1234,
      'intermediate includesBuckets:false frame must NOT wipe previously loaded Usage buckets',
    )
    assert.equal(
      service.getHistoryStatus([]).scanning,
      false,
      'subsequent rescan must NOT re-enter pending history scanning state after initial settle',
    )
    assert.deepEqual(
      service.getNativeSessions([]).map((s) => s.id),
      ['nat-aaaa000000000001'],
      'bucketless warm frame must NOT overwrite settled deduplicated sessionSnapshot',
    )

    releaseSecond()
    await new Promise((resolve) => setTimeout(resolve, 25))
    const finalUsage = await service.getUsage(false, [])
    assert.equal(finalUsage.scanning, false)
    assert.equal(finalUsage.snapshot?.buckets[0]?.usage.inputTokens, 5678)
    assert.deepEqual(
      service.getNativeSessions([]).map((s) => s.id),
      ['nat-aaaa000000000001', 'nat-bbbb000000000002'],
    )
  } finally {
    await service.close()
  }

  // Failing scan must settle ready: true, scanning: false and NOT respawn in a tight loop on subsequent polls.
  let failCalls = 0
  const failingClient: LocalLogsClient = {
    request: async () => {
      throw new Error('unused')
    },
    scan: async () => {
      failCalls += 1
      throw new Error('disk temporarily unavailable')
    },
    readTranscript: async () => ({ events: [], detail: {} }),
    readSwarm: async () => null,
    abortAll: async () => {},
    clearCache: () => {},
  }
  const failingService = createLocalLogsService(failingClient, { refreshWaitMs: 60, sessionStaleMs: 60_000 })
  try {
    const failedUsage = await failingService.getUsage(false, [])
    assert.equal(failedUsage.scanning, false)
    assert.equal(failCalls, 1)
    assert.equal(failingService.getHistoryStatus([]).ready, true)
    assert.equal(failingService.getHistoryStatus([]).scanning, false)

    // Repeated polls within sessionStaleMs must NOT respawn the failed scan.
    failingService.getNativeSessions([])
    failingService.warm([])
    await failingService.getUsage(false, [])
    assert.equal(failCalls, 1, 'failed scan must not respawn in a tight loop')
  } finally {
    await failingService.close()
  }
})

test('safe pruning preserves cached WSL rows when a WSL root is temporarily inaccessible while pruning deleted local files', (t) => {
  const tmp = makeTempDir(t)
  const hostRoot = path.join(tmp, 'codex-host')
  const wslRoot = path.join(tmp, 'codex-wsl')
  const wslMoved = path.join(tmp, 'codex-wsl-offline')
  const catalogPath = path.join(tmp, 'cache', 'safe-prune.sqlite')
  const ts = '2026-10-23T14:00:00.000Z'

  const hostKeepUuid = '94949494-1111-4000-8000-000000000001'
  const hostDeleteUuid = '94949494-1111-4000-8000-000000000002'
  const wslKeepUuid = '94949494-1111-4000-8000-000000000003'

  const makeCodexFile = (root: string, name: string, id: string, tokens: number) => {
    const file = path.join(root, 'sessions', '2026', '10', '23', name)
    writeJsonl(file, [
      { timestamp: ts, type: 'session_meta', payload: { id, cwd: '/repo' } },
      { timestamp: ts, type: 'turn_context', payload: { model: 'gpt-6.3-astra' } },
      {
        timestamp: ts,
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            last_usage_includes_reasoning: true,
            last_token_usage: { input_tokens: tokens, output_tokens: 10 },
            total_token_usage: { input_tokens: tokens, output_tokens: 10 },
          },
        },
      },
    ])
    return file
  }

  makeCodexFile(hostRoot, 'keep.jsonl', hostKeepUuid, 100)
  const deletedHostFile = makeCodexFile(hostRoot, 'delete.jsonl', hostDeleteUuid, 200)
  makeCodexFile(wslRoot, 'wsl.jsonl', wslKeepUuid, 300)

  const roots = { codex: [{ dir: hostRoot }, { dir: wslRoot, env: 'wsl:Ubuntu-24.04' }] }
  const first = scanLocalLogs({ roots, catalogPath })
  assert.equal(first.sessions.length, 3)
  assert.equal(
    first.buckets.reduce((sum, b) => sum + b.usage.inputTokens, 0),
    600,
  )

  // Delete one local file inside the walked host root, and make the configured WSL root temporarily inaccessible.
  fs.rmSync(deletedHostFile)
  fs.renameSync(wslRoot, wslMoved)

  const second = scanLocalLogs({ roots, catalogPath })
  const keysAfter = new Set(second.sessions.map((s) => s.selfKey))
  assert.equal(keysAfter.has(expectedOwnerKey(hostKeepUuid)), true, 'existing host file must remain')
  assert.equal(keysAfter.has(expectedOwnerKey(hostDeleteUuid)), false, 'deleted host file must be pruned')
  assert.equal(
    keysAfter.has(expectedOwnerKey(wslKeepUuid)),
    true,
    'cached WSL row must NOT be wiped when WSL root is temporarily unreachable',
  )
  assert.equal(
    second.buckets.reduce((sum, b) => sum + b.usage.inputTokens, 0),
    400,
  )

  // Verify catalog-v1.sqlite itself retained the WSL row and pruned only the deleted host row.
  const db = new DatabaseSync(catalogPath, { readOnly: true })
  try {
    const rows = db.prepare('SELECT file_path FROM files').all() as Array<{ file_path: string }>
    assert.equal(
      rows.some((r) => r.file_path.includes('delete.jsonl')),
      false,
    )
    assert.equal(
      rows.some((r) => r.file_path.includes('wsl.jsonl')),
      true,
    )
  } finally {
    db.close()
  }
})

test('omitting budgetMs indexes all files in a single pass while an explicit budgetMs still checkpoints cleanly', (t) => {
  const tmp = makeTempDir(t)
  const agyRoot = path.join(tmp, 'agy')
  const singlePassCatalog = path.join(tmp, 'cache', 'single-pass.sqlite')
  const budgetedCatalog = path.join(tmp, 'cache', 'explicit-budget.sqlite')

  for (let i = 0; i < 6; i += 1) {
    writeJsonl(
      path.join(
        agyRoot,
        'brain',
        `95959595-1111-4000-8000-00000000000${i}`,
        '.system_generated',
        'logs',
        'transcript.jsonl',
      ),
      [
        {
          type: 'PLANNER_RESPONSE',
          created_at: `2026-10-23T15:0${i}:00.000Z`,
          model: 'gemini-4-neon',
          content: `Done ${i}`,
          tool_calls: [],
          input_tokens: 100,
          cache_read_tokens: 0,
          output_tokens: 10,
        },
      ],
    )
  }

  // Advance virtual Date.now() by 20s per call (well past the legacy 15s cap) to prove omitting budgetMs never stops early.
  let fakeNow = Date.now()
  t.mock.method(Date, 'now', () => {
    fakeNow += 20_000
    return fakeNow
  })

  const roots = { agy: [{ dir: agyRoot }] }
  const singlePass = scanLocalLogs({ roots, catalogPath: singlePassCatalog })
  assert.equal(singlePass.partial, false)
  assert.equal(singlePass.coverage.agy?.filesRemaining ?? 0, 0)
  assert.equal(singlePass.sessions.length, 6)
  assert.equal(
    singlePass.buckets.reduce((sum, b) => sum + b.usage.inputTokens, 0),
    600,
  )

  // Explicit budgetMs: 0 must still checkpoint cleanly with partial: true.
  const checkpointed = scanLocalLogs({ roots, catalogPath: budgetedCatalog, budgetMs: 0 })
  assert.equal(checkpointed.partial, true)
  assert.ok((checkpointed.coverage.agy?.filesRemaining ?? 0) > 0)
})

test('warm Phase 0 snapshot emits host + consented WSL cached rows before touching unreachable WSL roots, and privacy hardening scrubs transcript errors & temp dirs', (t) => {
  const tmp = makeTempDir(t)
  const hostRoot = path.join(tmp, 'codex-host')
  const wslRoot = path.join(tmp, 'codex-wsl')
  const wslOffline = path.join(tmp, 'codex-wsl-moved')
  const catalogPath = path.join(tmp, 'cache', 'phase0-and-privacy.sqlite')
  const ts = '2026-10-23T16:00:00.000Z'

  const hostUuid = '96969696-1111-4000-8000-000000000001'
  const wslUuid = '96969696-1111-4000-8000-000000000002'
  const writeCodex = (root: string, id: string, tokens: number) => {
    const file = path.join(root, 'sessions', '2026', '10', '23', `${id}.jsonl`)
    writeJsonl(file, [
      { timestamp: ts, type: 'session_meta', payload: { id, cwd: '/repo' } },
      { timestamp: ts, type: 'turn_context', payload: { model: 'gpt-6.3-astra' } },
      {
        timestamp: ts,
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            last_usage_includes_reasoning: true,
            last_token_usage: { input_tokens: tokens, output_tokens: 10 },
            total_token_usage: { input_tokens: tokens, output_tokens: 10 },
          },
        },
      },
    ])
    return file
  }

  const hostFile = writeCodex(hostRoot, hostUuid, 150)
  writeCodex(wslRoot, wslUuid, 250)

  const seeded = scanLocalLogs({
    roots: { codex: [{ dir: hostRoot }, { dir: wslRoot, env: 'wsl:Ubuntu-24.04' }] },
    catalogPath,
  })
  assert.equal(seeded.sessions.length, 2)

  // Make the WSL directory unreachable; Phase 0 warm snapshot must STILL emit host + consented WSL cached rows BEFORE progress!
  fs.renameSync(wslRoot, wslOffline)
  const consentedFrames: LocalLogsStreamFrame[] = []
  scanLocalLogs({
    roots: { codex: [{ dir: hostRoot }, { dir: wslRoot, env: 'wsl:Ubuntu-24.04' }] },
    wslTargets: [{ distro: 'Ubuntu-24.04', agents: ['codex'] }],
    catalogPath,
    onFrame: (frame) => consentedFrames.push(frame),
  })
  assert.equal(consentedFrames[0]?.kind, 'snapshot', 'warm snapshot must emit before Phase 1 progress/walk')
  if (consentedFrames[0]?.kind !== 'snapshot') assert.fail('expected warm snapshot first')
  assert.equal(consentedFrames[0].includesBuckets, false)
  assert.deepEqual(
    consentedFrames[0].data.sessions.map((s) => s.selfKey).sort(),
    [expectedOwnerKey(hostUuid), expectedOwnerKey(wslUuid)].sort(),
  )

  // Privacy #8: unreadable transcript file (EISDIR) must throw structured forbidden error with zero OS path or raw UUID.
  const hostSession = seeded.sessions.find((s) => s.selfKey === expectedOwnerKey(hostUuid))
  assert.ok(hostSession)
  fs.rmSync(hostFile)
  fs.mkdirSync(hostFile)
  assert.throws(
    () => readNativeTranscript(hostSession.id, { roots: { codex: [{ dir: hostRoot }] }, catalogPath }),
    (err: unknown) => {
      assert.ok(err instanceof Error)
      assert.equal('code' in err && err.code, 'forbidden')
      assert.equal(err.message.includes(hostUuid), false, `error leaked raw UUID: ${err.message}`)
      assert.equal(err.message.includes(hostRoot), false, `error leaked filesystem path: ${err.message}`)
      return true
    },
  )

  // Privacy #9: purgeLocalLogsCache sweeps dead-PID copy.sqlite* dirs under sidelit-web-sqlite-tmp without touching unrelated dirs.
  const isolatedTmp = path.join(tmp, 'isolated-tmp')
  const staleTempDir = path.join(isolatedTmp, 'sidelit-web-sqlite-tmp', '99999999-stale')
  const unrelatedDir = path.join(isolatedTmp, 'keep-unrelated-dir')
  const webHome = path.join(tmp, 'web-home-purge')
  fs.mkdirSync(staleTempDir, { recursive: true })
  fs.writeFileSync(path.join(staleTempDir, 'copy.sqlite'), 'temp-copy', 'utf8')
  fs.mkdirSync(unrelatedDir, { recursive: true })
  fs.writeFileSync(path.join(unrelatedDir, 'keep.txt'), 'keep', 'utf8')

  const prevTmp = process.env.TMP
  const prevTemp = process.env.TEMP
  const prevTmpdir = process.env.TMPDIR
  process.env.TMP = isolatedTmp
  process.env.TEMP = isolatedTmp
  process.env.TMPDIR = isolatedTmp
  try {
    purgeLocalLogsCache({ SIDELIT_WEB_HOME: webHome, TMP: isolatedTmp, TEMP: isolatedTmp, TMPDIR: isolatedTmp })
  } finally {
    if (prevTmp === undefined) delete process.env.TMP
    else process.env.TMP = prevTmp
    if (prevTemp === undefined) delete process.env.TEMP
    else process.env.TEMP = prevTemp
    if (prevTmpdir === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = prevTmpdir
  }
  assert.equal(
    fs.existsSync(staleTempDir),
    false,
    'purgeLocalLogsCache must delete dead-PID copy dirs under sidelit-web-sqlite-tmp',
  )
  assert.equal(fs.existsSync(path.join(unrelatedDir, 'keep.txt')), true, 'unrelated temp dirs must stay untouched')
})

test('v2 legacy catalog scrub physically removes Codex threads.title bytes via application_id = 2 without re-indexing .jsonl files', (t) => {
  const tmp = makeTempDir(t)
  const codexRoot = path.join(tmp, 'codex')
  const catalogPath = path.join(tmp, 'cache', 'upgrade-v2-scrub.sqlite')
  const codexUuid = '97979797-1111-4000-8000-000000000001'
  const canary = 'SECRET_RAW_CODEX_PROMPT_CANARY_998877'
  const ts = '2026-10-23T17:00:00.000Z'

  writeJsonl(path.join(codexRoot, 'sessions', '2026', '10', '23', 'existing.jsonl'), [
    { timestamp: ts, type: 'session_meta', payload: { id: codexUuid, cwd: '/repo' } },
    { timestamp: ts, type: 'turn_context', payload: { model: 'gpt-6.3-astra' } },
    {
      timestamp: ts,
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          last_usage_includes_reasoning: true,
          last_token_usage: { input_tokens: 500, output_tokens: 50 },
          total_token_usage: { input_tokens: 500, output_tokens: 50 },
        },
      },
    },
  ])

  const roots = { codex: [{ dir: codexRoot }] }
  const initial = scanLocalLogs({ roots, catalogPath })
  assert.equal(initial.sessions.length, 1)

  // Downgrade DB on disk to legacy v0.2.0 (user_version = 2, application_id = 0) with a Codex state_5.sqlite meta_titles canary.
  const legacyStatePath = path.join(codexRoot, 'state_5.sqlite')
  const legacyFileKey = `codex-state\0${legacyStatePath}`
  const seedDb = new DatabaseSync(catalogPath)
  try {
    seedDb
      .prepare(
        'INSERT INTO files (file_key, agent, env, file_path, mtime_ms, size, parser_ver) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(legacyFileKey, 'codex', '', legacyStatePath, 1000, 4096, 3)
    seedDb
      .prepare(
        'INSERT INTO meta_titles (file_key, self_key, agent, env, title, cwd, parent_self_key, archived, is_internal) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(legacyFileKey, expectedOwnerKey(codexUuid), 'codex', '', canary, '/repo', null, 0, 0)
    seedDb.exec('PRAGMA user_version = 2; PRAGMA application_id = 0')
    seedDb.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  } finally {
    seedDb.close()
  }

  const readRawBytes = () =>
    fs.readFileSync(catalogPath).toString('latin1') +
    (fs.existsSync(`${catalogPath}-wal`) ? fs.readFileSync(`${catalogPath}-wal`).toString('latin1') : '')

  assert.equal(
    readRawBytes().includes(canary),
    true,
    'test precondition: legacy DB must physically contain canary bytes',
  )

  // Upgrading via scanLocalLogs must VACUUM + WAL-truncate the canary out WITHOUT re-reading the cached .jsonl file.
  const readSpy = t.mock.method(fs, 'readFileSync')
  const upgraded = scanLocalLogs({ roots, catalogPath })
  const jsonlReads = readSpy.mock.calls.filter((call) => String(call.arguments[0]).endsWith('.jsonl'))
  assert.equal(
    jsonlReads.length,
    0,
    'v2 scrub migration must preserve existing .jsonl conversations without re-reading',
  )
  assert.equal(upgraded.sessions.length, 1)
  assert.equal(upgraded.sessions[0].selfKey, expectedOwnerKey(codexUuid))
  assert.equal(upgraded.buckets[0]?.usage.inputTokens, 500)

  const checkDb = new DatabaseSync(catalogPath, { readOnly: true })
  try {
    const verRow = checkDb.prepare('PRAGMA user_version').get() as { user_version: number }
    const appIdRow = checkDb.prepare('PRAGMA application_id').get() as { application_id: number }
    assert.equal(verRow.user_version, 2)
    assert.equal(appIdRow.application_id, 2)
  } finally {
    checkDb.close()
  }

  assert.equal(
    readRawBytes().includes(canary),
    false,
    'scrubbed SQLite file + WAL must contain zero residual bytes of legacy Codex threads.title',
  )
})

test('readNativeTranscript scrubs raw OS paths and UUIDs on EACCES for a real regular .jsonl file', (t) => {
  const tmp = makeTempDir(t)
  const codexRoot = path.join(tmp, 'codex')
  const catalogPath = path.join(tmp, 'cache', 'eacces-scrub.sqlite')
  const secretUuid = '12345678-1234-1234-1234-123456789abc'
  const ts = '2026-10-23T17:30:00.000Z'

  const transcriptFile = path.join(codexRoot, 'sessions', '2026', '10', '23', `${secretUuid}.jsonl`)
  writeJsonl(transcriptFile, [
    { timestamp: ts, type: 'session_meta', payload: { id: secretUuid, cwd: '/repo' } },
    { timestamp: ts, type: 'turn_context', payload: { model: 'gpt-6.3-astra' } },
    {
      timestamp: ts,
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Hello' }] },
    },
  ])

  const roots = { codex: [{ dir: codexRoot }] }
  const snapshot = scanLocalLogs({ roots, catalogPath })
  const session = snapshot.sessions.find((s) => s.selfKey === expectedOwnerKey(secretUuid))
  assert.ok(session)

  const origReadFileSync = fs.readFileSync
  const stub = t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof fs.readFileSync>) => {
    if (String(args[0]).endsWith(`${secretUuid}.jsonl`)) {
      throw Object.assign(new Error(`EACCES: permission denied, open 'C:\\Users\\secret\\${secretUuid}.jsonl'`), {
        code: 'EACCES',
        path: `C:\\Users\\secret\\${secretUuid}.jsonl`,
      })
    }
    return origReadFileSync.apply(fs, args)
  })
  try {
    assert.throws(
      () => readNativeTranscript(session.id, { roots, catalogPath }),
      (err: unknown) => {
        assert.ok(err instanceof Error)
        assert.equal('code' in err && err.code, 'forbidden')
        assert.equal(err.message.includes('secret'), false, `error leaked secret path: ${err.message}`)
        assert.equal(err.message.includes(secretUuid), false, `error leaked raw UUID: ${err.message}`)
        return true
      },
    )
  } finally {
    stub.mock.restore()
  }
})
