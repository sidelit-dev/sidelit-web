// Read-only conversation pane: docked/modal Inspector for no-root fallback, plus Center Stage RootConversationPane.
import type { ContextFill, Session } from '@shared/contract.ts'
import { type Round, type Run, sessionKey, sessionRuns } from '@shared/main-sessions.ts'
import { cacheHitPercent } from '@shared/pricing.ts'
import { ChevronDown, ChevronUp, Copy, GitBranch, Maximize2, Minimize2, X } from 'lucide-react'
import { useReducedMotion } from 'motion/react'
import { Fragment, type ReactNode, useEffect, useId, useLayoutEffect, useMemo, useRef } from 'react'
import { currentLocale, t } from '../i18n'
import {
  agentDisplayName,
  compactModel,
  compactNumber,
  distroOf,
  formatAge,
  formatTokens,
  runStatus,
} from '../store/format'
import type { AppStore } from '../store/useAppStore'
import { ChatThread } from './ChatThread'
import { AgentMark } from './icons'
import { Dot, EnvTag, IconButton, StatusMark, Usd } from './kit'
import type { OnOpenLink } from './Markdown'

/** Holding an arrow key passes many rounds; only the one it rests on is read. */
const LOAD_DELAY_MS = 120
const LEAVE: KeyframeAnimationOptions = { duration: 140, easing: 'ease-in', fill: 'forwards' }

interface InspectorProps extends Pick<AppStore['collaboration'], 'now' | 'reads' | 'logs' | 'onLoad' | 'onCopy'> {
  round: Round
  run: Run
  modal: boolean
  /** The window has room for the dock. */
  dockable: boolean
  previous?: Round
  next?: Round
  onGoTo: (round: Round, run?: Run) => void
  onModal: (modal: boolean) => void
  onClose: () => void
  onOpenLink?: OnOpenLink
}

/** What sets the round apart, if anything does. */
function kindOf({ runs }: Round): string {
  if (runs.length > 1) return `${t('flow.parallel')} · ${runs.length}`
  const [run] = runs
  if (run.tone !== 'good') return runStatus(run).label
  return run.continuedFrom === null ? '' : t('flow.resumed')
}

/** Everything measured about an opened run, on one line (shared by Inspector, Rail, and Stage native view). */
export function SessionFacts({
  run,
  context,
  onCopy,
  className = 'pr-3 pl-[var(--chat-pad)]',
}: {
  run: Run
  context?: ContextFill
  className?: string
} & Pick<InspectorProps, 'onCopy'>) {
  const { usage, model, session, cost } = run
  const { id, effort } = session
  const cached = cacheHitPercent(usage)
  const distro = distroOf(session)
  const ctxPct = context && context.size > 0 ? Math.min(100, Math.round((context.used / context.size) * 100)) : null
  const facts = [
    model && compactModel(model),
    effort,
    distro && `WSL ${distro}`,
    usage && formatTokens(usage),
    cached !== null && t('metrics.cached', { pct: cached }),
    ctxPct !== null && context && (
      <span
        key="ctx"
        title={t('metrics.contextTitle', { used: compactNumber(context.used), size: compactNumber(context.size) })}
        className={`font-mono ${ctxPct >= 80 ? 'font-medium text-[var(--warn)]' : ''}`}
      >
        {t('metrics.context', { pct: ctxPct })}
      </span>
    ),
    usage && !cost && t('session.unpriced'),
    cost && (
      <span
        key="cost"
        title={usage?.costUsd !== undefined ? t('session.nativeCost') : t('session.estCostHint', { rates: cost.label })}
        className="font-medium text-[var(--ink-2)]"
      >
        <Usd value={cost.usd} />
      </span>
    ),
  ].filter(Boolean)
  return (
    <footer
      className={`flex h-[38px] shrink-0 items-center gap-[5px] text-[11px] whitespace-nowrap text-[var(--ink-4)] ${className}`}
    >
      <div className="quiet-scroll flex min-w-0 flex-1 items-center gap-[5px] overflow-x-auto">
        {facts.map((fact, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: fixed order
          <Fragment key={i}>
            {i > 0 && <Dot />}
            <span>{fact}</span>
          </Fragment>
        ))}
      </div>
      <IconButton
        title={`${t('round.copyId')} · ${id}`}
        onClick={() => onCopy(id, t('round.copiedId', { id }))}
        className="size-[24px]!"
      >
        <Copy size={12} />
      </IconButton>
    </footer>
  )
}

