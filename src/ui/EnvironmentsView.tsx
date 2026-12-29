// Environments page: remaining quota per agent and on-demand Doctor checks per environment.
import type { DoctorCheck, QuotaReport, QuotaSpendLimit, QuotaWindow } from '@shared/contract.ts'
import { Copy, RefreshCw } from 'lucide-react'
import { motion } from 'motion/react'
import { type MessageKey, t } from '../i18n'
import {
  agentDisplayName,
  formatClock,
  formatCountdown,
  formatMoment,
  formatRelativeTime,
  formatUsd,
  quotaLevel,
  type Status,
} from '../store/format'
import type { AppStore } from '../store/useAppStore'
import type { QuotaTarget } from '../store/useEnvironments'
import { AgentMark } from './icons'
import { Button, IconButton, Page, StatusMark } from './kit'

type EnvironmentsViewProps = AppStore['environments']

// Listed in display order.
const WINDOW_NAMES: Record<string, MessageKey> = {
  '5h': 'quota.fiveHours',
  '7d': 'quota.weekly',
  'gemini-5h': 'quota.geminiFiveHours',
  'gemini-weekly': 'quota.geminiWeekly',
  '3p-5h': 'quota.otherFiveHours',
  '3p-weekly': 'quota.otherWeekly',
}
const WINDOW_ORDER = Object.keys(WINDOW_NAMES)
const windowRank = ({ label }: QuotaWindow) => WINDOW_ORDER.indexOf(label) + 1 || Infinity

const CHECK_NAMES: Record<string, MessageKey> = {
  config: 'doctor.config',
  signin: 'doctor.signIn',
  sandbox: 'doctor.sandbox',
  network: 'doctor.network',
  sessions: 'doctor.sessions',
  leftover: 'doctor.leftovers',
}
/** Names that read the same in every language. */
const PROPER_NAMES: Record<string, string> = { node: 'Node.js', cli: 'CLI' }

const envName = (distro: string) => (distro ? `WSL ${distro}` : t('environment.local'))

function leftPercentOf(window: QuotaWindow): number | null {
  if (typeof window.leftPercent === 'number') return window.leftPercent
  if (typeof window.usedPercent === 'number') return Math.max(0, Math.min(100, Math.round(100 - window.usedPercent)))
  return null
}

function windowTone(window: QuotaWindow, leftPercent: number | null): 'warn' | 'bad' | undefined {
  if (window.severity === 'limit_reached' || window.remaining === 0) return 'bad'
  if (window.severity === 'warning') return 'warn'
  return leftPercent !== null ? quotaLevel(leftPercent) : undefined
}

function formatLimitPair(used: number | undefined, limit: number | undefined, unit: string): string {
  const isUsd = unit.toUpperCase() === 'USD'
  const fmt = (value: number) => (isUsd ? formatUsd(value) : `${value}`)
  if (used !== undefined && limit !== undefined) {
    return isUsd ? `${fmt(used)} / ${fmt(limit)}` : `${fmt(used)} / ${fmt(limit)} ${unit}`.trim()
  }
  if (limit !== undefined) return isUsd ? fmt(limit) : `${fmt(limit)} ${unit}`.trim()
  if (used !== undefined) return isUsd ? fmt(used) : `${fmt(used)} ${unit}`.trim()
  return '—'
}

function SpendLimitRow({ spendLimit }: { spendLimit: QuotaSpendLimit }) {
  const amount = spendLimit.unlimited
    ? t('quota.unlimited')
    : formatLimitPair(spendLimit.used, spendLimit.limit, spendLimit.unit)
  return (
    <div
      data-tone={spendLimit.limitReached ? 'bad' : undefined}
      className="grid gap-1 border-t border-[var(--line)] pt-3 text-[12px] text-[var(--ink-2)]"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-1.5">
          {t('quota.spendLimit')}
          {spendLimit.limitReached && (
            <span className="tag tag-micro" data-tone="bad">
              {t('quota.limitReached')}
            </span>
          )}
        </span>
        <strong className="font-semibold text-[var(--tone,var(--ink))]">{amount}</strong>
      </div>
      {spendLimit.resetsAt && (
        <div className="flex flex-wrap justify-between gap-x-2 text-[11px] text-[var(--ink-3)]">
          <span>{formatCountdown(spendLimit.resetsAt)}</span>
          <time dateTime={spendLimit.resetsAt}>{formatMoment(spendLimit.resetsAt)}</time>
        </div>
      )}
    </div>
  )
}

