// Contract tests for the HTTP control tower server security boundaries and API routes.

import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { createAppServer } from '../server/http.ts'
import type { LocalLogsClient } from '../server/local-logs/client.ts'
import { createLocalLogsService, type LocalLogsService } from '../server/local-logs/service.ts'
import type { SessionSource } from '../server/sessions.ts'
import { loadSettings, saveSettings } from '../server/settings.ts'
import { type SidelitRunner, sidelitEnvironment } from '../server/sidelit.ts'
import type {
  Bootstrap,
  DoctorCheck,
  ListedSession,
  QuotaReport,
  SavedSettings,
  Session,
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
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: reqPath,
        headers,
      },
      (res) => {
        let chunks = ''
        res.setEncoding('utf8')
        res.on('data', (chunk) => {
          chunks += chunk
        })
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: chunks })
        })
      },
    )
    req.on('error', reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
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
    setPaths: () => {},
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
  }
}

/** Starts the app server on an ephemeral loopback port and registers cleanup. */
async function startTestServer(
  t: TestContext,
  options: Pick<
    Parameters<typeof createAppServer>[0],
    'discovery' | 'rediscover' | 'externalSources' | 'localLogs' | 'disableLocalLogs'
  > = {},
) {
  const settingsHome = await fs.mkdtemp(path.join(os.tmpdir(), 'sidelit-web-http-'))
  const runner = createFakeRunner()
  const token = 'test-session-token-0123456789'
  // Keep tests strictly isolated from the host machine's local logs unless a test injects its own service.
  const noopLocalLogs: LocalLogsService = {
    getUsage: async () => ({ enabled: true, scanning: false, snapshot: null }),
    getMatchedTitles: () => ({}),
    onSettingsChanged: async () => {},
  }

  const app = createAppServer({ runner, settingsHome, token, localLogs: noopLocalLogs, ...options })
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

test('HTTP server enforces Bearer auth on /api/bootstrap and Origin on mutating routes', async (t) => {
  const { port, token, origin } = await startTestServer(t)

  const noAuth = await fetch(`${origin}/api/bootstrap`)
  assert.equal(noAuth.status, 401)

  const wrongAuth = await fetch(`${origin}/api/bootstrap`, {
    headers: { Authorization: 'Bearer wrong-token' },
  })
  assert.equal(wrongAuth.status, 401)

  const validAuth = await fetch(`${origin}/api/bootstrap`, {
    headers: { Authorization: `Bearer ${token}` },
  })
  assert.equal(validAuth.status, 200)

  const mutatingRoutes = [
    { method: 'POST', path: '/api/doctor', body: '{}' },
    { method: 'POST', path: '/api/sessions/codex-1/stop', body: JSON.stringify({ confirm: true }) },
    { method: 'POST', path: '/api/clean', body: JSON.stringify({ days: 30, dryRun: true }) },
    { method: 'PUT', path: '/api/settings', body: '{}' },
    { method: 'PUT', path: '/api/core-config', body: JSON.stringify({ raw: '{}', expectedHash: 'abc123' }) },
  ]

  for (const route of mutatingRoutes) {
    const missingOrigin = await rawRequest({
      port,
      method: route.method,
      path: route.path,
      headers: {
        Host: `127.0.0.1:${port}`,
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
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

  const unconfirmedStop = await rawRequest({
    port,
    method: 'POST',
    path: '/api/sessions/codex-1/stop',
    headers: authHeaders,
    body: JSON.stringify({}),
  })
  assert.equal(unconfirmedStop.status, 400)

  const badIdStop = await rawRequest({
    port,
    method: 'POST',
    path: '/api/sessions/..%2Fbad/stop',
    headers: authHeaders,
    body: JSON.stringify({ confirm: true }),
  })
  assert.equal(badIdStop.status, 400)

  const malformedId = await rawRequest({ port, path: '/api/sessions/%E0%A4%A', headers: authHeaders })
  assert.equal(malformedId.status, 400)

  const confirmedStop = await rawRequest({
    port,
    method: 'POST',
    path: '/api/sessions/codex-1/stop',
    headers: authHeaders,
    body: JSON.stringify({ confirm: true }),
  })
  assert.equal(confirmedStop.status, 200)

  const unconfirmedClean = await rawRequest({
    port,
    method: 'POST',
    path: '/api/clean',
    headers: authHeaders,
    body: JSON.stringify({ dryRun: false }),
  })
  assert.equal(unconfirmedClean.status, 400)

  const dryRunClean = await rawRequest({
    port,
    method: 'POST',
    path: '/api/clean',
    headers: authHeaders,
    body: JSON.stringify({ days: 30, dryRun: true }),
  })
  assert.equal(dryRunClean.status, 200)

  const confirmedClean = await rawRequest({
    port,
    method: 'POST',
    path: '/api/clean',
    headers: authHeaders,
    body: JSON.stringify({ days: 30, dryRun: false, confirm: true }),
  })
  assert.equal(confirmedClean.status, 200)
  assert.deepEqual(runner.cleans, [
    { days: 30, dryRun: true },
    { days: 30, dryRun: false },
  ])

  const forbiddenWslQuota = await fetch(`${origin}/api/quota?agent=codex&env=wsl:NotEnabled`, {
    headers: { Authorization: `Bearer ${token}` },
  })
  assert.equal(forbiddenWslQuota.status, 403)

  const invalidAgentQuota = await fetch(`${origin}/api/quota?agent=unknown-agent`, {
    headers: { Authorization: `Bearer ${token}` },
  })
  assert.equal(invalidAgentQuota.status, 400)
})

test('GET /api/sessions lists every session with its turns', async (t) => {
  const { token, origin } = await startTestServer(t)
  const response = await fetch(`${origin}/api/sessions`, { headers: { Authorization: `Bearer ${token}` } })
  assert.equal(response.status, 200)
  const { result } = (await response.json()) as { result: Session[] }
  assert.deepEqual(
    result.map((s) => [s.id, s.turns.map((turn) => turn.brief)]),
    [
      ['codex-1', ['Review auth boundary']],
      ['claude-1', ['Review auth boundary']],
    ],
  )
})

test('PUT /api/settings checks the exact discovered path before saving or rediscovering, and refreshes capabilities', async (t) => {
  const install = { path: '/trusted/sidelit.mjs', ok: true, version: '0.5.0' }
  const broken = { path: '/broken/sidelit.mjs', ok: false }
  const discovery = { selected: null, candidates: [broken, install], versionMismatch: false }
  const calls: Array<string | null> = []
  const { settingsHome, origin, token } = await startTestServer(t, {
    discovery,
    rediscover: async (path) => {
      calls.push(path)
      return { ...discovery, selected: path ? install : null }
    },
  })
  const headers = { Origin: origin, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
  const save = (sidelitPath: string | null) =>
    fetch(`${origin}/api/settings`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ sidelitPath }),
    })
  const bootstrap = async () => {
    const response = await fetch(`${origin}/api/bootstrap`, { headers })
    return ((await response.json()) as { result: Bootstrap }).result
  }
  const disabled = {
    sessions: false,
    stop: false,
    environments: false,
    coreSettings: false,
    localLogsUsage: true,
    localLogsTitles: true,
  }
  const enabled = {
    sessions: true,
    stop: true,
    environments: true,
    coreSettings: true,
    localLogsUsage: true,
    localLogsTitles: true,
  }
  assert.deepEqual((await bootstrap()).capabilities, disabled)
  for (const value of ['/other/script.mjs', broken.path, ` ${install.path}`, '']) {
    assert.equal((await save(value)).status, 403)
  }
  assert.deepEqual(await fs.readdir(settingsHome), [])
  assert.deepEqual(calls, [])
  const response = await save(install.path)
  assert.equal(response.status, 200)
  assert.deepEqual(((await response.json()) as { result: SavedSettings }).result.capabilities, enabled)
  assert.deepEqual((await bootstrap()).capabilities, enabled)
  assert.equal(loadSettings(settingsHome).settings.sidelitPath, install.path)
  assert.equal((await save(null)).status, 200)
  assert.equal(loadSettings(settingsHome).settings.sidelitPath, null)
  assert.deepEqual((await bootstrap()).capabilities, disabled)
  assert.deepEqual(calls, [install.path, null])
})

test('PUT /api/settings can preserve a hand-edited custom path but cannot change it to another custom path', async (t) => {
  const { settingsHome, origin, token } = await startTestServer(t)
  const custom = '/custom/sidelit.mjs'
  saveSettings({ sidelitPath: custom }, settingsHome)
  const update = (sidelitPath: string) =>
    fetch(`${origin}/api/settings`, {
      method: 'PUT',
      headers: { Origin: origin, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sidelitPath, theme: 'dark' }),
    })
  assert.equal((await update(custom)).status, 200)
  assert.equal((await update('/other/sidelit.mjs')).status, 403)
  const { settings } = loadSettings(settingsHome)
  assert.equal(settings.theme, 'dark')
  assert.equal(settings.sidelitPath, custom)
})

test('GET /api/sessions projects sessions, lastTurn and usage and owns the environment tag', async (t) => {
  const { origin, token, runner } = await startTestServer(t)
  const usage = { inputTokens: 100, outputTokens: 42, costUsd: 0, nativeId: 'private' }
  const lastTurn = {
    n: 1,
    startedAt: 'start',
    outcome: 'done',
    tools: 2,
    usage,
    nativeId: 'private',
    brief: 'untrusted',
  }
  const listed = {
    id: 'a',
    agent: 'agy',
    status: 'idle' as const,
    cwd: '/repo',
    createdAt: 'start',
    updatedAt: 'end',
    lastTurn,
    nativeId: 'private',
    env: 'wsl:Other',
    secret: 'private',
  }
  runner.list = async () => ({ sessions: [listed] })
  runner.readEvents = async () => ({ events: [], nextSeq: 0 })
  const response = await fetch(`${origin}/api/sessions`, { headers: { Authorization: `Bearer ${token}` } })
  assert.deepEqual(await response.json(), {
    ok: true,
    result: [
      {
        id: 'a',
        agent: 'agy',
        status: 'idle',
        cwd: '/repo',
        createdAt: 'start',
        updatedAt: 'end',
        canStop: true,
        turns: [
          {
            n: 1,
            startedAt: 'start',
            tools: 2,
            outcome: 'done',
            usage: { inputTokens: 100, outputTokens: 42, costUsd: 0 },
          },
        ],
      },
    ],
  })
})

test('session detail, event pages and stop acknowledgements exclude undeclared CLI fields', async (t) => {
  const { origin, token, runner } = await startTestServer(t)
  const nativeId = 'private'
  const reply = { turn: 1, text: 'done' }
  const usage = { inputTokens: 10, outputTokens: 1, costUsd: 0 }
  const end = { type: 'turn_end' as const, ts: 'end', outcome: 'done', model: 'gemini-4-carbon', usage }
  runner.read = async () => ({ nativeId, reply: { ...reply, nativeId } })
  runner.readEvents = async () => ({
    nativeId,
    nextSeq: 3,
    more: true,
    events: [{ ...end, nativeId, usage: { ...usage, nativeId } }],
  })
  runner.stop = async () => ({ nativeId })
  const url = `${origin}/api/sessions/x`
  const headers = { Origin: origin, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
  assert.deepEqual(await (await fetch(url, { headers })).json(), { ok: true, result: { reply } })
  assert.deepEqual(await (await fetch(`${url}/events`, { headers })).json(), {
    ok: true,
    result: { events: [end], nextSeq: 3, more: true },
  })
  const stopped = await fetch(`${url}/stop`, { method: 'POST', headers, body: JSON.stringify({ confirm: true }) })
  assert.deepEqual(await stopped.json(), { ok: true, result: {} })
  for (const suffix of ['', '/events']) {
    assert.equal((await fetch(`${url}${suffix}?env=wsl:Disabled`, { headers })).status, 403)
  }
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

test('GET /api/usage stays dormant when disabled, returns non-blocking payload when enabled, and clears cache on full opt-out', async (t) => {
  let scanCalls = 0
  let clearCalls = 0
  const fakeClient: LocalLogsClient = {
    request: async () => {
      throw new Error('unexpected direct request')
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
        titles: {},
        coverage: { claude: { filesSeen: 1, filesRead: 1, filesSkipped: 0 } },
      }
    },
    abortAll: async () => {},
    clearCache: () => {
      clearCalls += 1
    },
  }
  const localLogs: LocalLogsService = createLocalLogsService(fakeClient, { refreshWaitMs: 200 })
  const { origin, token } = await startTestServer(t, { localLogs })
  const auth = { Authorization: `Bearer ${token}` }
  const writeHeaders = { Origin: origin, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }

  // Explicitly disable localLogsUsage -> must stay dormant and never invoke scanner.
  const disableUsageRes = await fetch(`${origin}/api/settings`, {
    method: 'PUT',
    headers: writeHeaders,
    body: JSON.stringify({ localLogsUsage: false }),
  })
  assert.equal(disableUsageRes.status, 200)

  const disabledRes = await fetch(`${origin}/api/usage`, { headers: auth })
  assert.equal(disabledRes.status, 200)
  const disabledBody = (await disabledRes.json()) as { ok: true; result: UsageApiPayload }
  assert.deepEqual(disabledBody.result, { enabled: false, scanning: false, snapshot: null })
  assert.equal(scanCalls, 0)

  // Re-enable localLogsUsage and query /api/usage?refresh=1 -> returns snapshot cleanly.
  const enableRes = await fetch(`${origin}/api/settings`, {
    method: 'PUT',
    headers: writeHeaders,
    body: JSON.stringify({ localLogsUsage: true }),
  })
  assert.equal(enableRes.status, 200)

  const enabledRes = await fetch(`${origin}/api/usage?refresh=1`, { headers: auth })
  assert.equal(enabledRes.status, 200)
  const enabledBody = (await enabledRes.json()) as { ok: true; result: UsageApiPayload }
  assert.equal(enabledBody.result.enabled, true)
  assert.equal(enabledBody.result.snapshot?.buckets.length, 1)
  assert.equal(scanCalls, 1)

  // Disabling BOTH localLogsUsage and localLogsTitles wipes disk cache via client.clearCache().
  const disableRes = await fetch(`${origin}/api/settings`, {
    method: 'PUT',
    headers: writeHeaders,
    body: JSON.stringify({ localLogsUsage: false, localLogsTitles: false }),
  })
  assert.equal(disableRes.status, 200)
  assert.equal(clearCalls, 1)
})

test('disableLocalLogs (--no-local-logs) hard-locks capabilities and blocks all usage and title scans even when settings are true', async (t) => {
  let usageCalls = 0
  let titleCalls = 0
  const spyLocalLogs: LocalLogsService = {
    getUsage: async () => {
      usageCalls += 1
      return { enabled: true, scanning: false, snapshot: null }
    },
    getMatchedTitles: () => {
      titleCalls += 1
      return { '0123456789abcdef': 'Should Never Appear' }
    },
    onSettingsChanged: async () => {},
  }

  const { origin, token, runner, settingsHome } = await startTestServer(t, {
    localLogs: spyLocalLogs,
    disableLocalLogs: true,
  })
  saveSettings({ localLogsUsage: true, localLogsTitles: true }, settingsHome)
  const ts = '2026-10-10T10:00:00.000Z'
  runner.list = async () => ({
    sessions: [
      {
        id: 'owned-locked',
        agent: 'codex',
        cwd: '/repo',
        status: 'idle',
        createdAt: ts,
        updatedAt: ts,
        ownerKey: '0123456789abcdef',
        lastTurn: { n: 1, startedAt: ts, outcome: 'done', tools: 0 },
      },
    ],
  })

  const auth = { Authorization: `Bearer ${token}` }
  const boot = ((await (await fetch(`${origin}/api/bootstrap`, { headers: auth })).json()) as { result: Bootstrap })
    .result
  assert.equal(boot.capabilities.localLogsUsage, false)
  assert.equal(boot.capabilities.localLogsTitles, false)
  assert.equal(boot.capabilities.localLogsLocked, true)

  const usageRes = await fetch(`${origin}/api/usage?refresh=1`, { headers: auth })
  assert.equal(usageRes.status, 200)
  const usageBody = (await usageRes.json()) as { ok: true; result: UsageApiPayload }
  assert.deepEqual(usageBody.result, { enabled: false, scanning: false, snapshot: null })
  assert.equal(usageCalls, 0)

  const sessionsRes = await fetch(`${origin}/api/sessions`, { headers: auth })
  assert.equal(sessionsRes.status, 200)
  const sessionsBody = (await sessionsRes.json()) as { ok: true; result: Session[] }
  assert.equal(sessionsBody.result[0]?.hostTitle, undefined)
  assert.equal(titleCalls, 0)
})

test('external read-only --source works without sidelit, sets canStop false, blocks stop with 403, and resists settings injection', async (t) => {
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
    readEvents: async () => ({
      events: [{ type: 'input', ts, turn: 1, text: 'External prompt' }],
      nextSeq: 1,
    }),
  }

  // No sidelit installed (selected: null), only external read-only source present.
  const { origin, token } = await startTestServer(t, {
    discovery: { selected: null, candidates: [], versionMismatch: false },
    externalSources: [extSource],
  })
  const auth = { Authorization: `Bearer ${token}` }
  const writeHeaders = { Origin: origin, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }

  const boot = ((await (await fetch(`${origin}/api/bootstrap`, { headers: auth })).json()) as { result: Bootstrap })
    .result
  assert.equal(boot.capabilities.sessions, true)
  assert.equal(boot.capabilities.stop, false)
  assert.deepEqual(boot.capabilities.externalSources, ['ext:partner'])

  const listed = ((await (await fetch(`${origin}/api/sessions`, { headers: auth })).json()) as { result: Session[] })
    .result
  assert.equal(listed.length, 1)
  assert.equal(listed[0].id, 'ext-1')
  assert.equal(listed[0].env, 'ext:partner')
  assert.equal(listed[0].canStop, false)

  // Stopping a read-only external session MUST be rejected with 403.
  const stopRes = await fetch(`${origin}/api/sessions/ext-1/stop`, {
    method: 'POST',
    headers: writeHeaders,
    body: JSON.stringify({ confirm: true, env: 'ext:partner' }),
  })
  assert.equal(stopRes.status, 403)

  // Browser PUT /api/settings MUST NOT be able to inject or modify externalSources.
  const injectRes = await fetch(`${origin}/api/settings`, {
    method: 'PUT',
    headers: writeHeaders,
    body: JSON.stringify({ externalSources: ['ext:evil'], theme: 'light' }),
  })
  assert.equal(injectRes.status, 200)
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
        {
          label: 'count-bucket',
          remaining: 7,
          severity: 'warning',
          rawPayload: 'drop-me',
        },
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

  const quotaRes = await fetch(`${origin}/api/quota?agent=codex`, { headers: auth })
  assert.equal(quotaRes.status, 200)
  const quotaJson = (await quotaRes.json()) as { ok: true; result: QuotaReport }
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
  assert.deepEqual(quotaJson.result.windows, [
    { label: '5h', leftPercent: 75, usedPercent: 25, scope: 'session', severity: 'ok', active: true },
    { label: 'count-bucket', remaining: 7, severity: 'warning' },
  ])
  assert.equal(JSON.stringify(quotaJson).includes('drop-me'), false)

  const doctorRes = await fetch(`${origin}/api/doctor`, {
    method: 'POST',
    headers: writeHeaders,
    body: JSON.stringify({}),
  })
  assert.equal(doctorRes.status, 200)
  const doctorJson = (await doctorRes.json()) as { ok: true; result: { checks: DoctorCheck[] } }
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

test('standalone mode returns 200 [] on /api/sessions, avoids rediscover on theme/lang edits, and deletes cache when usage is disabled', async (t) => {
  const rediscoverCalls: Array<string | null> = []
  let clearCalls = 0
  const fakeClient: LocalLogsClient = {
    request: async () => {
      throw new Error('unused')
    },
    scan: async () => ({
      version: LOCAL_LOGS_PROTOCOL_VERSION,
      scannedAt: '2026-10-12T00:00:00.000Z',
      partial: false,
      buckets: [],
      titles: {},
      coverage: {},
    }),
    abortAll: async () => {},
    clearCache: () => {
      clearCalls += 1
    },
  }
  const localLogs = createLocalLogsService(fakeClient, { refreshWaitMs: 100 })
  const { origin, token } = await startTestServer(t, {
    discovery: { selected: null, candidates: [], versionMismatch: false },
    rediscover: async (savedPath) => {
      rediscoverCalls.push(savedPath)
      return { selected: null, candidates: [], versionMismatch: false }
    },
    localLogs,
  })
  const auth = { Authorization: `Bearer ${token}` }
  const writeHeaders = { Origin: origin, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }

  // Standalone GET /api/sessions cleanly returns 200 [] (never 503).
  const sessionsRes = await fetch(`${origin}/api/sessions`, { headers: auth })
  assert.equal(sessionsRes.status, 200)
  assert.deepEqual(await sessionsRes.json(), { ok: true, result: [] })

  // Direct calls to /api/quota and /api/doctor in standalone mode return clean 403 capability denial.
  const quotaRes = await fetch(`${origin}/api/quota?agent=codex`, { headers: auth })
  assert.equal(quotaRes.status, 403)
  const doctorRes = await fetch(`${origin}/api/doctor`, {
    method: 'POST',
    headers: writeHeaders,
    body: JSON.stringify({}),
  })
  assert.equal(doctorRes.status, 403)

  // Editing theme or lang MUST NOT trigger rediscover.
  const themeRes = await fetch(`${origin}/api/settings`, {
    method: 'PUT',
    headers: writeHeaders,
    body: JSON.stringify({ theme: 'dark', lang: 'en' }),
  })
  assert.equal(themeRes.status, 200)
  assert.deepEqual(rediscoverCalls, [])

  // In standalone mode (no sessions), disabling localLogsUsage deletes cache even while localLogsTitles stays true.
  const optOutUsage = await fetch(`${origin}/api/settings`, {
    method: 'PUT',
    headers: writeHeaders,
    body: JSON.stringify({ localLogsUsage: false, localLogsTitles: true }),
  })
  assert.equal(optOutUsage.status, 200)
  assert.equal(clearCalls, 1)
})
