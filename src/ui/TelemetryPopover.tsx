// What the session was worth and what caching saved, opening a statement of what each agent used.
import { type MainSession, type Round, roundHeadline, sessionRuns } from '@shared/main-sessions.ts'
import { cacheHitPercent, costStatement, type StatementLine } from '@shared/pricing.ts'
import { ChevronDown } from 'lucide-react'
import { type ReactNode, useId, useMemo, useRef } from 'react'
import { t } from '../i18n'
import { compactNumber, formatUsd, shortAgentName } from '../store/format'
import { AgentMark } from './icons'
import { Dot, Usd } from './kit'

const TOP_ROUNDS = 3

function Line({ name, line, className = '' }: { name: ReactNode; line: StatementLine; className?: string }) {
  const tokens = [line.freshTokens, line.cachedTokens, line.outputTokens]
  return (
    <tr className={`[&>td]:py-[5px] [&>td]:pl-2 [&>td]:text-right ${className}`}>
      <th scope="row" className="font-medium text-[var(--ink)]">
        <span className="flex items-center gap-2">{name}</span>
      </th>
      <td>{line.runs}</td>
      {tokens.map((amount, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: fixed columns
        <td key={i}>{line.reported ? compactNumber(amount) : '–'}</td>
      ))}
      <td className="font-medium text-[var(--ink)]">
        {line.reported > line.unpriced ? <Usd value={line.usd} /> : '–'}
      </td>
    </tr>
  )
}

function CacheRing({ percent }: { percent: number }) {
  return (
    <svg width="36" height="36" viewBox="0 0 40 40" fill="none" strokeWidth="3.4" aria-hidden="true">
      <circle cx="20" cy="20" r="17" stroke="var(--line)" />
      <circle
        cx="20"
        cy="20"
        r="17"
        pathLength="100"
        strokeDasharray={`${percent} 100`}
        strokeLinecap="round"
        transform="rotate(-90 20 20)"
        stroke="var(--ink-2)"
      />
    </svg>
  )
}

