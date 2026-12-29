// Usage analytics page: timezone-aware daily spend & token breakdown across local agents or sidelit sessions.
import { AGENTS, type Agent } from '@shared/contract.ts'
import type { DailyAgentUsage, DailyUsageRow, ModelUsageSummary, UsageMeasurement } from '@shared/usage-rollup.ts'
import { Check, ChevronDown, Globe, RefreshCw, Settings2 } from 'lucide-react'
import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from 'react'
import { currentLocale, t } from '../i18n'
import { agentDisplayName, compactModel, compactNumber, formatClock, formatUsd, shortAgentName } from '../store/format'
import type { UsageStore, UsageTimeframe } from '../store/useUsage'
import { AgentMark } from './icons'
import { Button, Dot, Page, Segmented, Usd } from './kit'

export interface UsageViewProps extends UsageStore {
  hasSessions?: boolean
  localLogsLocked?: boolean
  onOpenSettings?: () => void
}

const AGENT_COLOR: Record<Agent, string> = {
  claude: 'var(--claude)',
  codex: 'var(--codex)',
  agy: 'var(--agy)',
}

const STACK_ORDER: readonly Agent[] = ['claude', 'codex', 'agy']

const COMMON_TIMEZONES = [
  'UTC',
  'America/Los_Angeles',
  'America/Denver',
  'America/Chicago',
  'America/New_York',
  'America/Sao_Paulo',
  'Europe/London',
  'Europe/Paris',
  'Europe/Berlin',
  'Asia/Dubai',
  'Asia/Kolkata',
  'Asia/Kathmandu',
  'Asia/Singapore',
  'Asia/Shanghai',
  'Asia/Tokyo',
  'Asia/Seoul',
  'Australia/Sydney',
  'Pacific/Auckland',
] as const

type ChartMetric = 'usd' | 'tokens'

function getAllTimeZones(): string[] {
  const supported = (Intl as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf
  if (typeof supported === 'function') {
    try {
      const list = supported('timeZone')
      if (list.length > 0) return list
    } catch {
      // Fall back to curated IANA list.
    }
  }
  return [...COMMON_TIMEZONES]
}

function utcOffsetLabel(timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      timeZoneName: 'shortOffset',
    }).formatToParts(Date.now())
    return parts.find((p) => p.type === 'timeZoneName')?.value ?? ''
  } catch {
    return ''
  }
}

function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone })
    return true
  } catch {
    return false
  }
}

function formatAxisDate(isoDate: string): string {
  const [y, m, d] = isoDate.split('-').map(Number)
  if (!y || !m || !d) return isoDate
  return new Intl.DateTimeFormat(currentLocale(), { month: 'short', day: 'numeric', timeZone: 'UTC' }).format(
    Date.UTC(y, m - 1, d),
  )
}

