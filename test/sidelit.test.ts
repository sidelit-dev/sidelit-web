// Contract tests for core config writes, sidelit discovery, and the nested-session CLI guard.

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { readCoreConfig, writeCoreConfig } from '../server/core-config.ts'
import { resolveEngine } from '../server/discovery.ts'
import { HttpError } from '../server/errors.ts'
import { createSidelitRunner } from '../server/sidelit.ts'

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
