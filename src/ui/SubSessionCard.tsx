// Inline expandable live sub-session card with fixed internal scroll, live activity footer, cost, and rail jump.
import type { Session } from '@shared/contract.ts'
import { briefHeadline, type Run } from '@shared/main-sessions.ts'
import { describeCall } from '@shared/tool-calls.ts'
import { ArrowUpRight, ChevronRight } from 'lucide-react'
import { type MouseEvent, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { t } from '../i18n'
import { agentDisplayName, compactModel, durationMs, formatDuration, runStatus } from '../store/format'
import { resolvedSessionRuns, subSessionCost } from '../store/sub-sessions'
import type { LogEntry, ReadEntry } from '../store/useTranscripts'
import { EffortGauge, isKnownEffort } from './EffortGauge'
import { AgentMark } from './icons'
import { Button, CopyReply, Dot, EnvTag, IconButton, StatusMark, Usd } from './kit'
import { Markdown, type OnCopy, type OnOpenLink } from './Markdown'
import { StepList } from './StepList'

const LIVE_POLL_MS = 3000
const INNER_FOLLOW_THRESHOLD_PX = 20

export interface SubSessionCardProps {
  session: Session
  read?: ReadEntry
  log?: LogEntry
  now: number
  onLoad: (session: Session, force?: boolean) => void
  onCopy: OnCopy
  onOpenLink?: OnOpenLink
  onOpenInRail?: (session: Session) => void
}

function subSessionTitle(session: Session, latestRun?: Run): string {
  const raw = session.title?.trim() ?? ''
  if (raw && !raw.startsWith('nat-')) return raw
  const brief = briefHeadline(latestRun?.brief ?? session.turns[0]?.brief)
  if (brief) return brief
  return agentDisplayName(session.agent)
}

export const SubSessionCard = memo(function SubSessionCard({
  session,
  read,
  log,
  now,
  onLoad,
  onCopy,
  onOpenLink,
  onOpenInRail,
}: SubSessionCardProps) {
  const [open, setOpen] = useState(false)
  const live = session.status !== 'idle'
  const sessionRef = useRef(session)
  sessionRef.current = session
  const liveRef = useRef(live)
  liveRef.current = live

  const scrollerRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const followInnerRef = useRef(live)
  const lastInnerScrollRef = useRef({ top: 0, height: 0 })

  // Collapsed cards stay fed by the 3s session poll; only expanded cards fetch transcripts.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reload only while expanded and when session identity or state updates
  useEffect(() => {
    if (open) onLoad(sessionRef.current)
  }, [open, session.id, session.env, session.status, session.updatedAt, session.turns.length, onLoad])

  useEffect(() => {
    if (!open || !live) return
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') onLoad(sessionRef.current, true)
    }, LIVE_POLL_MS)
    return () => window.clearInterval(timer)
  }, [open, live, onLoad])

  // On expand: live cards start pinned at bottom to follow streaming steps; finished cards open at top for reading.
  useLayoutEffect(() => {
    if (!open) return
    const el = scrollerRef.current
    if (!el) return
    if (liveRef.current) {
      followInnerRef.current = true
      el.scrollTop = el.scrollHeight
    } else {
      followInnerRef.current = false
      el.scrollTop = 0
    }
    lastInnerScrollRef.current = { top: el.scrollTop, height: el.scrollHeight }
  }, [open])

  // Keep live expanded cards pinned to bottom as steps stream in unless the reader scrolls up inside the card.
  useEffect(() => {
    if (!open || !live) return
    const content = contentRef.current
    if (!content || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      const el = scrollerRef.current
      if (!el || !followInnerRef.current) return
      el.scrollTop = el.scrollHeight
      lastInnerScrollRef.current = { top: el.scrollTop, height: el.scrollHeight }
    })
    observer.observe(content)
    return () => observer.disconnect()
  }, [open, live])

  const onInnerScroll = useCallback(() => {
    const el = scrollerRef.current
    if (!el) return
    const top = el.scrollTop
    const height = el.scrollHeight
    const dist = Math.max(0, height - top - el.clientHeight)
    const prev = lastInnerScrollRef.current
    lastInnerScrollRef.current = { top, height }
    if (dist <= INNER_FOLLOW_THRESHOLD_PX) {
      followInnerRef.current = true
    } else if (top < prev.top && height >= prev.height) {
      followInnerRef.current = false
    }
  }, [])

  const onInnerClickCapture = useCallback((event: MouseEvent<HTMLDivElement>) => {
    if (!followInnerRef.current) return
    if ((event.target as Element).closest('summary, .reveal, [aria-expanded]')) {
      followInnerRef.current = false
    }
  }, [])

  const runs = useMemo(() => resolvedSessionRuns(session, log?.turns), [session, log?.turns])
  const latestRun = runs.at(-1)
  const latestTurn = log?.turns.at(-1)
  const title = subSessionTitle(session, latestRun)

  const { usd, hasCost } = useMemo(() => subSessionCost(session), [session])

  const runTools = runs.reduce((sum, run) => sum + run.tools, 0)
  const loggedTools = log?.turns.reduce((sum, turn) => sum + turn.toolCount, 0) ?? 0
  const stepCount = Math.max(runTools, loggedTools)

  const clock = live ? now || Date.now() : 0
  const elapsedMs = runs.reduce((sum, run) => sum + durationMs(run, run.running ? clock : 0), 0)

  const saved = read?.data?.reply
  const subReply = live ? '' : (latestRun && saved?.turn === latestRun.n && saved.text) || latestTurn?.reply || ''
  const subError = read?.error || log?.error || ''
  const liveInfo = read?.data?.live

  const model = latestRun?.model ?? session.model
  const hasEffort = isKnownEffort(session.effort ?? '')
  const readonlyPerm = session.permission === 'readonly'
  const showMeta = Boolean(model || hasEffort || readonlyPerm)

  const lastStep = latestTurn?.steps.at(-1)
  const activeTool =
    lastStep?.kind === 'tool' && lastStep.state === 'running'
      ? describeCall(lastStep.name, lastStep.detail).target || lastStep.name
      : undefined
  const activityText = liveInfo?.preview
    ? t('sub.composing')
    : activeTool
      ? `${t('sub.executing')} · ${activeTool}`
      : t('sub.thinking')

  return (
    <div
      className={`overflow-hidden rounded-[11px] border transition-colors ${
        live ? 'border-[var(--line-strong)] bg-[var(--surface)]' : 'border-[var(--line)] bg-[var(--surface)]'
      }`}
    >
      <div className="flex min-h-[42px] items-center gap-1 pr-1.5">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((prev) => !prev)}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 px-3 py-2 text-left transition-colors hover:bg-[var(--hover)]"
        >
          <ChevronRight
            size={13}
            aria-hidden="true"
            className={`shrink-0 text-[var(--ink-3)] transition-transform ${open ? 'rotate-90' : ''}`}
          />
          <AgentMark agent={session.agent} size={15} />
          <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-[var(--ink)]">{title}</span>
          {!session.id.startsWith('nat-') && (
            <span className="max-w-[112px] shrink-0 truncate font-mono text-[11px] text-[var(--ink-4)]">
              {session.id}
            </span>
          )}
          <EnvTag session={session} />
          <span className="ml-auto flex shrink-0 items-center gap-2 font-mono text-[11.5px] text-[var(--ink-3)] tabular-nums">
            {live ? (
              <>
                {session.stalled && latestRun ? (
                  <StatusMark status={runStatus(latestRun)} />
                ) : (
                  <span className="inline-flex items-center gap-1.5 font-sans text-[12px] font-medium text-[var(--ink)]">
                    <i className="led" />
                    <span className="shimmer">{t('sub.running')}</span>
                  </span>
                )}
                <span className="text-[var(--ink-2)]">{formatDuration(elapsedMs)}</span>
                {stepCount > 0 && <span>{t('session.stepsCount', { n: stepCount })}</span>}
                {(hasCost || usd > 0) && (
                  <span className="text-[var(--ink)]">
                    <Usd value={usd} />
                  </span>
                )}
              </>
            ) : (
              <>
                {latestRun && (latestRun.tone === 'bad' || latestRun.tone === 'warn') && (
                  <StatusMark status={runStatus(latestRun)} />
                )}
                <span>{formatDuration(elapsedMs)}</span>
                {stepCount > 0 && <span>{t('session.stepsCount', { n: stepCount })}</span>}
                {(hasCost || usd > 0) && (
                  <span className="text-[var(--ink-2)]">
                    <Usd value={usd} />
                  </span>
                )}
              </>
            )}
          </span>
        </button>
        {onOpenInRail && (
          <IconButton title={t('sub.openInRail')} onClick={() => onOpenInRail(session)}>
            <ArrowUpRight size={14} />
          </IconButton>
        )}
      </div>

      {open && (
        <div className="flex h-[300px] flex-col border-t border-[var(--line)] bg-[var(--inset)]">
          {(showMeta || (!live && subReply)) && (
            <div className="flex shrink-0 items-center gap-1.5 border-b border-[var(--line)] bg-[var(--surface)] px-3.5 py-1.5 text-[11.5px] text-[var(--ink-3)]">
              {model && <span className="truncate font-mono text-[11px]">{compactModel(model)}</span>}
              {model && hasEffort && <Dot />}
              {hasEffort && <EffortGauge effort={session.effort} />}
              {readonlyPerm && (
                <>
                  {(model || hasEffort) && <Dot />}
                  <span className="tag tag-micro">readonly</span>
                </>
              )}
              {!live && subReply && (
                <div className="ml-auto">
                  <CopyReply text={subReply} onCopy={onCopy} className="size-[22px]!" />
                </div>
              )}
            </div>
          )}

          <div
            ref={scrollerRef}
            onScroll={onInnerScroll}
            onClickCapture={onInnerClickCapture}
            className="quiet-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain px-3.5 py-3"
          >
            <div ref={contentRef} className="min-w-0">
              {subError && (
                <div className="note mb-2 flex items-center justify-between gap-3" data-tone="bad">
                  <span className="min-w-0">{t('transcript.refreshFailed', { error: subError })}</span>
                  <Button onClick={() => onLoad(session, true)} className="btn-small">
                    {t('transcript.tryAgain')}
                  </Button>
                </div>
              )}

              {!latestTurn && !subReply && !subError && live && (
                <div className="py-1">
                  {liveInfo?.preview ? (
                    <Markdown
                      text={liveInfo.preview}
                      onCopy={onCopy}
                      onOpenLink={onOpenLink}
                      className="text-[13px]!"
                    />
                  ) : liveInfo?.thinking ? (
                    <div className="text-[12.5px]">
                      <span className="shimmer">{t('chat.thinking')}</span>
                      <p className="raw-text mt-1.5 text-[var(--ink-4)]">{liveInfo.thinking}</p>
                    </div>
                  ) : (
                    <div role="status" aria-label={t('app.loading')} className="grid gap-2">
                      <i className="skeleton w-[36%]" />
                      <i className="skeleton w-[74%]" />
                    </div>
                  )}
                </div>
              )}

              {!latestTurn && !subReply && !subError && !live && !log && (
                <div role="status" aria-label={t('app.loading')} className="grid gap-2 py-1">
                  <i className="skeleton w-[36%]" />
                  <i className="skeleton w-[74%]" />
                </div>
              )}

              {latestTurn && (live || latestTurn.steps.length > 0) && (
                <StepList turn={latestTurn} running={live} live={liveInfo} onCopy={onCopy} onOpenLink={onOpenLink} />
              )}

              {latestRun && latestRun.tone !== 'good' && latestRun.tone !== 'live' && (
                <div className="mt-2.5 text-[12.5px]">
                  <StatusMark status={runStatus(latestRun)} />
                  {!live && (latestTurn?.detail || !subReply) && (
                    <p className="mt-1 wrap-anywhere text-[var(--ink-2)]">
                      {latestTurn?.detail || t('chat.endedEarly', { n: latestRun.tools })}
                    </p>
                  )}
                </div>
              )}

              {!live && subReply && (
                <Markdown
                  text={subReply}
                  onCopy={onCopy}
                  onOpenLink={onOpenLink}
                  className={
                    latestTurn && latestTurn.steps.length > 0
                      ? 'mt-3 border-t border-[var(--line)] pt-3 text-[13px]!'
                      : 'text-[13px]!'
                  }
                />
              )}

              {!live &&
                log &&
                !subReply &&
                !subError &&
                latestRun?.tone === 'good' &&
                !(latestTurn && latestTurn.steps.length > 0) && (
                  <p className="text-[12.5px] text-[var(--ink-3)]">{t('transcript.noReply')}</p>
                )}
            </div>
          </div>

          {live && (
            <div className="sub-live-footer relative flex shrink-0 items-center gap-2.5 overflow-hidden border-t border-[var(--line)] bg-[var(--surface)] px-3.5 py-2 text-[12px]">
              <i aria-hidden="true" className="sub-live-beam" />
              <span aria-hidden="true" className="sub-cadence">
                <i />
                <i />
                <i />
              </span>
              <span
                role="status"
                aria-live="polite"
                className="min-w-0 flex-1 truncate font-medium text-[var(--ink-2)]"
              >
                <span className="shimmer">{activityText}</span>
              </span>
              <span className="shrink-0 font-mono text-[11px] text-[var(--ink-4)] tabular-nums">
                {formatDuration(elapsedMs)}
              </span>
            </div>
          )}
        </div>
      )}
    </div>
  )
})
