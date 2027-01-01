// Release-gate black-box contract tests for sidelit-web v0.2.1 security, privacy, accounting, selection, and migration fixes.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { resolveEngine } from '../server/discovery.ts'
import { projectQuotaReport, projectSwarmSnapshot, sanitizeErrorMessage } from '../server/dto.ts'
import { createAppServer } from '../server/http.ts'
import { identityDigest } from '../server/identity.ts'
import { sweepSqliteTempCopies } from '../server/local-logs/cache.ts'
import {
  CODEX_SCRUB_APP_ID,
  lookupCatalogTranscriptTarget,
  openCatalogDb,
  SCHEMA_VERSION,
} from '../server/local-logs/catalog-db.ts'
import { ownerKey } from '../server/local-logs/decode.ts'
import { resolveSqliteTempRoot } from '../server/local-logs/paths.ts'
import { scanLocalLogs } from '../server/local-logs/scanner.ts'
import type { LocalLogsService } from '../server/local-logs/service.ts'
import {
  parseAgyAnnotationsFiles,
  parseAgyChildrenFiles,
  readAgySwarmDir,
  scanAgyAnnotationsMeta,
  scanAgyChildrenMeta,
} from '../server/local-logs/vendors/agy.ts'
import { createSessionService, type SessionSource } from '../server/sessions.ts'
import { createSidelitRunner, type SidelitRunner } from '../server/sidelit.ts'
import type {
  Bootstrap,
  CleanReport,
  CoreConfig,
  ListedSession,
  SavedSettings,
  Session,
  SessionListPayload,
  SkillStatusPayload,
  SwarmSnapshot,
} from '../shared/contract.ts'
import type { ListedNativeSession, LocalLogsStreamFrame } from '../shared/local-logs.ts'
import { buildMainSessions, EMPTY_SELECTION_MEMORY, resolveMainSelection } from '../shared/main-sessions.ts'

function makeTempDir(t: TestContext, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 })
  })
  return dir
}

function writeFileEnsureDir(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, content, 'utf8')
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function apiRequest({
  port,
  method = 'GET',
  reqPath,
  token,
  body,
}: {
  port: number
  method?: 'GET' | 'POST' | 'PUT'
  reqPath: string
  token: string
  body?: unknown
}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body)
    const headers: Record<string, string> = {
      host: `127.0.0.1:${port}`,
      authorization: `Bearer ${token}`,
      ...(method !== 'GET' ? { origin: `http://127.0.0.1:${port}` } : {}),
      ...(payload !== undefined
        ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) }
        : {}),
    }
    const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
      let chunks = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => {
        chunks += chunk
      })
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: chunks }))
    })
    req.on('error', reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

function apiGet({
  port,
  reqPath,
  token,
}: {
  port: number
  reqPath: string
  token: string
}): Promise<{ status: number; body: string }> {
  return apiRequest({ port, method: 'GET', reqPath, token })
}

const EMPTY_SKILL_STATUS: SkillStatusPayload = {
  bundledVersion: '0.6.5',
  targets: [],
}

function createRunnerWithOverrides(overrides: Partial<SidelitRunner> = {}): SidelitRunner {
  return {
    getQuotaCache: () => ({}),
    help: async () => ({ configPath: path.join(os.tmpdir(), 'sidelit-web-missing-config.json') }),
    list: async () => ({ sessions: [] }),
    read: async () => ({}),
    readTurns: async () => null,
    readEvents: async () => ({ events: [], nextSeq: 0 }),
    quota: async () => ({ ok: true, windows: [] }),
    doctor: async () => ({ checks: [] }),
    models: async () => ({ agents: [] }),
    clean: async (opts) => ({ removed: [], skipped: [], ...opts }),
    getSkillStatus: async () => EMPTY_SKILL_STATUS,
    runSkillAction: async () => EMPTY_SKILL_STATUS,
    ...overrides,
  }
}

// 1. Symlinked Antigravity Swarm & Children Metadata Rejected
test('1. symlinked Antigravity swarm, subagent, and annotation metadata are ignored', (t) => {
  const root = makeTempDir(t, 'sidelit-rg-agy-symlink-')
  const agyRoot = path.join(root, 'agy')
  const outsideDir = path.join(root, 'outside')

  const parentUuid = '11111111-2222-4333-8444-555555555555'
  const childUuid = '66666666-7777-4888-8999-aaaaaaaaaaaa'
  const transcriptLines = [
    JSON.stringify({
      type: 'USER_INPUT',
      created_at: '2026-10-01T10:00:00.000Z',
      content: '<USER_REQUEST>Check symlink safety</USER_REQUEST>',
    }),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      created_at: '2026-10-01T10:00:05.000Z',
      model: 'gemini-2.5-pro',
      input_tokens: 40,
      output_tokens: 20,
      content: 'Done.',
      tool_calls: [],
    }),
  ].join('\n')

  const brainDir = path.join(agyRoot, 'brain')
  const parentSysDir = path.join(brainDir, parentUuid, '.system_generated')
  const childSysDir = path.join(brainDir, childUuid, '.system_generated')
  writeFileEnsureDir(path.join(parentSysDir, 'logs', 'transcript.jsonl'), `${transcriptLines}\n`)
  writeFileEnsureDir(path.join(childSysDir, 'logs', 'transcript.jsonl'), `${transcriptLines}\n`)

  const targetMembers = path.join(outsideDir, 'members.json')
  const targetBoard = path.join(outsideDir, 'board.jsonl')
  const targetSubagent = path.join(outsideDir, 'child.json')
  const targetAnnotation = path.join(outsideDir, 'annotation.pbtxt')

  writeFileEnsureDir(
    targetMembers,
    JSON.stringify({
      title: 'Symlinked Swarm Title',
      members: {
        'worker-1': { role: 'worker', conversation_id: childUuid },
      },
    }),
  )
  writeFileEnsureDir(targetBoard, `${JSON.stringify({ seq: 1, agent: 'coordinator', text: 'hello' })}\n`)
  writeFileEnsureDir(
    targetSubagent,
    JSON.stringify({
      conversationId: childUuid,
      subagentDescriptor: { role: 'Symlinked Subagent Role' },
    }),
  )
  writeFileEnsureDir(targetAnnotation, 'title: "Symlinked Annotation Title"\n')

  const swarmDir = path.join(parentSysDir, 'swarm')
  const subagentsDir = path.join(parentSysDir, 'subagents')
  const annDir = path.join(agyRoot, 'annotations')
  fs.mkdirSync(swarmDir, { recursive: true })
  fs.mkdirSync(subagentsDir, { recursive: true })
  fs.mkdirSync(annDir, { recursive: true })

  try {
    fs.symlinkSync(targetMembers, path.join(swarmDir, 'members.json'), 'file')
    fs.symlinkSync(targetBoard, path.join(swarmDir, 'board.jsonl'), 'file')
    fs.symlinkSync(targetSubagent, path.join(subagentsDir, 'child.json'), 'file')
    fs.symlinkSync(targetAnnotation, path.join(annDir, `${parentUuid}.pbtxt`), 'file')
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'EPERM' || code === 'EACCES') {
      t.skip('symlinks unavailable')
      return
    }
    throw err
  }

  assert.equal(readAgySwarmDir(swarmDir), null)

  const childrenScan = scanAgyChildrenMeta(brainDir)
  const childrenMeta = childrenScan ? parseAgyChildrenFiles(childrenScan.files, '') : []
  assert.deepEqual(childrenMeta, [])

  const annScan = scanAgyAnnotationsMeta(annDir)
  const annMeta = annScan ? parseAgyAnnotationsFiles(annScan.files, '') : []
  assert.deepEqual(annMeta, [])

  const snapshot = scanLocalLogs({ roots: { agy: [{ dir: agyRoot }] }, catalogPath: null })
  const parentSession = snapshot.sessions.find((s) => s.selfKey === ownerKey(parentUuid))
  const childSession = snapshot.sessions.find((s) => s.selfKey === ownerKey(childUuid))

  assert.ok(parentSession, 'parent Antigravity transcript should be scanned')
  assert.ok(childSession, 'child Antigravity transcript should be scanned')
  assert.equal(parentSession.hasSwarm, undefined)
  assert.equal(parentSession.title, undefined)
  assert.equal(childSession.parent, undefined)
  assert.equal(childSession.title, undefined)
})

