// Pure read-only 3-column workbench: centered native conversation, compact Collaboration/Swarm Rail, and no-root fallback.
import type { Session } from '@shared/contract.ts'
import { type MainSession, needsAttention, type Round, type Run, sessionKey } from '@shared/main-sessions.ts'
import { ArrowDownWideNarrow, ArrowUpNarrowWide, CircleAlert, Columns3, LayoutGrid, PanelRightOpen } from 'lucide-react'
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { currentLocale, t } from '../i18n'
import { coordinatorName } from '../store/format'
import type { AppStore } from '../store/useAppStore'
import type { RailView, TrailEntry } from './CollaborationRail'
import { CoordinatorMark } from './icons'
import { Button, Dot, Segmented, useMedia } from './kit'
import { cardTitle, LedgerRound, laneId, threadRounds } from './LedgerRound'
import { Resizable } from './Resizable'
import { TelemetryPopover } from './TelemetryPopover'

// Lazy chunks keep react-markdown and rail views cleanly split from the main bundle.
const Inspector = lazy(() => import('./Inspector').then((module) => ({ default: module.Inspector })))
const RootConversationPane = lazy(() =>
  import('./Inspector').then((module) => ({ default: module.RootConversationPane })),
)
const CollaborationRail = lazy(() =>
  import('./CollaborationRail').then((module) => ({ default: module.CollaborationRail })),
)

/** What the center stage keeps for itself beside the docked right rail or inspector. */
const STAGE_MIN_PX = 380
const DOCK_QUERY = '(width >= 1280px)'

type CollaborationViewProps = AppStore['collaboration']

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

function collectSessionMap(
  session: MainSession,
  { includeRoot = true, includeSubagents = true }: { includeRoot?: boolean; includeSubagents?: boolean } = {},
): Map<string, Session> {
  const map = new Map<string, Session>()
  const add = (item?: Session) => {
    if (!item) return
    if (item.selfKey) map.set(item.selfKey.toLowerCase(), item)
    map.set(item.id.toLowerCase(), item)
  }
  if (includeRoot) add(session.root)
  for (const round of session.rounds) {
    for (const run of round.runs) add(run.session)
  }
  for (const list of Object.values(session.helpers)) {
    for (const helper of list) add(helper)
  }
  if (includeSubagents) {
    for (const subagent of session.subagents) add(subagent)
  }
  return map
}