function QuotaMeter({ window }: { window: QuotaWindow }) {
  const name = WINDOW_NAMES[window.label]
  const leftPercent = leftPercentOf(window)
  const tone = windowTone(window, leftPercent)
  const showScope = Boolean(window.scope && !window.label.toLowerCase().includes(window.scope.toLowerCase()))

  return (
    <div data-tone={tone} className="grid gap-2">
      <div className="flex items-baseline justify-between gap-2">
        <span className="flex min-w-0 flex-wrap items-center gap-1.5 text-[12px] text-[var(--ink-2)]">
          <span className="truncate">{name ? t(name) : window.label}</span>
          {showScope && <span className="tag tag-micro">{window.scope}</span>}
          {window.active && <span className="tag tag-micro">{t('quota.active')}</span>}
          {window.severity === 'limit_reached' && (
            <span className="tag tag-micro" data-tone="bad">
              {t('quota.limitReached')}
            </span>
          )}
        </span>
        <strong className="shrink-0 text-[17px] leading-none font-medium tracking-tight text-[var(--tone,var(--ink))]">
          {leftPercent !== null ? (
            <>
              {leftPercent}
              <span className="ml-px text-[12px] font-normal">%</span>
            </>
          ) : window.remaining !== undefined ? (
            <span className="text-[13px] font-semibold">{t('quota.remainingCount', { n: window.remaining })}</span>
          ) : (
            '–'
          )}
        </strong>
      </div>
      {leftPercent !== null && (
        <div className="h-[3px] overflow-hidden rounded-[1px] bg-[var(--line-strong)]">
          <motion.div
            initial={{ width: 0 }}
            animate={{ width: `${Math.max(0, Math.min(100, leftPercent))}%` }}
            transition={{ duration: 0.55, ease: [0.16, 1, 0.3, 1] }}
            className="h-full rounded-[1px] bg-[var(--tone,var(--ink-2))]"
          />
        </div>
      )}
      {window.resetsAt && (
        <div className="flex flex-wrap justify-between gap-x-2 text-[11px] text-[var(--ink-3)]">
          <span>{formatCountdown(window.resetsAt)}</span>
          <time dateTime={window.resetsAt}>{formatMoment(window.resetsAt)}</time>
        </div>
      )}
    </div>
  )
}

function QuotaBody({ quota, busy }: { quota?: QuotaReport; busy: boolean }) {
  if (!quota && busy) return <div className="h-[52px] animate-pulse rounded-lg bg-[var(--hover)]" />
  if (!quota) return <p className="note">{t('quota.notChecked')}</p>
  if (quota.missing) return <p className="note">{t('app.notInstalled')}</p>
  if (!quota.ok) {
    return (
      <p className="note" data-tone="bad">
        {quota.error || t('quota.failed')}
      </p>
    )
  }

  const windows = [...(quota.windows ?? [])].sort((a, b) => windowRank(a) - windowRank(b))
  const { credits, spendLimit } = quota
  const creditsValue = credits
    ? credits.unlimited
      ? t('quota.unlimited')
      : credits.balance !== undefined
        ? [credits.balance, credits.unit].filter(Boolean).join(' ')
        : formatLimitPair(credits.used, credits.limit, credits.unit ?? '')
    : ''

  return (
    <>
      {windows.map((window) => (
        <QuotaMeter key={`${window.label}:${window.scope ?? ''}`} window={window} />
      ))}
      {credits && (
        <div
          data-tone={credits.limitReached ? 'bad' : undefined}
          className="grid gap-1 border-t border-[var(--line)] pt-3 text-[12px] text-[var(--ink-2)]"
        >
          <p className="flex items-center justify-between gap-2">
            <span className="flex items-center gap-1.5">
              {t('quota.credits')}
              {credits.limitReached && (
                <span className="tag tag-micro" data-tone="bad">
                  {t('quota.limitReached')}
                </span>
              )}
            </span>
            <strong className="font-semibold text-[var(--tone,var(--ink))]">{creditsValue}</strong>
          </p>
          {credits.resetsAt && (
            <div className="flex flex-wrap justify-between gap-x-2 text-[11px] text-[var(--ink-3)]">
              <span>{formatCountdown(credits.resetsAt)}</span>
              <time dateTime={credits.resetsAt}>{formatMoment(credits.resetsAt)}</time>
            </div>
          )}
        </div>
      )}
      {spendLimit && <SpendLimitRow spendLimit={spendLimit} />}
      {(quota.note || (windows.length === 0 && !credits && !spendLimit)) && (
        <p className="note">{quota.note || t('quota.noWindows')}</p>
      )}
    </>
  )
}

