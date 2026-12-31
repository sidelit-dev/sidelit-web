// One card of the stream: a round with a lane per agent, or a session's consecutive turns joined into one thread.
import type { Session } from '@shared/contract.ts'
import { type Round, type Run, roundHeadline, sessionKey, sessionRuns } from '@shared/main-sessions.ts'
import { cacheHitPercent } from '@shared/pricing.ts'
import { ChevronRight, Columns3, CornerDownRight, GitBranch, Square } from 'lucide-react'
import { type CSSProperties, type MouseEvent, memo } from 'react'
import { t } from '../i18n'
import {
  agentDisplayName,
  compactModel,
  durationMs,
  formatClock,
  formatDuration,
  formatRelativeTime,
  runStatus,
} from '../store/format'
import { EffortGauge } from './EffortGauge'
import { AgentMark } from './icons'
import { Button, Dot, EnvTag, StatusMark, Usd } from './kit'

const MINUTE = 60_000
/** A running track is drawn on a scale that grows in steps, so that its playhead has somewhere to go. */
const SCALE_STEP = 5 * MINUTE

export const laneId = ({ session, n }: Run) => `run-${sessionKey(session)}.${n}`

/** Joins rounds, newest first, that do nothing but continue the session of the round before them. */
export function threadRounds(rounds: Round[]): Round[][] {
  const cards: Round[][] = []
  for (const round of rounds) {
    const card = cards.at(-1)
    const newer = card?.at(-1)
    if (card && newer?.runs.length === 1 && round.runs.length === 1 && newer.runs[0].continuedFrom === round.number)
      card.push(round)
    else cards.push([round])
  }
  return cards
}

export const cardTitle = (rounds: Round[]) => (rounds.length > 1 ? rounds[0].title : roundHeadline(rounds[0]))

/** How long the same session had already worked before this turn. */
const priorMs = (run: Run, now: number) =>
  sessionRuns(run.session)
    .filter(({ n }) => n < run.n)
    .reduce((sum, earlier) => sum + durationMs(earlier, now), 0)

/** Its own button inside a card that is clickable as a whole. */
const alone = (act: () => void) => (event: MouseEvent) => {
  event.stopPropagation()
  act()
}

export function StopButton({ session, onStop }: { session: Session; onStop: (session: Session) => void }) {
  if (session.origin === 'native' || session.canStop === false) return null
  return (
    <Button
      aria-label={`${t('stage.stop')} ${agentDisplayName(session.agent)}`}
      onClick={alone(() => onStop(session))}
      className="btn-small btn-danger text-[var(--ink-2)]! hover:text-[var(--bad)]!"
    >
      <Square size={7} fill="currentColor" />
      {t('stage.stop')}
    </Button>
  )
}

interface LaneProps {
  round: Round
  run: Run
  now: number
  /** The longest lane of the card; every track is drawn against it. */
  scale: number
  /** Named under the model when the card has no heading of its own. */
  title?: string
  /** Shown per lane when the card holds more than one round. */
  numbered: boolean
  /** The turn this one continues is the neighboring lane. */
  linked: boolean
  selected: boolean
  childCount?: number
  onInspect: (round: Round, run: Run) => void
  onDrillDown?: (selfKey: string) => void
  onStop?: (session: Session) => void
}

function Track({ run, now, scale }: Pick<LaneProps, 'run' | 'now' | 'scale'>) {
  const prior = priorMs(run, now)
  const end = run.running ? t('state.running') : formatClock(run.endedAt ?? run.updatedAt)
  const style = {
    '--offset': `${(prior / scale) * 100}%`,
    '--length': `${(durationMs(run, now) / scale) * 100}%`,
  } as CSSProperties
  return (
    <span
      className="track"
      style={style}
      title={`${formatClock(run.startedAt)} – ${end} · ${formatRelativeTime(run.updatedAt)}`}
    >
      {prior > 0 && <i className="history" />}
      <span className="trail">
        <i className="sweep" />
        {run.tone === 'live' && <i className="halo" />}
      </span>
    </span>
  )
}

