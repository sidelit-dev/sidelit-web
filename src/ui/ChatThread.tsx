// One read-only session thread with smart stick-to-bottom following, live step tracking, and internal link routing.
import type { Session } from '@shared/contract.ts'
import { type Run, sessionKey } from '@shared/main-sessions.ts'
import type { Turn } from '@shared/turns.ts'
import { Activity, ChevronDown, ChevronRight, GitBranch } from 'lucide-react'
import { useReducedMotion } from 'motion/react'
import {
  type MouseEvent,
  memo,
  type RefObject,
  startTransition,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { t } from '../i18n'
import { agentDisplayName, durationMs, formatCountdown, formatDuration, formatMoment, runStatus } from '../store/format'
import { assignSubSessionsByTurn, resolvedSessionRuns } from '../store/sub-sessions'
import type { LogEntry, ReadEntry } from '../store/useTranscripts'
import { Collapsible, Disclosure } from './Collapsible'
import { Button, CopyReply, StatusMark } from './kit'
import { Markdown, type OnCopy, type OnOpenLink } from './Markdown'
import { StepList } from './StepList'
import { SubSessionCard } from './SubSessionCard'

/** Four lines of a prompt. */
const PROMPT_LIMIT = 88
const INITIAL_RENDER_TURNS = 12
const SCROLL_MARGIN = 14
const FOLLOW_THRESHOLD_PX = 24
const JUMP_PILL_DISTANCE_PX = 280
const COUNTDOWN_TICK_MS = 30_000
const ISO_TIMESTAMP = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})\b/g
const QUOTA_RESET_HINT =
  /(?:usage|rate|quota|spend|5-?hour|weekly)\s*(?:limit|cap|window|exceeded)|limit\s+(?:reached|exceeded)|resets?\s+(?:at\s+|in\s+)?(?:\d{4}-\d{2}-\d{2}T|\d)/i
const RESET_PHRASE = /\bresets?\b/i
const INLINE_DIAGNOSTIC = /\s+(?:—|--|:)?\s*(stderr:|raw:|details:)\s*([\s\S]+)$/i

function extractResetTimestamp(normalized: string, kind: string): string | null {
  const hintMatch = normalized.match(QUOTA_RESET_HINT)
  const isQuotaKind = kind === 'quota' || kind === 'rate_limit'
  if (!isQuotaKind && !hintMatch) return null
  const resetMatch = normalized.match(RESET_PHRASE)
  const anchor = resetMatch?.index ?? hintMatch?.index ?? 0
  const after = normalized
    .slice(anchor)
    .match(ISO_TIMESTAMP)
    ?.find((ts) => Number.isFinite(Date.parse(ts)))
  if (after) return after
  if (isQuotaKind) {
    return normalized.match(ISO_TIMESTAMP)?.find((ts) => Number.isFinite(Date.parse(ts))) ?? null
  }
  return null
}

function splitErrorDetail(raw: string, kind = ''): { summary: string; tail: string; resetsAt: string | null } {
  const normalized = raw.replaceAll('\r\n', '\n')
  const lines = normalized.split('\n')
  const firstIdx = lines.findIndex((line) => line.trim().length > 0)
  if (firstIdx === -1) return { summary: '', tail: '', resetsAt: null }
  let summary = lines[firstIdx].trim()
  let tail = lines
    .slice(firstIdx + 1)
    .join('\n')
    .trim()
  if (!tail) {
    const inline = summary.match(INLINE_DIAGNOSTIC)
    if (inline && inline.index !== undefined && inline.index > 0) {
      tail = `${inline[1]} ${inline[2]}`.trim()
      summary = summary.slice(0, inline.index).trim()
    }
  }
  const resetsAt = extractResetTimestamp(normalized, kind)
  return { summary, tail, resetsAt }
}