export function TelemetryPopover({
  session,
  onOpen,
  compact = false,
}: {
  session: MainSession
  onOpen: (round: Round) => void
  compact?: boolean
}) {
  const id = useId()
  const popover = useRef<HTMLDivElement>(null)
  const { rounds, root, usage, estimatedUsd } = session
  const statementRuns = useMemo(() => {
    const childRuns = rounds.flatMap((round) => round.runs)
    if (childRuns.length > 0) return childRuns
    return root ? sessionRuns(root) : []
  }, [rounds, root])
  const { agents, total } = useMemo(() => costStatement(statementRuns), [statementRuns])
  const cached = cacheHitPercent(usage)
  // Whole-tree CLI costs can include subagents outside the token counts.
  const saved = total.native || total.unpriced ? 0 : total.uncachedUsd - total.usd
  const top = rounds
    .filter((round) => round.estimatedUsd > 0)
    .sort((a, b) => b.estimatedUsd - a.estimatedUsd)
    .slice(0, TOP_ROUNDS)

  const trigger = compact ? (
    <div className="flex shrink-0 items-center gap-2 text-[12px] whitespace-nowrap text-[var(--ink-3)]">
      {(estimatedUsd > 0 || total.reported > 0) && (
        <button
          type="button"
          popoverTarget={id}
          className="group inline-flex cursor-pointer items-center gap-1 rounded-[6px] px-1.5 py-0.5 font-mono font-semibold text-[var(--ink)] transition-colors hover:bg-[var(--hover)]"
        >
          <span>{estimatedUsd > 0 || total.reported > total.unpriced ? <Usd value={estimatedUsd} /> : '–'}</span>
          <ChevronDown size={12} className="text-[var(--ink-3)] transition-transform group-aria-expanded:rotate-180" />
        </button>
      )}
      {cached !== null && (
        <>
          {(estimatedUsd > 0 || total.reported > 0) && <Dot />}
          <span>{t('metrics.cached', { pct: cached })}</span>
        </>
      )}
    </div>
  ) : (
    <>
      {total.reported > 0 && (
        <button type="button" popoverTarget={id} className="group cursor-pointer text-left hover:text-[var(--ink)]">
          <span className="kpi">{total.reported > total.unpriced ? <Usd value={estimatedUsd} /> : '–'}</span>
          <span className="mt-[3px] flex items-center gap-1">
            {total.unpriced ? t('telemetry.unpriced', { n: total.unpriced }) : t('telemetry.value')}
            <ChevronDown size={12} className="transition-transform group-aria-expanded:rotate-180" />
          </span>
        </button>
      )}
      {cached !== null && (
        <div className="flex items-center gap-[11px]">
          <CacheRing percent={cached} />
          <div>
            <strong className="text-[15px] leading-[1.4] font-semibold tracking-[-0.02em] text-[var(--ink)]">
              {t('metrics.cached', { pct: cached })}
            </strong>
            {saved > 0 && <p>{t('metrics.saved', { usd: formatUsd(saved) })}</p>}
          </div>
        </div>
      )}
    </>
  )

  return (
    <>
      {trigger}
      <div
        ref={popover}
        id={id}
        popover="auto"
        role="dialog"
        aria-label={t('telemetry.title')}
        className="statement floating whitespace-normal"
      >
        <table className="mx-4 mt-3 w-[calc(100%-32px)] text-[12px] text-[var(--ink-2)]">
          <thead>
            <tr className="text-[11px] text-[var(--ink-3)] [&>th]:pb-1 [&>th]:pl-2 [&>th]:text-right [&>th]:font-normal">
              <td />
              <th scope="col">{t('telemetry.runsColumn')}</th>
              <th scope="col">{t('telemetry.fresh')}</th>
              <th scope="col">{t('telemetry.cached')}</th>
              <th scope="col">{t('telemetry.output')}</th>
              <th scope="col">{t('telemetry.value')}</th>
            </tr>
          </thead>
          <tbody>
            {agents.map(({ agent, ...line }) => (
              <Line
                key={agent}
                line={line}
                name={
                  <>
                    <AgentMark agent={agent} />
                    {shortAgentName(agent)}
                  </>
                }
              />
            ))}
          </tbody>
          <tfoot>
            <Line line={total} name={t('telemetry.total')} className="border-t border-[var(--line-strong)]" />
          </tfoot>
        </table>

        {saved > 0 && (
          <p className="mx-4 mt-2 flex flex-wrap justify-between gap-x-3 rounded-[7px] bg-[var(--hover)] px-3 py-2 text-[12px] text-[var(--ink-2)]">
            <span>{t('telemetry.uncached', { usd: formatUsd(total.uncachedUsd) })}</span>
            <strong className="font-medium text-[var(--ink)]">
              {t('telemetry.saved', { usd: formatUsd(saved), pct: Math.round((saved / total.uncachedUsd) * 100) })}
            </strong>
          </p>
        )}

        {top.length > 0 && rounds.length > 1 && (
          <section className="mt-3 px-2">
            <h2 className="px-2 pb-1 text-[11px] text-[var(--ink-3)]">{t('telemetry.top')}</h2>
            {top.map((round) => (
              <button
                key={round.key}
                type="button"
                onClick={() => {
                  popover.current?.hidePopover()
                  onOpen(round)
                }}
                className="flex h-[30px] w-full cursor-pointer items-center gap-2 rounded-[6px] px-2 text-left text-[12px] hover:bg-[var(--hover)]"
              >
                <span className="round-no w-8 shrink-0">#{round.number}</span>
                <span className="min-w-0 flex-1 truncate">{roundHeadline(round)}</span>
                <Usd value={round.estimatedUsd} />
              </button>
            ))}
          </section>
        )}

        <p className="mt-3 border-t border-[var(--line)] px-4 py-3 text-[11px] leading-[1.5] text-pretty text-[var(--ink-3)]">
          {total.unpriced > 0 && <strong className="block">{t('telemetry.unpriced', { n: total.unpriced })}</strong>}
          {t('telemetry.note', { reported: total.reported, total: total.runs })}
        </p>
      </div>
    </>
  )
}