function healthOf(quota?: QuotaReport): Status['tone'] {
  if (!quota || quota.missing) return 'idle'
  if (!quota.ok) return 'bad'
  const levels = (quota.windows ?? []).map((window) => windowTone(window, leftPercentOf(window)))
  if (quota.spendLimit?.limitReached || quota.credits?.limitReached) levels.push('bad')
  return levels.includes('bad') ? 'bad' : levels.includes('warn') ? 'warn' : 'good'
}

function QuotaCard({ target, store }: { target: QuotaTarget; store: EnvironmentsViewProps }) {
  const quota = store.quotas[target.key]
  const busy = store.loadingQuotas.has(target.key)
  const name = agentDisplayName(target.agent)
  const checkAgain = t('quota.checkAgain', { agent: name })
  const checked = quota?.checkedAt ? formatClock(quota.checkedAt) : t('quota.notChecked')
  return (
    <article className="card grid grid-cols-[minmax(0,1fr)] content-start gap-4 px-[18px] py-4">
      <header className="flex items-center gap-3">
        <AgentMark agent={target.agent} />
        <div className="min-w-0 flex-1">
          <h3 className="flex min-w-0 flex-wrap items-center gap-1.5 text-[13px] font-semibold">
            {name}
            {quota?.plan && <span className="tag capitalize">{quota.plan.replaceAll('_', ' ')}</span>}
            {quota?.workspace && <span className="tag">{quota.workspace}</span>}
            {target.distro && <span className="tag">{envName(target.distro)}</span>}
          </h3>
          <p data-tone={healthOf(quota)} className="mt-0.5 flex items-center gap-1.5 text-[11px] text-[var(--ink-3)]">
            <i className="size-[6px] rounded-full bg-[var(--tone,var(--ink-3))]" />
            {busy ? t('quota.checking') : checked}
          </p>
        </div>
        <IconButton
          disabled={busy}
          title={checkAgain}
          onClick={() => store.onCheckQuota(target)}
          className="self-start"
        >
          <RefreshCw size={14} className={busy ? 'animate-spin' : ''} />
        </IconButton>
      </header>
      <QuotaBody quota={quota} busy={busy} />
    </article>
  )
}

type Check = { check: DoctorCheck; optional: boolean; rank: number }
function CheckRow({ check, optional, onCopy }: Check & Pick<EnvironmentsViewProps, 'onCopy'>) {
  const tone = check.ok ? (check.warning ? 'warn' : 'good') : optional ? 'idle' : 'bad'
  const label = t(check.ok ? 'doctor.ok' : optional ? 'app.notInstalled' : 'doctor.issue')
  const { fix } = check
  const name = CHECK_NAMES[check.check]
  const facts = [check.version, check.status, check.probe, check.path || check.file || check.dir]
    .filter(Boolean)
    .join('  ')
  const badges = check.writeBoundary && (
    <span className="tag tag-micro" data-tone={check.writeBoundary === 'unrestricted' ? 'warn' : undefined}>
      {check.writeBoundary}
    </span>
  )
  return (
    <li className="grid items-start gap-x-4 gap-y-1.5 border-t border-[var(--line)] px-5 py-2.5 text-[12px] sm:grid-cols-[96px_170px_minmax(0,1fr)]">
      <StatusMark status={{ tone, label }} verbose />
      <strong className="font-medium">
        {name ? t(name) : (PROPER_NAMES[check.check] ?? check.check)}
        {check.agent && <span className="font-normal text-[var(--ink-3)]"> · {agentDisplayName(check.agent)}</span>}
      </strong>
      {check.ok ? (
        <div className="grid min-w-0 gap-1">
          <span className="flex flex-wrap items-center gap-2">
            {facts && <span className="raw-text text-[11px]! text-[var(--ink-3)]">{facts}</span>}
            {badges}
          </span>
          {check.warning && <p className="text-[11.5px] text-[var(--warn)]">{check.warning}</p>}
        </div>
      ) : (
        <div className="flex min-w-0 flex-wrap items-start justify-between gap-2 [overflow-wrap:anywhere]">
          <div className="min-w-0 flex-1">
            <p className="flex flex-wrap items-center gap-2">
              <span>{check.problem || facts}</span>
              {badges}
            </p>
            {check.warning && <p className="mt-1 text-[11.5px] text-[var(--warn)]">{check.warning}</p>}
            {fix && <p className="raw-text mt-1 text-[11px]! text-[var(--ink-3)]">{fix}</p>}
          </div>
          {fix && (
            <Button onClick={() => onCopy(fix, t('doctor.fixCopied'))} className="btn-small">
              <Copy size={11} />
              {t('doctor.copyFix')}
            </Button>
          )}
        </div>
      )}
    </li>
  )
}