// 2. Redaction of conversation://<uuid> in Session Titles & Swarm Plan Fields, Plus Error Path/UUID Sanitization
test('2. conversation://<uuid> links are redacted in titles and swarm plans, and errors never leak local paths or UUIDs', async (t) => {
  const rawUuid = '12345678-1234-4000-8000-123456789abc'
  const rawLink = `conversation://${rawUuid}`
  const expectedHashedLink = `conversation://${identityDigest(rawUuid)}`
  const ts = '2026-10-01T11:00:00.000Z'

  // Session title redaction: direct sidelit session, native session merged onto sidelit session, and standalone native session.
  const sidelitSessions: ListedSession[] = [
    {
      id: 'codex-11111111',
      agent: 'codex',
      cwd: '/repo/project',
      selfKey: 'aaaa000011112222',
      status: 'idle',
      createdAt: ts,
      updatedAt: ts,
      title: `Audit ${rawLink}`,
      lastTurn: { n: 1, startedAt: ts, endedAt: ts, outcome: 'done', tools: 0 },
    },
    {
      id: 'agy-22222222',
      agent: 'agy',
      cwd: '/repo/project',
      selfKey: 'bbbb000011112222',
      status: 'idle',
      createdAt: ts,
      updatedAt: ts,
      lastTurn: { n: 1, startedAt: ts, endedAt: ts, outcome: 'done', tools: 0 },
    },
  ]

  const localSource: SessionSource = {
    env: 'local',
    list: async () => ({ sessions: sidelitSessions }),
    read: async () => ({}),
    readEvents: async () => ({ events: [], nextSeq: 0 }),
  }

  const sessionService = createSessionService(() => [localSource], {
    getNativeSessions: () => [
      {
        id: 'nat-2222222222222222',
        selfKey: 'bbbb000011112222',
        agent: 'agy',
        cwd: '/repo/project',
        title: `Merged native ${rawLink}`,
        status: 'idle',
        createdAt: ts,
        updatedAt: ts,
      },
      {
        id: 'nat-3333333333333333',
        selfKey: 'cccc000011112222',
        agent: 'agy',
        cwd: '/repo/project',
        title: `Standalone native ${rawLink}`,
        status: 'idle',
        createdAt: ts,
        updatedAt: ts,
      },
    ],
  })

  const listed = await sessionService.list()
  assert.equal(JSON.stringify(listed.sessions).includes(rawUuid), false)

  const directSidelit = listed.sessions.find((s) => s.id === 'codex-11111111')
  const mergedSidelit = listed.sessions.find((s) => s.id === 'agy-22222222')
  const standaloneNative = listed.sessions.find((s) => s.id === 'nat-3333333333333333')
  assert.equal(directSidelit?.title, `Audit ${expectedHashedLink}`)
  assert.equal(mergedSidelit?.title, `Merged native ${expectedHashedLink}`)
  assert.equal(standaloneNative?.title, `Standalone native ${expectedHashedLink}`)

  // SwarmSnapshot redaction across title, plan fields, and posts.
  const rawSwarm: SwarmSnapshot = {
    title: `Swarm ${rawLink}`,
    plan: {
      goalTitle: `Goal ${rawLink}`,
      goalLine: `Summary ${rawLink}`,
      tasks: { t1: `Task ${rawLink}` },
      threads: [
        {
          id: 'thread-1',
          title: `Thread ${rawLink}`,
          goal: `Thread goal ${rawLink}`,
          tasks: ['t1'],
        },
      ],
    },
    members: [{ name: 'coordinator', role: 'coordinator', selfKey: identityDigest(rawUuid) }],
    posts: [{ seq: 1, agent: 'coordinator', text: `Post ${rawLink}` }],
  }

  const projectedSwarm = projectSwarmSnapshot(rawSwarm)
  assert.ok(projectedSwarm)
  assert.equal(JSON.stringify(projectedSwarm).includes(rawUuid), false)
  assert.equal(projectedSwarm.title, `Swarm ${expectedHashedLink}`)
  assert.equal(projectedSwarm.plan?.goalTitle, `Goal ${expectedHashedLink}`)
  assert.equal(projectedSwarm.plan?.goalLine, `Summary ${expectedHashedLink}`)
  assert.equal(projectedSwarm.plan?.tasks.t1, `Task ${expectedHashedLink}`)
  assert.equal(projectedSwarm.plan?.threads[0]?.title, `Thread ${expectedHashedLink}`)
  assert.equal(projectedSwarm.plan?.threads[0]?.goal, `Thread goal ${expectedHashedLink}`)
  assert.equal(projectedSwarm.posts[0]?.text, `Post ${expectedHashedLink}`)

  // Error path and UUID sanitization across sanitizeErrorMessage, SessionListPayload.error, and HTTP error responses.
  const leakedError =
    'Read failed for C:\\Users\\alice\\.sidelit\\sessions\\codex-11223344\\events.jsonl, ' +
    '\\\\wsl.localhost\\Ubuntu\\home\\alice\\log.jsonl, and ' +
    `/Users/alice/.claude/projects/a/${rawUuid}.jsonl`

  const assertSanitized = (msg: unknown, label: string): void => {
    assert.equal(typeof msg, 'string', `${label} must be a string`)
    const text = msg as string
    assert.ok(text.length > 0, `${label} must not be empty`)
    assert.equal(text.includes('alice'), false, `${label} leaked username`)
    assert.equal(text.includes('.sidelit'), false, `${label} leaked .sidelit path`)
    assert.equal(text.includes('.claude'), false, `${label} leaked .claude path`)
    assert.equal(text.includes(rawUuid), false, `${label} leaked raw UUID`)
  }

  assertSanitized(sanitizeErrorMessage(leakedError), 'sanitizeErrorMessage')

  const failingSource: SessionSource = {
    env: 'local',
    list: async () => {
      throw new Error(leakedError)
    },
    read: async () => ({}),
    readEvents: async () => ({ events: [], nextSeq: 0 }),
  }
  const failingPayload = await createSessionService(() => [failingSource]).list()
  assertSanitized(failingPayload.error, 'SessionListPayload.error')

  const settingsHome = makeTempDir(t, 'sidelit-rg-http-')
  const token = 'release-gate-test-token-0123456789'
  const app = createAppServer({
    runner: createRunnerWithOverrides({
      list: async () => {
        throw new Error(leakedError)
      },
      read: async () => {
        throw new Error(leakedError)
      },
    }),
    disableLocalLogs: true,
    settingsHome,
    token,
  })
  const { port } = await app.start(0)
  t.after(async () => {
    await app.close()
  })

  const routeRes = await apiGet({ port, reqPath: '/api/sessions/codex-11223344', token })
  assert.equal(routeRes.status, 500)
  const routeJson = JSON.parse(routeRes.body) as { ok: boolean; error?: string }
  assert.equal(routeJson.ok, false)
  assertSanitized(routeJson.error, 'HTTP { ok: false, error }')

  const listRes = await apiGet({ port, reqPath: '/api/sessions', token })
  assert.equal(listRes.status, 200)
  const listJson = JSON.parse(listRes.body) as { ok: boolean; result?: { error?: string } }
  assert.equal(listJson.ok, true)
  assertSanitized(listJson.result?.error, 'GET /api/sessions result.error')
})

