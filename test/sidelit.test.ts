// Contract tests for core config writes, sidelit discovery, and the nested-session CLI guard.

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { readCoreConfig, writeCoreConfig } from '../server/core-config.ts'
import { resolveEngine } from '../server/discovery.ts'
import { HttpError } from '../server/errors.ts'
import { createSessionService } from '../server/sessions.ts'
import { createSidelitRunner, sidelitEnvironment } from '../server/sidelit.ts'

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BIN_PATH = path.join(ROOT_DIR, 'bin', 'sidelit-web.ts')

const FAKE_SIDELIT_SOURCE = `
import fs from 'node:fs'
import path from 'node:path'

const args = process.argv.slice(2)
if (args[0] === 'help' && args.includes('--json')) {
  const home = process.env.SIDELIT_HOME || process.cwd()
  const configPath = path.join(home, 'config.json')
  try {
    const raw = fs.readFileSync(configPath, 'utf8')
    const parsed = JSON.parse(raw)
    if (parsed && parsed.invalid === true) {
      process.stdout.write(JSON.stringify({
        ok: true,
        result: { configPath, configError: 'invalid field: invalid=true' },
      }))
    } else {
      process.stdout.write(JSON.stringify({ ok: true, result: { configPath } }))
    }
  } catch (err) {
    process.stdout.write(JSON.stringify({
      ok: true,
      result: { configPath, configError: String(err.message || err) },
    }))
  }
  process.exit(0)
}

if (args[0] === 'quota' && args.includes('--json')) {
  process.stdout.write(
    JSON.stringify({
      ok: true,
      result: {
        quotas: [{ agent: args[1] || 'codex', ok: false, errorCode: 'not_installed', error: 'binary absent' }],
      },
    }),
  )
  process.exit(0)
}

process.stdout.write(JSON.stringify({ ok: true, result: {} }))
`

test('writeCoreConfig validates via sidelit help --json, enforces expectedHash, and writes atomically', async (t) => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'sidelit-web-runner-'))
  const prevHome = process.env.SIDELIT_HOME
  t.after(async () => {
    if (prevHome === undefined) delete process.env.SIDELIT_HOME
    else process.env.SIDELIT_HOME = prevHome
    await fs.rm(tempRoot, { recursive: true, force: true })
  })

  const fakeBin = path.join(tempRoot, 'fake-sidelit.mjs')
  const sidelitHome = path.join(tempRoot, 'home')
  await fs.mkdir(sidelitHome, { recursive: true })
  await fs.writeFile(fakeBin, FAKE_SIDELIT_SOURCE, 'utf8')

  const configPath = path.join(sidelitHome, 'config.json')
  const initialRaw = `${JSON.stringify({ defaultAgent: 'codex' }, null, 2)}\n`
  await fs.writeFile(configPath, initialRaw, 'utf8')
  process.env.SIDELIT_HOME = sidelitHome

  const runner = createSidelitRunner({ sidelitPath: fakeBin })
  assert.equal('stop' in runner, false, 'pure read-only SidelitRunner must not expose stop')
  const current = await readCoreConfig(runner)
  assert.ok(current.hash, 'expected readCoreConfig to return an initial content hash')

  // Invalid config reported inside ok:true + result.configError must fail with status 400 and keep real file intact.
  await assert.rejects(
    () =>
      writeCoreConfig(runner, {
        raw: JSON.stringify({ invalid: true }),
        expectedHash: current.hash,
      }),
    (err: unknown) => {
      assert.ok(err instanceof HttpError)
      assert.equal(err.status, 400)
      return true
    },
  )
  assert.equal(await fs.readFile(configPath, 'utf8'), initialRaw)

  // Without the hash of what was loaded, a write would be blind.
  await assert.rejects(() => writeCoreConfig(runner, { raw: '{}' }), { status: 400, message: /expectedHash/ })

  // Stale expectedHash must fail with status 409.
  await assert.rejects(
    () =>
      writeCoreConfig(runner, {
        raw: JSON.stringify({ defaultAgent: 'claude' }),
        expectedHash: 'stale-hash-value',
      }),
    (err: unknown) => {
      assert.ok(err instanceof HttpError)
      assert.equal(err.status, 409)
      return true
    },
  )
  assert.equal(await fs.readFile(configPath, 'utf8'), initialRaw)

  // Valid config with matching expectedHash writes atomically and returns an updated hash.
  const updatedRaw = `${JSON.stringify({ defaultAgent: 'claude' }, null, 2)}\n`
  const written = await writeCoreConfig(runner, {
    raw: updatedRaw,
    expectedHash: current.hash,
  })
  assert.ok(written.hash && written.hash !== current.hash)
  assert.equal(await fs.readFile(configPath, 'utf8'), updatedRaw)
})

