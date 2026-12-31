// One session as a chat: what the coordinator asked in each turn, what the agent did, and what it answered.
import type { Session } from '@shared/contract.ts'
import { type Run, sessionRuns } from '@shared/main-sessions.ts'
import type { Turn } from '@shared/turns.ts'
import { Check, ChevronDown, ChevronRight, Copy, GitBranch } from 'lucide-react'
import { useReducedMotion } from 'motion/react'
import { memo, type RefObject, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { t } from '../i18n'
import { agentDisplayName, durationMs, formatCountdown, formatDuration, formatMoment, runStatus } from '../store/format'
import type { LogEntry, ReadEntry } from '../store/useTranscripts'
import { Collapsible, Disclosure } from './Collapsible'
import { Button, IconButton, StatusMark } from './kit'
import { StopButton } from './LedgerRound'
import { Markdown, type OnCopy } from './Markdown'
import { StepList } from './StepList'

/** Four lines of a prompt. */
const PROMPT_LIMIT = 88
const SCROLL_MARGIN = 14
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
  read?: ReadEntry
  log?: LogEntry
  now: number
  onLoad: (session: Session, force?: boolean) => void
  onStop?: (session: Session) => void
  onCopy: OnCopy
}

function CopyReply({ text, onCopy }: { text: string; onCopy: OnCopy }) {
  const [copied, setCopied] = useState(false)
  const copy = () => {
    onCopy(text, t('session.replyCopied'))
    setCopied(true)
    setTimeout(() => setCopied(false), 1400)
  }
  return (
    <IconButton title={t(copied ? 'session.replyCopied' : 'session.copyReply')} onClick={copy} className="mt-1 -ml-1.5">
      {copied ? <Check size={14} /> : <Copy size={14} />}
    </IconButton>
  )
}

/** Stands in for a transcript that is still on its way. */
const Skeleton = () => (
  <div role="status" aria-label={t('app.loading')} className="mt-5 grid gap-[11px]">
    <i className="skeleton w-[34%]" />
    <i className="skeleton w-[88%]" />
    <i className="skeleton w-[72%]" />
  </div>
)

interface WorkProps extends Pick<ChatThreadProps, 'read' | 'now' | 'onStop' | 'onCopy'> {
  run: Run
  turn?: Turn
  replied: boolean
}

/** Open while there is nothing else to read, folded once the reply speaks for it. */
function Work({ run, turn, read, replied, now, onStop, onCopy }: WorkProps) {
  const [picked, setPicked] = useState<boolean>()
  const { running, session } = run
  const open = picked ?? !replied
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
      {turn && (running || turn.steps.length > 0) ? (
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
          <StepList turn={turn} running={running} live={read?.data?.live} onCopy={onCopy} />
        </Disclosure>
      ) : (
        <p className="flex items-center gap-[7px] text-[13px] leading-[20px] text-[var(--ink-3)]">{heading}</p>
      )}
      {running && onStop && (
        <span className="absolute -top-[2px] right-0">
          <StopButton session={session} onStop={onStop} />
        </span>
      )}
    </div>
  )
}

interface ChatTurnProps extends Pick<ChatThreadProps, 'read' | 'now' | 'onStop' | 'onCopy'> {
  run: Run
  turn?: Turn
  /** The log has not arrived yet, so a missing turn says nothing. */
  pending: boolean
  error: string
  anchor?: RefObject<HTMLElement | null>
  onRetry: () => void
}