function DoctorCard({ env, distro, store }: { env: string; distro: string; store: EnvironmentsViewProps }) {
  const result = store.doctorResults[env]
  const busy = store.doctorLoading.has(env)
  // A CLI that is simply absent from a WSL distro is not a fault. Faults come first, then absences.
  const checks: Check[] = (result?.checks ?? [])
    .map((check) => {
      const optional = Boolean(distro) && check.check === 'cli' && !check.ok && !check.path
      return { check, optional, rank: check.ok ? 2 : optional ? 1 : 0 }
    })
    .sort((a, b) => a.rank - b.rank)
  const issues = checks.filter((c) => c.rank === 0).length
  const label = issues ? t('doctor.issues', { n: issues }) : t('doctor.noIssues')

  return (
    <div className="card overflow-hidden">
      <div className="flex min-h-[56px] flex-wrap items-center gap-x-3 gap-y-2 px-5 py-2.5">
        <h3 className="text-[13px] font-semibold">{envName(distro)}</h3>
        {checks.length > 0 && (
          <>
            <StatusMark status={{ tone: issues ? 'bad' : 'good', label }} verbose />
            {result.checkedAt && (
              <span className="text-[11px] text-[var(--ink-3)]">{formatRelativeTime(result.checkedAt)}</span>
            )}
          </>
        )}
        <Button disabled={busy} onClick={() => store.onRunDoctor(env)} className="ml-auto">
          {busy ? t('doctor.running') : checks.length > 0 ? t('doctor.runAgain') : t('doctor.run')}
        </Button>
      </div>
      {result?.error && (
        <p className="note mx-5 mb-4" data-tone="bad">
          {result.error}
        </p>
      )}
      {checks.length > 0 && (
        <ul>
          {checks.map((row) => (
            <CheckRow key={`${row.check.check}:${row.check.agent ?? ''}`} {...row} onCopy={store.onCopy} />
          ))}
        </ul>
      )}
    </div>
  )
}

export function EnvironmentsView(props: EnvironmentsViewProps) {
  const checking = props.loadingQuotas.size > 0
  const envs = [...new Map(props.targets.map((target) => [target.env, target.distro]))]

  return (
    <Page
      title={t('nav.environments')}
      action={
        <Button disabled={checking} onClick={props.onCheckAll}>
          <RefreshCw size={13} className={checking ? 'animate-spin' : ''} />
          {checking ? t('quota.checking') : t('quota.checkAll')}
        </Button>
      }
    >
      <div className="max-w-[1080px]">
        <h2 className="mb-3 px-[3px] text-[13px] font-semibold">{t('quota.title')}</h2>
        <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,280px),1fr))] gap-[10px]">
          {props.targets.map((target) => (
            <QuotaCard key={target.key} target={target} store={props} />
          ))}
        </div>

        <h2 className="mt-9 mb-3 flex items-baseline gap-2.5 px-[3px] text-[13px] font-semibold">
          Doctor
          <span className="text-[11px] font-normal text-[var(--ink-3)]">{t('doctor.help')}</span>
        </h2>
        <div className="grid grid-cols-[minmax(0,1fr)] gap-[10px]">
          {envs.map(([env, distro]) => (
            <DoctorCard key={env} env={env} distro={distro} store={props} />
          ))}
        </div>
      </div>
    </Page>
  )
}
