// Lazy-loaded localization registry with Intl.Locale matching and Intl.PluralRules.
import type { Message, MessageKey } from './en'

export type { MessageKey }

type Dictionary = Record<MessageKey, Message>

interface LocaleEntry {
  tag: string
  name: string
  load: () => Promise<{ default: Dictionary }>
}

export const LOCALES: LocaleEntry[] = [
  { tag: 'en', name: 'English', load: () => import('./en.ts') },
  { tag: 'zh-CN', name: '简体中文', load: () => import('./zh-CN.ts') },
]

let activeTag = 'en'
let messages: Partial<Dictionary> = {}
let pluralRules = new Intl.PluralRules('en')

const maximize = (tag: string) => new Intl.Locale(tag).maximize()

function resolveLocale(preference: string): string {
  const known = LOCALES.map(({ tag }) => ({ tag, loc: maximize(tag) }))
  for (const candidate of preference === 'auto' ? navigator.languages : [preference]) {
    const want = maximize(candidate)
    const matches = known.filter((k) => k.loc.language === want.language)
    const scripts = matches.filter((k) => k.loc.script === want.script)
    const best = scripts.find((k) => k.loc.region === want.region) ?? scripts[0] ?? matches[0]
    if (best) return best.tag
  }
  return LOCALES[0].tag
}

export async function setLocale(preference: string): Promise<string> {
  const tag = resolveLocale(preference)
  const entry = LOCALES.find((l) => l.tag === tag) ?? LOCALES[0]
  // Dynamic imports cache their module, including the dictionary.
  messages = (await entry.load()).default
  activeTag = entry.tag
  pluralRules = new Intl.PluralRules(activeTag)
  return activeTag
}

export function currentLocale(): string {
  return activeTag
}

/** Messages with plural forms are chosen by `n`. */
export function t(key: MessageKey, params: Record<string, string | number> = {}): string {
  const message = messages[key] ?? key
  const template =
    typeof message === 'string' ? message : (message[pluralRules.select(Number(params.n))] ?? message.other)
  return template.replace(/\{(\w+)\}/g, (hole, name) => String(params[name] ?? hole))
}
