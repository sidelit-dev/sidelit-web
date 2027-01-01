// Contract tests for sidelit-web settings loading, legacy migration, validation, and atomic persistence.
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { loadSettings, saveSettings } from '../server/settings.ts'

test('loadSettings returns default settings (theme: dark, localLogs: true) when config.json does not exist', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sidelit-web-settings-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))

  const loaded = loadSettings(dir)
  assert.equal(loaded.loadError, null)
  assert.equal(loaded.settings.theme, 'dark')
  assert.equal(loaded.settings.lang, 'auto')
  assert.deepEqual(loaded.settings.wslDistros, [])
  assert.equal(loaded.settings.localLogs, true)
})

test('saveSettings atomically writes valid config.json and round-trips through loadSettings', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sidelit-web-settings-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))

  const defaults = loadSettings(dir).settings
  for (const theme of ['light', 'system', 'dark'] as const) {
    const next = {
      ...defaults,
      theme,
      localLogs: false,
      wslDistros: [{ distro: 'Ubuntu-24.04', agents: ['codex', 'agy'] }],
    }

    const saved = saveSettings(next, dir)
    assert.equal(saved.settings.theme, theme)
    assert.equal(saved.settings.localLogs, false)
    assert.deepEqual(saved.settings.wslDistros, [{ distro: 'Ubuntu-24.04', agents: ['codex', 'agy'] }])

    const reloaded = loadSettings(dir)
    assert.equal(reloaded.loadError, null)
    assert.equal(reloaded.settings.theme, theme)
    assert.equal(reloaded.settings.localLogs, false)
    assert.deepEqual(reloaded.settings.wslDistros, [{ distro: 'Ubuntu-24.04', agents: ['codex', 'agy'] }])
  }
})

test('loadSettings conservatively migrates legacy localLogsUsage / localLogsTitles booleans', async (t) => {
  const cases: Array<[Record<string, unknown>, boolean]> = [
    [{ localLogsUsage: false, localLogsTitles: true }, false],
    [{ localLogsUsage: true, localLogsTitles: false }, false],
    [{ localLogsUsage: false, localLogsTitles: false }, false],
    [{ localLogsUsage: true, localLogsTitles: true }, true],
    [{ localLogs: false, localLogsUsage: true, localLogsTitles: true }, false],
    [{ localLogs: true, localLogsUsage: false, localLogsTitles: false }, true],
  ]

  for (const [raw, expected] of cases) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sidelit-web-migrate-'))
    t.after(() => fs.rm(dir, { recursive: true, force: true }))
    await fs.writeFile(path.join(dir, 'config.json'), JSON.stringify(raw), 'utf8')
    const loaded = loadSettings(dir)
    assert.equal(loaded.loadError, null)
    assert.equal(loaded.settings.localLogs, expected, JSON.stringify(raw))
  }
})

test('saveSettings refuses to overwrite a corrupted config.json and loadSettings fails closed', async (t) => {
  const dirBroken = await fs.mkdtemp(path.join(os.tmpdir(), 'sidelit-web-settings-broken-'))
  const dirInvalid = await fs.mkdtemp(path.join(os.tmpdir(), 'sidelit-web-settings-invalid-'))
  t.after(async () => {
    await fs.rm(dirBroken, { recursive: true, force: true })
    await fs.rm(dirInvalid, { recursive: true, force: true })
  })

  const file = path.join(dirBroken, 'config.json')
  await fs.writeFile(file, '{ broken json', 'utf8')
  assert.throws(() => saveSettings({ theme: 'dark' }, dirBroken), { status: 409 })
  assert.equal(await fs.readFile(file, 'utf8'), '{ broken json')
  const brokenLoaded = loadSettings(dirBroken)
  assert.notEqual(brokenLoaded.loadError, null)
  assert.equal(brokenLoaded.settings.theme, 'dark')
  assert.equal(brokenLoaded.settings.localLogs, false)

  await fs.writeFile(
    path.join(dirInvalid, 'config.json'),
    JSON.stringify({ theme: 'invalid', localLogs: true }),
    'utf8',
  )
  const invalidLoaded = loadSettings(dirInvalid)
  assert.notEqual(invalidLoaded.loadError, null)
  assert.equal(invalidLoaded.settings.theme, 'dark')
  assert.equal(invalidLoaded.settings.localLogs, false)
})

test('the UI language follows the browser by default and accepts any well-formed language tag', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sidelit-web-settings-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))

  await fs.writeFile(path.join(dir, 'config.json'), '{"theme":"dark"}', 'utf8')
  const loaded = loadSettings(dir)
  assert.equal(loaded.loadError, null)
  assert.equal(loaded.settings.lang, 'auto')

  for (const [lang, stored] of [
    ['auto', 'auto'],
    ['zh-cn', 'zh-CN'],
    ['pt-BR', 'pt-BR'],
    ['sr-latn-rs', 'sr-Latn-RS'],
  ]) {
    saveSettings({ ...loaded.settings, lang }, dir)
    assert.equal(loadSettings(dir).settings.lang, stored)
  }
  const invalidLangs: unknown[] = ['', 'not a tag', '../en', 'zh_CN', 7, null, ['en'], `en-${'a'.repeat(200)}`]
  for (const lang of invalidLangs) {
    assert.throws(() => saveSettings({ ...loaded.settings, lang }, dir), { status: 400 }, String(lang))
  }
})

test('saveSettings rejects invalid theme, shell-injection WSL distro names, unknown agents, and non-boolean localLogs', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sidelit-web-settings-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))

  const defaults = loadSettings(dir).settings

  assert.throws(() => saveSettings({ ...defaults, theme: 'neon-invalid' }, dir), { status: 400 })
  assert.throws(() => saveSettings({ ...defaults, wslDistros: [{ distro: 'Ubuntu;calc', agents: ['codex'] }] }, dir), {
    status: 400,
  })
  assert.throws(
    () => saveSettings({ ...defaults, wslDistros: [{ distro: 'Ubuntu', agents: ['codex', 'evil-agent'] }] }, dir),
    { status: 400 },
  )
  for (const bad of ['true', 1, 0, null, {}, []]) {
    assert.throws(() => saveSettings({ ...defaults, localLogs: bad }, dir), { status: 400 })
  }
})
