// Adaptive workspace: standalone native conversations read directly in Stage; orchestrated sessions stream rounds with Dock.
import { type MainSession, needsAttention, type Round, type Run, sessionKey } from '@shared/main-sessions.ts'
import { ArrowDownWideNarrow, ArrowUpNarrowWide, ChevronLeft, CircleAlert, Columns3 } from 'lucide-react'
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { currentLocale, t } from '../i18n'
import { coordinatorName } from '../store/format'
import type { AppStore } from '../store/useAppStore'
import { CoordinatorMark } from './icons'
import { Button, Dot, Segmented, useMedia } from './kit'
import { cardTitle, LedgerRound, laneId, threadRounds } from './LedgerRound'
import { Resizable } from './Resizable'
import { TelemetryPopover } from './TelemetryPopover'

// Loads right after the stream is painted, so the first click does not wait for it.
const Inspector = lazy(() => import('./Inspector').then((module) => ({ default: module.Inspector })))
const RootConversationPane = lazy(() =>
  import('./Inspector').then((module) => ({ default: module.RootConversationPane })),
)

/** What the stream keeps for itself beside the docked conversation. */
const STAGE_MIN_PX = 380

type CollaborationViewProps = AppStore['collaboration']
type StageView = 'activity' | 'conversation'

function EmptyState({
  localLogs,
  onEnableLocalLogs,
  onSwitchTab,
}: Pick<CollaborationViewProps, 'localLogs' | 'onEnableLocalLogs' | 'onSwitchTab'>) {
  return (
    <div className="grid flex-1 place-content-center justify-items-center gap-3 bg-[var(--canvas)] p-6 text-center">
      <h1 className="text-[16px] font-semibold tracking-tight">{t('start.title')}</h1>
      {localLogs !== 'on' && (
        <p className="max-w-[44ch] text-[12.5px] text-[var(--ink-3)]">
          {t(localLogs === 'locked' ? 'start.localLogsLocked' : 'start.localLogsHidden')}
        </p>
      )}
      <div className="mt-1 flex flex-wrap justify-center gap-2">
        {localLogs === 'off' && onEnableLocalLogs ? (
          <Button onClick={onEnableLocalLogs} className="btn-primary">
            {t('start.enableLocalLogs')}
          </Button>
        ) : (
          <Button onClick={() => onSwitchTab('environments')} className="btn-primary">
            {t('start.check')}
          </Button>
        )}
        <Button onClick={() => onSwitchTab('settings')}>{t('nav.settings')}</Button>
      </div>
    </div>
  )
}

function Breadcrumb({
  parent,
  currentTitle,
  onBack,
}: {
  parent: MainSession
  currentTitle: string
  onBack: () => void
}) {
  return (
    <div className="flex items-center gap-1.5 px-[calc(var(--gutter)+3px)] pt-3 text-[12px] text-[var(--ink-3)]">
      <button
        type="button"
        onClick={onBack}
        title={t('stage.backTo', { title: parent.title })}
        className="inline-flex min-w-0 cursor-pointer items-center gap-1 rounded-[6px] px-1.5 py-0.5 font-medium text-[var(--ink-2)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--ink)]"
      >
        <ChevronLeft size={13} className="shrink-0" aria-hidden="true" />
        <span className="max-w-[240px] truncate">{parent.title}</span>
      </button>
      <span aria-hidden="true" className="text-[var(--ink-4)]">
        /
      </span>
      <span className="min-w-0 truncate text-[var(--ink-3)]">{currentTitle}</span>
    </div>
  )
}

interface StageHeaderProps {
  session: MainSession
  stageView: StageView
  onStageView: (view: StageView) => void
  onOpen: (round: Round) => void
}

function StageHeader({ session, stageView, onStageView, onOpen }: StageHeaderProps) {
  const { rounds, cwd, root } = session
  const coordinator = root?.agent ?? rounds.find((round) => round.coordinator)?.coordinator
  const host = coordinatorName(coordinator)
  return (
    <header className="stage-head">
      <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2">
        <div
          title={cwd}
          className="flex min-w-0 items-center gap-[8px] text-[13.5px] whitespace-nowrap text-[var(--ink-3)]"
        >
          <CoordinatorMark coordinator={coordinator} />
          {host && (
            <>
              <span className="font-medium text-[var(--ink)]">{host}</span>
              <Dot />
            </>
          )}
          <span>{t('topology.coordinator')}</span>
        </div>
        {root && (
          <Segmented
            label={t('stage.viewMode')}
            value={stageView}
            onChange={onStageView}
            options={{
              activity: t('stage.activity'),
              conversation: t('stage.conversation'),
            }}
          />
        )}
      </div>
      <div className="kpis">
        <div>
          <strong className="kpi">{rounds.length}</strong>
          <p className="mt-[2px]">{t('flow.rounds', { n: rounds.length })}</p>
        </div>
        <TelemetryPopover session={session} onOpen={onOpen} />
      </div>
    </header>
  )
}