test('resolveEngine uses the bundled sidelit engine by default and fails fast on a missing explicit override', async (t) => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sidelit-web-engine-'))
  t.after(() => fs.rm(tempDir, { recursive: true, force: true }))

  const bundled = await resolveEngine()
  assert.ok(bundled.scriptPath.endsWith('sidelit.mjs'))
  assert.match(bundled.version, /^\d+\.\d+\.\d+/)

  const missing = path.join(tempDir, 'does-not-exist.mjs')
  await assert.rejects(() => resolveEngine(missing), /does not exist|not found/i)
})

test('spawning bin/sidelit-web.ts inside a nested SIDELIT_SESSION exits non-zero immediately', async () => {
  const { code, stdout, stderr } = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
    (resolve, reject) => {
      const child = spawn(process.execPath, [BIN_PATH], {
        env: { ...process.env, SIDELIT_SESSION: 'claude-abc123' },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let stdout = ''
      let stderr = ''
      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      child.stdout.on('data', (chunk: string) => {
        stdout += chunk
      })
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk
      })
      child.on('error', reject)
      child.on('close', (code) => {
        resolve({ code, stdout, stderr })
      })
    },
  )

  assert.notEqual(code, 0, 'nested SIDELIT_SESSION must exit non-zero')
  assert.match(`${stdout}\n${stderr}`, /SIDELIT_SESSION|nested|session/i)
})

test('quota recognizes structured errorCode "not_installed" without matching English error text', async (t) => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'sidelit-web-quota-'))
  t.after(() => fs.rm(tempRoot, { recursive: true, force: true }))

  const fakeBin = path.join(tempRoot, 'fake-sidelit.mjs')
  await fs.writeFile(fakeBin, FAKE_SIDELIT_SOURCE, 'utf8')

  const runner = createSidelitRunner({ sidelitPath: fakeBin })
  const report = await runner.quota('codex')
  assert.equal(report.ok, false)
  assert.equal(report.missing, true)
})

const BATCH_TURNS_FAKE_SIDELIT = `
import fs from 'node:fs'

const args = process.argv.slice(2)
const logFile = process.env.FAKE_SIDELIT_LOG
if (logFile) fs.appendFileSync(logFile, JSON.stringify(args) + '\\n', 'utf8')

const ts = '2026-10-10T10:00:00.000Z'
if (args[0] === 'list') {
  process.stdout.write(JSON.stringify({
    ok: true,
    result: {
      sessions: [
        { id: 'codex-11111111', agent: 'codex', cwd: '/repo', status: 'idle', createdAt: ts, updatedAt: ts, lastTurn: { n: 1, startedAt: ts, outcome: 'done', tools: 0 } },
        { id: 'claude-22222222', agent: 'claude', cwd: '/repo', status: 'idle', createdAt: ts, updatedAt: ts, lastTurn: { n: 1, startedAt: ts, outcome: 'done', tools: 1 } },
      ],
    },
  }))
  process.exit(0)
}

if (args[0] === 'read' && args.includes('--turns')) {
  if (process.env.FAKE_LEGACY_CLI === '1') {
    process.stdout.write(JSON.stringify({
      ok: false,
      error: { code: 'usage', message: 'unknown option: --turns' },
    }))
    process.exit(2)
  }
  const ids = args.slice(1).filter((a) => !a.startsWith('--'))
  const rawUuid = '77777777-aaaa-4000-8000-111111111111'
  process.stdout.write(JSON.stringify({
    ok: true,
    result: {
      sessions: ids.map((id) => ({
        id,
        turns: [
          {
            n: 1,
            startedAt: ts,
            endedAt: ts,
            outcome: 'done',
            tools: id.startsWith('claude') ? 1 : 0,
            usage: { inputTokens: 200, outputTokens: 20 },
            context: { used: 1000, size: 100000 },
            brief: 'Batch brief for ' + id + ' conversation://' + rawUuid,
            briefId: '0123456789abcdef',
            undeclaredSecret: 'must-strip',
          },
        ],
      })),
    },
  }))
  process.exit(0)
}

if (args[0] === 'read' && args.includes('--events')) {
  const id = args[1]
  process.stdout.write(JSON.stringify({
    ok: true,
    result: {
      events: [
        { type: 'input', ts, turn: 1, text: 'Legacy events prompt ' + id },
        { type: 'turn_end', ts, outcome: 'done' },
      ],
      nextSeq: 2,
    },
  }))
  process.exit(0)
}

process.stdout.write(JSON.stringify({ ok: true, result: {} }))
`