function PeerSwitcher({ round, selected, onGoTo }: { round: Round; selected: Run } & Pick<InspectorProps, 'onGoTo'>) {
  return (
    <fieldset
      aria-label={t('topology.peers', { n: round.runs.length })}
      className="quiet-scroll flex min-w-0 shrink-0 gap-1 overflow-x-auto px-[calc(var(--chat-pad)-7px)] pt-[2px] pb-2"
    >
      {round.runs.map((run) => {
        const { id, agent } = run.session
        const active = run === selected
        const usd = run.cost?.usd ?? 0
        return (
          <button
            key={id}
            type="button"
            aria-pressed={active}
            title={run.model}
            onClick={() => onGoTo(round, run)}
            className={`flex h-[30px] shrink-0 cursor-pointer items-center gap-[6px] rounded-[8px] px-[7px] text-[12.5px] font-medium whitespace-nowrap transition-colors ${active ? 'bg-[var(--hover)] shadow-[inset_0_0_0_1px_var(--line)]' : 'text-[var(--ink-3)] hover:text-[var(--ink)]'}`}
          >
            <AgentMark agent={agent} size={16} />
            {agentDisplayName(agent)}
            {usd > 0 && (
              <span className="text-[12px] font-normal text-[var(--ink-3)]">
                · {Math.round((usd / round.estimatedUsd) * 100)}%
              </span>
            )}
            <StatusMark status={runStatus(run)} />
          </button>
        )
      })}
    </fieldset>
  )
}