type Filter = 'all' | 'parallel' | 'attention'

const Count = ({ n }: { n: number }) => <span className="text-[12px] font-normal text-[var(--ink-3)]">{n}</span>

/** A stable ref, so it runs once per mounted list: a new order or filter is read from its beginning. */
const startAtTop = (list: HTMLElement | null) => list?.closest('.quiet-scroll')?.scrollTo(0, 0)

/** Controls inside the conversation vanish with it, so focus waits at the lane they belong to. */
const focusSelectedLane = () =>
  document.querySelector<HTMLElement>('.lane[data-selected] .row-button')?.focus({ preventScroll: true })

interface WorkspaceProps extends CollaborationViewProps {
  session: MainSession
  parentMain?: MainSession
  childMainBySelfKey: ReadonlyMap<string, MainSession>
  newestFirst: boolean
  onSort: () => void
  /** Whether the conversation is docked on screens wide enough for it. */
  docked: boolean
  onDock: (docked: boolean) => void
}

function Workspace(props: WorkspaceProps) {
  const { session, parentMain, childMainBySelfKey, newestFirst, onSort, docked, onDock, focusedKey, now, onStop } =
    props
  const { rounds, root } = session
  const wide = useMedia('(width >= 1360px)')
  const focused = rounds.find((round) => round.key === focusedKey)
  const [stageView, setStageView] = useState<StageView>('activity')
  const [picked, setPicked] = useState<Filter>('all')
  const [modal, setModal] = useState(false)
  const [selection, setSelection] = useState(() => {
    const first = focused ?? rounds[0]
    return {
      round: first?.key ?? '',
      session: first?.runs[0] ? sessionKey(first.runs[0].session) : '',
    }
  })

  const childCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const [selfKey, child] of childMainBySelfKey) {
      if (child.rounds.length > 0) counts.set(selfKey, child.rounds.length)
    }
    return counts
  }, [childMainBySelfKey])

  const drillDown = useCallback(
    (selfKey: string) => {
      const target = childMainBySelfKey.get(selfKey)
      if (target) props.onSelectKey(target.key)
    },
    [childMainBySelfKey, props.onSelectKey],
  )

  const groups = useMemo(
    () => ({
      all: rounds,
      parallel: rounds.filter((round) => round.runs.length > 1),
      attention: rounds.filter(needsAttention),
    }),
    [rounds],
  )
  const filter = groups[picked].length ? picked : 'all'
  const cards = useMemo(() => {
    const newest = threadRounds(groups[filter])
    return newestFirst ? newest : newest.toReversed().map((card) => card.toReversed())
  }, [groups, filter, newestFirst])

  // Fall back by session key if an earlier peer joined the round and shifted round.key.
  const opened =
    modal || (wide && docked)
      ? (rounds.find((round) => round.key === selection.round) ??
        rounds.find((round) => round.runs.some((run) => sessionKey(run.session) === selection.session)))
      : undefined
  const openedRun = opened?.runs.find((run) => sessionKey(run.session) === selection.session) ?? opened?.runs[0]
  const shown = cards.flat()
  const at = opened ? shown.indexOf(opened) : -1

  const inspect = useCallback(
    (round: Round, run: Run) => {
      setSelection({ round: round.key, session: sessionKey(run.session) })
      if (wide) onDock(true)
      else setModal(true)
    },
    [wide, onDock],
  )
  const goTo = (round: Round, run = round.runs[0]) => {
    setSelection({ round: round.key, session: sessionKey(run.session) })
    const lane = document.getElementById(laneId(run))
    // Someone stepping with the buttons of the conversation stays on them.
    if (!document.activeElement?.closest('.chat')) lane?.focus({ preventScroll: true })
    lane?.closest('.lane')?.scrollIntoView({ block: 'nearest' })
  }
  const openRound = (round: Round) => {
    setStageView('activity')
    if (!shown.includes(round)) setPicked('all')
    inspect(round, round.runs[0])
    // Its card may only appear with the filter gone.
    requestAnimationFrame(() => document.getElementById(laneId(round.runs[0]))?.scrollIntoView({ block: 'center' }))
  }
  const close = () => {
    focusSelectedLane()
    setModal(false)
    if (wide) onDock(false)
  }

  const landing = rounds.length > 1 && focused ? laneId(focused.runs[0]) : ''
  useEffect(() => {
    if (landing) document.getElementById(landing)?.scrollIntoView({ block: 'center' })
  }, [landing])

  const onKeyRef = useRef<(event: KeyboardEvent) => void>(() => {})
  onKeyRef.current = (event: KeyboardEvent) => {
    if (!opened || !openedRun) return
    const target = event.target as Element
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
    if (target.closest('input, textarea, select, [contenteditable]')) return
    if (document.querySelector('[popover="auto"]:popover-open')) return
    // The modal closes itself.
    if (event.key === 'Escape' && !modal) return close()

    // While reading, the same keys scroll the text.
    const step = { ArrowUp: -1, ArrowDown: 1 }[event.key]
    if (step && !target.closest('.chat-scroll')) {
      event.preventDefault()
      const next = shown[at + step]
      if (next) goTo(next)
    }
    const lane = { ArrowLeft: -1, ArrowRight: 1 }[event.key]
    if (lane && opened.runs.length > 1 && !target.closest('pre, .table-scroll')) {
      event.preventDefault()
      const peer = opened.runs[opened.runs.indexOf(openedRun) + lane]
      if (peer) goTo(opened, peer)
    }
  }
  useEffect(() => {
    const listener = (event: KeyboardEvent) => onKeyRef.current(event)
    window.addEventListener('keydown', listener)
    return () => window.removeEventListener('keydown', listener)
  }, [])

  const SortIcon = newestFirst ? ArrowDownWideNarrow : ArrowUpNarrowWide
  const titles = cards.map(cardTitle)
  const options = {
    all: (
      <>
        {t('flow.all')} <Count n={rounds.length} />
      </>
    ),
    parallel: groups.parallel.length > 0 && (
      <>
        <Columns3 size={14} />
        {t('flow.parallel')} <Count n={groups.parallel.length} />
      </>
    ),
    attention: groups.attention.length > 0 && (
      <>
        <CircleAlert size={14} />
        {t('flow.attention')} <Count n={groups.attention.length} />
      </>
    ),
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden bg-[var(--canvas)]">
      <div className="stage min-h-0 min-w-0 flex-1">
        <div className="stage-body">
          {parentMain && (
            <Breadcrumb
              parent={parentMain}
              currentTitle={session.title}
              onBack={() => props.onSelectKey(parentMain.key)}
            />
          )}
          <StageHeader session={session} stageView={stageView} onStageView={setStageView} onOpen={openRound} />

          {stageView === 'conversation' && root ? (
            <Suspense fallback={<div className="flex-1 bg-[var(--canvas)]" />}>
              <RootConversationPane
                root={root}
                title={session.title}
                project={session.project}
                showHeader={false}
                now={now}
                reads={props.reads}
                logs={props.logs}
                onLoad={props.onLoad}
                onCopy={props.onCopy}
              />
            </Suspense>
          ) : (
            <>
              {rounds.length > 1 && (
                <div className="flex shrink-0 items-center justify-between gap-3 px-[var(--gutter)] pb-[14px]">
                  <Segmented label={t('flow.filter')} value={filter} options={options} onChange={setPicked} />
                  <button
                    type="button"
                    title={t('flow.sort')}
                    onClick={onSort}
                    className="flex h-[30px] cursor-pointer items-center gap-[7px] rounded-[7px] px-[7px] text-[13px] font-medium whitespace-nowrap text-[var(--ink-2)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--ink)]"
                  >
                    <SortIcon size={15} />
                    {t(newestFirst ? 'flow.newest' : 'flow.oldest')}
                  </button>
                </div>
              )}
              <div className="quiet-scroll min-h-0 flex-1 scroll-py-3 overflow-x-hidden overflow-y-auto px-[var(--gutter)] pt-px pb-8">
                <ol
                  // The language is part of it because finished cards are memoized.
                  key={`${filter}:${newestFirst}:${currentLocale()}`}
                  ref={startAtTop}
                  data-ascending={!newestFirst || undefined}
                  className="animate-[reveal_160ms]"
                >
                  {cards.map((card, i) => (
                    <LedgerRound
                      key={card.at(newestFirst ? -1 : 0)?.key}
                      rounds={card}
                      now={card.some((round) => round.running) ? now : 0}
                      echo={titles.indexOf(titles[i]) < i}
                      focused={landing !== '' && focused !== undefined && card.includes(focused)}
                      selected={opened && openedRun && card.includes(opened) ? laneId(openedRun) : undefined}
                      childCounts={childCounts}
                      onInspect={inspect}
                      onDrillDown={drillDown}
                      onStop={onStop}
                    />
                  ))}
                </ol>
              </div>
            </>
          )}
        </div>
      </div>
      {opened && openedRun && (
        <Resizable
          edge="left"
          label={t('flow.resize')}
          storageKey="sidelit-web:chat-width"
          initial={520}
          min={340}
          max={1400}
          reserve={STAGE_MIN_PX}
          fixed={wide ? undefined : 0}
          className="bg-[var(--panel)]"
        >
          <Suspense fallback={null}>
            <Inspector
              round={opened}
              run={openedRun}
              now={now}
              reads={props.reads}
              logs={props.logs}
              onLoad={props.onLoad}
              onStop={onStop}
              onCopy={props.onCopy}
              modal={modal}
              dockable={wide}
              previous={shown[at - 1]}
              next={shown[at + 1]}
              onGoTo={goTo}
              onModal={(raised) => {
                // The button that raised it was hidden with the modal, so the browser cannot hand focus back to it.
                if (!raised) focusSelectedLane()
                setModal(raised)
              }}
              onClose={close}
            />
          </Suspense>
        </Resizable>
      )}
    </div>
  )
}

