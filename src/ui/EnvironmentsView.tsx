// Quotas page: remaining subscription windows, credits, and spend limits per agent across local and WSL environments.
import type { QuotaReport, QuotaSpendLimit, QuotaWindow } from '@shared/contract.ts'
import { RefreshCw } from 'lucide-react'
import { motion } from 'motion/react'
import { t } from '../i18n'
import {
  agentDisplayName,
  formatClock,
  formatCountdown,
  formatLimitPair,
  formatMoment,
  formatQuotaCredits,
  formatQuotaWindowTitle,
  QUOTA_WINDOW_ORDER,
  quotaLevel,
  type Status,
} from '../store/format'
import type { AppStore } from '../store/useAppStore'
import type { QuotaTarget } from '../store/useEnvironments'
import { AgentMark } from './icons'
import { Button, IconButton, Page } from './kit'

type QuotasViewProps = AppStore['quotas']

const windowRank = ({ label }: QuotaWindow) => QUOTA_WINDOW_ORDER.indexOf(label) + 1 || Infinity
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
  const { title, embeddedScope } = formatQuotaWindowTitle(window)
  const leftPercent = leftPercentOf(window)
  const tone = windowTone(window, leftPercent)
  const showScope =
    !embeddedScope && Boolean(window.scope && !window.label.toLowerCase().includes(window.scope.toLowerCase()))

  return (
    <div data-tone={tone} className="grid gap-2">
      <div className="flex items-baseline justify-between gap-2">
        <span className="flex min-w-0 flex-wrap items-center gap-1.5 text-[12px] text-[var(--ink-2)]">
          <span className="truncate">{title}</span>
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
  const creditsValue = credits ? formatQuotaCredits(credits) : ''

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

function QuotaCard({ target, store }: { target: QuotaTarget; store: QuotasViewProps }) {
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

function gridColsForCount(count: number): string {
  if (count <= 1) return 'grid-cols-1 max-w-[520px]'
  if (count === 2 || count === 4) return 'grid-cols-1 md:grid-cols-2'
  return 'grid-cols-1 md:grid-cols-2 xl:grid-cols-3'
}

export function QuotasView(props: QuotasViewProps) {
  const checking = props.loadingQuotas.size > 0
  const gridCols = gridColsForCount(props.targets.length)

  return (
    <Page
      title={t('nav.quotas')}
      action={
        <Button disabled={checking} onClick={props.onCheckAll}>
          <RefreshCw size={13} className={checking ? 'animate-spin' : ''} />
          {checking ? t('quota.checking') : t('quota.checkAll')}
        </Button>
      }
    >
      <div className={`grid ${gridCols} gap-3`}>
        {props.targets.map((target) => (
          <QuotaCard key={target.key} target={target} store={props} />
        ))}
      </div>
    </Page>
  )
}
