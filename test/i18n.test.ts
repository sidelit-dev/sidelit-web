// Contract tests for UI localization: exact key parity, placeholders, plural forms, and Intl.Locale matching.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

type Message = string | Record<string, string>

interface LocaleEntry {
  tag: string
  name: string
  load: () => Promise<{ default: Record<string, Message> }>
}

interface I18nModule {
  LOCALES: LocaleEntry[]
  setLocale: (preference: string) => Promise<string>
  currentLocale: () => string
  t: (key: string, params?: Record<string, string | number>) => string
}

const SRC = path.resolve(import.meta.dirname, '../src')
const load = (file: string): Promise<I18nModule> => import(pathToFileURL(path.join(SRC, file)).href)

const sources = fs
  .readdirSync(SRC, { recursive: true, encoding: 'utf8' })
  .filter((f) => (f.endsWith('.ts') || f.endsWith('.tsx')) && !f.replaceAll('\\', '/').startsWith('i18n/'))
  .map((f) => fs.readFileSync(path.join(SRC, f), 'utf8'))

const holesOf = (message: Message): string[] => {
  const text = typeof message === 'string' ? message : message.other
  return [...text.matchAll(/\{\w+\}/g)].map((m) => m[0]).sort()
}

test('every registered locale has matching keys, placeholders, and plural forms, and the UI uses every key', async () => {
  const { LOCALES } = await load('i18n/index.ts')
  assert.deepEqual(
    LOCALES.map((l) => l.tag),
    ['en', 'zh-CN'],
  )

  // The compiler rejects unknown keys; only leftovers need finding here.
  const english = (await LOCALES[0].load()).default
  const englishKeys = Object.keys(english).sort()
  const code = sources.join('\n')
  const unused = englishKeys.filter((key) => !code.includes(`'${key}'`) && !key.startsWith('theme.'))
  assert.deepEqual(unused, [], 'texts no component shows')

  for (const { tag, name, load: loadLocale } of LOCALES) {
    const messages = (await loadLocale()).default
    assert.ok(name, `${tag} needs its native name`)
    assert.deepEqual(Object.keys(messages).sort(), englishKeys, `keys of ${tag}`)
    const forms = new Intl.PluralRules(tag).resolvedOptions().pluralCategories
    for (const [key, message] of Object.entries(messages)) {
      assert.deepEqual(holesOf(message), holesOf(english[key]), `placeholders of ${key} in ${tag}`)
      assert.equal(typeof message, typeof english[key], `${key} must be plural in every locale or in none`)
      if (typeof message !== 'string') {
        assert.deepEqual(Object.keys(message).sort(), [...forms].sort(), `plural forms of ${key} in ${tag}`)
      }
    }
  }
})

test('texts follow the chosen locale, and an unknown or automatic choice resolves to the closest one', async (t) => {
  const { setLocale, currentLocale, t: tr } = await load('i18n/index.ts')
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const speak = (...languages: string[]) =>
    Object.defineProperty(globalThis, 'navigator', { value: { languages }, configurable: true })
  t.after(async () => {
    if (original) Object.defineProperty(globalThis, 'navigator', original)
    await setLocale('en')
  })

  await setLocale('en')
  assert.equal(tr('session.rounds', { n: 1 }), '1 round')
  assert.equal(tr('session.rounds', { n: 3 }), '3 rounds')
  await setLocale('zh-CN')
  assert.equal(currentLocale(), 'zh-CN')
  assert.match(tr('session.rounds', { n: 3 }), /3.*\p{Script=Han}/u)

  await setLocale('fr')
  assert.equal(currentLocale(), 'en')
  const cases: Array<[string[], string]> = [
    [['zh-CN', 'en'], 'zh-CN'],
    [['zh-Hans-SG'], 'zh-CN'],
    [['fr-FR', 'zh'], 'zh-CN'],
    [['en-GB', 'zh-CN'], 'en'],
    [['fr-FR'], 'en'],
    [[], 'en'],
  ]
  for (const [languages, expected] of cases) {
    speak(...languages)
    await setLocale('auto')
    assert.equal(currentLocale(), expected, languages.join())
  }
})

test('quota window titles localize scoped models cleanly and zero credit balances remain visible', async (t) => {
  const { setLocale } = await load('i18n/index.ts')
  const format = (await import(pathToFileURL(path.join(SRC, 'store/format.ts')).href)) as {
    formatQuotaWindowTitle: (w: { label: string; scope?: string }) => { title: string; embeddedScope: boolean }
    formatQuotaCredits: (c: {
      balance?: number
      unlimited?: boolean
      unit?: string
      used?: number
      limit?: number
    }) => string
  }
  t.after(async () => {
    await setLocale('en')
  })

  await setLocale('en')
  assert.deepEqual(format.formatQuotaWindowTitle({ label: '7d_fable', scope: 'Fable' }), {
    title: 'Weekly · Fable',
    embeddedScope: true,
  })
  assert.deepEqual(format.formatQuotaWindowTitle({ label: '7d_opus', scope: 'opus' }), {
    title: 'Weekly · Opus',
    embeddedScope: true,
  })
  assert.deepEqual(format.formatQuotaWindowTitle({ label: '7d_scoped' }), {
    title: 'Weekly · Model-scoped',
    embeddedScope: true,
  })
  assert.equal(format.formatQuotaCredits({ balance: 0, unit: 'credits' }), '0 credits')
  assert.equal(format.formatQuotaCredits({ balance: 0 }), '0')
  assert.equal(format.formatQuotaCredits({ balance: 250, unit: 'credits' }), '250 credits')
  assert.equal(format.formatQuotaCredits({ unlimited: true, unit: 'credits' }), 'Unlimited')

  await setLocale('zh-CN')
  assert.deepEqual(format.formatQuotaWindowTitle({ label: '7d_fable', scope: 'Fable' }), {
    title: '每周 · Fable',
    embeddedScope: true,
  })
  assert.deepEqual(format.formatQuotaWindowTitle({ label: '7d_scoped' }), {
    title: '每周 · 专属模型',
    embeddedScope: true,
  })
})