// 3. Owned PID-Scoped SQLite Temp-Copy Cleanup Never Deletes Unrelated %TEMP% Folders or Live Process Copies
test('3. sweepSqliteTempCopies only removes dead-PID copy.sqlite* dirs inside its owned temp root', (t) => {
  const tmpBase = makeTempDir(t, 'sidelit-rg-sqlite-tmp-')
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    TEMP: tmpBase,
    TMP: tmpBase,
    TMPDIR: tmpBase,
  }
  const pastDate = new Date(Date.now() - 20 * 60_000)

  const unrelatedDir = path.join(tmpBase, 'sidelit-logs-tmp-personal-notes')
  const unrelatedFile = path.join(unrelatedDir, 'notes.md')
  writeFileEnsureDir(unrelatedFile, 'keep me')
  fs.utimesSync(unrelatedFile, pastDate, pastDate)
  fs.utimesSync(unrelatedDir, pastDate, pastDate)

  const sqliteTempRoot = resolveSqliteTempRoot(env)
  assert.equal(path.resolve(sqliteTempRoot), path.resolve(path.join(tmpBase, 'sidelit-web-sqlite-tmp')))

  const liveSelfDir = path.join(sqliteTempRoot, `${process.pid}-active`)
  const liveSelfDb = path.join(liveSelfDir, 'copy.sqlite')
  writeFileEnsureDir(liveSelfDb, 'sqlite-copy-self')
  fs.utimesSync(liveSelfDb, pastDate, pastDate)
  fs.utimesSync(liveSelfDir, pastDate, pastDate)

  const hasAliveParent = process.ppid > 0 && process.ppid !== process.pid && isPidAlive(process.ppid)
  const liveParentDir = hasAliveParent ? path.join(sqliteTempRoot, `${process.ppid}-live`) : null
  const liveParentDb = liveParentDir ? path.join(liveParentDir, 'copy.sqlite') : null
  if (liveParentDir && liveParentDb) {
    writeFileEnsureDir(liveParentDb, 'sqlite-copy-parent')
    fs.utimesSync(liveParentDb, pastDate, pastDate)
    fs.utimesSync(liveParentDir, pastDate, pastDate)
  }

  const deadDir = path.join(sqliteTempRoot, '99999999-crashed')
  const deadDb = path.join(deadDir, 'copy.sqlite')
  const deadWal = path.join(deadDir, 'copy.sqlite-wal')
  writeFileEnsureDir(deadDb, 'dead-sqlite')
  writeFileEnsureDir(deadWal, 'dead-wal')
  fs.utimesSync(deadDb, pastDate, pastDate)
  fs.utimesSync(deadWal, pastDate, pastDate)
  fs.utimesSync(deadDir, pastDate, pastDate)

  const foreignDir = path.join(sqliteTempRoot, '99999998-foreign')
  const foreignFile = path.join(foreignDir, 'notes.txt')
  writeFileEnsureDir(foreignFile, 'unexpected non-sqlite file')
  fs.utimesSync(foreignFile, pastDate, pastDate)
  fs.utimesSync(foreignDir, pastDate, pastDate)

  sweepSqliteTempCopies(10 * 60_000, env)

  assert.equal(fs.existsSync(unrelatedFile), true, 'unrelated %TEMP% folder must stay untouched')
  assert.equal(fs.existsSync(foreignFile), true, 'dir with unexpected non-sqlite file must stay untouched')
  assert.equal(fs.existsSync(liveSelfDb), true, 'live-PID copy dir must stay untouched during aged sweep')
  if (liveParentDb) {
    assert.equal(fs.existsSync(liveParentDb), true, 'live parent-PID copy dir must stay untouched during aged sweep')
  }
  assert.equal(fs.existsSync(deadDir), false, 'dead-PID copy.sqlite* dir must be deleted')

  // Recreate dead-PID dir with fresh mtime to verify maxAgeMs = 0 deletes dead PIDs while sparing live non-self PIDs.
  writeFileEnsureDir(deadDb, 'dead-sqlite-2')
  writeFileEnsureDir(deadWal, 'dead-wal-2')

  sweepSqliteTempCopies(0, env)

  assert.equal(fs.existsSync(unrelatedFile), true, 'unrelated %TEMP% folder must stay untouched on maxAgeMs = 0')
  assert.equal(fs.existsSync(foreignFile), true, 'dir with unexpected file must stay untouched on maxAgeMs = 0')
  if (liveParentDb) {
    assert.equal(fs.existsSync(liveParentDb), true, 'live non-self PID dir must stay untouched even on maxAgeMs = 0')
  }
  assert.equal(fs.existsSync(deadDir), false, 'dead-PID copy.sqlite* dir must be deleted on maxAgeMs = 0')
})

// 4. Deduplicated Usage Not Double-Counted in MainSession
test('4. deduplicated Claude subagent records are not double-counted in buckets or MainSession totals', async (t) => {
  const root = makeTempDir(t, 'sidelit-rg-claude-dedup-')
  const claudeRoot = path.join(root, '.claude')
  const projectDir = path.join(claudeRoot, 'projects', 'demo-project')
  const parentUuid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'

  const parentLog = [
    JSON.stringify({
      type: 'user',
      sessionId: parentUuid,
      cwd: '/repo/demo',
      timestamp: '2026-10-01T12:00:00.000Z',
      message: { role: 'user', content: 'Inspect release gate' },
    }),
    JSON.stringify({
      type: 'assistant',
      sessionId: parentUuid,
      cwd: '/repo/demo',
      timestamp: '2026-10-01T12:00:05.000Z',
      requestId: 'req-shared-001',
      message: {
        id: 'msg-shared-001',
        role: 'assistant',
        model: 'claude-sonnet-4-5-20250929',
        content: [{ type: 'text', text: 'Done inspecting.' }],
        usage: { input_tokens: 100, output_tokens: 50 },
      },
    }),
  ].join('\n')

  const subagentLog = [
    JSON.stringify({
      type: 'user',
      sessionId: parentUuid,
      cwd: '/repo/demo',
      timestamp: '2026-10-01T12:00:01.000Z',
      message: { role: 'user', content: 'Subagent task' },
    }),
    JSON.stringify({
      type: 'assistant',
      sessionId: parentUuid,
      cwd: '/repo/demo',
      timestamp: '2026-10-01T12:00:05.000Z',
      requestId: 'req-shared-001',
      message: {
        id: 'msg-shared-001',
        role: 'assistant',
        model: 'claude-sonnet-4-5-20250929',
        content: [{ type: 'text', text: 'Duplicate assistant usage record.' }],
        usage: { input_tokens: 100, output_tokens: 50 },
      },
    }),
  ].join('\n')

  writeFileEnsureDir(path.join(projectDir, `${parentUuid}.jsonl`), `${parentLog}\n`)
  writeFileEnsureDir(path.join(projectDir, parentUuid, 'subagents', 'agent-dup.jsonl'), `${subagentLog}\n`)

  const snapshot = scanLocalLogs({ roots: { claude: [{ dir: claudeRoot }] }, catalogPath: null })
  assert.equal(snapshot.sessions.length, 2, 'both parent and subagent conversations should be emitted')

  const bucketInput = snapshot.buckets.reduce((sum, b) => sum + b.usage.inputTokens, 0)
  const bucketOutput = snapshot.buckets.reduce((sum, b) => sum + b.usage.outputTokens, 0)
  assert.equal(bucketInput, 100)
  assert.equal(bucketOutput, 50)

  const sessionService = createSessionService(() => [], {
    getNativeSessions: () => snapshot.sessions,
  })
  const { sessions } = await sessionService.list()
  const mainSessions = buildMainSessions(sessions)
  assert.equal(mainSessions.length, 1)
  assert.equal(mainSessions[0].subagents.length, 1)

  const mainInput = mainSessions.reduce((sum, m) => sum + (m.usage?.inputTokens ?? 0), 0)
  const mainOutput = mainSessions.reduce((sum, m) => sum + (m.usage?.outputTokens ?? 0), 0)
  assert.equal(mainInput, 100)
  assert.equal(mainOutput, 50)
})

