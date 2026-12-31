// Localized names, durations, ages, and amounts, and the words for how a run is doing.
import type { QuotaReport, QuotaWindow, Session, Usage } from '@shared/contract.ts'
import type { Run, Tone } from '@shared/main-sessions.ts'
import { currentLocale, type MessageKey, t } from '../i18n/index.ts'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

const AGENT_NAMES: Record<string, string> = { codex: 'Codex', agy: 'Antigravity', claude: 'Claude Code' }

export function agentDisplayName(agent: string): string {
  return AGENT_NAMES[agent] ?? (agent || t('app.unknown'))
}

export function shortAgentName(agent: string): string {
  return agent === 'claude' ? 'Claude' : agentDisplayName(agent)
}

/** The host CLI that dispatched the work, or nothing when an older session never recorded it. */
export function coordinatorName(coordinator?: string): string {
  return AGENT_NAMES[coordinator ?? ''] ?? ''
}

export interface Status {
  tone: Tone | 'idle'
  label: string
}

const FAILURES: Record<string, MessageKey> = {
  quota: 'state.outOfQuota',
  auth: 'state.notSignedIn',
  provider: 'state.providerError',
  session_lost: 'state.sessionLost',
  crashed: 'state.crashed',
}

/** Names what sidelit reports about a run. What the agent replied never changes it. */
export function runStatus({ tone, running, stalled, outcome, kind = '' }: Run): Status {
  const key = (): MessageKey => {
    if (running) return stalled ? 'state.stalled' : 'state.running'
    if (outcome === 'stopped') return 'state.stopped'
    if (outcome === 'interrupted') return 'state.interrupted'
    return outcome === 'error' ? (FAILURES[kind] ?? 'state.failed') : 'state.done'
  }
  return { tone, label: t(key()) }
}

/** How long a run took, or has been going. */
export function durationMs({ startedAt, endedAt, updatedAt, running }: Run, now: number): number {
  return Math.max(0, (running ? now : Date.parse(endedAt ?? updatedAt)) - Date.parse(startedAt))
}

const inUnits = (units: Partial<Record<Intl.DurationFormatUnit, number>>, options: Intl.DurationFormatOptions = {}) =>
  new Intl.DurationFormat(currentLocale(), { style: 'narrow', ...options }).format(units)

export function formatDuration(ms: number): string {
  const hours = Math.floor(ms / HOUR)
  const minutes = Math.floor((ms % HOUR) / MINUTE)
  const seconds = Math.floor((ms % MINUTE) / 1000)
  return hours > 0 ? inUnits({ hours, minutes }) : inUnits({ minutes, seconds }, { secondsDisplay: 'always' })
}

export function formatRoughly(ms: number): string {
  if (ms < MINUTE) return formatDuration(ms)
  const total = Math.round(ms / MINUTE) * MINUTE
  const days = Math.floor(total / DAY)
  const hours = Math.floor((total % DAY) / HOUR)
  const minutes = (total % HOUR) / MINUTE
  return days > 0 ? inUnits({ days, hours }) : inUnits({ hours, minutes })
}

export function formatAge(iso: string): string {
  const age = Date.now() - Date.parse(iso)
  if (age < MINUTE) return formatRelativeTime(iso)
  if (age < HOUR) return inUnits({ minutes: Math.floor(age / MINUTE) })
  return age < DAY ? inUnits({ hours: Math.floor(age / HOUR) }) : inUnits({ days: Math.floor(age / DAY) })
}

export function formatRelativeTime(iso: string): string {
  const age = Date.now() - Date.parse(iso)
  const relative = new Intl.RelativeTimeFormat(currentLocale(), { numeric: 'auto' })
  if (age < MINUTE) return relative.format(0, 'second')
  if (age < HOUR) return relative.format(-Math.floor(age / MINUTE), 'minute')
  if (age < DAY) return relative.format(-Math.floor(age / HOUR), 'hour')
  return relative.format(-Math.floor(age / DAY), 'day')
}

const CLOCK: Intl.DateTimeFormatOptions = { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }

export function formatClock(iso: string): string {
  return new Intl.DateTimeFormat(currentLocale(), { ...CLOCK, second: '2-digit' }).format(Date.parse(iso))
}

export function formatMoment(iso: string): string {
  const at = Date.parse(iso)
  if (new Date(at).toDateString() === new Date().toDateString()) {
    return t('quota.today', { time: new Intl.DateTimeFormat(currentLocale(), CLOCK).format(at) })
  }
  return new Intl.DateTimeFormat(currentLocale(), { month: 'short', day: 'numeric', ...CLOCK }).format(at)
}

