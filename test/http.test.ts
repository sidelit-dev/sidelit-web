// Contract tests for the HTTP control tower server security boundaries, native transcripts, skill API, and DTO projection.
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { HttpError } from '../server/errors.ts'
import { createAppServer } from '../server/http.ts'
import type { LocalLogsClient } from '../server/local-logs/client.ts'
import { createLocalLogsService, type LocalLogsService } from '../server/local-logs/service.ts'
import type { SessionSource } from '../server/sessions.ts'
import { saveSettings } from '../server/settings.ts'
import { type SidelitRunner, sidelitEnvironment } from '../server/sidelit.ts'
import type {
  Bootstrap,
  DoctorCheck,
  ListedSession,
  QuotaReport,
  SavedSettings,
  Session,
  SkillStatusPayload,
  UsageApiPayload,
} from '../shared/contract.ts'
import { LOCAL_LOGS_PROTOCOL_VERSION } from '../shared/local-logs.ts'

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
    hasCore: () => true,
    getQuotaCache: () => ({}),
    help: async () => ({ configPath: path.join(os.tmpdir(), 'sidelit-web-no-such-config.json') }),
    list: async () => ({ sessions }),
    read: async () => ({}),
    readEvents: async () => ({
      events: [{ type: 'input', ts, turn: 1, text: 'Review auth boundary' }],
      nextSeq: 1,
    }),
    quota: async () => ({ ok: true, windows: [] }),
    doctor: async () => ({ checks: [] }),
    models: async () => ({ agents: [] }),
    stop: async () => ({}),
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
    readTranscript: async () => ({ events: [], detail: {} }),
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