/** Three-column workbench: Coordinator conversation in Center Stage + Collaboration Stream / Swarm Board in Right Rail. */
function CoordinatorWorkbench(
  props: CollaborationViewProps & {
    session: MainSession & { root: Session }
    railCollapsed: boolean
    onRailCollapsed: (collapsed: boolean) => void
  },
) {
  const { session, allSessions, focusedKey, now, reads, logs, swarms, onLoad, onLoadSwarm, onCopy, onSelectKey } = props
  const { railCollapsed, onRailCollapsed } = props
  const { root, rounds } = session
  const wide = useMedia(DOCK_QUERY)
  const hasDefaultRail = rounds.length > 0 || root.hasSwarm === true

  const [railView, setRailView] = useState<RailView>(() => (rounds.length > 0 ? 'stream' : 'board'))
  const [trail, setTrail] = useState<TrailEntry[]>(() => {
    const focused = rounds.find((round) => round.key === focusedKey)
    const first = focused?.runs[0]
    if (first) return [{ session: first.session, turn: first.n < first.totalTurns ? first.n : undefined }]
    return []
  })
  const [modalMode, setModalMode] = useState<'none' | 'narrow' | 'expanded'>('none')
  const modal = wide ? modalMode === 'expanded' : modalMode !== 'none'

  // Widening across 1280px automatically exits narrow modal mode and docks the Right Rail cleanly.
  useEffect(() => {
    if (wide && modalMode === 'narrow') setModalMode('none')
  }, [wide, modalMode])

  const rootKey = sessionKey(root)
  const swarmEntry = swarms[rootKey]
  // Center Stage SubSessionCards only render for cross-agent collaboration sessions, never built-in vendor subagents.
  const collabMap = useMemo(
    () => collectSessionMap(session, { includeRoot: false, includeSubagents: false }),
    [session],
  )
  // Right Rail Swarm @mentions and conversation:// links still resolve built-in vendor subagents.
  const localMap = useMemo(() => collectSessionMap(session, { includeRoot: true, includeSubagents: true }), [session])
  const bySessionKey = useMemo(() => {
    const map = new Map<string, Session>()
    const add = (item?: Session) => {
      if (item) map.set(sessionKey(item), item)
    }
    const addMain = (main: MainSession) => {
      add(main.root)
      for (const round of main.rounds) {
        for (const run of round.runs) add(run.session)
      }
      for (const list of Object.values(main.helpers)) {
        for (const helper of list) add(helper)
      }
      for (const subagent of main.subagents) add(subagent)
    }
    for (const main of allSessions) addMain(main)
    addMain(session)
    return map
  }, [session, allSessions])

  const resolvedTrail = useMemo(
    () => trail.map((entry) => ({ ...entry, session: bySessionKey.get(sessionKey(entry.session)) ?? entry.session })),
    [trail, bySessionKey],
  )

  const findSession = useCallback(
    (selfKey?: string): Session | undefined => {
      if (!selfKey) return undefined
      const direct = localMap.get(selfKey.toLowerCase())
      if (direct) return direct
      for (const main of allSessions) {
        if (main.root?.selfKey === selfKey || main.root?.id === selfKey) return main.root
        for (const round of main.rounds) {
          for (const run of round.runs) {
            if (run.session.selfKey === selfKey || run.session.id === selfKey) return run.session
          }
        }
        for (const list of Object.values(main.helpers)) {
          const hit = list.find((h) => h.selfKey === selfKey || h.id === selfKey)
          if (hit) return hit
        }
        const subHit = main.subagents.find((s) => s.selfKey === selfKey || s.id === selfKey)
        if (subHit) return subHit
      }
      return undefined
    },
    [localMap, allSessions],
  )

  const openRail = useCallback(
    (targetView?: RailView) => {
      if (targetView) setRailView(targetView)
      if (wide) {
        onRailCollapsed(false)
      } else {
        setModalMode('narrow')
      }
    },
    [wide, onRailCollapsed],
  )

  const pushTrail = useCallback(
    (entry: TrailEntry) => {
      setTrail((prev) => {
        const top = prev.at(-1)
        if (top && sessionKey(top.session) === sessionKey(entry.session) && top.turn === entry.turn) return prev
        return [...prev, entry]
      })
      if (wide) {
        if (hasDefaultRail) onRailCollapsed(false)
      } else {
        setModalMode('narrow')
      }
    },
    [wide, hasDefaultRail, onRailCollapsed],
  )

  const popTrail = useCallback(() => {
    setTrail((prev) => {
      const next = prev.slice(0, -1)
      if (next.length === 0 && !hasDefaultRail) setModalMode('none')
      return next
    })
  }, [hasDefaultRail])

  const replaceTopTrail = useCallback(
    (entry: TrailEntry) => setTrail((prev) => (prev.length > 0 ? [...prev.slice(0, -1), entry] : [entry])),
    [],
  )

  const latestRef = useRef({
    localMap,
    allSessions,
    rootKey,
    sessionKey: session.key,
    hasDefaultRail,
    onSelectKey,
    findSession,
    pushTrail,
    openRail,
  })
  latestRef.current = {
    localMap,
    allSessions,
    rootKey,
    sessionKey: session.key,
    hasDefaultRail,
    onSelectKey,
    findSession,
    pushTrail,
    openRail,
  }

  const onOpenLink = useCallback((href: string): boolean => {
    const latest = latestRef.current
    if (href.startsWith('sidecar://swarm')) {
      if (!latest.hasDefaultRail) return false
      setTrail([])
      latest.openRail('board')
      return true
    }
    if (href.startsWith('conversation://')) {
      const key = href.slice('conversation://'.length).split(/[/?#]/)[0]?.trim()
      if (!key) return false
      const local = latest.localMap.get(key.toLowerCase())
      if (local && sessionKey(local) !== latest.rootKey) {
        latest.pushTrail({ session: local })
        return true
      }
      const otherMain = latest.allSessions.find(
        (main) => main.key !== latest.sessionKey && (main.root?.selfKey === key || main.key === `owner:${key}`),
      )
      if (otherMain) {
        latest.onSelectKey(otherMain.key)
        return true
      }
      const remote = latest.findSession(key)
      if (remote && sessionKey(remote) !== latest.rootKey) {
        latest.pushTrail({ session: remote })
        return true
      }
    }
    return false
  }, [])

  const openSubSession = useCallback((sub: Session) => latestRef.current.pushTrail({ session: sub }), [])

  const openRoundFromTelemetry = useCallback(
    (round: Round) => {
      const first = round.runs[0]
      if (!first) return
      setRailView('stream')
      pushTrail({ session: first.session, turn: first.n < first.totalTurns ? first.n : undefined })
    },
    [pushTrail],
  )

  const liveCount = useMemo(() => {
    let count = 0
    for (const round of rounds) {
      for (const run of round.runs) if (run.running) count += 1
    }
    return count
  }, [rounds])

  const hasRail = hasDefaultRail || trail.length > 0
  const showRail = hasRail && (modal || (wide && (!hasDefaultRail || !railCollapsed)))
  const postCount = swarmEntry?.data?.posts.length ?? 0

  const railTrigger = hasDefaultRail && !showRail && (
    <button
      type="button"
      onClick={() => openRail(rounds.length > 0 ? 'stream' : 'board')}
      className="inline-flex h-[28px] shrink-0 cursor-pointer items-center gap-1.5 rounded-[7px] border border-[var(--line-strong)] bg-[var(--surface)] px-2.5 text-[12px] font-medium text-[var(--ink)] transition-colors hover:bg-[var(--hover)]"
    >
      {rounds.length > 0 ? (
        <>
          <PanelRightOpen size={13} className="text-[var(--ink-3)]" aria-hidden="true" />
          <span>
            {t('rail.stream')} {rounds.length}
          </span>
          {liveCount > 0 && (
            <>
              <Dot />
              <i className="led size-[5px]!" />
              <span>{liveCount}</span>
            </>
          )}
        </>
      ) : (
        <>
          <LayoutGrid size={13} className="text-[var(--ink-3)]" aria-hidden="true" />
          <span>
            {t('rail.board')}
            {postCount > 0 ? ` ${postCount}` : ''}
          </span>
        </>
      )}
    </button>
  )

  return (
    <div className="flex min-h-0 min-w-0 flex-1 overflow-clip bg-[var(--canvas)]">
      <Suspense fallback={<div className="flex-1 bg-[var(--canvas)]" />}>
        <RootConversationPane
          root={root}
          title={session.title}
          project={session.project}
          compactHeader
          topbarRight={
            <>
              <TelemetryPopover session={session} onOpen={openRoundFromTelemetry} compact />
              {railTrigger}
            </>
          }
          now={now}
          reads={reads}
          logs={logs}
          subSessions={collabMap}
          onLoad={onLoad}
          onCopy={onCopy}
          onOpenLink={onOpenLink}
          onOpenSubSession={openSubSession}
        />
      </Suspense>

      {showRail && (
        <Resizable
          edge="left"
          label={t('rail.resize')}
          storageKey="sidelit-web:rail-width"
          initial={412}
          min={340}
          max={720}
          reserve={STAGE_MIN_PX}
          fixed={wide ? undefined : 0}
          className="bg-[var(--panel)]"
        >
          <Suspense fallback={null}>
            <CollaborationRail
              session={session}
              view={railView}
              onView={setRailView}
              trail={resolvedTrail}
              onPushTrail={pushTrail}
              onPopTrail={popTrail}
              onReplaceTopTrail={replaceTopTrail}
              modal={modal}
              dockable={wide}
              onModal={(raised) => setModalMode(raised ? (wide ? 'expanded' : 'narrow') : 'none')}
              onCollapse={() => {
                setModalMode('none')
                if (!hasDefaultRail) setTrail([])
                else if (wide) onRailCollapsed(true)
              }}
              now={now}
              reads={reads}
              logs={logs}
              swarmEntry={swarmEntry}
              onLoad={onLoad}
              onRetrySwarm={() => onLoadSwarm(root, true)}
              onCopy={onCopy}
              onOpenLink={onOpenLink}
              findSession={findSession}
            />
          </Suspense>
        </Resizable>
      )}
    </div>
  )
}

function StageHeader({ session, onOpen }: { session: MainSession; onOpen: (round: Round) => void }) {
  const { rounds, cwd } = session
  const coordinator = rounds.find((round) => round.coordinator)?.coordinator
  const host = coordinatorName(coordinator)
  return (
    <header className="stage-head">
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

const startAtTop = (list: HTMLElement | null) => list?.closest('.quiet-scroll')?.scrollTo(0, 0)

const focusSelectedLane = () =>
  document.querySelector<HTMLElement>('.lane[data-selected] .row-button')?.focus({ preventScroll: true })

/** No-root fallback stream (e.g. unowned sidelit/ext:* sessions without a native coordinator root). */
function FallbackWorkspace(
  props: CollaborationViewProps & {
    session: MainSession
    newestFirst: boolean
    onSort: () => void
    docked: boolean
    onDock: (docked: boolean) => void
  },
) {
  const { session, newestFirst, onSort, docked, onDock, focusedKey, now } = props
  const { rounds } = session
  const wide = useMedia(DOCK_QUERY)
  const focused = rounds.find((round) => round.key === focusedKey)
  const [picked, setPicked] = useState<Filter>('all')
  const [modalMode, setModalMode] = useState<'none' | 'narrow' | 'expanded'>('none')
  const modal = wide ? modalMode === 'expanded' : modalMode !== 'none'
  const [selection, setSelection] = useState(() => {
    const first = focused ?? rounds[0]
    return {
      round: first?.key ?? '',
      session: first?.runs[0] ? sessionKey(first.runs[0].session) : '',
    }
  })

  useEffect(() => {
    if (wide && modalMode === 'narrow') setModalMode('none')
  }, [wide, modalMode])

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
      else setModalMode('narrow')
    },
    [wide, onDock],
  )
  const goTo = (round: Round, run = round.runs[0]) => {
    setSelection({ round: round.key, session: sessionKey(run.session) })
    const lane = document.getElementById(laneId(run))
    if (!document.activeElement?.closest('.chat')) lane?.focus({ preventScroll: true })
    lane?.closest('.lane')?.scrollIntoView({ block: 'nearest' })
  }
  const openRound = (round: Round) => {
    if (!shown.includes(round)) setPicked('all')
    inspect(round, round.runs[0])
    requestAnimationFrame(() => document.getElementById(laneId(round.runs[0]))?.scrollIntoView({ block: 'center' }))
  }
  const close = () => {
    focusSelectedLane()
    setModalMode('none')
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
    if (event.key === 'Escape' && !modal) return close()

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
    <div className="flex min-h-0 min-w-0 flex-1 overflow-clip bg-[var(--canvas)]">
      <div className="stage min-h-0 min-w-0 flex-1">
        <div className="stage-body">
          <StageHeader session={session} onOpen={openRound} />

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
                  onInspect={inspect}
                />
              ))}
            </ol>
          </div>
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
              onCopy={props.onCopy}
              modal={modal}
              dockable={wide}
              previous={shown[at - 1]}
              next={shown[at + 1]}
              onGoTo={goTo}
              onModal={(raised) => {
                if (!raised) focusSelectedLane()
                setModalMode(raised ? (wide ? 'expanded' : 'narrow') : 'none')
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
  const [newestFirst, setNewestFirst] = useState(true)
  const [docked, setDocked] = useState(true)
  const [railCollapsed, setRailCollapsed] = useState(false)
  const { loaded, session, focusedKey } = props

  const onOpenStandaloneLink = useCallback(
    (href: string): boolean => {
      if (!href.startsWith('conversation://')) return false
      const key = href.slice('conversation://'.length).split(/[/?#]/)[0]?.trim()
      if (!key) return false
      const otherMain = props.allSessions.find(
        (main) => main.key !== session?.key && (main.root?.selfKey === key || main.key === `owner:${key}`),
      )
      if (!otherMain) return false
      props.onSelectKey(otherMain.key)
      return true
    },
    [props.allSessions, props.onSelectKey, session?.key],
  )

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

  // 1. Standalone native conversation (no rounds, no Swarm, no built-in subagents): centered Stage, zero Right Rail.
  if (session.root && session.rounds.length === 0 && !session.root.hasSwarm && session.subagents.length === 0) {
    return (
      <Suspense fallback={<div className="flex-1 bg-[var(--canvas)]" />}>
        <RootConversationPane
          key={session.key}
          root={session.root}
          title={session.title}
          project={session.project}
          now={props.now}
          reads={props.reads}
          logs={props.logs}
          onLoad={props.onLoad}
          onCopy={props.onCopy}
          onOpenLink={onOpenStandaloneLink}
        />
      </Suspense>
    )
  }

  // 2. Coordinator with collaboration rounds, Swarm board, or built-in subagents: 3-column read-only workbench.
  if (session.root) {
    const withRoot = session as MainSession & { root: Session }
    return (
      <CoordinatorWorkbench
        key={`${session.key}:${focusedKey}`}
        {...props}
        session={withRoot}
        railCollapsed={railCollapsed}
        onRailCollapsed={setRailCollapsed}
      />
    )
  }

  // 3. No-root fallback (unowned sidelit / ext:* sessions): wide timeline stream + Inspector.
  return (
    <FallbackWorkspace
      key={`${session.key}:${focusedKey}`}
      {...props}
      session={session}
      newestFirst={newestFirst}
      onSort={() => setNewestFirst(!newestFirst)}
      docked={docked}
      onDock={setDocked}
    />
  )
}