/** Keeps the human-readable summary and active quota reset countdown inline, folding raw stderr tails behind a disclosure. */
function ErrorDetail({ text, kind = '', className = '' }: { text: string; kind?: string; className?: string }) {
  const [open, setOpen] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  const { summary, tail, resetsAt } = splitErrorDetail(text, kind)
  const resetMs = resetsAt ? Date.parse(resetsAt) : Number.NaN
  const showReset = Number.isFinite(resetMs) && resetMs > now

  useEffect(() => {
    if (!showReset) return
    const id = setInterval(() => setNow(Date.now()), COUNTDOWN_TICK_MS)
    return () => clearInterval(id)
  }, [showReset])

  if (!summary) return null
  return (
    <div className={className}>
      <p className="wrap-anywhere">{summary}</p>
      {showReset && resetsAt && (
        <p className="mt-1 flex flex-wrap items-center gap-x-2 text-[11.5px] text-[var(--ink-3)]">
          <span>{formatCountdown(resetsAt)}</span>
          <time dateTime={resetsAt}>{formatMoment(resetsAt)}</time>
        </p>
      )}
      {tail && (
        <Disclosure
          open={open}
          onToggle={setOpen}
          className="mt-1.5"
          summary={
            <>
              <ChevronRight size={12} className={`shrink-0 transition-transform ${open ? 'rotate-90' : ''}`} />
              <span className="text-[12px]">{t('chat.errorDetails')}</span>
            </>
          }
        >
          <pre className="raw-text quiet-scroll mt-1.5 max-h-[240px] overflow-auto rounded-[8px] border border-[var(--line)] bg-[var(--inset)] p-3 text-[11.5px]! text-[var(--ink-2)]">
            {tail}
          </pre>
        </Disclosure>
      )}
    </div>
  )
}

export interface ChatThreadProps {
  /** The run that was clicked; the thread shows its whole session. */
  opened: Run
  /** Explicit historical turn number (< runs.length) to anchor to; omit to land at the latest bottom turn. */
  openedTurn?: number
  read?: ReadEntry
  log?: LogEntry
  reads?: Record<string, ReadEntry>
  logs?: Record<string, LogEntry>
  subSessions?: ReadonlyMap<string, Session>
  now: number
  onLoad: (session: Session, force?: boolean) => void
  onCopy: OnCopy
  onOpenLink?: OnOpenLink
  onOpenSubSession?: (session: Session) => void
}

/** Stands in for a transcript that is still on its way. */
const Skeleton = () => (
  <div role="status" aria-label={t('app.loading')} className="mt-5 grid gap-[11px]">
    <i className="skeleton w-[34%]" />
    <i className="skeleton w-[88%]" />
    <i className="skeleton w-[72%]" />
  </div>
)

interface WorkProps extends Pick<ChatThreadProps, 'read' | 'now' | 'onCopy' | 'onOpenLink'> {
  run: Run
  turn?: Turn
  replied: boolean
}

const isWakeupStep = (step: Turn['steps'][number]): boolean => step.kind === 'notice' && step.label === 'wakeup'

/** Open while there is nothing else to read, folded once the reply speaks for it. */
function Work({ run, turn, read, replied, now, onCopy, onOpenLink }: WorkProps) {
  const [picked, setPicked] = useState<boolean>()
  const { running } = run
  const open = picked ?? !replied
  const hasWorkSteps = turn ? turn.steps.some((step) => !isWakeupStep(step)) : false
  const time = formatDuration(durationMs(run, now))
  const heading = running ? (
    <>
      <i className="led" />
      <span className="shimmer">{t('chat.working', { time })}</span>
    </>
  ) : (
    <span title={`${formatMoment(run.startedAt)} – ${formatMoment(run.endedAt ?? run.updatedAt)}`}>
      {t('chat.workedFor', { time })}
    </span>
  )
  return (
    <div className="relative mt-5">
      {turn && (running || hasWorkSteps) ? (
        <Disclosure
          open={open}
          onToggle={setPicked}
          summary={
            <>
              {heading}
              <ChevronDown size={13} className={`shrink-0 transition-transform ${open ? '' : '-rotate-90'}`} />
            </>
          }
        >
          <StepList turn={turn} running={running} live={read?.data?.live} onCopy={onCopy} onOpenLink={onOpenLink} />
        </Disclosure>
      ) : (
        <p className="flex items-center gap-[7px] text-[13px] leading-[20px] text-[var(--ink-3)]">{heading}</p>
      )}
    </div>
  )
}