function formatTooltipDate(isoDate: string): string {
  const [y, m, d] = isoDate.split('-').map(Number)
  if (!y || !m || !d) return isoDate
  return new Intl.DateTimeFormat(currentLocale(), {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(Date.UTC(y, m - 1, d))
}

function niceAxisScale(maxValue: number, metric: ChartMetric): { maxVal: number; ticks: number[] } {
  const intervals = 4
  const rawStep = maxValue > 0 ? maxValue / intervals : metric === 'usd' ? 0.25 : 250
  const exponent = Math.floor(Math.log10(rawStep))
  const magnitude = 10 ** exponent
  const fraction = rawStep / magnitude
  const niceFraction = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 2.5 ? 2.5 : fraction <= 5 ? 5 : 10
  const step = niceFraction * magnitude
  const maxVal = step * intervals
  return { maxVal, ticks: [0, step, step * 2, step * 3, maxVal] }
}

function formatTickValue(value: number, metric: ChartMetric): string {
  if (value <= 0) return metric === 'usd' ? '$0' : '0'
  if (metric === 'tokens') return compactNumber(value)
  if (Number.isInteger(value)) return `$${value.toLocaleString('en-US')}`
  return `$${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

function formatCountLabel(measurement: UsageMeasurement, n: number): string {
  return t(measurement === 'requests' ? 'usage.requestsCount' : 'usage.turnsCount', { n })
}

function formatPlusUnpriced(measurement: UsageMeasurement, n: number): string {
  return t(measurement === 'requests' ? 'usage.plusUnpricedRequests' : 'usage.plusUnpricedTurns', { n })
}

function TimeZonePicker({
  selection,
  localTimeZone,
  effectiveTimeZone,
  onSelect,
}: {
  selection: string
  localTimeZone: string
  effectiveTimeZone: string
  onSelect: (tz: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const root = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const listId = useId()
  const allZones = useMemo(() => getAllTimeZones(), [])

  const invalidSelection = selection !== 'auto' && !isValidTimeZone(selection)

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) {
        setOpen(false)
        setQuery('')
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false)
        setQuery('')
      }
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  const filteredZones = useMemo(() => {
    const trimmed = query.trim().toLowerCase()
    if (!trimmed) {
      return [...new Set<string>([localTimeZone, ...COMMON_TIMEZONES])]
    }
    return allZones.filter((zone) => zone.toLowerCase().includes(trimmed)).slice(0, 60)
  }, [allZones, localTimeZone, query])

  const displayLabel =
    selection === 'auto' ? `${t('usage.timeZoneAuto')} (${localTimeZone})` : selection || effectiveTimeZone

  const choose = (next: string) => {
    onSelect(next)
    setOpen(false)
    setQuery('')
  }

  const commitTyped = () => {
    const trimmed = query.trim()
    if (!trimmed) return
    if (trimmed.toLowerCase() === 'auto') {
      choose('auto')
      return
    }
    const exact = allZones.find((z) => z.toLowerCase() === trimmed.toLowerCase())
    if (exact) choose(exact)
    else if (isValidTimeZone(trimmed)) choose(trimmed)
    else if (filteredZones.length === 1) choose(filteredZones[0])
  }

  return (
    <div ref={root} className="relative min-w-0">
      <button
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listId}
        aria-label={t('usage.timeZone')}
        onClick={() => {
          setOpen((prev) => !prev)
          setTimeout(() => inputRef.current?.focus(), 0)
        }}
        className="btn h-[36px] max-w-[260px] gap-2 rounded-[10px] border-[var(--line)] bg-[var(--surface)] px-3 text-[12px]"
      >
        <Globe size={13} className="shrink-0 text-[var(--ink-3)]" aria-hidden="true" />
        <span className="truncate font-mono text-[12px]">{displayLabel}</span>
        <ChevronDown
          size={13}
          className={`shrink-0 text-[var(--ink-3)] transition-transform ${open ? 'rotate-180' : ''}`}
          aria-hidden="true"
        />
      </button>

      {invalidSelection && (
        <p className="mt-1 text-[11px] text-[var(--warn)]" role="status">
          {t('usage.timeZoneFallback')}
        </p>
      )}

      {open && (
        <div className="floating absolute top-[calc(100%+6px)] right-0 z-30 w-[290px] max-w-[calc(100vw-32px)] p-1.5">
          <div className="p-1">
            <input
              ref={inputRef}
              type="text"
              value={query}
              spellCheck={false}
              aria-label={t('usage.timeZone')}
              placeholder={t('usage.timeZonePlaceholder')}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  commitTyped()
                }
              }}
              className="field font-mono"
            />
          </div>
          <div
            id={listId}
            role="listbox"
            aria-label={t('usage.timeZone')}
            className="quiet-scroll mt-1 max-h-[260px] overflow-x-hidden overflow-y-auto"
          >
            {!query.trim() && (
              <button
                type="button"
                role="option"
                aria-selected={selection === 'auto'}
                onClick={() => choose('auto')}
                className={`flex w-full cursor-pointer items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[12px] transition-colors hover:bg-[var(--hover)] ${selection === 'auto' ? 'bg-[var(--hover)] font-medium text-[var(--ink)]' : 'text-[var(--ink-2)]'}`}
              >
                <span className="grid size-3.5 shrink-0 place-items-center text-[var(--ink)]">
                  {selection === 'auto' && <Check size={13} aria-hidden="true" />}
                </span>
                <span className="min-w-0 flex-1 truncate">
                  {t('usage.timeZoneAuto')}{' '}
                  <span className="font-mono text-[11px] text-[var(--ink-3)]">({localTimeZone})</span>
                </span>
                <span className="shrink-0 font-mono text-[10px] text-[var(--ink-4)]">
                  {utcOffsetLabel(localTimeZone)}
                </span>
              </button>
            )}

            {filteredZones.map((zone) => {
              const selected = selection === zone
              return (
                <button
                  key={zone}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  onClick={() => choose(zone)}
                  className={`flex w-full cursor-pointer items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[12px] transition-colors hover:bg-[var(--hover)] ${selected ? 'bg-[var(--hover)] font-medium text-[var(--ink)]' : 'text-[var(--ink-2)]'}`}
                >
                  <span className="grid size-3.5 shrink-0 place-items-center text-[var(--ink)]">
                    {selected && <Check size={13} aria-hidden="true" />}
                  </span>
                  <span className="min-w-0 flex-1 truncate font-mono text-[11.5px]">{zone}</span>
                  <span className="shrink-0 font-mono text-[10px] text-[var(--ink-4)]">{utcOffsetLabel(zone)}</span>
                </button>
              )
            })}

            {filteredZones.length === 0 && (
              <p className="px-3 py-2 text-[11px] text-[var(--ink-3)]">{t('usage.timeZoneNoMatch')}</p>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

function KpiCard({ label, value, sub, warn }: { label: string; value: ReactNode; sub: string; warn?: boolean }) {
  return (
    <article className="card grid content-between gap-2 px-[18px] py-4">
      <span className="text-[11.5px] font-medium text-[var(--ink-3)]">{label}</span>
      <div className="text-[22px] leading-[1.15] font-semibold tracking-[-0.03em] text-[var(--ink)]">{value}</div>
      <p className={`truncate text-[11.5px] ${warn ? 'text-[var(--warn)]' : 'text-[var(--ink-3)]'}`} title={sub}>
        {sub}
      </p>
    </article>
  )
}

function DailyStackedChart({
  daily,
  measurement,
  metric,
  onMetricChange,
  loading,
}: {
  daily: DailyUsageRow[]
  measurement: UsageMeasurement
  metric: ChartMetric
  onMetricChange: (metric: ChartMetric) => void
  loading: boolean
}) {
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null)
  const hasAnyActivity = daily.some((row) => row.requests > 0)
  const activeAgents = useMemo(
    () => STACK_ORDER.filter((agent) => daily.some((row) => (row.byAgent[agent]?.requests ?? 0) > 0)),
    [daily],
  )
  const legendAgents = activeAgents.length > 0 ? activeAgents : STACK_ORDER

  const chartWidth = 860
  const chartHeight = 228
  const padTop = 14
  const padRight = 14
  const padBottom = 30
  const padLeft = 62
  const plotW = chartWidth - padLeft - padRight
  const plotH = chartHeight - padTop - padBottom

  const dayTotal = (row: DailyUsageRow) => (metric === 'usd' ? row.usd : row.totalTokens)
  const agentVal = (usage: DailyAgentUsage) => (metric === 'usd' ? usage.usd : usage.totalTokens)

  const maxRaw = daily.reduce((max, row) => Math.max(max, dayTotal(row)), 0)
  const { maxVal, ticks } = niceAxisScale(maxRaw, metric)

  const count = Math.max(1, daily.length)
  const stepX = plotW / count
  const barWidth = Math.max(4, Math.min(34, stepX * (count <= 10 ? 0.52 : 0.68)))

  const labelStep = count <= 8 ? 1 : count <= 16 ? 2 : Math.ceil(count / 7)
  const hoveredRow = hoveredIndex !== null ? (daily[hoveredIndex] ?? null) : null
  const hoveredAnchorPct = hoveredIndex !== null ? ((padLeft + (hoveredIndex + 0.5) * stepX) / chartWidth) * 100 : 50

  return (
    <section className="card px-5 py-4">
      <header className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
          <h2 className="text-[13px] font-semibold">{t('usage.chartTitle')}</h2>
          <div className="flex items-center gap-3 text-[11.5px] text-[var(--ink-2)]">
            {legendAgents.map((agent) => (
              <span key={agent} className="inline-flex items-center gap-1.5">
                <i
                  className="inline-block size-[7px] rounded-[2px]"
                  style={{ background: AGENT_COLOR[agent] }}
                  aria-hidden="true"
                />
                {shortAgentName(agent)}
              </span>
            ))}
          </div>
        </div>
        <fieldset
          aria-label={t('usage.chartTitle')}
          className="inline-flex h-[28px] gap-0.5 rounded-[8px] border border-[var(--line)] bg-[var(--inset)] p-[2px]"
        >
          {(['usd', 'tokens'] as const).map((mode) => {
            const active = metric === mode
            return (
              <button
                key={mode}
                type="button"
                aria-pressed={active}
                onClick={() => onMetricChange(mode)}
                className={`cursor-pointer rounded-[6px] px-2.5 text-[11.5px] font-medium transition-colors ${active ? 'bg-[var(--raised)] text-[var(--ink)] shadow-[inset_0_0_0_1px_var(--line)]' : 'text-[var(--ink-3)] hover:text-[var(--ink)]'}`}
              >
                {t(mode === 'usd' ? 'usage.chartMetricUsd' : 'usage.chartMetricTokens')}
              </button>
            )
          })}
        </fieldset>
      </header>

      {loading && !hasAnyActivity ? (
        <div className="grid h-[228px] place-items-center">
          <div className="flex flex-col items-center gap-2 text-[12px] text-[var(--ink-3)]">
            <div className="skeleton w-[180px]" />
            <span>{t('usage.chartLoading')}</span>
          </div>
        </div>
      ) : !hasAnyActivity ? (
        <div className="grid h-[200px] place-items-center rounded-[8px] border border-dashed border-[var(--line)] text-[12px] text-[var(--ink-3)]">
          {t('usage.chartEmpty')}
        </div>
      ) : (
        <div className="relative">
          <svg
            viewBox={`0 0 ${chartWidth} ${chartHeight}`}
            className="block h-auto w-full overflow-visible select-none"
            aria-hidden="true"
          >
            {ticks.map((tick) => {
              const y = padTop + plotH - (tick / maxVal) * plotH
              return (
                <g key={tick}>
                  <line
                    x1={padLeft}
                    x2={chartWidth - padRight}
                    y1={y}
                    y2={y}
                    stroke={tick === 0 ? 'var(--line-strong)' : 'var(--line)'}
                    strokeWidth="1"
                  />
                  <text
                    x={padLeft - 10}
                    y={y + 3.5}
                    textAnchor="end"
                    fill="var(--ink-4)"
                    fontSize="11"
                    className="font-mono"
                  >
                    {formatTickValue(tick, metric)}
                  </text>
                </g>
              )
            })}

            {daily.map((row, index) => {
              const slotX = padLeft + index * stepX
              const barX = slotX + (stepX - barWidth) / 2
              const hovered = hoveredIndex === index

              const segments = STACK_ORDER.map((agent) => {
                const entry = row.byAgent[agent]
                const val = entry ? agentVal(entry) : 0
                return { agent, val }
              }).filter((seg) => seg.val > 0)

              let cursorY = padTop + plotH
              const showLabel = index === 0 || index === daily.length - 1 || index % labelStep === 0

              return (
                <g key={row.date}>
                  <rect
                    x={slotX}
                    y={padTop}
                    width={stepX}
                    height={plotH}
                    rx="4"
                    fill={hovered ? 'var(--hover)' : 'transparent'}
                  />

                  {segments.map((seg, segIdx) => {
                    const segH = Math.max(2, (seg.val / maxVal) * plotH)
                    cursorY -= segH
                    const isTop = segIdx === segments.length - 1
                    return (
                      <rect
                        key={seg.agent}
                        x={barX}
                        y={cursorY}
                        width={barWidth}
                        height={segH}
                        rx={isTop ? 2 : 0}
                        fill={AGENT_COLOR[seg.agent]}
                        opacity={hoveredIndex === null || hovered ? 0.92 : 0.42}
                        className="transition-opacity duration-[140ms]"
                      />
                    )
                  })}

                  {metric === 'usd' && segments.length === 0 && row.requests > 0 && (
                    <rect
                      x={barX}
                      y={padTop + plotH - 3}
                      width={barWidth}
                      height={3}
                      rx="1"
                      fill="var(--ink-4)"
                      opacity={hoveredIndex === null || hovered ? 0.75 : 0.35}
                    />
                  )}

                  {showLabel && (
                    <text
                      x={slotX + stepX / 2}
                      y={chartHeight - 8}
                      textAnchor="middle"
                      fill={hovered ? 'var(--ink)' : 'var(--ink-4)'}
                      fontSize="11"
                    >
                      {formatAxisDate(row.date)}
                    </text>
                  )}
                </g>
              )
            })}
          </svg>

          <div
            className="absolute grid"
            style={{
              left: `${(padLeft / chartWidth) * 100}%`,
              right: `${(padRight / chartWidth) * 100}%`,
              top: `${(padTop / chartHeight) * 100}%`,
              bottom: `${(padBottom / chartHeight) * 100}%`,
              gridTemplateColumns: `repeat(${daily.length}, minmax(0, 1fr))`,
            }}
          >
            {daily.map((row, index) => (
              <button
                key={row.date}
                type="button"
                aria-label={`${row.date}: ${row.unpricedRequests === row.requests && row.requests > 0 ? t('usage.unpriced') : formatUsd(row.usd)}, ${t('usage.tokensLabel', { count: compactNumber(row.totalTokens) })}`}
                onMouseEnter={() => setHoveredIndex(index)}
                onMouseLeave={() => setHoveredIndex((cur) => (cur === index ? null : cur))}
                onFocus={() => setHoveredIndex(index)}
                onBlur={() => setHoveredIndex((cur) => (cur === index ? null : cur))}
                onClick={() => setHoveredIndex((cur) => (cur === index ? null : index))}
                className="h-full w-full cursor-pointer rounded-[4px] bg-transparent"
              />
            ))}
          </div>

          {hoveredRow && (
            <div
              role="status"
              style={{
                left: `clamp(12px, calc(${hoveredAnchorPct}% - 115px), calc(100% - 242px))`,
              }}
              className="floating pointer-events-none absolute top-2 z-20 w-[230px] px-3 py-2.5 text-[12px]"
            >
              <div className="flex items-baseline justify-between gap-2 border-b border-[var(--line)] pb-1.5">
                <strong className="text-[12px] font-semibold text-[var(--ink)]">
                  {formatTooltipDate(hoveredRow.date)}
                </strong>
                <span className="font-mono text-[11px] text-[var(--ink-3)]">
                  {formatCountLabel(measurement, hoveredRow.requests)}
                </span>
              </div>

              {hoveredRow.requests === 0 ? (
                <p className="pt-2 text-[11.5px] text-[var(--ink-3)]">{t('usage.noActivity')}</p>
              ) : (
                <>
                  <div className="mt-1.5 space-y-1">
                    {STACK_ORDER.map((agent) => {
                      const entry = hoveredRow.byAgent[agent]
                      if (!entry || entry.requests === 0) return null
                      const allUnpriced = entry.unpricedRequests === entry.requests
                      return (
                        <div key={agent} className="flex items-center justify-between gap-2 text-[11.5px]">
                          <span className="flex min-w-0 items-center gap-1.5 text-[var(--ink-2)]">
                            <AgentMark agent={agent} size={13} />
                            <span className="truncate">{shortAgentName(agent)}</span>
                          </span>
                          <span className="flex shrink-0 items-center gap-2 font-mono text-[11px]">
                            <span className="text-[var(--ink-3)]">{compactNumber(entry.totalTokens)}</span>
                            <span className="font-medium text-[var(--ink)]">
                              {allUnpriced ? t('usage.unpriced') : <Usd value={entry.usd} />}
                            </span>
                          </span>
                        </div>
                      )
                    })}
                  </div>

                  <div className="mt-2 flex items-center justify-between border-t border-[var(--line)] pt-1.5 text-[11.5px]">
                    <span className="text-[var(--ink-3)]">
                      {t('usage.tokensLabel', { count: compactNumber(hoveredRow.totalTokens) })}
                    </span>
                    <strong className="font-semibold text-[var(--ink)]">
                      {hoveredRow.unpricedRequests === hoveredRow.requests ? (
                        <span className="text-[var(--warn)]">{t('usage.unpriced')}</span>
                      ) : (
                        <Usd value={hoveredRow.usd} />
                      )}
                    </strong>
                  </div>

                  {hoveredRow.unpricedRequests > 0 && hoveredRow.unpricedRequests < hoveredRow.requests && (
                    <p className="mt-1 text-[10.5px] text-[var(--warn)]">
                      {formatPlusUnpriced(measurement, hoveredRow.unpricedRequests)}
                    </p>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  )
}

function AgentTable({
  agents,
  totalUsd,
  measurement,
  loading,
  footnote,
}: {
  agents: DailyAgentUsage[]
  totalUsd: number
  measurement: UsageMeasurement
  loading?: boolean
  footnote?: string
}) {
  const countCol = t(measurement === 'requests' ? 'usage.colRequests' : 'usage.colTurns')
  return (
    <section className="card overflow-hidden">
      <header className="flex min-h-[48px] items-center justify-between border-b border-[var(--line)] px-5 py-2.5">
        <h2 className="text-[13px] font-semibold">{t('usage.agentsHeading')}</h2>
        <span className="text-[11px] text-[var(--ink-3)]">
          {agents.length} / {AGENTS.length}
        </span>
      </header>

      {agents.length === 0 ? (
        <p className="px-5 py-6 text-[12px] text-[var(--ink-3)]">
          {loading ? t('usage.chartLoading') : t('usage.emptyTable')}
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[560px] text-[12px]">
            <thead>
              <tr className="border-b border-[var(--line)] text-[11px] text-[var(--ink-3)] [&>th]:px-4 [&>th]:py-2 [&>th]:text-right [&>th]:font-normal first:[&>th]:pl-5 first:[&>th]:text-left last:[&>th]:pr-5">
                <th scope="col">{t('usage.colAgent')}</th>
                <th scope="col">{countCol}</th>
                <th scope="col">{t('usage.colFreshInput')}</th>
                <th scope="col">{t('usage.colCached')}</th>
                <th scope="col">{t('usage.colOutput')}</th>
                <th scope="col">{t('usage.colSaved')}</th>
                <th scope="col">{t('usage.colValue')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--line)]">
              {agents.map((row) => {
                const allUnpriced = row.requests > 0 && row.unpricedRequests === row.requests
                const share = totalUsd > 0 ? Math.max(0, Math.min(100, (row.usd / totalUsd) * 100)) : 0
                return (
                  <tr
                    key={row.agent}
                    className="transition-colors hover:bg-[var(--hover)] [&>td]:px-4 [&>td]:py-2.5 [&>td]:text-right [&>td]:text-[var(--ink-2)] last:[&>td]:pr-5"
                  >
                    <th scope="row" className="py-2.5 pr-4 pl-5 text-left font-medium text-[var(--ink)]">
                      <div className="flex items-center gap-2.5">
                        <AgentMark agent={row.agent} size={16} />
                        <div className="min-w-0 flex-1">
                          <span className="block truncate">{agentDisplayName(row.agent)}</span>
                          {totalUsd > 0 && (
                            <div className="mt-1 h-[2px] w-[72px] overflow-hidden rounded-full bg-[var(--line)]">
                              <div
                                className="h-full rounded-full"
                                style={{ width: `${share}%`, background: AGENT_COLOR[row.agent] }}
                              />
                            </div>
                          )}
                        </div>
                      </div>
                    </th>
                    <td className="font-mono">{row.requests.toLocaleString()}</td>
                    <td className="font-mono">{compactNumber(row.freshInputTokens)}</td>
                    <td className="font-mono">{compactNumber(row.cachedInputTokens)}</td>
                    <td className="font-mono">{compactNumber(row.outputTokens)}</td>
                    <td className="font-mono">{row.cacheSavingsUsd > 0 ? <Usd value={row.cacheSavingsUsd} /> : '–'}</td>
                    <td className="font-mono font-medium text-[var(--ink)]">
                      {allUnpriced ? (
                        <span className="tag" data-tone="warn">
                          {t('usage.unpriced')}
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1.5">
                          <Usd value={row.usd} />
                          {row.unpricedRequests > 0 && (
                            <span
                              className="tag tag-micro"
                              data-tone="warn"
                              title={formatPlusUnpriced(measurement, row.unpricedRequests)}
                            >
                              +{row.unpricedRequests}
                            </span>
                          )}
                        </span>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
      {footnote && (
        <p className="border-t border-[var(--line)] px-5 py-2.5 text-[11px] text-[var(--ink-3)]">{footnote}</p>
      )}
    </section>
  )
}

function ModelTable({
  models,
  measurement,
  loading,
}: {
  models: ModelUsageSummary[]
  measurement: UsageMeasurement
  loading?: boolean
}) {
  const countCol = t(measurement === 'requests' ? 'usage.colRequests' : 'usage.colTurns')
  return (
    <section className="card overflow-hidden">
      <header className="flex min-h-[48px] items-center justify-between border-b border-[var(--line)] px-5 py-2.5">
        <h2 className="text-[13px] font-semibold">{t('usage.modelsHeading')}</h2>
        <span className="text-[11px] text-[var(--ink-3)]">{t('usage.modelsCount', { n: models.length })}</span>
      </header>

      {models.length === 0 ? (
        <p className="px-5 py-6 text-[12px] text-[var(--ink-3)]">
          {loading ? t('usage.chartLoading') : t('usage.emptyTable')}
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[600px] text-[12px]">
            <thead>
              <tr className="border-b border-[var(--line)] text-[11px] text-[var(--ink-3)] [&>th]:px-4 [&>th]:py-2 [&>th]:text-right [&>th]:font-normal first:[&>th]:pl-5 first:[&>th]:text-left last:[&>th]:pr-5">
                <th scope="col">{t('usage.colModel')}</th>
                <th scope="col">{countCol}</th>
                <th scope="col">{t('usage.colFreshInput')}</th>
                <th scope="col">{t('usage.colCached')}</th>
                <th scope="col">{t('usage.colOutput')}</th>
                <th scope="col">{t('usage.colValue')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--line)]">
              {models.map((row) => (
                <tr
                  key={`${row.agent}:${row.model}`}
                  className="transition-colors hover:bg-[var(--hover)] [&>td]:px-4 [&>td]:py-2.5 [&>td]:text-right [&>td]:text-[var(--ink-2)] last:[&>td]:pr-5"
                >
                  <th scope="row" className="py-2.5 pr-4 pl-5 text-left font-medium text-[var(--ink)]">
                    <span className="flex min-w-0 items-center gap-2">
                      <AgentMark agent={row.agent} size={15} />
                      <span className="truncate font-mono text-[12px]" title={row.model}>
                        {compactModel(row.model)}
                      </span>
                    </span>
                  </th>
                  <td className="font-mono">{row.requests.toLocaleString()}</td>
                  <td className="font-mono">{compactNumber(row.freshInputTokens)}</td>
                  <td className="font-mono">{compactNumber(row.cachedInputTokens)}</td>
                  <td className="font-mono">{compactNumber(row.outputTokens)}</td>
                  <td className="font-mono font-medium text-[var(--ink)]">
                    {row.usd === null ? (
                      <span className="tag" data-tone="warn">
                        {t('usage.unpriced')}
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1.5">
                        <Usd value={row.usd} />
                        {row.unpricedRequests > 0 && (
                          <span
                            className="tag tag-micro"
                            data-tone="warn"
                            title={formatPlusUnpriced(measurement, row.unpricedRequests)}
                          >
                            +{row.unpricedRequests}
                          </span>
                        )}
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  )
}

export function UsageView({
  localLogsEnabled,
  hasSessions = true,
  localLogsLocked = false,
  source,
  loading,
  scanning,
  error,
  partial,
  coverage,
  warnings,
  scannedAt,
  timeframe,
  setTimeframe,
  timeZoneSelection,
  setTimeZoneSelection,
  localTimeZone,
  effectiveTimeZone,
  rollup,
  refresh,
  onOpenSettings,
}: UsageViewProps) {
  const [chartMetric, setChartMetric] = useState<ChartMetric>('usd')
  const { totals, daily, byAgent, byModel, measurement } = rollup
  const busy = loading || scanning
  const initialScan = busy && !scannedAt
  const standaloneDisabled = !localLogsEnabled && !hasSessions

  const allUnpriced = totals.requests > 0 && totals.unpricedRequests === totals.requests
  const cacheHitPct =
    totals.inputTokens > 0 && totals.cachedInputTokens > 0
      ? Math.min(100, Math.round((totals.cachedInputTokens / totals.inputTokens) * 100))
      : null

  const skippedFiles = Object.values(coverage).reduce((sum, cov) => sum + (cov?.filesSkipped ?? 0), 0)
  const filesRemaining = Object.values(coverage).reduce((sum, cov) => sum + (cov?.filesRemaining ?? 0), 0)
  const rowsWithoutTokens = Object.values(coverage).reduce((sum, cov) => sum + (cov?.rowsWithoutTokens ?? 0), 0)

  const valueSub =
    totals.unpricedRequests > 0
      ? t(measurement === 'requests' ? 'usage.exclUnpricedRequests' : 'usage.exclUnpricedTurns', {
          n: totals.unpricedRequests,
        })
      : t('usage.kpiValueNote')
  const tokensSub = t('usage.kpiTokensSub', {
    fresh: compactNumber(totals.freshInputTokens),
    output: compactNumber(totals.outputTokens),
    cached: compactNumber(totals.cachedInputTokens),
  })
  const cacheSub = cacheHitPct !== null ? t('usage.kpiCacheHit', { pct: cacheHitPct }) : t('usage.kpiNoCache')
  const activityLabel = t(measurement === 'requests' ? 'usage.kpiRequests' : 'usage.kpiTurns')
  const activitySub =
    timeframe > 0
      ? t('usage.activeDaysOf', { n: totals.activeDays, total: timeframe })
      : t('usage.activeDays', { n: totals.activeDays })

  const timeframeKey = String(timeframe) as '7' | '30' | '0'
  const handleTimeframe = (next: '7' | '30' | '0') => setTimeframe(Number(next) as UsageTimeframe)

  const progressNotice =
    partial || filesRemaining > 0
      ? scanning
        ? filesRemaining > 0
          ? t('usage.scanningRemaining', { n: filesRemaining })
          : t('usage.scanningMore')
        : filesRemaining > 0
          ? t('usage.partialRemaining', { n: filesRemaining })
          : t('usage.partialNote')
      : null

  const warningNotes = [...(skippedFiles > 0 ? [t('usage.skippedFiles', { n: skippedFiles })] : []), ...warnings]
  const missingTokensFootnote =
    rowsWithoutTokens > 0 ? t('usage.rowsWithoutTokens', { n: rowsWithoutTokens }) : undefined

  return (
    <Page
      title={t('usage.title')}
      action={
        <div className="flex shrink-0 items-center gap-2">
          <span className="tag h-[24px] px-2 text-[11px]">
            {standaloneDisabled
              ? t('usage.localLogsOffBadge')
              : t(source === 'local-logs' ? 'usage.sourceLocalLogs' : 'usage.sourceSidelit')}
          </span>
          {scanning && (
            <span className="tag h-[24px] gap-1.5 px-2 text-[11px]">
              <i className="led" />
              {t('usage.scanningBadge')}
            </span>
          )}
          {partial && !scanning && (
            <span className="tag h-[24px] px-2 text-[11px]" data-tone="warn">
              {t('usage.partialBadge')}
            </span>
          )}
        </div>
      }
    >
      {standaloneDisabled ? (
        <div className="grid max-w-[1080px] grid-cols-[minmax(0,1fr)] gap-4">
          <section className="card grid gap-3 px-6 py-7">
            <h2 className="text-[14px] font-semibold text-[var(--ink)]">{t('usage.disabledTitle')}</h2>
            <p className="max-w-[60ch] text-[12.5px] leading-[1.6] text-[var(--ink-2)]">
              {t(localLogsLocked ? 'usage.disabledLockedBody' : 'usage.disabledBody')}
            </p>
            {!localLogsLocked && onOpenSettings && (
              <div className="pt-1">
                <Button onClick={onOpenSettings}>
                  <Settings2 size={13} aria-hidden="true" />
                  {t('usage.openSettings')}
                </Button>
              </div>
            )}
          </section>
        </div>
      ) : (
        <div className="grid max-w-[1080px] grid-cols-[minmax(0,1fr)] gap-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-3">
              <Segmented
                label={t('usage.timeframe')}
                value={timeframeKey}
                onChange={handleTimeframe}
                options={{
                  '7': t('usage.range7d'),
                  '30': t('usage.range30d'),
                  '0': t('usage.rangeAll'),
                }}
              />
              {scannedAt && (
                <span className="flex items-center gap-1.5 text-[11.5px] text-[var(--ink-3)]">
                  <span>{t('usage.scannedAt', { time: formatClock(scannedAt) })}</span>
                  <Dot />
                  <span className="font-mono text-[11px]">{effectiveTimeZone}</span>
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <TimeZonePicker
                selection={timeZoneSelection}
                localTimeZone={localTimeZone}
                effectiveTimeZone={effectiveTimeZone}
                onSelect={setTimeZoneSelection}
              />
              {localLogsEnabled && (
                <Button disabled={busy} onClick={refresh} className="h-[36px] rounded-[10px] border-[var(--line)] px-3">
                  <RefreshCw size={13} className={busy ? 'animate-spin' : ''} aria-hidden="true" />
                  {t(busy ? 'usage.refreshing' : 'usage.refresh')}
                </Button>
              )}
            </div>
          </div>

          {!localLogsEnabled && (
            <div className="card flex flex-wrap items-center justify-between gap-3 px-5 py-3.5">
              <div className="min-w-0 flex-1">
                <p className="text-[12.5px] font-medium text-[var(--ink)]">{t('usage.optInTitle')}</p>
                <p className="mt-0.5 text-[12px] text-[var(--ink-2)]">{t('usage.optInBody')}</p>
              </div>
              {onOpenSettings && (
                <Button onClick={onOpenSettings}>
                  <Settings2 size={13} aria-hidden="true" />
                  {t('usage.openSettings')}
                </Button>
              )}
            </div>
          )}

          {error && (
            <p className="note" data-tone="bad" role="alert">
              {error}
            </p>
          )}
          {progressNotice && (
            <div className="note flex items-center gap-2" role="status">
              {scanning && <i className="led" />}
              <span>{progressNotice}</span>
            </div>
          )}
          {warningNotes.length > 0 && (
            <div className="note" data-tone="warn" role="status">
              {warningNotes.join(' · ')}
            </div>
          )}

          <div className="grid grid-cols-1 gap-[10px] sm:grid-cols-2 lg:grid-cols-4">
            <KpiCard
              label={t('usage.kpiValue')}
              value={
                initialScan ? (
                  <span className="text-[var(--ink-4)]">—</span>
                ) : allUnpriced ? (
                  <span className="text-[18px] text-[var(--warn)]">{t('usage.unpriced')}</span>
                ) : (
                  <Usd value={totals.usd} />
                )
              }
              sub={initialScan ? t('usage.chartLoading') : valueSub}
              warn={!initialScan && totals.unpricedRequests > 0}
            />
            <KpiCard
              label={t('usage.kpiTokens')}
              value={initialScan ? <span className="text-[var(--ink-4)]">—</span> : compactNumber(totals.totalTokens)}
              sub={initialScan ? '—' : tokensSub}
            />
            <KpiCard
              label={t('usage.kpiCacheSavings')}
              value={
                initialScan ? <span className="text-[var(--ink-4)]">—</span> : <Usd value={totals.cacheSavingsUsd} />
              }
              sub={initialScan ? '—' : cacheSub}
            />
            <KpiCard
              label={activityLabel}
              value={initialScan ? <span className="text-[var(--ink-4)]">—</span> : totals.requests.toLocaleString()}
              sub={initialScan ? '—' : activitySub}
            />
          </div>

          <DailyStackedChart
            daily={daily}
            measurement={measurement}
            metric={chartMetric}
            onMetricChange={setChartMetric}
            loading={busy}
          />

          <AgentTable
            agents={byAgent}
            totalUsd={totals.usd}
            measurement={measurement}
            loading={initialScan}
            footnote={missingTokensFootnote}
          />
          <ModelTable models={byModel} measurement={measurement} loading={initialScan} />

          <p className="px-1 text-[11px] leading-[1.55] text-pretty text-[var(--ink-3)]">{t('usage.disclaimer')}</p>
        </div>
      )}
    </Page>
  )
}
