// Loads, validates, and saves sidelit-web's own ~/.sidelit-web/config.json.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { AGENTS, type WebSettings, type WslTarget } from '../shared/contract.ts'
import { HttpError } from './errors.ts'
import { writePrivateFile } from './private-file.ts'

const THEMES = ['system', 'light', 'dark'] as const
const MAX_LANG_CHARS = 35
const DISTRO = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/

function configPath(home = process.env.SIDELIT_WEB_HOME?.trim() || path.join(os.homedir(), '.sidelit-web')): string {
  return path.resolve(home, 'config.json')
}

function asObject(value: unknown, what: string): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
  throw new HttpError(400, `${what} must be a JSON object.`)
}

function validTheme(value: unknown): WebSettings['theme'] {
  const theme = THEMES.find((name) => name === value)
  if (theme) return theme
  throw new HttpError(400, 'theme must be "system", "light", or "dark".')
}

/**
 * Accepts "auto" or any well-formed BCP-47 tag. Which languages exist is the UI's business, so that adding a
 * dictionary never needs a server change.
 */
function validLang(value: unknown): string {
  if (value === 'auto') return value
  try {
    if (typeof value === 'string' && value.length <= MAX_LANG_CHARS) {
      const [tag] = Intl.getCanonicalLocales(value)
      if (tag) return tag
    }
  } catch {}
  throw new HttpError(400, 'lang must be "auto" or a BCP-47 language tag such as "en" or "zh-CN".')
}

function validDistro(value: unknown): WslTarget {
  const entry = asObject(value, 'Each wslDistros entry')
  const distro = String(entry.distro ?? '').trim()
  if (!DISTRO.test(distro)) throw new HttpError(400, `Invalid WSL distro name "${distro}".`)
  const agents: unknown[] = Array.isArray(entry.agents) ? entry.agents : ['agy']
  const unknown = agents.find((agent) => typeof agent !== 'string' || !(AGENTS as readonly string[]).includes(agent))
  if (unknown !== undefined) {
    throw new HttpError(400, `Invalid WSL agent "${String(unknown)}". Allowed: ${AGENTS.join(', ')}.`)
  }
  return { distro, agents: AGENTS.filter((agent) => agents.includes(agent)) }
}

function validDistros(value: unknown): WslTarget[] {
  if (!Array.isArray(value)) throw new HttpError(400, 'wslDistros must be an array.')
  const byName = new Map<string, WslTarget>()
  for (const target of value.map(validDistro)) {
    const name = target.distro.toLowerCase()
    if (target.agents.length > 0 && !byName.has(name)) byName.set(name, target)
  }
  return [...byName.values()]
}

function validBool(value: unknown, field: string): boolean {
  if (typeof value === 'boolean') return value
  throw new HttpError(400, `${field} must be a boolean.`)
}

function resolveLocalLogs(raw: Record<string, unknown>, migrateLegacy: boolean): boolean {
  if (raw.localLogs !== undefined) return validBool(raw.localLogs, 'localLogs')
  if (migrateLegacy) {
    if (raw.localLogsUsage !== undefined && typeof raw.localLogsUsage !== 'boolean') {
      throw new HttpError(400, 'localLogsUsage must be a boolean.')
    }
    if (raw.localLogsTitles !== undefined && typeof raw.localLogsTitles !== 'boolean') {
      throw new HttpError(400, 'localLogsTitles must be a boolean.')
    }
    if (raw.localLogsUsage === false || raw.localLogsTitles === false) return false
  }
  return true
}

/** Missing settings take their defaults, and unknown ones are dropped. */
function validateSettings(raw: unknown, migrateLegacy = false): WebSettings {
  const obj = asObject(raw, 'Settings')
  const { theme = 'system', lang = 'auto', wslDistros = [] } = obj
  return {
    theme: validTheme(theme),
    lang: validLang(lang),
    wslDistros: validDistros(wslDistros),
    localLogs: resolveLocalLogs(obj, migrateLegacy),
  }
}

/** Falls back to defaults (failing closed on local logs when an existing file is unreadable/invalid). */
export function loadSettings(home?: string): { settings: WebSettings; path: string; loadError: string | null } {
  const file = configPath(home)
  try {
    const raw: unknown = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}
    return { settings: validateSettings(raw, true), path: file, loadError: null }
  } catch (err) {
    return {
      settings: validateSettings({ localLogs: false }),
      path: file,
      loadError: err instanceof Error ? err.message : String(err),
    }
  }
}

/** Refuses to replace a file it cannot read, so nobody loses settings to a typo. */
export function saveSettings(raw: unknown, home?: string): { settings: WebSettings; path: string } {
  const { path: file, loadError } = loadSettings(home)
  if (loadError) {
    throw new HttpError(409, `Refusing to overwrite unreadable ${file}: ${loadError}. Fix or remove the file first.`)
  }
  const settings = validateSettings(raw, false)
  writePrivateFile(file, `${JSON.stringify(settings, null, 2)}\n`)
  return { settings, path: file }
}
