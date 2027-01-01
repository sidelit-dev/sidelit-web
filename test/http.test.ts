// Contract tests for the pure read-only HTTP server security boundaries, native transcripts, swarm board, skill API, and DTO projection.
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { HttpError } from '../server/errors.ts'
import { createAppServer } from '../server/http.ts'
import type { LocalLogsClient } from '../server/local-logs/client.ts'
import { scanLocalLogs } from '../server/local-logs/scanner.ts'
import { createLocalLogsService, type LocalLogsService } from '../server/local-logs/service.ts'
import { readNativeSwarm } from '../server/local-logs/transcripts.ts'
import type { SessionSource } from '../server/sessions.ts'
import { saveSettings } from '../server/settings.ts'
import { type SidelitRunner, sidelitEnvironment } from '../server/sidelit.ts'
import type {
  Bootstrap,
  DoctorCheck,
  ListedSession,
  QuotaReport,
  SavedSettings,
  SessionListPayload,
  SkillStatusPayload,
  SwarmSnapshot,
  UsageApiPayload,
} from '../shared/contract.ts'
import { LOCAL_LOGS_PROTOCOL_VERSION } from '../shared/local-logs.ts'

const ownerDigest = (raw: string): string =>
  crypto.createHash('sha256').update(`sidelit-owner-v1:${raw}`).digest('hex').slice(0, 16)