/** Memoized, and handed a moving clock only while it runs, so finished turns sit out the live ticks. */
const ChatTurn = memo(function ChatTurn(props: ChatTurnProps) {
  const { run, turn, pending, read, error, anchor, now, onRetry, onStop, onCopy } = props
  const { running, tone } = run
  const status = runStatus(run)
  const saved = read?.data?.reply
  const reply = running ? '' : (saved?.turn === run.n && saved.text) || turn?.reply || ''
  const prompt = turn?.brief || run.brief || ''

  return (
    <section ref={anchor} aria-label={t('stage.turn', { n: run.n })} className="min-w-0 not-first:mt-[38px]">
      {run.totalTurns > 1 && (
        <p className="mx-1 mb-[6px] text-right text-[11.5px] text-[var(--ink-4)]">
          {t('stage.turn', { n: run.n })} · <time dateTime={run.startedAt}>{formatMoment(run.startedAt)}</time>
        </p>
      )}
      {prompt && (
        <div className="bubble">
          <Collapsible limit={PROMPT_LIMIT} more={t('chat.more')} less={t('chat.less')}>
            <Markdown text={prompt} onCopy={onCopy} className="text-[13.5px]! leading-[1.55]! text-[var(--ink)]!" />
          </Collapsible>
        </div>
      )}

      <article aria-label={agentDisplayName(run.session.agent)} className="min-w-0">
        <Work run={run} turn={turn} read={read} replied={Boolean(reply)} now={now} onStop={onStop} onCopy={onCopy} />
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
            <Markdown text={reply} onCopy={onCopy} className="mt-[22px]" />
            <CopyReply text={reply} onCopy={onCopy} />
          </>
        )}
        {!pending && !error && !reply && tone === 'good' && (
          <p className="mt-4 text-[13px] text-[var(--ink-3)]">{t('transcript.noReply')}</p>
        )}
      </article>
    </section>
  )
})

/** Expands a native session's single catalog summary into per-turn runs once its lazy transcript loads. */
function nativeRuns(session: Session, turns: Turn[]): Run[] {
  const summaries = turns.map((turn) => ({
    n: turn.n,
    startedAt: turn.startedAt || session.createdAt,
    endedAt: turn.endedAt ?? undefined,
    outcome: turn.outcome || undefined,
    kind: turn.kind || undefined,
    tools: turn.toolCount,
    failedTools: turn.failedTools || undefined,
    usage: turn.usage,
    context: turn.context,
    model: turn.model ?? session.model,
    brief: turn.brief || undefined,
  }))
  return sessionRuns({ ...session, turns: summaries }).map((run) => ({ ...run, session }))
}

export function ChatThread({ opened, read, log, now, onLoad, onStop, onCopy }: ChatThreadProps) {
  const { session } = opened
  const runs = useMemo(
    () =>
      session.origin === 'native' && log && log.turns.length > 0
        ? nativeRuns(session, log.turns)
        : sessionRuns(session),
    [session, log],
  )
  const retry = useCallback(() => onLoad(session, true), [session, onLoad])
  const still = useReducedMotion()
  const scroller = useRef<HTMLDivElement>(null)
  const target = useRef<HTMLElement>(null)
  const settled = useRef(false)
  const loaded = Boolean(log)
  const [measured, setMeasured] = useState<boolean | null>(null)

  // Opens at the clicked turn, and returns to it once full texts replace the excerpts above. The state change
  // lands together with the prompts' own measurements, so the offset is read after they are cut.
  useLayoutEffect(() => setMeasured(loaded), [loaded])
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the layout above the turn has changed
  useLayoutEffect(() => {
    const top = (target.current?.offsetTop ?? 0) - SCROLL_MARGIN
    // Only moving between turns that are already on the page is worth watching.
    scroller.current?.scrollTo({ top, behavior: settled.current && !still ? 'smooth' : 'instant' })
    settled.current = measured === true
  }, [measured, opened.n])

  return (
    <div ref={scroller} className="chat-scroll quiet-scroll animate-[reveal_200ms]">
      {runs.map((run, i) => {
        const latest = i === runs.length - 1
        const turn = log?.turns.find((item) => item.n === run.n)
        return (
          <ChatTurn
            key={run.n}
            run={run}
            turn={turn}
            read={latest ? read : undefined}
            pending={!log}
            error={latest ? read?.error || log?.error || '' : !turn ? log?.error || '' : ''}
            anchor={run.n === opened.n ? target : undefined}
            now={run.running ? now : 0}
            onRetry={retry}
            onStop={onStop}
            onCopy={onCopy}
          />
        )
      })}
    </div>
  )
}