export function formatCountdown(iso: string): string {
  const left = Date.parse(iso) - Date.now()
  return left <= 0 ? t('quota.resetting') : t('quota.resetsIn', { time: formatRoughly(Math.max(left, MINUTE)) })
}

export const compactNumber = (n: number) =>
  new Intl.NumberFormat(currentLocale(), { notation: 'compact', maximumFractionDigits: 1 }).format(n)

export const formatTokens = ({ inputTokens, outputTokens }: Usage) =>
  t('transcript.tokens', { input: compactNumber(inputTokens), output: compactNumber(outputTokens) })

/** Always to the cent, like "$141.80" or "<$0.01". */
export function formatUsd(usd: number): string {
  if (usd === 0) return '$0.00'
  if (usd < 0.005) return '<$0.01'
  return `$${usd.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

/** The WSL distro a session ran in, or nothing for a local one. */
export const distroOf = ({ env = '' }: Session): string => (env.startsWith('wsl:') ? env.slice(4) : '')

/** Leaves out the provider's path and the release date. */
export const compactModel = (model: string) => model.replace(/^.*\//, '').replace(/-20\d{6}$/, '')

/** How worrying the rest of a quota window is, once it is worth mentioning. */
export function quotaLevel(leftPercent: number): 'warn' | 'bad' | undefined {
  if (leftPercent <= 15) return 'bad'
  return leftPercent <= 35 ? 'warn' : undefined
}

const QUOTA_WINDOW_NAMES: Record<string, MessageKey> = {
  '5h': 'quota.fiveHours',
  '7d': 'quota.weekly',
  'gemini-5h': 'quota.geminiFiveHours',
  'gemini-weekly': 'quota.geminiWeekly',
  '3p-5h': 'quota.otherFiveHours',
  '3p-weekly': 'quota.otherWeekly',
}

export const QUOTA_WINDOW_ORDER = Object.keys(QUOTA_WINDOW_NAMES)

function humanizeScope(raw: string): string {
  const cleaned = raw.trim()
  if (!cleaned) return ''
  if (/[A-Z\s]/.test(cleaned)) return cleaned
  return cleaned
    .split(/[_-]+/)
    .filter(Boolean)
    .map((part) => (part.toLowerCase() === 'oauth' ? 'OAuth' : part[0].toUpperCase() + part.slice(1)))
    .join(' ')
}

/** Localizes known and scoped (`5h_*` / `7d_*`) quota window titles without leaking raw snake_case keys. */
export function formatQuotaWindowTitle(window: Pick<QuotaWindow, 'label' | 'scope'>): {
  title: string
  embeddedScope: boolean
} {
  const known = QUOTA_WINDOW_NAMES[window.label]
  if (known) return { title: t(known), embeddedScope: false }

  const scoped = /^(5h|7d)_(.+)$/.exec(window.label)
  if (scoped) {
    const base = t(scoped[1] === '5h' ? 'quota.fiveHours' : 'quota.weekly')
    const rawScope = window.scope?.trim() || scoped[2]
    const suffix = rawScope.toLowerCase() === 'scoped' ? t('quota.scoped') : humanizeScope(rawScope)
    return { title: `${base} (${suffix})`, embeddedScope: true }
  }
  return { title: window.label, embeddedScope: false }
}

export function formatLimitPair(used: number | undefined, limit: number | undefined, unit: string): string {
  const isUsd = unit.toUpperCase() === 'USD'
  const fmt = (value: number) => (isUsd ? formatUsd(value) : `${value}`)
  if (used !== undefined && limit !== undefined) {
    return isUsd ? `${fmt(used)} / ${fmt(limit)}` : `${fmt(used)} / ${fmt(limit)} ${unit}`.trim()
  }
  if (limit !== undefined) return isUsd ? fmt(limit) : `${fmt(limit)} ${unit}`.trim()
  if (used !== undefined) return isUsd ? fmt(used) : `${fmt(used)} ${unit}`.trim()
  return '—'
}

export function formatQuotaCredits(credits: NonNullable<QuotaReport['credits']>): string {
  if (credits.unlimited) return t('quota.unlimited')
  if (credits.balance !== undefined) return credits.unit ? `${credits.balance} ${credits.unit}` : `${credits.balance}`
  return formatLimitPair(credits.used, credits.limit, credits.unit ?? '')
}

export const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err))