/** Sends a raw HTTP request without client-side URL normalization or Host restrictions. */
function rawRequest({
  port,
  method = 'GET',
  path: reqPath,
  headers = {},
  body,
}: {
  port: number
  method?: string
  path: string
  headers?: Record<string, string>
  body?: string
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
      let chunks = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => {
        chunks += chunk
      })
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: chunks }))
    })
    req.on('error', reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

const DEFAULT_SKILL_STATUS: SkillStatusPayload = {
  bundledVersion: '0.6.4',
  targets: [
    {
      id: 'claude',
      folder: '/home/.claude/skills',
      path: '/home/.claude/skills/sidelit',
      state: 'absent',
      stamp: 'stamp-claude-1',
    },
    {
      id: 'agents',
      folder: '/home/.agents/skills',
      path: '/home/.agents/skills/sidelit',
      state: 'installed',
      installedVersion: '0.6.4',
      stamp: 'stamp-agents-1',
    },
  ],
}

function createFakeRunner(): SidelitRunner & { cleans: Array<{ days: number; dryRun: boolean }> } {
  const cleans: Array<{ days: number; dryRun: boolean }> = []
  const ts = '2026-10-01T09:00:00.000Z'
  const done = { n: 1, startedAt: ts, outcome: 'done', tools: 0 }
  const sessions: ListedSession[] = [
    { id: 'codex-1', agent: 'codex', cwd: '/repo', status: 'idle', createdAt: ts, updatedAt: ts, lastTurn: done },
    { id: 'claude-1', agent: 'claude', cwd: '/repo', status: 'idle', createdAt: ts, updatedAt: ts, lastTurn: done },
  ]
  return {
    cleans,
    getQuotaCache: () => ({}),
    help: async () => ({ configPath: path.join(os.tmpdir(), 'sidelit-web-no-such-config.json') }),
    list: async () => ({ sessions }),
    read: async () => ({}),
    readTurns: async () => null,
    readEvents: async () => ({
      events: [{ type: 'input', ts, turn: 1, text: 'Review auth boundary' }],
      nextSeq: 1,
    }),
    quota: async () => ({ ok: true, windows: [] }),
    doctor: async () => ({ checks: [] }),
    models: async () => ({ agents: [] }),
    clean: async (opts) => {
      cleans.push(opts)
      return { removed: [], skipped: [], ...opts }
    },
    getSkillStatus: async () => DEFAULT_SKILL_STATUS,
    runSkillAction: async () => DEFAULT_SKILL_STATUS,
  }
}

/** Starts the app server on an ephemeral loopback port and registers cleanup. */
async function startTestServer(
  t: TestContext,
  options: Pick<
    Parameters<typeof createAppServer>[0],
    'engineVersion' | 'externalSources' | 'localLogs' | 'disableLocalLogs'
  > = {},
) {
  const settingsHome = await fs.mkdtemp(path.join(os.tmpdir(), 'sidelit-web-http-'))
  const runner = createFakeRunner()
  const token = 'test-session-token-0123456789'
  const noopLocalLogs: LocalLogsService = {
    getUsage: async () => ({ enabled: true, scanning: false, snapshot: null }),
    getNativeSessions: () => [],
    getHistoryStatus: () => ({ ready: true, scanning: false, done: 0, total: 0 }),
    warm: () => {},
    readTranscript: async () => ({ events: [], detail: {} }),
    readSwarm: async () => null,
    onSettingsChanged: async () => {},
    close: async () => {},
  }

  const app = createAppServer({
    runner,
    engineVersion: '0.6.4',
    settingsHome,
    token,
    localLogs: noopLocalLogs,
    ...options,
  })
  const { port } = await app.start(0)

  t.after(async () => {
    await app.close()
    await fs.rm(settingsHome, { recursive: true, force: true })
  })

  return { port, token, runner, settingsHome, origin: `http://127.0.0.1:${port}` }
}

test('HTTP server rejects DNS-rebinding Host headers and sets strict security headers on GET /', async (t) => {
  const { port, token } = await startTestServer(t)

  const evilRoot = await rawRequest({ port, path: '/', headers: { Host: `evil.com:${port}` } })
  assert.equal(evilRoot.status, 403)

  const evilApi = await rawRequest({
    port,
    path: '/api/bootstrap',
    headers: { Host: `evil.com:${port}`, Authorization: `Bearer ${token}` },
  })
  assert.equal(evilApi.status, 403)

  const okRoot = await rawRequest({ port, path: '/', headers: { Host: `127.0.0.1:${port}` } })
  assert.equal(okRoot.status, 200)
  const csp = String(okRoot.headers['content-security-policy'] ?? '')
  assert.match(csp, /script-src 'self'/)
  assert.match(csp, /frame-ancestors 'none'/)
  assert.equal(okRoot.headers['x-content-type-options'], 'nosniff')
})

test('HTTP server blocks static path traversal with 404', async (t) => {
  const { port } = await startTestServer(t)

  const res1 = await rawRequest({ port, path: '/../package.json', headers: { Host: `127.0.0.1:${port}` } })
  assert.equal(res1.status, 404)

  const res2 = await rawRequest({ port, path: '/shared/../package.json', headers: { Host: `127.0.0.1:${port}` } })
  assert.equal(res2.status, 404)
})

test('HTTP server enforces Bearer auth on /api/bootstrap, /api/skill, and /api/sessions/:id/swarm, and Origin on mutating routes', async (t) => {
  const { port, token, origin } = await startTestServer(t)

  assert.equal((await fetch(`${origin}/api/bootstrap`)).status, 401)
  assert.equal((await fetch(`${origin}/api/skill`)).status, 401)
  assert.equal((await fetch(`${origin}/api/sessions/nat-0123456789abcdef/swarm`)).status, 401)
  assert.equal((await fetch(`${origin}/api/bootstrap`, { headers: { Authorization: 'Bearer wrong' } })).status, 401)

  const validAuth = await fetch(`${origin}/api/bootstrap`, { headers: { Authorization: `Bearer ${token}` } })
  assert.equal(validAuth.status, 200)
  const boot = ((await validAuth.json()) as { result: Bootstrap }).result
  assert.equal(boot.engineVersion, '0.6.4')
  assert.deepEqual(boot.capabilities, { localLogs: 'on', externalSources: [] })

  const mutatingRoutes = [
    { method: 'POST', path: '/api/doctor', body: '{}' },
    { method: 'POST', path: '/api/clean', body: JSON.stringify({ days: 30, dryRun: true }) },
    { method: 'PUT', path: '/api/settings', body: '{}' },
    { method: 'PUT', path: '/api/core-config', body: JSON.stringify({ raw: '{}', expectedHash: 'abc123' }) },
    {
      method: 'POST',
      path: '/api/skill',
      body: JSON.stringify({ target: 'claude', action: 'install', stamp: 'stamp-claude-1', confirm: true }),
    },
  ]

  for (const route of mutatingRoutes) {
    const missingOrigin = await rawRequest({
      port,
      method: route.method,
      path: route.path,
      headers: { Host: `127.0.0.1:${port}`, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: route.body,
    })
    assert.equal(missingOrigin.status, 403, `${route.method} ${route.path} without Origin should be 403`)

    const evilOrigin = await rawRequest({
      port,
      method: route.method,
      path: route.path,
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: 'http://evil.com',
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: route.body,
    })
    assert.equal(evilOrigin.status, 403, `${route.method} ${route.path} with evil Origin should be 403`)
  }
})

test('pure read-only server removes POST /api/sessions/:id/stop (404) and validates clean, session IDs, and quota parameters', async (t) => {
  const { port, token, origin, runner } = await startTestServer(t)
  const authHeaders = {
    Host: `127.0.0.1:${port}`,
    Origin: origin,
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  }

  // Pure read-only: POST /api/sessions/:id/stop MUST return 404 for both sidelit and native sessions.
  for (const targetId of ['codex-1', 'nat-0123456789abcdef']) {
    const stopRes = await rawRequest({
      port,
      method: 'POST',
      path: `/api/sessions/${targetId}/stop`,
      headers: authHeaders,
      body: JSON.stringify({ confirm: true }),
    })
    assert.equal(stopRes.status, 404, `POST /api/sessions/${targetId}/stop must return 404`)
  }

  assert.equal((await rawRequest({ port, path: '/api/sessions/%E0%A4%A', headers: authHeaders })).status, 400)
  assert.equal(
    (
      await rawRequest({
        port,
        method: 'POST',
        path: '/api/clean',
        headers: authHeaders,
        body: JSON.stringify({ dryRun: false }),
      })
    ).status,
    400,
  )
  assert.equal(
    (
      await rawRequest({
        port,
        method: 'POST',
        path: '/api/clean',
        headers: authHeaders,
        body: JSON.stringify({ days: 30, dryRun: true }),
      })
    ).status,
    200,
  )
  assert.equal(
    (
      await rawRequest({
        port,
        method: 'POST',
        path: '/api/clean',
        headers: authHeaders,
        body: JSON.stringify({ days: 30, dryRun: false, confirm: true }),
      })
    ).status,
    200,
  )
  assert.deepEqual(runner.cleans, [
    { days: 30, dryRun: true },
    { days: 30, dryRun: false },
  ])

  assert.equal(
    (
      await fetch(`${origin}/api/quota?agent=codex&env=wsl:NotEnabled`, {
        headers: { Authorization: `Bearer ${token}` },
      })
    ).status,
    403,
  )
  assert.equal(
    (await fetch(`${origin}/api/quota?agent=unknown-agent`, { headers: { Authorization: `Bearer ${token}` } })).status,
    400,
  )
})

test('GET /api/skill and POST /api/skill enforce confirm, fixed target enum, and 409 on stamp conflict', async (t) => {
  const { origin, token, runner } = await startTestServer(t)
  const auth = { Authorization: `Bearer ${token}` }
  const writeHeaders = { Origin: origin, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }

  const statusRes = await fetch(`${origin}/api/skill`, { headers: auth })
  assert.equal(statusRes.status, 200)
  const statusJson = (await statusRes.json()) as { ok: true; result: SkillStatusPayload }
  assert.equal(statusJson.result.bundledVersion, '0.6.4')

  assert.equal(
    (
      await fetch(`${origin}/api/skill`, {
        method: 'POST',
        headers: writeHeaders,
        body: JSON.stringify({ target: 'claude', action: 'install', stamp: 'stamp-claude-1' }),
      })
    ).status,
    400,
  )

  for (const badTarget of ['../etc', '/tmp/evil', 'C:\\Windows', '']) {
    assert.equal(
      (
        await fetch(`${origin}/api/skill`, {
          method: 'POST',
          headers: writeHeaders,
          body: JSON.stringify({ target: badTarget, action: 'install', stamp: 'stamp-claude-1', confirm: true }),
        })
      ).status,
      400,
      `expected 400 for target=${badTarget}`,
    )
  }

  runner.runSkillAction = async ({ stamp }) => {
    if (stamp === 'stale-stamp') throw new HttpError(409, 'target changed since last status check')
    return DEFAULT_SKILL_STATUS
  }
  assert.equal(
    (
      await fetch(`${origin}/api/skill`, {
        method: 'POST',
        headers: writeHeaders,
        body: JSON.stringify({ target: 'claude', action: 'install', stamp: 'stale-stamp', confirm: true }),
      })
    ).status,
    409,
  )

  const okRes = await fetch(`${origin}/api/skill`, {
    method: 'POST',
    headers: writeHeaders,
    body: JSON.stringify({ target: 'claude', action: 'install', stamp: 'stamp-claude-1', confirm: true }),
  })
  assert.equal(okRes.status, 200)
})

test('GET /api/sessions projects sessions without canStop or nativeId, and nat-* detail/events/swarm honor localLogs and rewrite UUIDs', async (t) => {
  const nativeId = 'nat-0123456789abcdef'
  const noSwarmId = 'nat-fedcba9876543210'
  const rawUuid = '88888888-1111-4000-8000-999999999999'
  const hashedKey = ownerDigest(rawUuid)
  const ts = '2026-10-10T10:00:00.000Z'
  const nativeEvents = [
    { type: 'input' as const, ts, turn: 1, text: `Native prompt conversation://${rawUuid}` },
    { type: 'text' as const, ts, text: 'Native reply' },
    { type: 'turn_end' as const, ts, outcome: 'done' },
  ]
  const localLogs: LocalLogsService = {
    getUsage: async () => ({ enabled: true, scanning: false, snapshot: null }),
    getNativeSessions: () => [
      {
        id: nativeId,
        selfKey: '0123456789abcdef',
        agent: 'agy',
        cwd: '/repo',
        title: 'Native Swarm Coordinator',
        status: 'idle',
        createdAt: ts,
        updatedAt: ts,
        hasSwarm: true,
        openTurn: true,
      },
    ],
    getHistoryStatus: () => ({ ready: true, scanning: false, done: 0, total: 0 }),
    warm: () => {},
    readTranscript: async (id) => {
      assert.equal(id, nativeId)
      return { events: nativeEvents, detail: { reply: { turn: 1, text: `Reply conversation://${rawUuid}` } } }
    },
    readSwarm: async (id) => {
      if (id === noSwarmId) return null
      return {
        title: 'Swarm Board Title',
        plan: {
          goalTitle: 'Ship v0.2.1',
          goalLine: 'Read-only board',
          tasks: { worker: 'Implement tests' },
          threads: [{ id: 't1', title: 'Wave 2', tasks: ['worker'] }],
        },
        members: [
          { name: 'coordinator', role: 'coordinator', selfKey: '0123456789abcdef', model: 'gemini-4-neon' },
          // Deliberately pass a raw canonical UUID in selfKey -> HTTP boundary projection MUST strip it!
          { name: 'leaky-worker', role: 'worker', selfKey: rawUuid, phase: 'working', secretField: 'drop-me' },
        ],
        posts: [
          {
            seq: 1,
            agent: 'worker',
            text: `Check conversation://${rawUuid}`,
            time: ts,
            extraSecret: 'drop-me',
          },
        ],
        undeclaredRootField: 'drop-me',
      } as unknown as SwarmSnapshot
    },
    onSettingsChanged: async () => {},
    close: async () => {},
  }

  const { origin, token, runner } = await startTestServer(t, { localLogs })
  const auth = { Authorization: `Bearer ${token}` }
  const writeHeaders = { Origin: origin, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }

  runner.list = async () => ({
    sessions: [
      {
        id: 'a',
        agent: 'agy',
        status: 'idle',
        cwd: '/repo',
        createdAt: ts,
        updatedAt: ts,
        lastTurn: { n: 1, startedAt: ts, outcome: 'done', tools: 0 },
        nativeId: 'private-secret-native-id',
      } as ListedSession,
    ],
  })
  runner.readEvents = async () => ({ events: [], nextSeq: 0 })

  const listText = await (await fetch(`${origin}/api/sessions`, { headers: auth })).text()
  assert.equal(listText.includes('private-secret-native-id'), false)
  const {
    result: { sessions: listed, pending },
  } = JSON.parse(listText) as { result: SessionListPayload }
  assert.equal(pending, null)
  for (const s of listed) assert.equal('canStop' in s, false)
  assert.equal(
    listed.some((s) => s.id === nativeId && s.hasSwarm === true && s.openTurn === true),
    true,
  )

  // nat-* detail & events rewrite conversation://<uuid> -> conversation://<selfKey>.
  const detailJson = (await (await fetch(`${origin}/api/sessions/${nativeId}`, { headers: auth })).json()) as {
    ok: true
    result: { reply?: { text: string } }
  }
  assert.equal(detailJson.result.reply?.text, `Reply conversation://${hashedKey}`)

  const eventsRes = await fetch(`${origin}/api/sessions/${nativeId}/events?since=0`, { headers: auth })
  const eventsText = await eventsRes.text()
  assert.equal(eventsText.includes(rawUuid), false)
  assert.equal(eventsText.includes(`conversation://${hashedKey}`), true)

  // GET /api/sessions/:id/swarm: non-nat-* returns null, native without swarm returns null, native with swarm projects safely.
  assert.deepEqual(await (await fetch(`${origin}/api/sessions/codex-1/swarm`, { headers: auth })).json(), {
    ok: true,
    result: null,
  })
  assert.deepEqual(await (await fetch(`${origin}/api/sessions/${noSwarmId}/swarm`, { headers: auth })).json(), {
    ok: true,
    result: null,
  })

  const swarmRes = await fetch(`${origin}/api/sessions/${nativeId}/swarm`, { headers: auth })
  assert.equal(swarmRes.status, 200)
  const swarmText = await swarmRes.text()
  assert.equal(swarmText.includes(rawUuid), false, 'raw UUID must never appear in projected SwarmSnapshot')
  assert.equal(swarmText.includes('drop-me'), false, 'undeclared fields must be stripped from SwarmSnapshot')
  const { result: swarm } = JSON.parse(swarmText) as { result: SwarmSnapshot }
  assert.equal(swarm.title, 'Swarm Board Title')
  assert.equal(swarm.members.find((m) => m.name === 'coordinator')?.selfKey, '0123456789abcdef')
  assert.equal(swarm.members.find((m) => m.name === 'leaky-worker')?.selfKey, undefined)
  assert.equal(swarm.posts[0]?.text, `Check conversation://${hashedKey}`)

  // Disabling localLogs via PUT /api/settings blocks nat-* detail, events, AND swarm with 403.
  const optOut = await fetch(`${origin}/api/settings`, {
    method: 'PUT',
    headers: writeHeaders,
    body: JSON.stringify({ localLogs: false }),
  })
  assert.equal(optOut.status, 200)
  const saved = ((await optOut.json()) as { result: SavedSettings }).result
  assert.equal(saved.capabilities.localLogs, 'off')
  assert.equal((await fetch(`${origin}/api/sessions/${nativeId}`, { headers: auth })).status, 403)
  assert.equal((await fetch(`${origin}/api/sessions/${nativeId}/events`, { headers: auth })).status, 403)
  assert.equal((await fetch(`${origin}/api/sessions/${nativeId}/swarm`, { headers: auth })).status, 403)
})

test('GET /api/usage respects localLogs opt-out cache cleanup and --no-local-logs hard lock blocks usage, transcripts, and swarm', async (t) => {
  let scanCalls = 0
  let clearCalls = 0
  const fakeClient: LocalLogsClient = {
    request: async () => {
      throw new Error('unused')
    },
    scan: async () => {
      scanCalls += 1
      return {
        version: LOCAL_LOGS_PROTOCOL_VERSION,
        scannedAt: '2026-10-10T00:00:00.000Z',
        partial: false,
        buckets: [
          {
            slot: Math.floor(Date.parse('2026-10-10T00:00:00.000Z') / 900_000),
            agent: 'claude',
            model: 'claude-opus-5-6',
            usage: { inputTokens: 1000, outputTokens: 100 },
            requests: 1,
          },
        ],
        sessions: [],
        coverage: { claude: { filesSeen: 1, filesRead: 1, filesSkipped: 0 } },
      }
    },
    readTranscript: async () => ({ events: [], detail: {} }),
    readSwarm: async () => null,
    abortAll: async () => {},
    clearCache: () => {
      clearCalls += 1
    },
  }

  const localLogs = createLocalLogsService(fakeClient, { refreshWaitMs: 200 })
  const { origin, token } = await startTestServer(t, { localLogs })
  const auth = { Authorization: `Bearer ${token}` }
  const writeHeaders = { Origin: origin, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }

  const enabledBody = (
    (await (await fetch(`${origin}/api/usage?refresh=1`, { headers: auth })).json()) as {
      result: UsageApiPayload
    }
  ).result
  assert.equal(enabledBody.enabled, true)
  assert.equal(enabledBody.snapshot?.buckets.length, 1)
  assert.equal(scanCalls, 1)

  await fetch(`${origin}/api/settings`, {
    method: 'PUT',
    headers: writeHeaders,
    body: JSON.stringify({ localLogs: false }),
  })
  assert.equal(clearCalls, 1)
  const offBody = (
    (await (await fetch(`${origin}/api/usage`, { headers: auth })).json()) as { result: UsageApiPayload }
  ).result
  assert.deepEqual(offBody, { enabled: false, scanning: false, snapshot: null })
  assert.equal(scanCalls, 1)

  let lockedCalls = 0
  const spyLogs: LocalLogsService = {
    getUsage: async () => {
      lockedCalls += 1
      return { enabled: true, scanning: false, snapshot: null }
    },
    getNativeSessions: () => {
      lockedCalls += 1
      return []
    },
    getHistoryStatus: () => {
      lockedCalls += 1
      return { ready: true, scanning: false, done: 0, total: 0 }
    },
    warm: () => {
      lockedCalls += 1
    },
    readTranscript: async () => {
      lockedCalls += 1
      return { events: [], detail: {} }
    },
    readSwarm: async () => {
      lockedCalls += 1
      return null
    },
    onSettingsChanged: async () => {},
    close: async () => {},
  }
  const locked = await startTestServer(t, { localLogs: spyLogs, disableLocalLogs: true })
  saveSettings({ localLogs: true }, locked.settingsHome)
  const lockedAuth = { Authorization: `Bearer ${locked.token}` }
  const lockedBoot = (
    (await (await fetch(`${locked.origin}/api/bootstrap`, { headers: lockedAuth })).json()) as {
      result: Bootstrap
    }
  ).result
  assert.equal(lockedBoot.capabilities.localLogs, 'locked')
  assert.deepEqual(
    (
      (await (await fetch(`${locked.origin}/api/usage?refresh=1`, { headers: lockedAuth })).json()) as {
        result: UsageApiPayload
      }
    ).result,
    { enabled: false, scanning: false, snapshot: null },
  )
  assert.equal((await fetch(`${locked.origin}/api/sessions/nat-0123456789abcdef`, { headers: lockedAuth })).status, 403)
  assert.equal(
    (await fetch(`${locked.origin}/api/sessions/nat-0123456789abcdef/swarm`, { headers: lockedAuth })).status,
    403,
  )
  assert.equal(lockedCalls, 0)
})

test('external read-only --source projects without canStop and resists settings injection', async (t) => {
  const ts = '2026-10-10T10:00:00.000Z'
  const extSource: SessionSource = {
    env: 'ext:partner',
    list: async () => ({
      sessions: [
        {
          id: 'ext-1',
          agent: 'codex',
          cwd: '/partner',
          status: 'idle',
          createdAt: ts,
          updatedAt: ts,
          lastTurn: { n: 1, startedAt: ts, outcome: 'done', tools: 0 },
        },
      ],
    }),
    read: async () => ({ reply: { turn: 1, text: 'External reply' } }),
    readEvents: async () => ({ events: [{ type: 'input', ts, turn: 1, text: 'External prompt' }], nextSeq: 1 }),
  }

  const { origin, token, runner } = await startTestServer(t, { externalSources: [extSource] })
  runner.list = async () => ({ sessions: [] })
  const auth = { Authorization: `Bearer ${token}` }
  const writeHeaders = { Origin: origin, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }

  const boot = ((await (await fetch(`${origin}/api/bootstrap`, { headers: auth })).json()) as { result: Bootstrap })
    .result
  assert.deepEqual(boot.capabilities.externalSources, ['ext:partner'])

  const {
    result: { sessions: listed, pending },
  } = (await (await fetch(`${origin}/api/sessions`, { headers: auth })).json()) as { result: SessionListPayload }
  assert.equal(pending, null)
  assert.equal(listed.length, 1)
  assert.equal(listed[0].env, 'ext:partner')
  assert.equal('canStop' in listed[0], false)

  await fetch(`${origin}/api/settings`, {
    method: 'PUT',
    headers: writeHeaders,
    body: JSON.stringify({ externalSources: ['ext:evil'], theme: 'light' }),
  })
  const bootAfter = (
    (await (await fetch(`${origin}/api/bootstrap`, { headers: auth })).json()) as { result: Bootstrap }
  ).result
  assert.deepEqual(bootAfter.capabilities.externalSources, ['ext:partner'])
})

test('GET /api/quota and POST /api/doctor explicitly project Q1-Q4 fields while stripping undeclared CLI fields', async (t) => {
  const { origin, token, runner } = await startTestServer(t)
  const auth = { Authorization: `Bearer ${token}` }
  const writeHeaders = { Origin: origin, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }

  runner.quota = async () =>
    ({
      ok: true,
      plan: 'enterprise',
      workspace: 'Acme Corp',
      credits: { balance: 42, unit: 'credits', secretToken: 'drop-me' },
      spendLimit: {
        used: 12.5,
        limit: 100,
        unit: 'USD',
        usedPercent: 12.5,
        limitReached: false,
        resetsAt: '2026-11-01T00:00:00.000Z',
        rawHeader: 'drop-me',
      },
      windows: [
        {
          label: '5h',
          leftPercent: 75,
          usedPercent: 25,
          scope: 'session',
          severity: 'ok',
          active: true,
          internalId: 'drop-me',
        },
        { label: 'count-bucket', remaining: 7, severity: 'warning', rawPayload: 'drop-me' },
      ],
      rawAuthHeader: 'drop-me',
    }) as unknown as QuotaReport

  runner.doctor = async () =>
    ({
      checks: [
        {
          check: 'cli',
          ok: true,
          agent: 'codex',
          version: '0.177.3',
          probe: 'auth',
          writeBoundary: 'workspace-sandbox',
          status: 'ready',
          warning: 'Login expires in 3 days',
          secretEnv: 'drop-me',
        },
      ],
    }) as unknown as { checks: DoctorCheck[] }

  const quotaJson = (await (await fetch(`${origin}/api/quota?agent=codex`, { headers: auth })).json()) as {
    ok: true
    result: QuotaReport
  }
  assert.equal(quotaJson.result.workspace, 'Acme Corp')
  assert.deepEqual(quotaJson.result.credits, { balance: 42, unit: 'credits' })
  assert.deepEqual(quotaJson.result.spendLimit, {
    used: 12.5,
    limit: 100,
    unit: 'USD',
    usedPercent: 12.5,
    limitReached: false,
    resetsAt: '2026-11-01T00:00:00.000Z',
  })
  assert.equal(JSON.stringify(quotaJson).includes('drop-me'), false)

  const doctorJson = (await (
    await fetch(`${origin}/api/doctor`, { method: 'POST', headers: writeHeaders, body: '{}' })
  ).json()) as { ok: true; result: { checks: DoctorCheck[] } }
  assert.deepEqual(doctorJson.result.checks, [
    {
      check: 'cli',
      ok: true,
      agent: 'codex',
      version: '0.177.3',
      probe: 'auth',
      writeBoundary: 'workspace-sandbox',
      status: 'ready',
      warning: 'Login expires in 3 days',
    },
  ])
  assert.equal(JSON.stringify(doctorJson).includes('drop-me'), false)
})

test('SessionSource binds list, detail, and events to the same read-only CLI environment', async () => {
  const runner = createFakeRunner()
  const calls: unknown[][] = []
  runner.list = async (...args) => {
    calls.push(args)
    return { sessions: [] }
  }
  runner.read = async (...args) => {
    calls.push(args)
    return {}
  }
  runner.readTurns = async (...args) => {
    calls.push(args)
    return null
  }
  runner.readEvents = async (...args) => {
    calls.push(args)
    return { events: [], nextSeq: 0 }
  }
  for (const distro of [undefined, 'Ubuntu']) {
    const source = sidelitEnvironment(runner, distro)
    assert.equal(source.env, distro ? 'wsl:Ubuntu' : 'local')
    assert.equal('stop' in source, false)
    await source.list(20)
    await source.read('x')
    await source.readTurns?.(['x', 'y'])
    await source.readEvents('x', 12)
    assert.deepEqual(calls.splice(0), [
      [20, distro],
      ['x', distro],
      [['x', 'y'], distro],
      ['x', 12, distro],
    ])
  }
})

test('GET /api/sessions/:id/swarm preserves SwarmPlan when goalTitle is empty and tasks/threads exist', async (t) => {
  const nativeId = 'nat-0123456789abcdef'
  const localLogs: LocalLogsService = {
    getUsage: async () => ({ enabled: true, scanning: false, snapshot: null }),
    getNativeSessions: () => [],
    getHistoryStatus: () => ({ ready: true, scanning: false, done: 0, total: 0 }),
    warm: () => {},
    readTranscript: async () => ({ events: [], detail: {} }),
    readSwarm: async (id) => {
      assert.equal(id, nativeId)
      return {
        plan: {
          goalTitle: '',
          tasks: { t1: 'Audit' },
          threads: [{ id: 'th1', title: 'Track 1', tasks: ['t1'] }],
        },
        members: [],
        posts: [],
      }
    },
    onSettingsChanged: async () => {},
    close: async () => {},
  }

  const { origin, token } = await startTestServer(t, { localLogs })
  const res = await fetch(`${origin}/api/sessions/${nativeId}/swarm`, {
    headers: { Authorization: `Bearer ${token}` },
  })
  assert.equal(res.status, 200)
  const { result } = (await res.json()) as { ok: true; result: SwarmSnapshot | null }
  assert.ok(result?.plan, 'expected plan to be preserved when goalTitle is empty')
  assert.equal(result.plan.goalTitle, '')
  assert.equal(result.plan.tasks.t1, 'Audit')
  assert.equal(result.plan.threads.length, 1)
  assert.deepEqual(result.plan.threads[0], { id: 'th1', title: 'Track 1', tasks: ['t1'] })
})

test('GET /api/sessions/:id/swarm preserves trailing ellipsis after single-pass truncation of oversized board.jsonl posts', async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sidelit-web-swarm-trunc-'))
  t.after(() => fs.rm(tmp, { recursive: true, force: true }))

  const agyRoot = path.join(tmp, 'agy')
  const catalogPath = path.join(tmp, 'cache', 'catalog-v1.sqlite')
  const convUuid = '81818181-1111-4000-8000-000000000001'
  const ts = '2026-10-22T10:00:00.000Z'

  const genDir = path.join(agyRoot, 'brain', convUuid, '.system_generated')
  await fs.mkdir(path.join(genDir, 'logs'), { recursive: true })
  await fs.mkdir(path.join(genDir, 'swarm'), { recursive: true })
  await fs.writeFile(
    path.join(genDir, 'logs', 'transcript.jsonl'),
    `${JSON.stringify({
      type: 'PLANNER_RESPONSE',
      created_at: ts,
      model: 'gemini-4-neon',
      content: 'Done.',
      tool_calls: [],
      input_tokens: 100,
      cache_read_tokens: 0,
      output_tokens: 10,
    })}\n`,
    'utf8',
  )
  await fs.writeFile(
    path.join(genDir, 'swarm', 'board.jsonl'),
    `${JSON.stringify({ seq: 1, agent: 'worker', text: 'a'.repeat(40_000), time: ts })}\n`,
    'utf8',
  )

  const roots = { agy: [{ dir: agyRoot }] }
  const snapshot = scanLocalLogs({ roots, catalogPath })
  const session = snapshot.sessions[0]
  assert.ok(session)

  const localLogs: LocalLogsService = {
    getUsage: async () => ({ enabled: true, scanning: false, snapshot: null }),
    getNativeSessions: () => snapshot.sessions,
    getHistoryStatus: () => ({ ready: true, scanning: false, done: 0, total: 0 }),
    warm: () => {},
    readTranscript: async () => ({ events: [], detail: {} }),
    readSwarm: async (id) => readNativeSwarm(id, { roots, catalogPath }),
    onSettingsChanged: async () => {},
    close: async () => {},
  }

  const { origin, token } = await startTestServer(t, { localLogs })
  const res = await fetch(`${origin}/api/sessions/${session.id}/swarm`, {
    headers: { Authorization: `Bearer ${token}` },
  })
  assert.equal(res.status, 200)
  const { result } = (await res.json()) as { ok: true; result: SwarmSnapshot | null }
  assert.equal(result?.posts.length, 1)
  const postText = result.posts[0].text
  assert.ok(postText.length <= 32768, `expected post.text.length <= 32768, got ${postText.length}`)
  assert.equal(postText.endsWith('…'), true, 'expected truncated swarm post to preserve trailing ellipsis')
})

test('GET /api/sessions/:id maps structured local-logs error codes to 404 and 403 without English regexes', async (t) => {
  const missingId = 'nat-0123456789abcdef'
  const blockedId = 'nat-fedcba9876543210'
  const localLogs: LocalLogsService = {
    getUsage: async () => ({ enabled: true, scanning: false, snapshot: null }),
    getNativeSessions: () => [],
    getHistoryStatus: () => ({ ready: true, scanning: false, done: 0, total: 0 }),
    warm: () => {},
    readTranscript: async (id) => {
      if (id === missingId) throw Object.assign(new Error('Opaque missing key'), { code: 'not_found' })
      if (id === blockedId) throw Object.assign(new Error('Boundary blocked'), { code: 'forbidden' })
      return { events: [], detail: {} }
    },
    readSwarm: async () => null,
    onSettingsChanged: async () => {},
    close: async () => {},
  }

  const { origin, token } = await startTestServer(t, { localLogs })
  const headers = { Authorization: `Bearer ${token}` }

  const notFoundRes = await fetch(`${origin}/api/sessions/${missingId}`, { headers })
  assert.equal(notFoundRes.status, 404)

  const forbiddenRes = await fetch(`${origin}/api/sessions/${blockedId}`, { headers })
  assert.equal(forbiddenRes.status, 403)
})

test('GET /api/sessions/:id/swarm resolves a native Swarm board for a sidelit agy-* session matching by selfKey', async (t) => {
  const selfKey = 'aabbccdd11223344'
  const expectedNatId = `nat-${crypto.createHash('sha256').update(`agy\0\0${selfKey}`).digest('hex').slice(0, 16)}`
  const ts = '2026-10-22T10:00:00.000Z'
  const readSwarmCalls: string[] = []

  const localLogs: LocalLogsService = {
    getUsage: async () => ({ enabled: true, scanning: false, snapshot: null }),
    getNativeSessions: () => [
      {
        id: expectedNatId,
        selfKey,
        agent: 'agy',
        cwd: '/repo',
        title: 'Swarm Owner',
        status: 'idle',
        createdAt: ts,
        updatedAt: ts,
        hasSwarm: true,
      },
    ],
    getHistoryStatus: () => ({ ready: true, scanning: false, done: 0, total: 0 }),
    warm: () => {},
    readTranscript: async () => ({ events: [], detail: {} }),
    readSwarm: async (id) => {
      readSwarmCalls.push(id)
      if (id !== expectedNatId) return null
      return {
        title: 'Agy Sidelit Swarm',
        members: [{ name: 'coordinator', role: 'coordinator', selfKey }],
        posts: [{ seq: 1, agent: 'coordinator', text: 'Swarm board resolved', time: ts }],
      }
    },
    onSettingsChanged: async () => {},
    close: async () => {},
  }

  const { origin, token, runner } = await startTestServer(t, { localLogs })
  const headers = { Authorization: `Bearer ${token}` }
  let listCalls = 0
  runner.list = async () => {
    listCalls += 1
    return {
      sessions: [
        {
          id: 'agy-1234abcd',
          agent: 'agy',
          cwd: '/repo',
          selfKey,
          status: 'idle',
          createdAt: ts,
          updatedAt: ts,
          lastTurn: { n: 1, startedAt: ts, outcome: 'done', tools: 0 },
        },
      ],
    }
  }
  runner.readEvents = async () => ({ events: [], nextSeq: 0 })

  const listJson = (await (await fetch(`${origin}/api/sessions`, { headers })).json()) as {
    ok: true
    result: SessionListPayload
  }
  assert.equal(listJson.result.pending, null)
  const agySession = listJson.result.sessions.find((s) => s.id === 'agy-1234abcd')
  assert.equal(agySession?.hasSwarm, true)
  assert.equal(listCalls, 1)

  const swarmRes = await fetch(`${origin}/api/sessions/agy-1234abcd/swarm`, { headers })
  assert.equal(swarmRes.status, 200)
  const { result: swarm } = (await swarmRes.json()) as { ok: true; result: SwarmSnapshot | null }
  assert.deepEqual(readSwarmCalls, [expectedNatId])
  assert.equal(listCalls, 1, 'GET /api/sessions/agy-*/swarm must reuse cached selfKey without spawning list(500)')
  assert.equal(swarm?.title, 'Agy Sidelit Swarm')
  assert.equal(swarm?.posts[0]?.text, 'Swarm board resolved')
})

test('GET /api/usage preserves snapshot.buckets while trimming snapshot.sessions to an empty array', async (t) => {
  const ts = '2026-10-10T00:00:00.000Z'
  const fakeClient: LocalLogsClient = {
    request: async () => {
      throw new Error('unused')
    },
    scan: async () => ({
      version: LOCAL_LOGS_PROTOCOL_VERSION,
      scannedAt: ts,
      partial: false,
      buckets: [
        {
          slot: Math.floor(Date.parse(ts) / 900_000),
          agent: 'claude',
          model: 'claude-opus-5-6',
          usage: { inputTokens: 1000, outputTokens: 100 },
          requests: 1,
        },
      ],
      sessions: [
        {
          id: 'nat-0123456789abcdef',
          selfKey: '0123456789abcdef',
          agent: 'claude',
          cwd: '/repo',
          title: 'Native session excluded from /api/usage',
          status: 'idle',
          createdAt: ts,
          updatedAt: ts,
        },
      ],
      coverage: { claude: { filesSeen: 1, filesRead: 1, filesSkipped: 0 } },
    }),
    readTranscript: async () => ({ events: [], detail: {} }),
    readSwarm: async () => null,
    abortAll: async () => {},
    clearCache: () => {},
  }

  const localLogs = createLocalLogsService(fakeClient, { refreshWaitMs: 200 })
  const { origin, token, runner } = await startTestServer(t, { localLogs })
  const headers = { Authorization: `Bearer ${token}` }
  runner.list = async () => ({ sessions: [] })

  const usageRes = await fetch(`${origin}/api/usage?refresh=1`, { headers })
  assert.equal(usageRes.status, 200)
  const { result: usage } = (await usageRes.json()) as { ok: true; result: UsageApiPayload }
  assert.equal(usage.enabled, true)
  assert.equal(usage.snapshot?.buckets.length, 1)
  assert.equal(usage.snapshot?.buckets[0]?.usage.inputTokens, 1000)
  assert.deepEqual(usage.snapshot?.sessions, [])

  // Trimming /api/usage must not wipe the cached native sessions served by /api/sessions.
  const sessionsRes = await fetch(`${origin}/api/sessions`, { headers })
  const {
    result: { sessions: listed },
  } = (await sessionsRes.json()) as { ok: true; result: SessionListPayload }
  assert.equal(
    listed.some((s) => s.id === 'nat-0123456789abcdef'),
    true,
  )
})

test('GET /api/sessions returns local sessions immediately with pending.envs when an external source is slow, then clears pending', async (t) => {
  const ts = '2026-10-10T10:00:00.000Z'
  let releaseSlow!: () => void
  const slowGate = new Promise<void>((resolve) => {
    releaseSlow = resolve
  })
  const slowExt: SessionSource = {
    env: 'ext:slow-env',
    list: async () => {
      await slowGate
      return {
        sessions: [
          {
            id: 'ext-slow-1',
            agent: 'codex',
            cwd: '/slow',
            status: 'idle',
            createdAt: ts,
            updatedAt: ts,
            lastTurn: { n: 1, startedAt: ts, outcome: 'done', tools: 0 },
          },
        ],
      }
    },
    read: async () => ({}),
    readEvents: async () => ({ events: [], nextSeq: 0 }),
  }

  const { origin, token } = await startTestServer(t, { externalSources: [slowExt] })
  const auth = { Authorization: `Bearer ${token}` }

  const firstRes = await fetch(`${origin}/api/sessions`, { headers: auth })
  assert.equal(firstRes.status, 200)
  const firstPayload = ((await firstRes.json()) as { ok: true; result: SessionListPayload }).result
  assert.equal(
    firstPayload.sessions.some((s) => s.id === 'codex-1'),
    true,
  )
  assert.deepEqual(firstPayload.pending, { envs: ['ext:slow-env'] })

  releaseSlow()
  await new Promise((resolve) => setTimeout(resolve, 40))

  const secondRes = await fetch(`${origin}/api/sessions`, { headers: auth })
  assert.equal(secondRes.status, 200)
  const secondPayload = ((await secondRes.json()) as { ok: true; result: SessionListPayload }).result
  assert.equal(secondPayload.pending, null)
  assert.equal(
    secondPayload.sessions.some((s) => s.id === 'ext-slow-1' && s.env === 'ext:slow-env'),
    true,
  )
})

test('live POST /api/clean invalidates cached local sessions immediately and local list failure surfaces error', async (t) => {
  const ts = '2026-10-10T10:00:00.000Z'
  const done = { n: 1, startedAt: ts, outcome: 'done', tools: 0 }
  let activeSessions: ListedSession[] = [
    { id: 'codex-1', agent: 'codex', cwd: '/repo', status: 'idle', createdAt: ts, updatedAt: ts, lastTurn: done },
    { id: 'claude-stale', agent: 'claude', cwd: '/repo', status: 'idle', createdAt: ts, updatedAt: ts, lastTurn: done },
  ]
  let failList = false

  const { origin, token, runner } = await startTestServer(t)
  const auth = { Authorization: `Bearer ${token}` }
  const writeHeaders = { Origin: origin, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }

  runner.list = async () => {
    if (failList) throw new Error('local CLI crashed')
    return { sessions: [...activeSessions] }
  }
  runner.clean = async (opts) => {
    if (!opts.dryRun) {
      activeSessions = activeSessions.filter((s) => s.id !== 'claude-stale')
    }
    return { removed: opts.dryRun ? [] : ['claude-stale'], skipped: [], ...opts }
  }

  const before = (
    (await (await fetch(`${origin}/api/sessions`, { headers: auth })).json()) as {
      result: SessionListPayload
    }
  ).result
  assert.deepEqual(before.sessions.map((s) => s.id).sort(), ['claude-stale', 'codex-1'])

  const cleanRes = await fetch(`${origin}/api/clean`, {
    method: 'POST',
    headers: writeHeaders,
    body: JSON.stringify({ days: 30, dryRun: false, confirm: true }),
  })
  assert.equal(cleanRes.status, 200)

  // Immediately re-fetching within sourceStaleMs MUST reflect the cleaned list (not stale cached sessions).
  const after = (
    (await (await fetch(`${origin}/api/sessions`, { headers: auth })).json()) as {
      result: SessionListPayload
    }
  ).result
  assert.deepEqual(
    after.sessions.map((s) => s.id),
    ['codex-1'],
  )

  // Local list failure after invalidation surfaces error on SessionListPayload instead of failing silently.
  failList = true
  await fetch(`${origin}/api/clean`, {
    method: 'POST',
    headers: writeHeaders,
    body: JSON.stringify({ days: 30, dryRun: false, confirm: true }),
  })
  const errored = (
    (await (await fetch(`${origin}/api/sessions`, { headers: auth })).json()) as {
      result: SessionListPayload
    }
  ).result
  assert.equal(errored.error, 'local CLI crashed')
})
