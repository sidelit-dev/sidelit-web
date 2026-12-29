// Contract tests for sidelit-web settings loading, validation, and atomic persistence.

import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { loadSettings, saveSettings } from '../server/settings.ts'

test('loadSettings returns default settings when config.json does not exist', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sidelit-web-settings-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))

  const loaded = loadSettings(dir)
  assert.equal(loaded.loadError, null)
  assert.equal(loaded.settings.theme, 'system')
  assert.deepEqual(loaded.settings.wslDistros, [])
  assert.equal(loaded.settings.localLogsUsage, true)
  assert.equal(loaded.settings.localLogsTitles, true)
})

test('saveSettings atomically writes valid config.json and round-trips through loadSettings', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sidelit-web-settings-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))

  const defaults = loadSettings(dir).settings
  const next = {
    ...defaults,
    theme: 'dark' as const,
    wslDistros: [{ distro: 'Ubuntu-24.04', agents: ['codex', 'agy'] }],
  }

  const saved = saveSettings(next, dir)
  assert.equal(saved.settings.theme, 'dark')
  assert.deepEqual(saved.settings.wslDistros, [{ distro: 'Ubuntu-24.04', agents: ['codex', 'agy'] }])

  const diskRaw = await fs.readFile(path.join(dir, 'config.json'), 'utf8')
  const parsed = JSON.parse(diskRaw) as { theme: string }
  assert.equal(parsed.theme, 'dark')

  const reloaded = loadSettings(dir)
  assert.equal(reloaded.loadError, null)
  assert.equal(reloaded.settings.theme, 'dark')
  assert.deepEqual(reloaded.settings.wslDistros, [{ distro: 'Ubuntu-24.04', agents: ['codex', 'agy'] }])
})

test('saveSettings refuses to overwrite a corrupted config.json', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sidelit-web-settings-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))

  const file = path.join(dir, 'config.json')
  await fs.writeFile(file, '{ broken json', 'utf8')
  assert.throws(() => saveSettings({ theme: 'dark' }, dir), { status: 409 })
  assert.equal(await fs.readFile(file, 'utf8'), '{ broken json')
})

test('the UI language follows the browser by default and accepts any well-formed language tag', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sidelit-web-settings-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))

  await fs.writeFile(path.join(dir, 'config.json'), '{"theme":"dark"}', 'utf8')
  const loaded = loadSettings(dir)
  assert.equal(loaded.loadError, null)
  assert.equal(loaded.settings.lang, 'auto')

  // A new locale only needs a dictionary, so the server must not keep its own list. Tags are stored canonically.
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

test('saveSettings rejects invalid theme, shell-injection WSL distro names, and unknown agents', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sidelit-web-settings-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))

  const defaults = loadSettings(dir).settings

  assert.throws(() => saveSettings({ ...defaults, theme: 'neon-invalid' }, dir), { status: 400 })
  assert.throws(
    () =>
      saveSettings(
        {
          ...defaults,
          wslDistros: [{ distro: 'Ubuntu;calc', agents: ['codex'] }],
        },
        dir,
      ),
    { status: 400 },
  )
  assert.throws(
    () =>
      saveSettings(
        {
          ...defaults,
          wslDistros: [{ distro: 'Ubuntu', agents: ['codex', 'evil-agent'] }],
        },
        dir,
      ),
    { status: 400 },
  )
})

test('localLogsUsage and localLogsTitles persist explicit false, round-trip cleanly, and reject non-boolean values', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sidelit-web-settings-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))

  const defaults = loadSettings(dir).settings
  assert.equal(defaults.localLogsUsage, true)
  assert.equal(defaults.localLogsTitles, true)

  saveSettings({ ...defaults, localLogsUsage: false, localLogsTitles: false }, dir)
  assert.equal(loadSettings(dir).settings.localLogsUsage, false)
  assert.equal(loadSettings(dir).settings.localLogsTitles, false)

  saveSettings({ ...defaults, localLogsUsage: true, localLogsTitles: false }, dir)
  assert.equal(loadSettings(dir).settings.localLogsUsage, true)
  assert.equal(loadSettings(dir).settings.localLogsTitles, false)

  for (const bad of ['true', 1, 0, null, {}, []]) {
    assert.throws(() => saveSettings({ ...defaults, localLogsUsage: bad }, dir), { status: 400 })
    assert.throws(() => saveSettings({ ...defaults, localLogsTitles: bad }, dir), { status: 400 })
  }
})

test('loadSettings fails closed for localLogsUsage and localLogsTitles on invalid or malformed config.json', async (t) => {
  const dirInvalid = await fs.mkdtemp(path.join(os.tmpdir(), 'sidelit-web-settings-invalid-'))
  const dirBroken = await fs.mkdtemp(path.join(os.tmpdir(), 'sidelit-web-settings-broken-'))
  t.after(async () => {
    await fs.rm(dirInvalid, { recursive: true, force: true })
    await fs.rm(dirBroken, { recursive: true, force: true })
  })

  await fs.writeFile(
    path.join(dirInvalid, 'config.json'),
    JSON.stringify({ localLogsUsage: false, localLogsTitles: false, theme: 'invalid' }),
    'utf8',
  )
  const invalidLoaded = loadSettings(dirInvalid)
  assert.notEqual(invalidLoaded.loadError, null)
  assert.equal(invalidLoaded.settings.localLogsUsage, false)
  assert.equal(invalidLoaded.settings.localLogsTitles, false)

  await fs.writeFile(path.join(dirBroken, 'config.json'), '{ broken json', 'utf8')
  const brokenLoaded = loadSettings(dirBroken)
  assert.notEqual(brokenLoaded.loadError, null)
  assert.equal(brokenLoaded.settings.localLogsUsage, false)
  assert.equal(brokenLoaded.settings.localLogsTitles, false)
})