function Lane({
  round,
  run,
  now,
  scale,
  title,
  numbered,
  linked,
  selected,
  childCount = 0,
  onInspect,
  onDrillDown,
  onStop,
}: LaneProps) {
  const { session, running, tools, usage, model, cost, tone, n } = run
  const { agent, effort } = session
  const name = agentDisplayName(agent)
  const status = runStatus(run)
  const cached = cacheHitPercent(usage)
  const shownName = model ? compactModel(model) : name
  const canStopRun = session.origin !== 'native' && session.canStop !== false
  return (
    // The model name is the button that keyboards and screen readers use; the lane only enlarges it for the pointer.
    // biome-ignore lint/a11y/noStaticElementInteractions: see above
    // biome-ignore lint/a11y/useKeyWithClickEvents: see above
    <div
      className="lane"
      data-agent={agent}
      data-live={tone === 'live' || undefined}
      data-linked={linked || undefined}
      data-selected={selected || undefined}
      onClick={alone(() => {
        // Focus moves here first, so that closing the conversation can hand it back.
        document.getElementById(laneId(run))?.focus({ preventScroll: true })
        onInspect(round, run)
      })}
    >
      <span className="round-no">{numbered && `#${round.number}`}</span>
      <AgentMark agent={agent} />
      <div className="min-w-0 pr-4 whitespace-nowrap">
        <div className="flex items-center gap-[10px] text-[var(--ink-2)]">
          <button
            id={laneId(run)}
            type="button"
            title={model}
            aria-label={`${shownName} · #${round.number} ${title ?? ''} · ${name} · ${status.label}`}
            aria-current={selected || undefined}
            className="row-button min-w-0 cursor-pointer truncate font-mono text-[12.5px] leading-[18px] font-medium tracking-[-0.022em] text-[var(--ink)]"
          >
            {shownName}
          </button>
          <EffortGauge effort={effort} />
        </div>
        <div className="flex items-center gap-[6px] text-[12px] leading-[16px] text-[var(--ink-3)]">
          <span className="truncate" title={title}>
            {title ?? (n > 1 || linked || numbered ? `${t('stage.turn', { n })} · ${name}` : name)}
          </span>
          <EnvTag session={session} />
        </div>
      </div>
      <div className="lane-timing">
        <Track run={run} now={now} scale={scale} />
        <div className="lane-facts">
          <span className="font-medium text-[var(--ink-2)]">{formatDuration(durationMs(run, now))}</span>
          {tools > 0 && (
            <>
              <Dot />
              <span>{t('session.stepsCount', { n: tools })}</span>
            </>
          )}
          {cached !== null && (
            <>
              <Dot />
              <span className="truncate">{t('metrics.cached', { pct: cached })}</span>
            </>
          )}
          {childCount > 0 && session.selfKey && onDrillDown && (
            <>
              <Dot />
              <button
                type="button"
                onClick={alone(() => session.selfKey && onDrillDown(session.selfKey))}
                className="inline-flex cursor-pointer items-center gap-0.5 rounded-[5px] border border-[var(--line)] px-1.5 py-px text-[11px] font-medium text-[var(--ink-2)] transition-colors hover:border-[var(--line-strong)] hover:bg-[var(--hover)] hover:text-[var(--ink)]"
              >
                <GitBranch size={10} aria-hidden="true" />
                {t('stage.subSessions', { n: childCount })}
                <ChevronRight size={10} aria-hidden="true" />
              </button>
            </>
          )}
          {tone !== 'good' && (
            <span className="ml-auto shrink-0">
              <StatusMark status={status} />
            </span>
          )}
        </div>
      </div>
      <div className="lane-cost">
        {cost ? <Usd value={cost.usd} /> : usage ? <span title={t('session.unpriced')}>–</span> : null}
        {running && onStop && canStopRun && <StopButton session={session} onStop={onStop} />}
      </div>
    </div>
  )
}

export interface LedgerRoundProps extends Pick<LaneProps, 'onInspect' | 'onDrillDown' | 'onStop'> {
  /** In the order they are shown. */
  rounds: Round[]
  /** Moves only while the card runs, so that finished ones sit out the live ticks. */
  now: number
  /** An earlier card has the same title, so this one recedes. */
  echo: boolean
  focused: boolean
  /** The run in the conversation, when it was opened from this card. */
  selected?: string
  /** Number of nested child rounds owned by a run's `selfKey`, enabling 1-level drill-down. */
  childCounts?: ReadonlyMap<string, number>
}

export const LedgerRound = memo(function LedgerRound(props: LedgerRoundProps) {
  const { rounds, now, echo, focused, selected, childCounts, onInspect, onDrillDown, onStop } = props
  const lanes = rounds.flatMap((round) => round.runs.map((run) => ({ round, run })))
  const [{ round: first, run: opening }] = lanes
  const thread = rounds.length > 1
  const oldest = Math.min(...rounds.map((round) => round.number))
  const headed = lanes.length > 1 || opening.continuedFrom !== null
  const title = cardTitle(rounds)

  const longest = Math.max(1, ...lanes.map(({ run }) => priorMs(run, now) + durationMs(run, now)))
  const running = lanes.some(({ run }) => run.running)
  const scale = running ? Math.ceil((longest + MINUTE) / SCALE_STEP) * SCALE_STEP : longest

  const kind = thread
    ? `${t('flow.resumed')} · ${t('flow.turns', { n: rounds.length })}`
    : first.runs.length > 1
      ? `${t('flow.parallel')} · ${first.runs.length}`
      : `${t('flow.resumed')} · #${opening.continuedFrom}`
  const KindIcon = first.runs.length > 1 ? Columns3 : CornerDownRight

  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: every lane has its own button
    <li
      data-selected={selected !== undefined || undefined}
      data-focused={focused || undefined}
      className={`round card ${headed ? '' : 'round-single'}`}
      onClick={() => onInspect(first, opening)}
    >
      {headed && (
        <div className="round-head" data-echo={echo || undefined}>
          <span className="round-no">
            {thread
              ? `#${rounds[0].number} ${rounds.length > 2 ? '…' : '+'} #${rounds.at(-1)?.number}`
              : `#${first.number}`}
          </span>
          <h2 title={title}>{title}</h2>
          <span className="flex shrink-0 items-center gap-[5px] text-[11.5px] text-[var(--ink-4)]">
            <KindIcon size={13} aria-hidden="true" />
            {kind}
          </span>
          {lanes.length > 1 && lanes.some(({ run }) => run.cost) && (
            <span className="ml-auto text-[14px] font-semibold">
              <Usd value={rounds.reduce((sum, round) => sum + round.estimatedUsd, 0)} />
            </span>
          )}
        </div>
      )}
      {lanes.map(({ round, run }) => (
        <Lane
          key={laneId(run)}
          round={round}
          run={run}
          now={now}
          scale={scale}
          title={headed ? undefined : title}
          numbered={thread || !headed}
          linked={thread && round.number !== oldest}
          selected={selected === laneId(run)}
          childCount={run.session.selfKey ? (childCounts?.get(run.session.selfKey) ?? 0) : 0}
          onInspect={onInspect}
          onDrillDown={onDrillDown}
          onStop={onStop}
        />
      ))}
    </li>
  )
})