test('sidelitEnvironment uses single-spawn batch read --turns and falls back gracefully on < 0.6.5 usage errors', async (t) => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'sidelit-web-turns-'))
  const prevLog = process.env.FAKE_SIDELIT_LOG
  const prevLegacy = process.env.FAKE_LEGACY_CLI
  t.after(async () => {
    if (prevLog === undefined) delete process.env.FAKE_SIDELIT_LOG
    else process.env.FAKE_SIDELIT_LOG = prevLog
    if (prevLegacy === undefined) delete process.env.FAKE_LEGACY_CLI
    else process.env.FAKE_LEGACY_CLI = prevLegacy
    await fs.rm(tempRoot, { recursive: true, force: true })
  })

  const fakeBin = path.join(tempRoot, 'fake-sidelit-turns.mjs')
  await fs.writeFile(fakeBin, BATCH_TURNS_FAKE_SIDELIT, 'utf8')

  const rawUuid = '77777777-aaaa-4000-8000-111111111111'
  const hashedKey = crypto.createHash('sha256').update(`sidelit-owner-v1:${rawUuid}`).digest('hex').slice(0, 16)

  // Modern >= 0.6.5 CLI: 1 list spawn + 1 batch `read <id1> <id2> --turns --json` spawn (0 --events spawns).
  const modernLog = path.join(tempRoot, 'modern.log')
  process.env.FAKE_SIDELIT_LOG = modernLog
  delete process.env.FAKE_LEGACY_CLI

  const modernRunner = createSidelitRunner({ sidelitPath: fakeBin })
  const modernService = createSessionService(() => [sidelitEnvironment(modernRunner)], { sourceWaitMs: 5_000 })
  const modernResult = await modernService.list()
  assert.equal(modernResult.pending, null)
  assert.equal(modernResult.sessions.length, 2)
  assert.equal(JSON.stringify(modernResult).includes(rawUuid), false, 'raw UUID must be redacted from batch turns')
  assert.equal(JSON.stringify(modernResult).includes('must-strip'), false, 'undeclared fields must be stripped')
  assert.equal(
    modernResult.sessions.find((s) => s.id === 'codex-11111111')?.turns[0]?.brief,
    `Batch brief for codex-11111111 conversation://${hashedKey}`,
  )

  const modernCalls = (await fs.readFile(modernLog, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as string[])
  const turnsSpawns = modernCalls.filter((args) => args[0] === 'read' && args.includes('--turns'))
  const eventsSpawns = modernCalls.filter((args) => args[0] === 'read' && args.includes('--events'))
  assert.equal(turnsSpawns.length, 1, 'expected a single batch read --turns spawn')
  assert.equal(eventsSpawns.length, 0, 'expected zero read --events spawns when --turns succeeds')
  assert.equal(turnsSpawns[0].includes('codex-11111111'), true)
  assert.equal(turnsSpawns[0].includes('claude-22222222'), true)

  // Legacy < 0.6.5 CLI: rejects --turns with code: 'usage' -> runner.readTurns returns null and remembers it,
  // while sessions.ts falls back seamlessly to read --events.
  const legacyLog = path.join(tempRoot, 'legacy.log')
  process.env.FAKE_SIDELIT_LOG = legacyLog
  process.env.FAKE_LEGACY_CLI = '1'

  const legacyRunner = createSidelitRunner({ sidelitPath: fakeBin })
  const direct = await legacyRunner.readTurns(['codex-11111111'])
  assert.equal(direct, null)
  // Second direct call must be memoized as unsupported without another spawn.
  assert.equal(await legacyRunner.readTurns(['codex-11111111']), null)

  const legacyService = createSessionService(() => [sidelitEnvironment(legacyRunner)], { sourceWaitMs: 5_000 })
  const legacyResult = await legacyService.list()
  assert.equal(legacyResult.pending, null)
  assert.deepEqual(
    legacyResult.sessions.map((s) => [s.id, s.turns[0]?.brief]),
    [
      ['codex-11111111', 'Legacy events prompt codex-11111111'],
      ['claude-22222222', 'Legacy events prompt claude-22222222'],
    ],
  )

  const legacyCalls = (await fs.readFile(legacyLog, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as string[])
  const legacyTurnsSpawns = legacyCalls.filter((args) => args[0] === 'read' && args.includes('--turns'))
  const legacyEventsSpawns = legacyCalls.filter((args) => args[0] === 'read' && args.includes('--events'))
  assert.equal(legacyTurnsSpawns.length, 1, 'unsupported --turns should only be probed once per target')
  assert.equal(legacyEventsSpawns.length, 2, 'fallback should read events for both sessions')
})