// 5. Progressive Selection Preserved Across native -> sidelit Deduplication Without Crossing Environments
test('5. resolveMainSelection preserves selection across native->sidelit superseding without crossing environments', () => {
  const sharedSelfKey = 'efb25c0011223344'

  const nativeCodexSession: Session = {
    id: 'nat-66ee44f1efb25c00',
    origin: 'native',
    agent: 'codex',
    cwd: '/repo/project',
    selfKey: sharedSelfKey,
    status: 'idle',
    createdAt: '2026-12-31T00:55:00.000Z',
    updatedAt: '2026-12-31T01:00:00.000Z',
    turns: [
      {
        n: 1,
        startedAt: '2026-12-31T00:55:00.000Z',
        endedAt: '2026-12-31T01:00:00.000Z',
        outcome: 'done',
        tools: 0,
      },
    ],
  }

  const mainSessions1 = buildMainSessions([nativeCodexSession])
  const sel1 = resolveMainSelection({
    mainSessions: mainSessions1,
    filteredMainSessions: mainSessions1,
    selectedKey: 'session:nat-66ee44f1efb25c00',
    memory: EMPTY_SELECTION_MEMORY,
    historyNotReady: false,
  })
  assert.equal(sel1.activeSession?.key, 'session:nat-66ee44f1efb25c00')

  const supersededSidelitCodex1: Session = {
    id: 'codex-00000001',
    origin: 'sidelit',
    agent: 'codex',
    cwd: '/repo/project',
    selfKey: sharedSelfKey,
    status: 'idle',
    createdAt: '2026-12-31T00:55:00.000Z',
    updatedAt: '2026-12-31T01:00:00.000Z',
    turns: [
      {
        n: 1,
        startedAt: '2026-12-31T00:55:00.000Z',
        endedAt: '2026-12-31T01:00:00.000Z',
        outcome: 'done',
        tools: 0,
      },
    ],
  }

  const unrelatedNewerCodex2: Session = {
    id: 'codex-00000002',
    origin: 'sidelit',
    agent: 'codex',
    cwd: '/repo/other',
    selfKey: '9999888877776666',
    status: 'idle',
    createdAt: '2026-12-31T01:55:00.000Z',
    updatedAt: '2026-12-31T02:00:00.000Z',
    turns: [
      {
        n: 1,
        startedAt: '2026-12-31T01:55:00.000Z',
        endedAt: '2026-12-31T02:00:00.000Z',
        outcome: 'done',
        tools: 0,
      },
    ],
  }

  const mainSessions2 = buildMainSessions([unrelatedNewerCodex2, supersededSidelitCodex1])
  const sel2 = resolveMainSelection({
    mainSessions: mainSessions2,
    filteredMainSessions: mainSessions2,
    selectedKey: 'session:nat-66ee44f1efb25c00',
    memory: sel1.nextMemory,
    historyNotReady: false,
  })
  assert.equal(sel2.activeSession?.key, 'session:codex-00000001')
  assert.equal(sel2.healedSelectedKey, 'session:codex-00000001')

  // Step 3: env isolation — local memory must NOT cross-match into a WSL session sharing the same selfKey.
  const wslSidelitCodex1: Session = {
    ...supersededSidelitCodex1,
    id: 'Ubuntu-24.04~codex-00000001',
    env: 'Ubuntu-24.04',
  }
  const mainSessions3 = buildMainSessions([unrelatedNewerCodex2, wslSidelitCodex1])
  const wslKey = 'session:Ubuntu-24.04:Ubuntu-24.04~codex-00000001'
  const sel3 = resolveMainSelection({
    mainSessions: mainSessions3,
    filteredMainSessions: mainSessions3,
    selectedKey: 'session:nat-66ee44f1efb25c00',
    memory: sel1.nextMemory,
    historyNotReady: false,
  })
  assert.notEqual(sel3.activeSession?.key, wslKey)
  assert.notEqual(sel3.healedSelectedKey, wslKey)
  assert.equal(sel3.activeSession?.key, 'session:codex-00000002')
})