export function CollaborationView(props: CollaborationViewProps) {
  // Kept above the workspace so that both choices survive switching sessions.
  const [newestFirst, setNewestFirst] = useState(true)
  const [docked, setDocked] = useState(true)
  const { loaded, session, allSessions, focusedKey } = props

  const childMainBySelfKey = useMemo(() => {
    const map = new Map<string, MainSession>()
    for (const main of allSessions) {
      if (main.rounds.length === 0) continue
      if (main.root?.selfKey) map.set(main.root.selfKey, main)
      if (main.key.startsWith('owner:')) map.set(main.key.slice(6), main)
    }
    return map
  }, [allSessions])

  const parentMain = useMemo(() => {
    if (!session) return undefined
    const parentKey = session.root?.parent?.selfKey ?? session.root?.ownerKey
    if (!parentKey) return undefined
    const found = allSessions.find(
      (candidate) =>
        candidate.key !== session.key &&
        (candidate.key === `owner:${parentKey}` || candidate.root?.selfKey === parentKey),
    )
    return found
  }, [allSessions, session])

  if (!loaded) return <div className="flex-1 bg-[var(--canvas)]" />
  if (!session) {
    return (
      <EmptyState
        localLogs={props.localLogs}
        onEnableLocalLogs={props.onEnableLocalLogs}
        onSwitchTab={props.onSwitchTab}
      />
    )
  }

  // Golden Rule: standalone native conversation reads directly in center Stage with zero Dock and zero Stop.
  if (session.root && session.rounds.length === 0) {
    return (
      <Suspense fallback={<div className="flex-1 bg-[var(--canvas)]" />}>
        <RootConversationPane
          key={session.key}
          root={session.root}
          title={session.title}
          project={session.project}
          showHeader
          parentMain={parentMain}
          now={props.now}
          reads={props.reads}
          logs={props.logs}
          onLoad={props.onLoad}
          onCopy={props.onCopy}
          onBackToParent={parentMain ? () => props.onSelectKey(parentMain.key) : undefined}
        />
      </Suspense>
    )
  }

  return (
    // Keyed by destination: filter, selection, and scroll position start fresh for each session or search hit.
    <Workspace
      key={`${session.key}:${focusedKey}`}
      {...props}
      session={session}
      parentMain={parentMain}
      childMainBySelfKey={childMainBySelfKey}
      newestFirst={newestFirst}
      onSort={() => setNewestFirst(!newestFirst)}
      docked={docked}
      onDock={setDocked}
    />
  )
}