interface ChatTurnProps
  extends Pick<
    ChatThreadProps,
    'read' | 'reads' | 'logs' | 'subSessions' | 'now' | 'onLoad' | 'onCopy' | 'onOpenLink' | 'onOpenSubSession'
  > {
  run: Run
  turn?: Turn
  matchedSubs: Session[]
  /** The log has not arrived yet, so a missing turn says nothing. */
  pending: boolean
  error: string
  anchor?: RefObject<HTMLElement | null>
  onRetry: () => void
}

/** Memoized, and handed a moving clock only while it or a referenced sub-session runs, so finished turns sit out ticks. */
const ChatTurn = memo(function ChatTurn(props: ChatTurnProps) {
  const { run, turn, matchedSubs, pending, read, reads, logs, subSessions, error, anchor, now } = props
  const { onLoad, onRetry, onCopy, onOpenLink, onOpenSubSession } = props
  const { running, tone } = run
  const status = runStatus(run)
  const saved = read?.data?.reply
  const reply = running ? '' : (saved?.turn === run.n && saved.text) || turn?.reply || ''
  const prompt = turn?.brief || run.brief || ''
  const wakeups = (turn?.steps ?? []).filter((step): step is Extract<Turn['steps'][number], { kind: 'notice' }> =>
    isWakeupStep(step),
  )

  return (
    <section ref={anchor} aria-label={t('stage.turn', { n: run.n })} className="min-w-0 not-first:mt-[38px]">
      {run.totalTurns > 1 && prompt && (
        <p className="mx-1 mb-[6px] text-right text-[11.5px] text-[var(--ink-4)]">
          {t('stage.turn', { n: run.n })} · <time dateTime={run.startedAt}>{formatMoment(run.startedAt)}</time>
        </p>
      )}
      {prompt && (
        <div className="bubble">
          <Collapsible limit={PROMPT_LIMIT} more={t('chat.more')} less={t('chat.less')}>
            <Markdown
              text={prompt}
              onCopy={onCopy}
              onOpenLink={onOpenLink}
              className="text-[13.5px]! leading-[1.55]! text-[var(--ink)]!"
            />
          </Collapsible>
        </div>
      )}

      <article aria-label={agentDisplayName(run.session.agent)} className="min-w-0">
        {wakeups.length > 0 && (
          <div className="mt-3 flex flex-col gap-1.5">
            {wakeups.map((wakeup, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: wakeups append in chronological order
              <div key={`${wakeup.at}:${i}`} className="wakeup-strip">
                <Activity size={12} className="shrink-0 text-[var(--ink-4)]" aria-hidden="true" />
                <span className="min-w-0 truncate">{wakeup.text}</span>
              </div>
            ))}
          </div>
        )}
        <Work
          run={run}
          turn={turn}
          read={read}
          replied={Boolean(reply)}
          now={now}
          onCopy={onCopy}
          onOpenLink={onOpenLink}
        />
        {pending && !reply && !error && <Skeleton />}
        {error && (
          <div className="note mt-4 flex items-center justify-between gap-3" data-tone="bad">
            <span className="min-w-0">{t('transcript.refreshFailed', { error })}</span>
            <Button onClick={onRetry} className="btn-small">
              {t('transcript.tryAgain')}
            </Button>
          </div>
        )}
        {read?.data?.notices?.map((notice) => {
          const key = `${notice.kind}:${notice.text}`
          if (notice.kind === 'compacted') {
            return (
              <div
                key={key}
                title={notice.text || undefined}
                className="my-4 flex items-center gap-3 text-[11px] text-[var(--ink-4)]"
              >
                <span className="h-px flex-1 bg-[var(--line)]" aria-hidden="true" />
                <span>{t('chat.compacted')}</span>
                <span className="h-px flex-1 bg-[var(--line)]" aria-hidden="true" />
              </div>
            )
          }
          if (notice.kind === 'wakeup') {
            return (
              <div key={key} className="wakeup-strip mt-3">
                <Activity size={12} className="shrink-0 text-[var(--ink-4)]" aria-hidden="true" />
                <span className="min-w-0 truncate">{notice.text}</span>
              </div>
            )
          }
          if (notice.kind === 'subagent') {
            return (
              <p key={key} className="mt-3 flex items-center gap-[7px] text-[12px] wrap-anywhere text-[var(--ink-3)]">
                <GitBranch size={12} className="shrink-0 text-[var(--ink-4)]" aria-hidden="true" />
                <span>{notice.text}</span>
              </p>
            )
          }
          return (
            <div key={key} className="note mt-4" data-tone={notice.kind === 'error' ? 'bad' : 'warn'}>
              <ErrorDetail text={`${notice.kind}: ${notice.text}`} kind={notice.kind} />
            </div>
          )
        })}
        {tone !== 'good' && tone !== 'live' && (
          <div className="mt-5 text-[13.5px]">
            <StatusMark status={status} />
            {!running && (
              <ErrorDetail
                text={turn?.detail || (!reply ? t('chat.endedEarly', { n: run.tools }) : '')}
                kind={run.kind || turn?.kind || ''}
                className="mt-1 text-[var(--ink-2)]"
              />
            )}
          </div>
        )}
        {reply && (
          <>
            <Markdown
              text={reply}
              subSessions={subSessions}
              onCopy={onCopy}
              onOpenLink={onOpenLink}
              className="mt-[22px]"
            />
            <CopyReply text={reply} onCopy={onCopy} />
          </>
        )}
        {matchedSubs.length > 0 && (
          <div className="mt-3.5 flex flex-col gap-2">
            {matchedSubs.map((sub) => {
              const subKey = sessionKey(sub)
              return (
                <SubSessionCard
                  key={subKey}
                  session={sub}
                  read={reads?.[subKey]}
                  log={logs?.[subKey]}
                  now={sub.status !== 'idle' ? now : 0}
                  onLoad={onLoad}
                  onCopy={onCopy}
                  onOpenLink={onOpenLink}
                  onOpenInRail={onOpenSubSession}
                />
              )
            })}
          </div>
        )}
        {!pending && !error && !reply && tone === 'good' && (
          <p className="mt-4 text-[13px] text-[var(--ink-3)]">{t('transcript.noReply')}</p>
        )}
      </article>
    </section>
  )
})