// 6. Cross-Instance Safe SCHEMA_VERSION = 2 + CODEX_SCRUB_APP_ID = 2 Migration & Read-Only lookupCatalogTranscriptTarget
test('6. legacy v0.2.0 catalog scrubs Codex state_5 raw-prompt titles via application_id=2 while keeping schema v2 and read-only lookup', (t) => {
  assert.equal(SCHEMA_VERSION, 2)
  assert.equal(CODEX_SCRUB_APP_ID, 2)

  const root = makeTempDir(t, 'sidelit-rg-catalog-mig-')
  const missingPath = path.join(root, 'never-created', 'catalog-v1.sqlite')
  assert.equal(lookupCatalogTranscriptTarget(missingPath, 'nat-0123456789abcdef'), null)
  assert.equal(fs.existsSync(missingPath), false, 'read-only lookup must not create missing DB file')
  assert.equal(fs.existsSync(path.dirname(missingPath)), false, 'read-only lookup must not create missing parent dir')

  const dbPath = path.join(root, 'catalog-v1.sqlite')
  const secretMarker = 'SECRET_RAW_PROMPT_MARKER_9911'
  const explicitTitle = 'Explicit Thread Name'

  const legacyDb = new DatabaseSync(dbPath)
  try {
    legacyDb.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE files (
        file_key TEXT PRIMARY KEY,
        agent TEXT NOT NULL,
        env TEXT NOT NULL,
        file_path TEXT NOT NULL,
        mtime_ms REAL NOT NULL,
        size INTEGER NOT NULL,
        parser_ver INTEGER NOT NULL,
        rows_without_tokens INTEGER NOT NULL DEFAULT 0,
        earliest_ms INTEGER,
        session_hash TEXT,
        forked_from_hash TEXT
      );
      CREATE TABLE claude_records (
        file_key TEXT NOT NULL,
        dedup_hash TEXT,
        slot INTEGER NOT NULL,
        ts_ms INTEGER NOT NULL,
        model TEXT NOT NULL,
        tier TEXT,
        input_tokens INTEGER NOT NULL,
        cached_tokens INTEGER NOT NULL,
        cache_write_tokens INTEGER NOT NULL,
        cache_write_1h_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL
      );
      CREATE TABLE codex_events (
        file_key TEXT NOT NULL,
        event_sig TEXT NOT NULL,
        has_predecessor INTEGER NOT NULL,
        slot INTEGER NOT NULL,
        ts_ms INTEGER NOT NULL,
        model TEXT NOT NULL,
        input_tokens INTEGER NOT NULL,
        cached_tokens INTEGER NOT NULL,
        cache_write_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL
      );
      CREATE TABLE agy_buckets (
        file_key TEXT NOT NULL,
        slot INTEGER NOT NULL,
        model TEXT NOT NULL,
        env TEXT NOT NULL,
        input_tokens INTEGER NOT NULL,
        cached_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        requests INTEGER NOT NULL
      );
      CREATE TABLE conversations (
        public_id TEXT PRIMARY KEY,
        file_key TEXT NOT NULL,
        self_key TEXT NOT NULL,
        agent TEXT NOT NULL,
        env TEXT NOT NULL,
        file_path TEXT NOT NULL,
        cwd TEXT NOT NULL,
        branch TEXT,
        vendor_title TEXT,
        model TEXT,
        effort TEXT,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        last_turn_open INTEGER NOT NULL DEFAULT 0,
        turns_count INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        cached_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_1h_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        parent_self_key TEXT,
        parent_via TEXT,
        forked_from_self_key TEXT,
        archived INTEGER NOT NULL DEFAULT 0,
        has_swarm INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE shell_links (
        file_key TEXT NOT NULL,
        parent_self_key TEXT NOT NULL,
        target_agent TEXT NOT NULL,
        target_self_key TEXT NOT NULL,
        tool_start_ms INTEGER NOT NULL,
        tool_end_ms INTEGER NOT NULL
      );
      CREATE TABLE meta_titles (
        file_key TEXT NOT NULL,
        self_key TEXT NOT NULL,
        agent TEXT NOT NULL,
        env TEXT NOT NULL,
        title TEXT,
        cwd TEXT,
        parent_self_key TEXT,
        archived INTEGER NOT NULL DEFAULT 0,
        is_internal INTEGER NOT NULL DEFAULT 0
      );
    `)

    legacyDb
      .prepare(
        `INSERT INTO files (file_key, agent, env, file_path, mtime_ms, size, parser_ver)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('fk-codex-state', 'codex', '', 'C:\\Users\\test\\.codex\\state_5.sqlite', 1000, 4096, 3)

    legacyDb
      .prepare(
        `INSERT INTO files (file_key, agent, env, file_path, mtime_ms, size, parser_ver)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('fk-codex-index', 'codex', '', 'C:\\Users\\test\\.codex\\session_index.jsonl', 1000, 256, 3)

    legacyDb
      .prepare(
        `INSERT INTO meta_titles (file_key, self_key, agent, env, title, cwd, parent_self_key, archived, is_internal)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('fk-codex-state', '1111222233334444', 'codex', '', secretMarker, '/repo', null, 0, 0)

    legacyDb
      .prepare(
        `INSERT INTO meta_titles (file_key, self_key, agent, env, title, cwd, parent_self_key, archived, is_internal)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('fk-codex-index', '5555666677778888', 'codex', '', explicitTitle, null, null, 0, 0)

    legacyDb
      .prepare(
        `INSERT INTO conversations (
          public_id, file_key, self_key, agent, env, file_path, cwd, created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'nat-0123456789abcdef',
        'fk-codex-index',
        '5555666677778888',
        'codex',
        '',
        'C:\\Users\\test\\.codex\\sessions\\rollout-1.jsonl',
        '/repo',
        1000,
        2000,
      )

    legacyDb.exec('PRAGMA user_version = 2; PRAGMA application_id = 0;')
  } finally {
    legacyDb.close()
  }

  const catalog = openCatalogDb(dbPath)
  try {
    const titles = catalog.readMetaTitles(new Set(['fk-codex-state', 'fk-codex-index']))
    const stateRow = titles.find((row) => row.selfKey === '1111222233334444')
    const indexRow = titles.find((row) => row.selfKey === '5555666677778888')
    assert.equal(stateRow, undefined)
    assert.equal(indexRow?.title, explicitTitle)
  } finally {
    catalog.close()
  }

  const verifyDb = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const uv = verifyDb.prepare('PRAGMA user_version').get() as { user_version?: number }
    const appId = verifyDb.prepare('PRAGMA application_id').get() as { application_id?: number }
    assert.equal(uv.user_version, 2)
    assert.equal(appId.application_id, CODEX_SCRUB_APP_ID)
  } finally {
    verifyDb.close()
  }

  const markerBytes = Buffer.from(secretMarker, 'utf8')
  const dbBytes = fs.readFileSync(dbPath)
  assert.equal(dbBytes.includes(markerBytes), false, 'migrated DB bytes must not retain scrubbed raw prompt marker')
  const walPath = `${dbPath}-wal`
  if (fs.existsSync(walPath)) {
    const walBytes = fs.readFileSync(walPath)
    assert.equal(walBytes.includes(markerBytes), false, 'migrated WAL bytes must not retain scrubbed raw prompt marker')
  }

  const target = lookupCatalogTranscriptTarget(dbPath, 'nat-0123456789abcdef')
  assert.ok(target)
  assert.equal(target.publicId, 'nat-0123456789abcdef')
  assert.equal(target.agent, 'codex')
  assert.equal(target.filePath, 'C:\\Users\\test\\.codex\\sessions\\rollout-1.jsonl')
})

// 7. Directory Symlink / Windows Junction Escape on Antigravity (annotations, swarm, subagents)
test('7. directory symlinks and Windows junctions escaping Antigravity root are rejected', (t) => {
  const root = makeTempDir(t, 'sidelit-rg-agy-dirlink-')
  const agyRoot = path.join(root, 'agy')
  const outsideDir = path.join(root, 'outside')
  const outsideAnnDir = path.join(outsideDir, 'outside-ann')
  const outsideSwarmDir = path.join(outsideDir, 'outside-swarm')
  const outsideSubagentsDir = path.join(outsideDir, 'outside-subagents')

  const parentUuid = '12121212-3434-4555-8666-787878787878'
  const childUuid = '90909090-abab-4cdc-8efe-121212121212'
  const transcriptLines = [
    JSON.stringify({
      type: 'USER_INPUT',
      created_at: '2026-10-02T10:00:00.000Z',
      content: '<USER_REQUEST>Check directory link containment</USER_REQUEST>',
    }),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      created_at: '2026-10-02T10:00:05.000Z',
      model: 'gemini-2.5-pro',
      input_tokens: 30,
      output_tokens: 15,
      content: 'Checked.',
      tool_calls: [],
    }),
  ].join('\n')

  const brainDir = path.join(agyRoot, 'brain')
  const parentSysDir = path.join(brainDir, parentUuid, '.system_generated')
  const childSysDir = path.join(brainDir, childUuid, '.system_generated')
  writeFileEnsureDir(path.join(parentSysDir, 'logs', 'transcript.jsonl'), `${transcriptLines}\n`)
  writeFileEnsureDir(path.join(childSysDir, 'logs', 'transcript.jsonl'), `${transcriptLines}\n`)

  writeFileEnsureDir(path.join(outsideAnnDir, `${parentUuid}.pbtxt`), 'title: "Escaped Dir Annotation"\n')
  writeFileEnsureDir(
    path.join(outsideSwarmDir, 'members.json'),
    JSON.stringify({
      title: 'Escaped Dir Swarm',
      members: {
        'worker-1': { role: 'worker', conversation_id: childUuid },
      },
    }),
  )
  writeFileEnsureDir(
    path.join(outsideSubagentsDir, 'child.json'),
    JSON.stringify({
      conversationId: childUuid,
      subagentDescriptor: { role: 'Escaped Dir Subagent' },
    }),
  )

  const annDir = path.join(agyRoot, 'annotations')
  const swarmDir = path.join(parentSysDir, 'swarm')
  const subagentsDir = path.join(parentSysDir, 'subagents')
  const dirLinkType: fs.symlink.Type = process.platform === 'win32' ? 'junction' : 'dir'

  fs.symlinkSync(outsideAnnDir, annDir, dirLinkType)
  fs.symlinkSync(outsideSwarmDir, swarmDir, dirLinkType)
  fs.symlinkSync(outsideSubagentsDir, subagentsDir, dirLinkType)

  assert.equal(scanAgyAnnotationsMeta(annDir, agyRoot), null)
  assert.equal(scanAgyChildrenMeta(brainDir, agyRoot), null)
  assert.equal(readAgySwarmDir(swarmDir, agyRoot), null)

  const snapshot = scanLocalLogs({ roots: { agy: [{ dir: agyRoot }] }, catalogPath: null })
  const parentSession = snapshot.sessions.find((s) => s.selfKey === ownerKey(parentUuid))
  const childSession = snapshot.sessions.find((s) => s.selfKey === ownerKey(childUuid))

  assert.ok(parentSession, 'parent Antigravity transcript should be scanned')
  assert.ok(childSession, 'child Antigravity transcript should be scanned')
  assert.equal(parentSession.hasSwarm, undefined)
  assert.equal(parentSession.title, undefined)
  assert.equal(childSession.parent, undefined)
  assert.equal(childSession.title, undefined)
})

