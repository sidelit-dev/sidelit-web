// Right Collaboration Rail & Modal: compact stream cards, read-only Swarm Board, and in-place worker drill-in.
import type { Session, SwarmMember, SwarmSnapshot } from '@shared/contract.ts'
import {
  briefHeadline,
  type MainSession,
  needsAttention,
  type Round,
  type Run,
  sessionKey,
  sessionRuns,
} from '@shared/main-sessions.ts'
import { describeCall } from '@shared/tool-calls.ts'
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  CircleAlert,
  Maximize2,
  Minimize2,
  PanelRightClose,
  Target,
  X,
} from 'lucide-react'
import { useReducedMotion } from 'motion/react'
import { type MouseEvent, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { currentLocale, t } from '../i18n'
import { agentDisplayName, compactModel, durationMs, formatAge, formatDuration, runStatus } from '../store/format'
import type { AppStore } from '../store/useAppStore'
import type { LogEntry, SwarmEntry } from '../store/useTranscripts'
import { ChatThread } from './ChatThread'
import { EffortGauge } from './EffortGauge'
import { SessionFacts } from './Inspector'
import { AgentMark } from './icons'
import { IconButton, StatusMark, Usd } from './kit'
import { cardTitle, threadRounds } from './LedgerRound'
import type { OnOpenLink } from './Markdown'
import { SwarmBoard } from './SwarmBoard'

const LOAD_DELAY_MS = 120
const LEAVE: KeyframeAnimationOptions = { duration: 140, easing: 'ease-in', fill: 'forwards' }

export type RailView = 'stream' | 'board'

export interface TrailEntry {
  session: Session
  turn?: number
}

export interface CollaborationRailProps {
  session: MainSession
  view: RailView
  onView: (view: RailView) => void
  trail: TrailEntry[]
  onPushTrail: (entry: TrailEntry) => void
  onPopTrail: () => void
  onReplaceTopTrail: (entry: TrailEntry) => void
  modal: boolean
  dockable: boolean
  onModal: (modal: boolean) => void
  onCollapse: () => void
  now: number
  reads: AppStore['collaboration']['reads']
  logs: AppStore['collaboration']['logs']
  swarmEntry?: SwarmEntry
  onLoad: AppStore['collaboration']['onLoad']
  onRetrySwarm?: () => void
  onCopy: AppStore['collaboration']['onCopy']
  onOpenLink: OnOpenLink
  findSession: (selfKey?: string) => Session | undefined
}

function cleanSessionTitle(session: Session): string {
  const title = session.title?.trim() ?? ''
  if (!title || title.startsWith('nat-')) return ''
  return title
}

function resolveWorkerIdentity(
  session: Session,
  brief: string | undefined,
  swarm: SwarmSnapshot | null | undefined,
): { name: string; task: string; member?: SwarmMember } {
  const member = session.selfKey ? swarm?.members.find((m) => m.selfKey === session.selfKey) : undefined
  const title = cleanSessionTitle(session)
  const headline = briefHeadline(brief)
  const name = member?.name || title || headline || agentDisplayName(session.agent)
  const planTask = member ? swarm?.plan?.tasks[member.name] : undefined
  const rawTask = planTask || (member ? title : '') || headline
  const task = rawTask && rawTask !== name ? rawTask : ''
  return { name, task, member }
}

/** Reads only already-cached logs so unopened workers never trigger eager background fetches. */
function cachedLiveHeadline(log: LogEntry | undefined): string {
  const lastTurn = log?.turns.at(-1)
  if (!lastTurn) return t('rail.working')
  const lastStep = lastTurn.steps.at(-1)
  if (lastStep?.kind === 'tool') {
    const desc = describeCall(lastStep.name, lastStep.detail)
    return desc.headline || desc.target || t('rail.working')
  }
  return t('rail.working')
}

const stopClick = (act: () => void) => (event: MouseEvent) => {
  event.stopPropagation()
  act()
}

function CompactWorkerRow({
  round,
  run,
  earlierRounds,
  helpers,
  swarm,
  logs,
  now,
  showRoundNumber,
  onSelectSession,
}: {
  round: Round
  run: Run
  earlierRounds: Round[]
  helpers: Session[]
  swarm: SwarmSnapshot | null | undefined
  logs: AppStore['collaboration']['logs']
  now: number
  showRoundNumber: boolean
  onSelectSession: (entry: TrailEntry) => void
}) {
  const { session, cost, usage, tools, model, tone, running } = run
  const { name, task, member } = resolveWorkerIdentity(session, run.brief, swarm)
  const key = sessionKey(session)
  const status = runStatus(run)
  const showWarn = !running && (tone === 'bad' || tone === 'warn')
  const showQuiet = !running && !showWarn && session.openTurn === true
  const resumedCount = earlierRounds.length + 1

  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: inner button handles keyboard activation
    // biome-ignore lint/a11y/noStaticElementInteractions: enlarges pointer hit area cleanly
    <div
      onClick={() => onSelectSession({ session })}
      className="grid cursor-pointer grid-cols-[16px_minmax(0,1fr)] gap-x-[9px] px-3 py-2.5 transition-colors hover:bg-[var(--hover)] [&+&]:border-t [&+&]:border-[var(--line)]"
    >
      <span className="pt-[2px]">
        <AgentMark agent={session.agent} size={16} />
      </span>
      <div className="flex min-w-0 flex-col gap-[3px]">
        <div className="flex items-baseline gap-1.5">
          <button
            type="button"
            onClick={stopClick(() => onSelectSession({ session }))}
            className="min-w-0 cursor-pointer truncate text-left text-[13px] font-semibold text-[var(--ink)]"
          >
            {name}
          </button>
          {member && <span className="shrink-0 font-mono text-[11px] text-[var(--ink-4)]">{member.role}</span>}
          {showRoundNumber && (
            <span className="shrink-0 font-mono text-[11px] text-[var(--ink-4)]">
              #{round.number}
              {resumedCount > 1 ? ` · ${t('flow.turns', { n: resumedCount })}` : ''}
            </span>
          )}
          <span className="ml-auto shrink-0 font-mono text-[12px] font-medium text-[var(--ink)]">
            {cost ? <Usd value={cost.usd} /> : usage ? <span className="text-[var(--ink-4)]">–</span> : null}
          </span>
        </div>

        {task && <p className="truncate text-[12px] leading-[17px] text-[var(--ink-3)]">{task}</p>}

        {running && (
          <div className="flex min-w-0 items-center gap-[7px] text-[12px] leading-[18px]">
            <i className="led" />
            <span className="shimmer truncate">{cachedLiveHeadline(logs[key])}</span>
          </div>
        )}
        {showWarn && (
          <div className="flex items-center gap-1.5 text-[11.5px]">
            <StatusMark status={status} />
          </div>
        )}
        {showQuiet && (
          <p className="text-[11.5px] text-[var(--ink-4)]">{t('rail.quiet', { age: formatAge(session.updatedAt) })}</p>
        )}

        <div className="flex min-w-0 items-center gap-1.5 text-[11.5px] text-[var(--ink-3)]">
          {model && <span className="truncate font-mono text-[11px]">{compactModel(model)}</span>}
          <EffortGauge effort={session.effort} />
          {tools > 0 && <span className="shrink-0">· {t('session.stepsCount', { n: tools })}</span>}
          <span className="ml-auto shrink-0 font-mono text-[11px] text-[var(--ink-3)]">
            {formatDuration(durationMs(run, now))}
          </span>
        </div>

        {helpers.length > 0 && (
          <div className="mt-1 flex flex-col gap-1 border-l border-[var(--line-strong)] pl-2.5">
            {helpers.map((helper) => {
              const helperIdentity = resolveWorkerIdentity(helper, helper.turns[0]?.brief, swarm)
              const helperRunning = helper.status !== 'idle'
              const helperRun = sessionRuns(helper).at(-1)
              return (
                <button
                  key={sessionKey(helper)}
                  type="button"
                  onClick={stopClick(() => onSelectSession({ session: helper }))}
                  className="flex h-[21px] w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-[5px] px-1 text-left text-[11.5px] text-[var(--ink-3)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--ink)]"
                >
                  {helperRunning ? <i className="led size-[5px]!" /> : <AgentMark agent={helper.agent} size={12} />}
                  <strong className="shrink-0 font-medium text-[var(--ink-2)]">{helperIdentity.name}</strong>
                  {helperIdentity.task && <span className="min-w-0 truncate">{helperIdentity.task}</span>}
                  <span className="ml-auto shrink-0 font-mono text-[11px] text-[var(--ink-4)]">
                    {helperRun
                      ? formatDuration(durationMs(helperRun, helperRunning ? now : 0))
                      : formatAge(helper.updatedAt)}
                  </span>
                </button>
              )
            })}
          </div>
        )}

        {earlierRounds.length > 0 && (
          <div className="mt-1 flex flex-col gap-1 border-l border-dashed border-[var(--line-strong)] pl-2.5">
            {earlierRounds.map((prevRound) => {
              const prevRun = prevRound.runs[0]
              const prevTitle = briefHeadline(prevRun.brief) || prevRound.title
              return (
                <button
                  key={prevRound.key}
                  type="button"
                  onClick={stopClick(() => onSelectSession({ session: prevRun.session, turn: prevRun.n }))}
                  className="flex h-[21px] w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-[5px] px-1 text-left text-[11.5px] text-[var(--ink-3)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--ink)]"
                >
                  <span className="min-w-0 truncate">
                    {t('stage.turn', { n: prevRun.n })}
                    {prevTitle ? ` · ${prevTitle}` : ''}
                  </span>
                  <span className="ml-auto shrink-0 font-mono text-[11px] text-[var(--ink-4)]">
                    {formatDuration(durationMs(prevRun, 0))}
                  </span>
                </button>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}

export function CollaborationRail(props: CollaborationRailProps) {
  const {
    session,
    view,
    onView,
    trail,
    onPushTrail,
    onPopTrail,
    onReplaceTopTrail,
    modal,
    dockable,
    onModal,
    onCollapse,
    now,
    reads,
    logs,
    swarmEntry,
    onLoad,
    onRetrySwarm,
    onCopy,
    onOpenLink,
    findSession,
  } = props

  const [filterLive, setFilterLive] = useState(false)
  const [filterAttention, setFilterAttention] = useState(false)
  const [goalOpen, setGoalOpen] = useState(false)
  const titleId = useId()
  const still = useReducedMotion()
  const dialog = useRef<HTMLDialogElement>(null)
  const frame = useRef<HTMLDivElement>(null)
  const scrim = useRef<HTMLDivElement>(null)
  const heading = useRef<HTMLDivElement>(null)
  const leaving = useRef(false)

  const swarm = swarmEntry?.data
  const hasRounds = session.rounds.length > 0
  const hasSwarm = session.root?.hasSwarm === true
  const postCount = swarm?.posts.length ?? 0
  const topTrail = trail.at(-1)
  const wideModal = modal && !topTrail && view === 'board'

  // Lazily load ONLY the drilled-in worker's transcript when trail has an active entry.
  useEffect(() => {
    if (!topTrail) return
    const timer = setTimeout(() => onLoad(topTrail.session), LOAD_DELAY_MS)
    return () => clearTimeout(timer)
  }, [topTrail, onLoad])

  // One dialog element serves both docked rail and expanded modal so scroll positions survive transitions.
  useLayoutEffect(() => {
    const element = dialog.current
    if (!element) return
    if (!modal) {
      element.open = true
      return () => {
        element.open = false
      }
    }
    element.showModal()
    heading.current?.focus()
    return () => element.close()
  }, [modal])

  const leave = async (act: () => void) => {
    if (leaving.current) return
    leaving.current = true
    try {
      if (modal) {
        const exits = still
          ? []
          : [
              frame.current?.animate({ opacity: 0, transform: 'scale(0.985)' }, LEAVE),
              scrim.current?.animate({ opacity: 0 }, LEAVE),
            ]
        await Promise.allSettled(exits.map((exit) => exit?.finished))
        dialog.current?.close()
        for (const exit of exits) exit?.cancel()
      }
      act()
    } finally {
      leaving.current = false
    }
  }
  const lower = () => leave(dockable ? () => onModal(false) : onCollapse)

  const liveCount = useMemo(() => {
    let count = 0
    for (const round of session.rounds) {
      for (const run of round.runs) if (run.running) count += 1
    }
    return count
  }, [session.rounds])

  const attentionCount = useMemo(() => session.rounds.filter(needsAttention).length, [session.rounds])

  const filteredRounds = useMemo(() => {
    let list = session.rounds
    if (filterLive && liveCount > 0) list = list.filter((round) => round.running)
    if (filterAttention && attentionCount > 0) list = list.filter(needsAttention)
    return list
  }, [session.rounds, filterLive, filterAttention, liveCount, attentionCount])

  const cards = useMemo(() => threadRounds(filteredRounds), [filteredRounds])

  // Flat unique worker order for ↑/↓ stepping while drilled into a worker thread.
  const flatSessions = useMemo(() => {
    const seen = new Set<string>()
    const list: Array<{ session: Session; round: Round }> = []
    for (const round of session.rounds) {
      for (const run of round.runs) {
        const key = sessionKey(run.session)
        if (seen.has(key)) continue
        seen.add(key)
        list.push({ session: run.session, round })
      }
    }
    return list
  }, [session.rounds])

  const activeIndex = topTrail
    ? flatSessions.findIndex((item) => sessionKey(item.session) === sessionKey(topTrail.session))
    : -1
  const prevItem = activeIndex > 0 ? flatSessions[activeIndex - 1] : undefined
  const nextItem = activeIndex >= 0 && activeIndex < flatSessions.length - 1 ? flatSessions[activeIndex + 1] : undefined
  const activeRound = topTrail
    ? session.rounds.find((round) => round.runs.some((run) => sessionKey(run.session) === sessionKey(topTrail.session)))
    : undefined

  const topKey = topTrail ? sessionKey(topTrail.session) : ''
  const topRuns = useMemo(() => (topTrail ? sessionRuns(topTrail.session) : []), [topTrail])
  const topOpenedRun = topTrail
    ? ((topTrail.turn !== undefined ? topRuns.find((r) => r.n === topTrail.turn) : topRuns.at(-1)) ?? topRuns.at(-1))
    : undefined
  const topIdentity = topTrail ? resolveWorkerIdentity(topTrail.session, topOpenedRun?.brief, swarm) : null

  const backLabel =
    trail.length > 1
      ? resolveWorkerIdentity(trail[trail.length - 2].session, undefined, swarm).name
      : view === 'board'
        ? t('rail.board')
        : t('rail.stream')

  const plan = swarm?.plan
  const expandableGoal = Boolean(plan && (plan.goalLine || plan.threads.length > 0))

  const lowerRef = useRef<() => Promise<void>>(async () => {})
  lowerRef.current = lower
  const topTrailRef = useRef(topTrail)
  topTrailRef.current = topTrail
  const modalRef = useRef(modal)
  modalRef.current = modal
  const onPopTrailRef = useRef(onPopTrail)
  onPopTrailRef.current = onPopTrail

  // Escape step-back hierarchy: drilled worker -> rail view first, then expanded/narrow modal -> dock/close.
  useEffect(() => {
    if (!topTrail && !modal) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      if (document.querySelector('[popover="auto"]:popover-open')) return
      const target = event.target as Element | null
      if (target?.closest('input, textarea, select, [contenteditable]')) return
      if (topTrailRef.current) {
        event.preventDefault()
        event.stopPropagation()
        onPopTrailRef.current()
      } else if (modalRef.current) {
        event.preventDefault()
        event.stopPropagation()
        void lowerRef.current()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [topTrail, modal])

  return (
    <dialog
      ref={dialog}
      data-modal={modal || undefined}
      data-wide={wideModal || undefined}
      aria-labelledby={titleId}
      className="chat"
      onKeyDown={(event) => {
        if (modal && event.key !== 'Escape') event.stopPropagation()
      }}
      onCancel={(event) => {
        event.preventDefault()
        if (topTrail) onPopTrail()
        else void lower()
      }}
    >
      <div ref={scrim} className="scrim" onPointerDown={lower} />
      <div ref={frame} className="chat-frame">
        {/* Unified 48px Rail Header */}
        <header className="flex h-[48px] shrink-0 items-center gap-1.5 border-b border-[var(--line)] pr-2.5 pl-3 whitespace-nowrap">
          {topTrail && topIdentity ? (
            <>
              <button
                type="button"
                onClick={onPopTrail}
                className="inline-flex h-[27px] max-w-[120px] shrink-0 cursor-pointer items-center gap-1 rounded-[7px] border border-[var(--line)] bg-[var(--inset)] px-2 text-[11.5px] font-medium text-[var(--ink-2)] transition-colors hover:border-[var(--line-strong)] hover:bg-[var(--hover)] hover:text-[var(--ink)]"
              >
                <ChevronLeft size={12} className="shrink-0" aria-hidden="true" />
                <span className="truncate">{backLabel}</span>
              </button>
              <div ref={heading} id={titleId} tabIndex={-1} className="flex min-w-0 items-center gap-1.5 outline-none!">
                <AgentMark agent={topTrail.session.agent} size={15} />
                <span className="truncate text-[13px] font-semibold text-[var(--ink)]">{topIdentity.name}</span>
                {activeRound && (
                  <span className="shrink-0 font-mono text-[11px] text-[var(--ink-4)]">#{activeRound.number}</span>
                )}
              </div>
              <span className="flex-1" />
              {dockable && (
                <IconButton
                  title={t(modal ? 'flow.dock' : 'flow.expand')}
                  onClick={() => (modal ? lower() : onModal(true))}
                >
                  {modal ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
                </IconButton>
              )}
              {activeIndex >= 0 && (
                <>
                  <IconButton
                    title={t('flow.previous')}
                    disabled={!prevItem}
                    onClick={() => prevItem && onReplaceTopTrail({ session: prevItem.session })}
                  >
                    <ChevronUp size={15} />
                  </IconButton>
                  <IconButton
                    title={t('flow.next')}
                    disabled={!nextItem}
                    onClick={() => nextItem && onReplaceTopTrail({ session: nextItem.session })}
                  >
                    <ChevronDown size={15} />
                  </IconButton>
                </>
              )}
              <IconButton
                title={t(modal ? 'flow.close' : 'rail.collapse')}
                onClick={() => (modal ? void lower() : onCollapse())}
              >
                {modal ? <X size={15} /> : <PanelRightClose size={15} />}
              </IconButton>
            </>
          ) : (
            <>
              <div ref={heading} id={titleId} tabIndex={-1} className="flex min-w-0 items-center gap-1.5 outline-none!">
                {hasRounds && hasSwarm ? (
                  <fieldset
                    aria-label={t('rail.switchView')}
                    className="inline-flex gap-0.5 rounded-[8px] border border-[var(--line)] bg-[var(--inset)] p-[2px]"
                  >
                    <button
                      type="button"
                      aria-pressed={view === 'stream'}
                      onClick={() => onView('stream')}
                      className={`inline-flex h-[26px] cursor-pointer items-center gap-1.5 rounded-[6px] px-2.5 text-[12px] font-medium transition-colors ${view === 'stream' ? 'bg-[var(--raised)] text-[var(--ink)] shadow-[inset_0_0_0_1px_var(--line)]' : 'text-[var(--ink-3)] hover:text-[var(--ink)]'}`}
                    >
                      <span>{t('rail.stream')}</span>
                      <span className="text-[11px] font-normal text-[var(--ink-4)]">{session.rounds.length}</span>
                    </button>
                    <button
                      type="button"
                      aria-pressed={view === 'board'}
                      onClick={() => onView('board')}
                      className={`inline-flex h-[26px] cursor-pointer items-center gap-1.5 rounded-[6px] px-2.5 text-[12px] font-medium transition-colors ${view === 'board' ? 'bg-[var(--raised)] text-[var(--ink)] shadow-[inset_0_0_0_1px_var(--line)]' : 'text-[var(--ink-3)] hover:text-[var(--ink)]'}`}
                    >
                      <span>{t('rail.board')}</span>
                      {postCount > 0 && (
                        <span className="text-[11px] font-normal text-[var(--ink-4)]">{postCount}</span>
                      )}
                    </button>
                  </fieldset>
                ) : (
                  <span className="flex items-center gap-1.5 text-[13px] font-semibold text-[var(--ink)]">
                    <span>{t(hasRounds ? 'rail.stream' : 'rail.board')}</span>
                    <span className="font-normal text-[var(--ink-4)]">
                      {hasRounds ? session.rounds.length : postCount > 0 ? postCount : ''}
                    </span>
                  </span>
                )}
              </div>

              {view === 'stream' && liveCount > 0 && (
                <button
                  type="button"
                  aria-pressed={filterLive}
                  title={t('rail.filterLive')}
                  onClick={() => setFilterLive((prev) => !prev)}
                  className={`inline-flex h-[24px] cursor-pointer items-center gap-1.5 rounded-full border px-2 text-[11.5px] transition-colors ${filterLive ? 'border-[var(--select)] bg-[var(--raised)] text-[var(--ink)]' : 'border-[var(--line)] bg-[var(--inset)] text-[var(--ink-2)] hover:border-[var(--line-strong)]'}`}
                >
                  <i className="led size-[5px]!" />
                  <span>{liveCount}</span>
                </button>
              )}

              {view === 'stream' && attentionCount > 0 && (
                <button
                  type="button"
                  aria-pressed={filterAttention}
                  title={t('rail.filterAttention')}
                  onClick={() => setFilterAttention((prev) => !prev)}
                  className={`inline-flex h-[24px] cursor-pointer items-center gap-1 rounded-full border px-2 text-[11.5px] transition-colors ${filterAttention ? 'border-[var(--warn)] bg-[var(--warn-fill)] text-[var(--warn)]' : 'border-[var(--line)] bg-[var(--inset)] text-[var(--warn)] hover:border-[var(--line-strong)]'}`}
                >
                  <CircleAlert size={11} aria-hidden="true" />
                  <span>{attentionCount}</span>
                </button>
              )}

              <span className="flex-1" />
              {dockable && (
                <IconButton
                  title={t(modal ? 'flow.dock' : 'flow.expand')}
                  onClick={() => (modal ? lower() : onModal(true))}
                >
                  {modal ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
                </IconButton>
              )}
              <IconButton
                title={t(modal ? 'flow.close' : 'rail.collapse')}
                onClick={() => (modal ? void lower() : onCollapse())}
              >
                {modal ? <X size={15} /> : <PanelRightClose size={15} />}
              </IconButton>
            </>
          )}
        </header>

        {/* Compact sibling peer switcher when drilled into a parallel round */}
        {topTrail && activeRound && activeRound.runs.length > 1 && (
          <fieldset
            aria-label={t('topology.peers', { n: activeRound.runs.length })}
            className="quiet-scroll flex shrink-0 gap-1 overflow-x-auto border-b border-[var(--line)] px-3 py-1.5"
          >
            {activeRound.runs.map((peerRun) => {
              const peerKey = sessionKey(peerRun.session)
              const active = peerKey === topKey
              const peerIdentity = resolveWorkerIdentity(peerRun.session, peerRun.brief, swarm)
              return (
                <button
                  key={peerKey}
                  type="button"
                  aria-pressed={active}
                  onClick={() => onReplaceTopTrail({ session: peerRun.session })}
                  className={`flex h-[26px] shrink-0 cursor-pointer items-center gap-1.5 rounded-[7px] px-2 text-[12px] font-medium transition-colors ${active ? 'bg-[var(--raised)] text-[var(--ink)] shadow-[inset_0_0_0_1px_var(--line)]' : 'text-[var(--ink-3)] hover:bg-[var(--hover)] hover:text-[var(--ink)]'}`}
                >
                  <AgentMark agent={peerRun.session.agent} size={14} />
                  <span className="max-w-[140px] truncate">{peerIdentity.name}</span>
                  <StatusMark status={runStatus(peerRun)} />
                </button>
              )
            })}
          </fieldset>
        )}

        {/* Pane A: Compact Collaboration Stream (kept mounted behind trail to preserve scroll position) */}
        <div className={!topTrail && view === 'stream' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}>
          {plan?.goalTitle && (
            <div className="shrink-0 border-b border-[var(--line)] bg-[var(--inset)]">
              <button
                type="button"
                disabled={!expandableGoal}
                aria-expanded={expandableGoal ? goalOpen : undefined}
                onClick={() => expandableGoal && setGoalOpen((prev) => !prev)}
                className="flex w-full items-center gap-2 px-3.5 py-2 text-left text-[12px] text-[var(--ink-2)] enabled:cursor-pointer enabled:hover:bg-[var(--hover)]"
              >
                <Target size={12} className="shrink-0 text-[var(--ink-3)]" aria-hidden="true" />
                <strong className="min-w-0 flex-1 truncate font-medium text-[var(--ink)]">{plan.goalTitle}</strong>
                {expandableGoal && (
                  <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-[var(--ink-4)]">
                    {plan.threads.length > 0 && t('swarm.threads', { n: plan.threads.length })}
                    {goalOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                  </span>
                )}
              </button>
              {goalOpen && expandableGoal && (
                <div className="border-t border-[var(--line)] px-3.5 pt-2 pb-2.5 text-[11.5px] text-[var(--ink-3)]">
                  {plan.goalLine && <p className="leading-[1.45] text-[var(--ink-2)]">{plan.goalLine}</p>}
                  {plan.threads.length > 0 && (
                    <ul className="mt-2 flex flex-col gap-1">
                      {plan.threads.map((thread) => (
                        <li key={thread.id} className="truncate">
                          <span className="font-medium text-[var(--ink-2)]">{thread.title}</span>
                          {thread.tasks.length > 0 && (
                            <span className="ml-1.5 font-mono text-[10.5px] text-[var(--ink-4)]">
                              {thread.tasks.join(', ')}
                            </span>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </div>
          )}

          <div className="quiet-scroll flex min-h-0 flex-1 flex-col gap-[9px] overflow-y-auto p-3">
            {cards.map((cardRounds) => {
              const first = cardRounds[0]
              const parallel = first.runs.length > 1
              const earlier = cardRounds.slice(1)
              const totalUsd = cardRounds.reduce((sum, r) => sum + r.estimatedUsd, 0)
              return (
                <section key={cardRounds.at(-1)?.key} className="card shrink-0 overflow-hidden">
                  {parallel && (
                    <div className="flex items-center gap-1.5 border-b border-[var(--line)] px-3 py-2 text-[11.5px] text-[var(--ink-3)]">
                      <span className="shrink-0 font-mono text-[var(--ink-4)]">#{first.number}</span>
                      <h4 className="min-w-0 truncate text-[12px] font-medium text-[var(--ink-2)]">
                        {cardTitle(cardRounds)}
                      </h4>
                      <span className="shrink-0 text-[11px] text-[var(--ink-4)]">
                        {t('flow.parallel')} · {first.runs.length}
                      </span>
                      {totalUsd > 0 && (
                        <span className="ml-auto shrink-0 font-mono text-[12px] font-semibold text-[var(--ink-2)]">
                          <Usd value={totalUsd} />
                        </span>
                      )}
                    </div>
                  )}

                  {first.runs.map((run) => {
                    const helpers = run.session.selfKey ? (session.helpers[run.session.selfKey] ?? []) : []
                    return (
                      <CompactWorkerRow
                        key={`${sessionKey(run.session)}.${run.n}`}
                        round={first}
                        run={run}
                        earlierRounds={parallel ? [] : earlier}
                        helpers={helpers}
                        swarm={swarm}
                        logs={logs}
                        now={run.running || helpers.some((h) => h.status !== 'idle') ? now : 0}
                        showRoundNumber={!parallel}
                        onSelectSession={onPushTrail}
                      />
                    )
                  })}
                </section>
              )
            })}
          </div>
        </div>

        {/* Pane B: Read-Only Swarm Board */}
        <div className={!topTrail && view === 'board' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}>
          <SwarmBoard
            swarm={swarm}
            loading={swarmEntry?.loading}
            error={swarmEntry?.error}
            modal={modal}
            findSession={findSession}
            onSelectSession={(targetSession) => onPushTrail({ session: targetSession })}
            onRetry={onRetrySwarm}
            onOpenLink={onOpenLink}
          />
        </div>

        {/* Pane C: Drilled-in Worker ChatThread */}
        {topTrail && topOpenedRun && (
          <div className="flex min-h-0 flex-1 flex-col [--chat-pad:18px]">
            <ChatThread
              key={`${topKey}:${currentLocale()}`}
              opened={topOpenedRun}
              openedTurn={topTrail.turn}
              read={reads[topKey]}
              log={logs[topKey]}
              now={topTrail.session.status === 'idle' ? 0 : now}
              onLoad={onLoad}
              onCopy={onCopy}
              onOpenLink={onOpenLink}
            />
            <SessionFacts
              run={topOpenedRun}
              context={logs[topKey]?.turns.at(-1)?.context ?? topOpenedRun.context}
              onCopy={onCopy}
              className="border-t border-[var(--line)] pr-3 pl-[var(--chat-pad)]"
            />
          </div>
        )}
      </div>
    </dialog>
  )
}