test('HTTP server enforces Bearer auth on /api/bootstrap and /api/skill and Origin on mutating routes', async (t) => {
  const { port, token, origin } = await startTestServer(t)

  assert.equal((await fetch(`${origin}/api/bootstrap`)).status, 401)
  assert.equal((await fetch(`${origin}/api/skill`)).status, 401)
  assert.equal((await fetch(`${origin}/api/bootstrap`, { headers: { Authorization: 'Bearer wrong' } })).status, 401)

  const validAuth = await fetch(`${origin}/api/bootstrap`, { headers: { Authorization: `Bearer ${token}` } })
  assert.equal(validAuth.status, 200)
  const boot = ((await validAuth.json()) as { result: Bootstrap }).result
  assert.equal(boot.engineVersion, '0.6.4')
  assert.deepEqual(boot.capabilities, { localLogs: 'on', coreSettings: true, externalSources: [] })

  const mutatingRoutes = [
    { method: 'POST', path: '/api/doctor', body: '{}' },
    { method: 'POST', path: '/api/sessions/codex-1/stop', body: JSON.stringify({ confirm: true }) },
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

test('HTTP server validates destructive confirmation, session IDs, and quota parameters', async (t) => {
  const { port, token, origin, runner } = await startTestServer(t)
  const authHeaders = {
    Host: `127.0.0.1:${port}`,
    Origin: origin,
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  }

  assert.equal(
    (
      await rawRequest({
        port,
        method: 'POST',
        path: '/api/sessions/codex-1/stop',
        headers: authHeaders,
        body: JSON.stringify({}),
      })
    ).status,
    400,
  )
  assert.equal(
    (
      await rawRequest({
        port,
        method: 'POST',
        path: '/api/sessions/..%2Fbad/stop',
        headers: authHeaders,
        body: JSON.stringify({ confirm: true }),
      })
    ).status,
    400,
  )
  assert.equal((await rawRequest({ port, path: '/api/sessions/%E0%A4%A', headers: authHeaders })).status, 400)
  assert.equal(
    (
      await rawRequest({
        port,
        method: 'POST',
        path: '/api/sessions/codex-1/stop',
        headers: authHeaders,
        body: JSON.stringify({ confirm: true }),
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

  // Missing confirm: true -> 400.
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

  // Path injection in target -> 400 (only 'claude' | 'agents' accepted).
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

  // Stamp conflict maps cleanly to 409.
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

test('GET /api/sessions projects sessions without nativeId, and nat-* routes honor localLogs and block stop with 403', async (t) => {
  const nativeId = 'nat-0123456789abcdef'
  const ts = '2026-10-10T10:00:00.000Z'
  const nativeEvents = [
    { type: 'input' as const, ts, turn: 1, text: 'Native prompt' },
    { type: 'text' as const, ts, text: 'Native reply' },
    { type: 'turn_end' as const, ts, outcome: 'done' },
  ]
  const localLogs: LocalLogsService = {
    getUsage: async () => ({ enabled: true, scanning: false, snapshot: null }),
    getNativeSessions: () => [
      {
        id: nativeId,
        selfKey: '0123456789abcdef',
        agent: 'claude',
        cwd: '/repo',
        title: 'Native Session',
        status: 'idle',
        createdAt: ts,
        updatedAt: ts,
        turnsCount: 1,
        nativeEnded: true,
      },
    ],
    readTranscript: async (id) => {
      assert.equal(id, nativeId)
      return { events: nativeEvents, detail: { reply: { turn: 1, text: 'Native reply' } } }
    },
    onSettingsChanged: async () => {},
    close: async () => {},
  }

  const { origin, token, runner } = await startTestServer(t, { localLogs })
  const auth = { Authorization: `Bearer ${token}` }
  const writeHeaders = { Origin: origin, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }

  // Sidelit session with undeclared nativeId must strip nativeId cleanly.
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

  const listRes = await fetch(`${origin}/api/sessions`, { headers: auth })
  const listText = await listRes.text()
  assert.equal(listText.includes('private-secret-native-id'), false)
  const { result: listed } = JSON.parse(listText) as { result: Session[] }
  assert.equal(
    listed.some((s) => s.id === nativeId && s.origin === 'native' && s.canStop === false),
    true,
  )

  // nat-* detail and events (with since slice) work when localLogs is ON.
  const detailRes = await fetch(`${origin}/api/sessions/${nativeId}`, { headers: auth })
  assert.equal(detailRes.status, 200)
  assert.deepEqual(await detailRes.json(), { ok: true, result: { reply: { turn: 1, text: 'Native reply' } } })

  const eventsRes = await fetch(`${origin}/api/sessions/${nativeId}/events?since=1`, { headers: auth })
  assert.equal(eventsRes.status, 200)
  assert.deepEqual(await eventsRes.json(), {
    ok: true,
    result: { events: nativeEvents.slice(1), nextSeq: 3, more: false },
  })

  // Stopping a native session is always 403.
  const stopNative = await fetch(`${origin}/api/sessions/${nativeId}/stop`, {
    method: 'POST',
    headers: writeHeaders,
    body: JSON.stringify({ confirm: true }),
  })
  assert.equal(stopNative.status, 403)

  // Disabling localLogs via PUT /api/settings immediately blocks nat-* detail & events with 403.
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
})

test('GET /api/usage respects localLogs opt-out cache cleanup and --no-local-logs hard lock', async (t) => {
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

  // Opt out -> clears cache and keeps /api/usage dormant.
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

  // --no-local-logs hard lock overrides config localLogs: true.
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
    readTranscript: async () => {
      lockedCalls += 1
      return { events: [], detail: {} }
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
  assert.equal(lockedCalls, 0)
})

test('external read-only --source sets canStop false, blocks stop with 403, and resists settings injection', async (t) => {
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

  const listed = ((await (await fetch(`${origin}/api/sessions`, { headers: auth })).json()) as { result: Session[] })
    .result
  assert.equal(listed.length, 1)
  assert.equal(listed[0].env, 'ext:partner')
  assert.equal(listed[0].canStop, false)

  assert.equal(
    (
      await fetch(`${origin}/api/sessions/ext-1/stop`, {
        method: 'POST',
        headers: writeHeaders,
        body: JSON.stringify({ confirm: true, env: 'ext:partner' }),
      })
    ).status,
    403,
  )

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

test('SessionSource binds list, detail, events and stop to the same CLI environment', async () => {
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
  runner.readEvents = async (...args) => {
    calls.push(args)
    return { events: [], nextSeq: 0 }
  }
  runner.stop = async (...args) => {
    calls.push(args)
    return {}
  }
  for (const distro of [undefined, 'Ubuntu']) {
    const source = sidelitEnvironment(runner, distro)
    assert.equal(source.env, distro ? 'wsl:Ubuntu' : 'local')
    await source.list(20)
    await source.read('x')
    await source.readEvents('x', 12)
    await source.stop?.('x')
    assert.deepEqual(calls.splice(0), [
      [20, distro],
      ['x', distro],
      ['x', 12, distro],
      ['x', distro],
    ])
  }
})