// 8. Error Path Sanitization for Paths with Spaces & Unlisted POSIX Roots (/Volumes/...)
test('8. error sanitization scrubs paths with spaces and /Volumes roots without altering benign HTTP/URL text', async () => {
  const unquotedUnc = 'Failed \\\\wsl.localhost\\Ubuntu-24.04\\home\\Alice Smith\\my notes.jsonl'
  const unquotedWinAndFileUri =
    'Failed C:\\Users\\Alice Smith\\my draft notes.txt and file:///Users/Alice%20Smith/secret%20notes.jsonl'
  const cases = [
    'Read failed for C:\\Users\\Alice Smith\\.sidelit\\sessions\\codex-12345678\\events.jsonl',
    'Error at /Volumes/Work/.sidelit/sessions/codex-11223344/events.jsonl and /Users/Bob Jones/Library/Application Support/Claude/log.jsonl',
    'Failed "\\\\wsl.localhost\\Ubuntu-24.04\\home\\Alice Smith\\my notes.jsonl"',
    unquotedUnc,
    unquotedWinAndFileUri,
    'Failed C:\\Program Files (x86)\\Sidelit\\Alice Smith\\my notes.jsonl',
    "Failed /home/O'Connor/my notes.jsonl",
    'Failed /home/Alice Smith/research and development.jsonl',
    "Failed /O'Connor/work/notes.jsonl",
    'Failed /research and development/notes.jsonl',
    'Failed /Program Files (x86)/Sidelit/notes.jsonl',
  ]
  const forbiddenTokens = [
    'Alice',
    'Smith',
    'Bob',
    'Jones',
    'Volumes',
    'Application Support',
    '.sidelit',
    'events.jsonl',
    'my notes.jsonl',
    'notes.jsonl',
    'notes.txt',
    'notes',
    'draft',
    'secret',
    'my',
    'Program Files',
    'x86',
    'Sidelit',
    'Connor',
    'work',
    'research',
    'development',
  ]

  const assertScrubbed = (text: unknown, label: string): void => {
    assert.equal(typeof text, 'string', `${label} must be a string`)
    const value = text as string
    assert.ok(value.length > 0, `${label} must not be empty`)
    for (const token of forbiddenTokens) {
      assert.equal(value.includes(token), false, `${label} leaked "${token}" in: ${value}`)
    }
  }

  for (const raw of cases) {
    const direct = sanitizeErrorMessage(raw)
    assertScrubbed(direct, 'sanitizeErrorMessage')

    const quota = projectQuotaReport({ ok: false, error: raw })
    assertScrubbed(quota.error, 'projectQuotaReport.error')

    const failingSource: SessionSource = {
      env: 'local',
      list: async () => {
        throw new Error(raw)
      },
      read: async () => ({}),
      readEvents: async () => ({ events: [], nextSeq: 0 }),
    }
    const payload = await createSessionService(() => [failingSource]).list()
    assertScrubbed(payload.error, 'SessionListPayload.error')

    if (raw === unquotedUnc) {
      assert.equal(direct, 'Failed <redacted-path>')
      assert.equal(quota.error, 'Failed <redacted-path>')
      assert.equal(payload.error, 'Failed <redacted-path>')
    }
  }

  const benignMessages = [
    'HTTP/1.1 500 read/write error (and/or timeout) at https://github.com/sidelit-dev/sidelit',
    'Run /compact at https://github.com/sidelit-dev/sidelit',
  ]
  for (const benignMessage of benignMessages) {
    assert.equal(sanitizeErrorMessage(benignMessage), benignMessage)
    assert.equal(projectQuotaReport({ ok: false, error: benignMessage }).error, benignMessage)

    const benignFailingSource: SessionSource = {
      env: 'local',
      list: async () => {
        throw new Error(benignMessage)
      },
      read: async () => ({}),
      readEvents: async () => ({ events: [], nextSeq: 0 }),
    }
    const benignPayload = await createSessionService(() => [benignFailingSource]).list()
    assert.equal(benignPayload.error, benignMessage)
  }
})