const EMPTY_SUBS: Session[] = []

export function ChatThread({
  opened,
  openedTurn,
  read,
  log,
  reads,
  logs,
  subSessions,
  now,
  onLoad,
  onCopy,
  onOpenLink,
  onOpenSubSession,
}: ChatThreadProps) {
  const { session } = opened
  const runs = useMemo(() => resolvedSessionRuns(session, log?.turns), [session, log?.turns])
  const turnsByNumber = useMemo(() => new Map((log?.turns ?? []).map((item) => [item.n, item])), [log?.turns])
  const selfKey = sessionKey(session)
  const matchedSubsByTurn = useMemo(() => {
    if (!subSessions || subSessions.size === 0) return new Map<number, Session[]>()
    const lastIndex = runs.length - 1
    const turnInputs = runs.map((run, i) => {
      const latest = i === lastIndex
      const turn = turnsByNumber.get(run.n)
      const saved = latest ? read?.data?.reply : undefined
      const reply = run.running ? '' : (saved?.turn === run.n && saved.text) || turn?.reply || ''
      const livePreview = latest && run.running ? (read?.data?.live?.preview ?? '') : ''
      return {
        n: run.n,
        texts: [
          reply,
          livePreview,
          ...(turn?.steps ?? []).flatMap((step) =>
            step.kind === 'tool' ? (step.detail ? [step.detail] : []) : step.text ? [step.text] : [],
          ),
        ],
      }
    })
    return assignSubSessionsByTurn(turnInputs, subSessions, selfKey)
  }, [runs, turnsByNumber, read, subSessions, selfKey])
  const retry = useCallback(() => onLoad(session, true), [session, onLoad])
  const still = useReducedMotion()
  const scroller = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const target = useRef<HTMLElement>(null)
  const loaded = Boolean(log)
  const followLatest = openedTurn === undefined || openedTurn >= runs.length

  const lastRun = runs.at(-1)
  const isRunning = lastRun?.running === true
  const totalSteps = useMemo(() => (log?.turns ?? []).reduce((sum, turn) => sum + turn.steps.length, 0), [log])
  const totalStepsRef = useRef(totalSteps)
  totalStepsRef.current = totalSteps

  const [following, setFollowing] = useState(followLatest)
  const followingRef = useRef(followLatest)
  const [farFromBottom, setFarFromBottom] = useState(false)
  const [finishedSinceUnfollow, setFinishedSinceUnfollow] = useState(false)
  const [fullHistoryMounted, setFullHistoryMounted] = useState(false)
  const unfollowStepsRef = useRef(totalSteps)
  const lastScrollRef = useRef({ top: 0, height: 0 })
  const openedOnceRef = useRef(false)
  const wasRunningRef = useRef(isRunning)

  const shouldWindow = loaded && openedTurn === undefined && !fullHistoryMounted && runs.length > INITIAL_RENDER_TURNS
  const renderStart = shouldWindow ? runs.length - INITIAL_RENDER_TURNS : 0
  const visibleRuns = renderStart > 0 ? runs.slice(renderStart) : runs
  const prevRenderStartRef = useRef(renderStart)

  // Mount earlier turns in a non-blocking transition right after the first loaded frame paints.
  useEffect(() => {
    if (!shouldWindow) return
    startTransition(() => setFullHistoryMounted(true))
  }, [shouldWindow])

  // Preserve visual scroll position when earlier turns prepend above the initial window.
  useLayoutEffect(() => {
    const prevStart = prevRenderStartRef.current
    prevRenderStartRef.current = renderStart
    if (prevStart <= renderStart) return
    const el = scroller.current
    if (!el) return
    if (followingRef.current) {
      el.scrollTop = el.scrollHeight
    } else {
      el.scrollTop += el.scrollHeight - lastScrollRef.current.height
    }
    lastScrollRef.current = { top: el.scrollTop, height: el.scrollHeight }
  }, [renderStart])

  // Track when an active turn completes while the reader is scrolled up inspecting history.
  useEffect(() => {
    if (wasRunningRef.current && !isRunning && !followingRef.current) {
      setFinishedSinceUnfollow(true)
    }
    wasRunningRef.current = isRunning
  }, [isRunning])

  // Opening -> Following (or historical anchor): land at the exact bottom once the transcript loads.
  useLayoutEffect(() => {
    const el = scroller.current
    if (!el) return
    if (followLatest) {
      if (!loaded && openedOnceRef.current) return
      followingRef.current = true
      setFollowing(true)
      setFarFromBottom(false)
      setFinishedSinceUnfollow(false)
      unfollowStepsRef.current = totalStepsRef.current
      el.scrollTop = el.scrollHeight
      lastScrollRef.current = { top: el.scrollTop, height: el.scrollHeight }
      if (loaded) openedOnceRef.current = true
      return
    }
    if (!loaded || openedTurn === undefined) return
    followingRef.current = false
    setFollowing(false)
    unfollowStepsRef.current = totalStepsRef.current
    const top = (target.current?.offsetTop ?? 0) - SCROLL_MARGIN
    el.scrollTo({ top, behavior: openedOnceRef.current && !still ? 'smooth' : 'instant' })
    lastScrollRef.current = { top: el.scrollTop, height: el.scrollHeight }
    openedOnceRef.current = true
  }, [loaded, followLatest, openedTurn, still])

  // Stick to bottom seamlessly whenever streaming turns/steps grow while in Following state.
  useEffect(() => {
    const content = contentRef.current
    if (!content || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      const el = scroller.current
      if (!el) return
      if (followingRef.current) {
        el.scrollTop = el.scrollHeight
        lastScrollRef.current = { top: el.scrollTop, height: el.scrollHeight }
        setFarFromBottom(false)
      } else {
        const dist = Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight)
        setFarFromBottom(dist > JUMP_PILL_DISTANCE_PX)
      }
    })
    observer.observe(content)
    return () => observer.disconnect()
  }, [])

  const onScroll = useCallback(() => {
    const el = scroller.current
    if (!el) return
    const top = el.scrollTop
    const height = el.scrollHeight
    const dist = Math.max(0, height - top - el.clientHeight)
    const prev = lastScrollRef.current
    lastScrollRef.current = { top, height }

    setFarFromBottom(dist > JUMP_PILL_DISTANCE_PX)
    if (dist <= FOLLOW_THRESHOLD_PX) {
      if (!followingRef.current) {
        followingRef.current = true
        setFollowing(true)
        setFinishedSinceUnfollow(false)
      }
      unfollowStepsRef.current = totalStepsRef.current
    } else if (top < prev.top && height >= prev.height) {
      if (followingRef.current) {
        followingRef.current = false
        unfollowStepsRef.current = totalStepsRef.current
        setFollowing(false)
      }
    }
  }, [])

  const onClickCapture = useCallback((event: MouseEvent<HTMLDivElement>) => {
    if (!followingRef.current) return
    if ((event.target as Element).closest('summary, .reveal, [aria-expanded]')) {
      followingRef.current = false
      unfollowStepsRef.current = totalStepsRef.current
      setFollowing(false)
    }
  }, [])

  const jumpToBottom = useCallback(() => {
    const el = scroller.current
    followingRef.current = true
    setFollowing(true)
    setFarFromBottom(false)
    setFinishedSinceUnfollow(false)
    unfollowStepsRef.current = totalStepsRef.current
    if (!el) return
    lastScrollRef.current = { top: el.scrollTop, height: el.scrollHeight }
    el.scrollTo({ top: el.scrollHeight, behavior: still ? 'instant' : 'smooth' })
  }, [still])

  const deltaSteps = Math.max(0, totalSteps - unfollowStepsRef.current)
  const showPill = !following && (isRunning || finishedSinceUnfollow || farFromBottom)
  const workingTime = isRunning && lastRun ? formatDuration(durationMs(lastRun, now)) : ''

  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
      <div
        ref={scroller}
        onScroll={onScroll}
        onClickCapture={onClickCapture}
        className="chat-scroll quiet-scroll animate-[reveal_200ms]"
      >
        <div ref={contentRef} className="min-w-0">
          {visibleRuns.map((run, i) => {
            const latest = i === visibleRuns.length - 1
            const turn = turnsByNumber.get(run.n)
            const matchedSubs = matchedSubsByTurn.get(run.n) ?? EMPTY_SUBS
            const hasLiveSub = matchedSubs.some((sub) => sub.status !== 'idle')
            return (
              <ChatTurn
                key={run.n}
                run={run}
                turn={turn}
                matchedSubs={matchedSubs}
                read={latest ? read : undefined}
                reads={matchedSubs.length > 0 ? reads : undefined}
                logs={matchedSubs.length > 0 ? logs : undefined}
                subSessions={subSessions}
                pending={!log}
                error={latest ? read?.error || log?.error || '' : !turn ? log?.error || '' : ''}
                anchor={openedTurn !== undefined && run.n === openedTurn ? target : undefined}
                now={run.running || hasLiveSub ? now : 0}
                onLoad={onLoad}
                onRetry={retry}
                onCopy={onCopy}
                onOpenLink={onOpenLink}
                onOpenSubSession={onOpenSubSession}
              />
            )
          })}
        </div>
      </div>

      {showPill && (
        <button type="button" onClick={jumpToBottom} className="follow-pill">
          {isRunning && <i className="led" />}
          <span>
            {isRunning
              ? deltaSteps > 0
                ? t('chat.followWorkingSteps', { time: workingTime, n: deltaSteps })
                : t('chat.followWorking', { time: workingTime })
              : finishedSinceUnfollow
                ? t('chat.followReady')
                : t('chat.followBottom')}
          </span>
        </button>
      )}
    </div>
  )
}