export function Inspector(props: InspectorProps) {
  const { round, run, modal, dockable, previous, next, now, reads, logs, onLoad, onCopy, onOpenLink } = props
  const { onGoTo, onModal, onClose } = props
  const { runs } = round
  const key = sessionKey(run.session)
  const kind = kindOf(round)
  const titleId = useId()
  const still = useReducedMotion()
  const dialog = useRef<HTMLDialogElement>(null)
  const frame = useRef<HTMLDivElement>(null)
  const scrim = useRef<HTMLDivElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const leaving = useRef(false)

  // Lazily load ONLY the currently selected conversation, never eagerly fetching every peer in the round.
  useEffect(() => {
    const timer = setTimeout(() => onLoad(run.session), LOAD_DELAY_MS)
    return () => clearTimeout(timer)
  }, [run.session, onLoad])

  // One element serves both places. As a modal it traps focus and makes the page behind inert; docked, it is
  // opened by its attribute, because show() would pull the focus out of the stream.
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

  /** Lets the modal fade before what follows takes it away. */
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
  const lower = () => leave(dockable ? () => onModal(false) : onClose)

  return (
    <dialog
      ref={dialog}
      data-modal={modal || undefined}
      aria-labelledby={titleId}
      className="chat"
      onKeyDown={(event) => {
        if (modal && !event.key.startsWith('Arrow')) event.stopPropagation()
      }}
      onCancel={(event) => {
        event.preventDefault()
        void lower()
      }}
    >
      <div ref={scrim} className="scrim" onPointerDown={lower} />
      <div ref={frame} className="chat-frame">
        <header className="flex h-[48px] shrink-0 items-center gap-px pr-[11px] pl-[var(--chat-pad)] whitespace-nowrap">
          <h2
            ref={heading}
            id={titleId}
            tabIndex={-1}
            className="flex min-w-0 items-center gap-[6px] text-[12.5px] text-[var(--ink-3)] outline-none!"
          >
            <span className="font-mono text-[var(--ink)]">#{round.number}</span>
            {kind && (
              <>
                <Dot />
                <span className="truncate">{kind}</span>
              </>
            )}
          </h2>
          {round.estimatedUsd > 0 && (
            <span className="ml-3 text-[13px] font-semibold">
              <Usd value={round.estimatedUsd} />
            </span>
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
          <IconButton title={t('flow.previous')} disabled={!previous} onClick={() => previous && onGoTo(previous)}>
            <ChevronUp size={16} />
          </IconButton>
          <IconButton title={t('flow.next')} disabled={!next} onClick={() => next && onGoTo(next)}>
            <ChevronDown size={16} />
          </IconButton>
          <IconButton title={t('flow.close')} onClick={() => leave(onClose)}>
            <X size={16} />
          </IconButton>
        </header>

        {runs.length > 1 && <PeerSwitcher round={round} selected={run} onGoTo={onGoTo} />}

        <ChatThread
          key={`${key}:${currentLocale()}`}
          opened={run}
          openedTurn={run.n < run.totalTurns ? run.n : undefined}
          read={reads[key]}
          log={logs[key]}
          now={now}
          onLoad={onLoad}
          onCopy={onCopy}
          onOpenLink={onOpenLink}
        />
        <SessionFacts
          run={run}
          context={logs[key]?.turns.find((item) => item.n === run.n)?.context ?? run.context}
          onCopy={onCopy}
        />
      </div>
    </dialog>
  )
}

/** Center Stage reading view for a standalone native session or a coordinator's main conversation. */
export function RootConversationPane({
  root,
  title,
  project,
  compactHeader = false,
  topbarRight,
  now,
  reads,
  logs,
  onLoad,
  onCopy,
  onOpenLink,
}: {
  root: Session
  title: string
  project: string
  compactHeader?: boolean
  topbarRight?: ReactNode
  now: number
  reads: AppStore['collaboration']['reads']
  logs: AppStore['collaboration']['logs']
  onLoad: AppStore['collaboration']['onLoad']
  onCopy: AppStore['collaboration']['onCopy']
  onOpenLink?: OnOpenLink
}) {
  const key = sessionKey(root)
  const runs = useMemo(() => sessionRuns(root), [root])
  const lastRun = runs.at(-1)

  useEffect(() => {
    onLoad(root)
  }, [root, onLoad])

  if (!lastRun) return null
  const log = logs[key]
  const latestContext = log?.turns.at(-1)?.context ?? lastRun.context

  if (compactHeader) {
    return (
      <div className="flex min-h-0 min-w-[380px] flex-1 flex-col bg-[var(--canvas)]">
        <header className="flex h-[48px] shrink-0 items-center gap-2.5 border-b border-[var(--line)] px-5">
          <div className="flex min-w-0 items-center gap-2">
            <AgentMark agent={root.agent} size={16} />
            <h1
              title={title}
              className="min-w-0 truncate text-[14px] font-semibold tracking-[-0.015em] text-[var(--ink)]"
            >
              {title}
            </h1>
            {root.branch && (
              <span className="inline-flex h-[20px] shrink-0 items-center gap-1 rounded-[5px] border border-[var(--line)] bg-[var(--inset)] px-1.5 font-mono text-[11px] text-[var(--ink-3)]">
                <GitBranch size={10} aria-hidden="true" />
                {root.branch}
              </span>
            )}
            <EnvTag session={root} />
            {root.forkedFrom && <span className="tag tag-micro">{t('native.forkedFrom')}</span>}
          </div>
          {topbarRight && <div className="ml-auto flex shrink-0 items-center gap-2.5">{topbarRight}</div>}
        </header>

        {root.hint && (
          <p className="shrink-0 border-b border-[var(--line)] bg-[var(--inset)] px-5 py-1.5 text-[11.5px] text-[var(--ink-3)]">
            {t('native.launchedFrom', { parent: root.hint.parentTitle || root.hint.selfKey })}
          </p>
        )}

        <div className="mx-auto flex min-h-0 w-full max-w-[820px] flex-1 flex-col [--chat-pad:24px]">
          <ChatThread
            key={`${key}:${currentLocale()}`}
            opened={lastRun}
            read={reads[key]}
            log={log}
            now={root.status === 'idle' ? 0 : now}
            onLoad={onLoad}
            onCopy={onCopy}
            onOpenLink={onOpenLink}
          />
        </div>
        <SessionFacts
          run={lastRun}
          context={latestContext}
          onCopy={onCopy}
          className="border-t border-[var(--line)] px-5"
        />
      </div>
    )
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--canvas)]">
      <div className="mx-auto flex min-h-0 w-full max-w-[820px] flex-1 flex-col">
        <header className="shrink-0 border-b border-[var(--line)] px-[var(--gutter)] pt-5 pb-3.5">
          <div className="flex items-center gap-2.5">
            <AgentMark agent={root.agent} size={18} />
            <h1 className="min-w-0 flex-1 truncate text-[16px] leading-[1.3] font-semibold tracking-[-0.02em] text-[var(--ink)]">
              {title}
            </h1>
            {root.forkedFrom && <span className="tag tag-micro">{t('native.forkedFrom')}</span>}
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-[var(--ink-3)]">
            {project && (
              <span className="truncate" title={root.cwd}>
                {project}
              </span>
            )}
            {root.branch && (
              <>
                {project && <Dot />}
                <span className="inline-flex items-center gap-1 font-mono text-[11.5px]">
                  <GitBranch size={11} aria-hidden="true" />
                  {root.branch}
                </span>
              </>
            )}
            <Dot />
            <span>{formatAge(root.updatedAt)}</span>
            <EnvTag session={root} />
          </div>
          {root.hint && (
            <p className="mt-2 text-[11.5px] text-[var(--ink-3)]">
              {t('native.launchedFrom', { parent: root.hint.parentTitle || root.hint.selfKey })}
            </p>
          )}
        </header>

        <div className="flex min-h-0 flex-1 flex-col [--chat-pad:var(--gutter)]">
          <ChatThread
            key={`${key}:${currentLocale()}`}
            opened={lastRun}
            read={reads[key]}
            log={log}
            now={root.status === 'idle' ? 0 : now}
            onLoad={onLoad}
            onCopy={onCopy}
            onOpenLink={onOpenLink}
          />
          <SessionFacts
            run={lastRun}
            context={latestContext}
            onCopy={onCopy}
            className="border-t border-[var(--line)] px-[var(--gutter)]"
          />
        </div>
      </div>
    </div>
  )
}