// 9. Environment Isolation When an Owned Local owner:<selfKey> Loses Its Child While a Newer WSL Session Shares selfKey
test('9. resolveMainSelection keeps local session when owned local group loses its child and a newer WSL session shares selfKey', () => {
  const sharedSelfKey = 'aaaa1111bbbb2222'

  const localParent: Session = {
    id: 'nat-local-1',
    origin: 'native',
    agent: 'codex',
    cwd: '/repo/local',
    selfKey: sharedSelfKey,
    status: 'idle',
    createdAt: '2026-12-31T00:55:00.000Z',
    updatedAt: '2026-12-31T01:00:00.000Z',
    turns: [
      {
        n: 1,
        startedAt: '2026-12-31T00:55:00.000Z',
        endedAt: '2026-12-31T01:00:00.000Z',
        outcome: 'done',
        tools: 0,
      },
    ],
  }

  const localChild: Session = {
    id: 'codex-child-1',
    origin: 'sidelit',
    agent: 'codex',
    cwd: '/repo/local',
    selfKey: 'cccc3333dddd4444',
    parent: { selfKey: sharedSelfKey, via: 'shell' },
    status: 'idle',
    createdAt: '2026-12-31T01:02:00.000Z',
    updatedAt: '2026-12-31T01:05:00.000Z',
    turns: [
      {
        n: 1,
        startedAt: '2026-12-31T01:02:00.000Z',
        endedAt: '2026-12-31T01:05:00.000Z',
        outcome: 'done',
        tools: 0,
      },
    ],
  }

  const wslSession: Session = {
    id: 'nat-wsl-1',
    origin: 'native',
    agent: 'codex',
    env: 'Ubuntu-24.04',
    cwd: '/home/dev/repo',
    selfKey: sharedSelfKey,
    status: 'idle',
    createdAt: '2026-12-31T01:55:00.000Z',
    updatedAt: '2026-12-31T02:00:00.000Z',
    turns: [
      {
        n: 1,
        startedAt: '2026-12-31T01:55:00.000Z',
        endedAt: '2026-12-31T02:00:00.000Z',
        outcome: 'done',
        tools: 0,
      },
    ],
  }

  const mainSessions1 = buildMainSessions([localParent, localChild, wslSession])
  const sel1 = resolveMainSelection({
    mainSessions: mainSessions1,
    filteredMainSessions: mainSessions1,
    selectedKey: `owner:${sharedSelfKey}`,
    memory: EMPTY_SELECTION_MEMORY,
    historyNotReady: false,
  })
  assert.equal(sel1.activeSession?.key, `owner:${sharedSelfKey}`)

  const mainSessions2 = buildMainSessions([localParent, wslSession])
  const sel2 = resolveMainSelection({
    mainSessions: mainSessions2,
    filteredMainSessions: mainSessions2,
    selectedKey: `owner:${sharedSelfKey}`,
    memory: sel1.nextMemory,
    historyNotReady: false,
  })
  assert.equal(sel2.activeSession?.key, 'session:nat-local-1')
  assert.equal(sel2.activeSession?.root?.env, undefined)
})

// 10. Mixed-Version Reintroduction of Legacy Codex state_5.sqlite Rows After application_id = 2
test('10. reintroduced legacy v0.2.0 Codex state_5.sqlite rows are hidden from warm/final frames and scrubbed from disk', (t) => {
  const root = makeTempDir(t, 'sidelit-rg-codex-reintro-')
  const codexRoot = path.join(root, '.codex')
  const dbPath = path.join(root, 'cache', 'catalog-v1.sqlite')
  const codexUuid = '88887777-6666-4555-8444-333322221111'
  const marker = 'REINTRODUCED_V020_RAW_PROMPT_7766'
  const ts = '2026-10-23T18:00:00.000Z'

  writeFileEnsureDir(
    path.join(codexRoot, 'sessions', '2026', '10', '23', 'existing.jsonl'),
    `${[
      JSON.stringify({ timestamp: ts, type: 'session_meta', payload: { id: codexUuid, cwd: '/repo' } }),
      JSON.stringify({ timestamp: ts, type: 'turn_context', payload: { model: 'gpt-6.3-astra' } }),
      JSON.stringify({
        timestamp: ts,
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            last_usage_includes_reasoning: true,
            last_token_usage: { input_tokens: 200, output_tokens: 40 },
            total_token_usage: { input_tokens: 200, output_tokens: 40 },
          },
        },
      }),
    ].join('\n')}\n`,
  )

  const initial = scanLocalLogs({ roots: { codex: [{ dir: codexRoot }] }, catalogPath: dbPath })
  assert.equal(initial.sessions.length, 1)

  const preCheck = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const appId = preCheck.prepare('PRAGMA application_id').get() as { application_id?: number }
    assert.equal(appId.application_id, CODEX_SCRUB_APP_ID)
  } finally {
    preCheck.close()
  }

  // Simulate an already-running v0.2.0 instance reintroducing legacy state_5.sqlite rows after application_id = 2.
  const reintroDb = new DatabaseSync(dbPath)
  try {
    reintroDb
      .prepare(
        `INSERT INTO files (file_key, agent, env, file_path, mtime_ms, size, parser_ver)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('legacy-v020-codex-state', 'codex', '', path.join(codexRoot, 'state_5.sqlite'), 2000, 4096, 3)
    reintroDb
      .prepare(
        `INSERT INTO meta_titles (file_key, self_key, agent, env, title, cwd, parent_self_key, archived, is_internal)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('legacy-v020-codex-state', ownerKey(codexUuid), 'codex', '', marker, '/repo', null, 0, 0)
    reintroDb.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  } finally {
    reintroDb.close()
  }

  const markerBytes = Buffer.from(marker, 'utf8')
  const readCombinedBytes = () => {
    const walPath = `${dbPath}-wal`
    return Buffer.concat([fs.readFileSync(dbPath), fs.existsSync(walPath) ? fs.readFileSync(walPath) : Buffer.alloc(0)])
  }
  assert.equal(
    readCombinedBytes().includes(markerBytes),
    true,
    'test precondition: reintroduced marker must be on disk',
  )

  const frames: LocalLogsStreamFrame[] = []
  const finalSnapshot = scanLocalLogs({
    roots: { codex: [{ dir: codexRoot }] },
    catalogPath: dbPath,
    onFrame: (frame) => {
      frames.push(frame)
    },
  })

  const warmFrame = frames.find((f) => f.kind === 'snapshot' && f.includesBuckets === false)
  assert.ok(warmFrame, 'expected Phase 0 warm snapshot frame')
  assert.equal(
    JSON.stringify(frames).includes(marker),
    false,
    'warm/streamed frames must not expose reintroduced prompt',
  )
  assert.equal(
    JSON.stringify(finalSnapshot).includes(marker),
    false,
    'final snapshot must not expose reintroduced prompt',
  )
  assert.equal(
    readCombinedBytes().includes(markerBytes),
    false,
    'DB and WAL bytes must contain zero reintroduced legacy prompt bytes after scan closes',
  )
})

// 11. Complete zero-~/.sidelit & zero-installed-skills user journey against the real bundled sidelit engine
test('11. fresh user without ~/.sidelit or installed skills completes full HTTP journey with zero disk intrusion', async (t) => {
  const tmpRoot = makeTempDir(t, 'sidelit-rg-zero-home-')
  const missingSidelitHome = path.join(tmpRoot, 'missing-sidelit-home')
  const missingSkillsHome = path.join(tmpRoot, 'missing-skills-home')
  const settingsHome = path.join(tmpRoot, 'fresh-web-home')

  const prevSidelitHome = process.env.SIDELIT_HOME
  const prevSkillsHome = process.env.SIDELIT_WEB_SKILLS_HOME
  process.env.SIDELIT_HOME = missingSidelitHome
  process.env.SIDELIT_WEB_SKILLS_HOME = missingSkillsHome
  t.after(() => {
    if (prevSidelitHome === undefined) delete process.env.SIDELIT_HOME
    else process.env.SIDELIT_HOME = prevSidelitHome
    if (prevSkillsHome === undefined) delete process.env.SIDELIT_WEB_SKILLS_HOME
    else process.env.SIDELIT_WEB_SKILLS_HOME = prevSkillsHome
  })

  const engine = await resolveEngine()
  const runner = createSidelitRunner({
    sidelitPath: engine.scriptPath,
    wslPath: engine.wslScriptPath,
    packageRoot: engine.packageRoot,
    installScriptPath: engine.installScriptPath,
  })

  let localLogsOn = true
  const nativeClaudeSession: ListedNativeSession = {
    id: 'nat-1111222233334444',
    selfKey: '1111222233334444',
    agent: 'claude',
    cwd: '/repo/fresh-user',
    title: 'Native Claude Session',
    model: 'claude-sonnet-4-5-20250929',
    status: 'idle',
    createdAt: '2026-10-01T10:00:00.000Z',
    updatedAt: '2026-10-01T10:05:00.000Z',
    usage: { inputTokens: 120, outputTokens: 60 },
  }
  const localLogsDouble: LocalLogsService = {
    getUsage: async () => ({ enabled: localLogsOn, scanning: false, snapshot: null }),
    getNativeSessions: () => (localLogsOn ? [nativeClaudeSession] : []),
    getArchivedSelfKeys: () => [],
    getShellLinks: () => [],
    warm: () => {},
    getHistoryStatus: () => ({ ready: true, scanning: false, done: 1, total: 1 }),
    readTranscript: async () => ({ events: [], detail: {} }),
    readSwarm: async () => null,
    onSettingsChanged: async ({ localLogs }) => {
      localLogsOn = localLogs
    },
    close: async () => {},
  }

  const token = 'release-gate-zero-home-token-9876543210'
  const app = createAppServer({
    runner,
    engineVersion: engine.version,
    localLogs: localLogsDouble,
    settingsHome,
    token,
  })
  const { port } = await app.start(0)
  t.after(async () => {
    await app.close()
  })

  const parseOk = <T>(res: { status: number; body: string }, label: string): T => {
    assert.equal(res.status, 200, `${label} expected HTTP 200, got ${res.status}: ${res.body}`)
    const parsed = JSON.parse(res.body) as { ok: boolean; result?: T; error?: string }
    assert.equal(parsed.ok, true, `${label} expected ok=true, got error: ${parsed.error}`)
    return parsed.result as T
  }

  const normalizeForPrefix = (target: string): string => {
    const resolved = path.resolve(target)
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved
  }
  const skillsPrefix = `${normalizeForPrefix(missingSkillsHome)}${path.sep}`

  // 1. GET /api/bootstrap
  const boot = parseOk<Bootstrap>(await apiGet({ port, reqPath: '/api/bootstrap', token }), 'GET /api/bootstrap')
  assert.equal(boot.settings.theme, 'dark')
  assert.equal(boot.settings.localLogs, true)
  assert.equal(boot.capabilities.localLogs, 'on')

  // 2. GET /api/sessions (allow brief settle if cold bundled sidelit CLI takes >400ms on Windows)
  let sessionList: SessionListPayload = parseOk<SessionListPayload>(
    await apiGet({ port, reqPath: '/api/sessions', token }),
    'GET /api/sessions',
  )
  const settleDeadline = Date.now() + 5_000
  while (sessionList.pending !== null && Date.now() < settleDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 100))
    sessionList = parseOk<SessionListPayload>(
      await apiGet({ port, reqPath: '/api/sessions', token }),
      'GET /api/sessions (settle)',
    )
  }
  assert.equal(sessionList.sessions.length, 1)
  assert.equal(sessionList.sessions[0].id, nativeClaudeSession.id)
  assert.equal(sessionList.pending, null)
  assert.equal(sessionList.error, undefined)
  assert.equal(fs.existsSync(missingSidelitHome), false, 'GET /api/sessions must not create missing SIDELIT_HOME')

  // 3. GET /api/core-config
  const coreConfig = parseOk<CoreConfig>(
    await apiGet({ port, reqPath: '/api/core-config', token }),
    'GET /api/core-config',
  )
  assert.equal(coreConfig.exists, false)
  assert.equal(coreConfig.raw, '')
  assert.equal(fs.existsSync(missingSidelitHome), false, 'GET /api/core-config must not create missing SIDELIT_HOME')

  // 4. POST /api/clean dry-run
  const cleanReport = parseOk<CleanReport>(
    await apiRequest({ port, method: 'POST', reqPath: '/api/clean', token, body: { days: 30, dryRun: true } }),
    'POST /api/clean',
  )
  assert.deepEqual(cleanReport.removed, [])
  assert.deepEqual(cleanReport.skipped, [])
  assert.equal(fs.existsSync(missingSidelitHome), false, 'POST /api/clean must not create missing SIDELIT_HOME')

  // 5. GET /api/skill
  const initialSkills = parseOk<SkillStatusPayload>(
    await apiGet({ port, reqPath: '/api/skill', token }),
    'GET /api/skill',
  )
  assert.equal(initialSkills.bundledVersion, '0.6.5')
  const claudeTarget = initialSkills.targets.find((target) => target.id === 'claude')
  const agentsTarget = initialSkills.targets.find((target) => target.id === 'agents')
  assert.ok(claudeTarget, 'claude skill target must be present')
  assert.ok(agentsTarget, 'agents skill target must be present')
  assert.equal(claudeTarget.state, 'absent')
  assert.equal(agentsTarget.state, 'absent')
  assert.equal(
    normalizeForPrefix(claudeTarget.path).startsWith(skillsPrefix),
    true,
    `claude skill target must live under missing-skills-home, got: ${claudeTarget.path}`,
  )
  assert.equal(
    normalizeForPrefix(agentsTarget.path).startsWith(skillsPrefix),
    true,
    `agents skill target must live under missing-skills-home, got: ${agentsTarget.path}`,
  )

  // 6. POST /api/skill install agents
  const afterInstall = parseOk<SkillStatusPayload>(
    await apiRequest({
      port,
      method: 'POST',
      reqPath: '/api/skill',
      token,
      body: { target: 'agents', action: 'install', stamp: agentsTarget.stamp, confirm: true },
    }),
    'POST /api/skill (install)',
  )
  const installedAgents = afterInstall.targets.find((target) => target.id === 'agents')
  const claudeAfterInstall = afterInstall.targets.find((target) => target.id === 'claude')
  assert.ok(installedAgents)
  assert.equal(installedAgents.state, 'installed')
  assert.equal(installedAgents.installedVersion, '0.6.5')
  assert.equal(claudeAfterInstall?.state, 'absent')
  assert.equal(fs.existsSync(path.join(missingSkillsHome, '.agents', 'skills', 'sidelit')), true)

  // 7. POST /api/skill uninstall agents
  const afterUninstall = parseOk<SkillStatusPayload>(
    await apiRequest({
      port,
      method: 'POST',
      reqPath: '/api/skill',
      token,
      body: { target: 'agents', action: 'uninstall', stamp: installedAgents.stamp, confirm: true },
    }),
    'POST /api/skill (uninstall)',
  )
  const uninstalledAgents = afterUninstall.targets.find((target) => target.id === 'agents')
  assert.equal(uninstalledAgents?.state, 'absent')
  assert.equal(fs.existsSync(path.join(missingSkillsHome, '.agents', 'skills', 'sidelit')), false)

  // 8. PUT /api/settings (localLogs: false) + GET /api/sessions
  const saved = parseOk<SavedSettings>(
    await apiRequest({
      port,
      method: 'PUT',
      reqPath: '/api/settings',
      token,
      body: { ...boot.settings, localLogs: false },
    }),
    'PUT /api/settings',
  )
  assert.equal(saved.settings.localLogs, false)
  assert.equal(saved.capabilities.localLogs, 'off')

  const afterDisable = parseOk<SessionListPayload>(
    await apiGet({ port, reqPath: '/api/sessions', token }),
    'GET /api/sessions (after localLogs: false)',
  )
  assert.deepEqual(afterDisable, { sessions: [], pending: null })
  assert.equal(fs.existsSync(missingSidelitHome), false, 'disabling localLogs must never create missing SIDELIT_HOME')
})
