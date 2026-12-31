// What an agent did during one turn: its commentary, with the tool calls between folded into one line each.
import { describeCall, type ToolActivity } from '@shared/tool-calls.ts'
import type { Step, Turn } from '@shared/turns.ts'
import { ChevronRight, GitBranch, TriangleAlert } from 'lucide-react'
import { memo, useState } from 'react'
import { type MessageKey, t } from '../i18n'
import { formatDuration } from '../store/format'
import type { ReadEntry } from '../store/useTranscripts'
import { Disclosure } from './Collapsible'
import { Markdown, type OnCopy, type OnOpenLink } from './Markdown'

type ToolStep = Extract<Step, { kind: 'tool' }>

/** In the order a summary lists them. */
const ACTIVITIES: Array<{ kind: ToolActivity; done: MessageKey; one?: MessageKey; now: MessageKey }> = [
  { kind: 'edit', done: 'work.edited', one: 'work.editedOne', now: 'work.editing' },
  { kind: 'read', done: 'work.read', one: 'work.readOne', now: 'work.reading' },
  { kind: 'search', done: 'work.searched', one: 'work.searchedOne', now: 'work.searching' },
  { kind: 'webSearch', done: 'work.webSearched', one: 'work.webSearchedOne', now: 'work.webSearching' },
  { kind: 'webFetch', done: 'work.webFetched', one: 'work.webFetchedOne', now: 'work.webFetching' },
  { kind: 'ran', done: 'work.ran', one: 'work.ranOne', now: 'work.running' },
  { kind: 'mcp', done: 'work.mcpCalled', one: 'work.mcpOne', now: 'work.mcpCalling' },
  { kind: 'subagent', done: 'work.subagentCalled', one: 'work.subagentOne', now: 'work.subagentCalling' },
  { kind: 'plan', done: 'work.planned', now: 'work.planning' },
  { kind: 'other', done: 'work.used', one: 'work.usedOne', now: 'work.using' },
]

const ACTIVITY_BY_KIND = new Map(ACTIVITIES.map((entry) => [entry.kind, entry]))
const LONG_DETAIL = 110

const isFailed = (step: ToolStep) => step.state === 'failed'

/** Like "Edited 2 files · Ran 1 command", or lone-call phrasing like "Read args.ts" when there is only one call. */
function summarize(steps: ToolStep[]): string {
  if (steps.length === 1) {
    const desc = describeCall(steps[0].name, steps[0].detail)
    const entry = ACTIVITY_BY_KIND.get(desc.activity)
    if (entry?.one && desc.target) return t(entry.one, { target: desc.target })
  }
  const calls = Map.groupBy(steps, (step) => describeCall(step.name, step.detail).activity)
  return ACTIVITIES.flatMap(({ kind, done }) => {
    const own = calls.get(kind)
    if (!own) return []
    const files = kind === 'edit' || kind === 'read'
    return t(done, { n: files ? new Set(own.map((step) => step.detail || step)).size : own.length })
  }).join(' · ')
}

function Call({ step }: { step: ToolStep }) {
  const [open, setOpen] = useState(false)
  const { command, headline } = describeCall(step.name, step.detail)
  const failed = isFailed(step)
  const row = (
    <span className="grid w-full min-w-0 grid-cols-[52px_minmax(0,1fr)_auto] items-baseline gap-2 py-[3px] text-[12px] leading-[18px] text-[var(--ink-4)]">
      <span className="truncate" title={step.name}>
        {step.name}
      </span>
      <code className={`truncate font-mono ${failed ? 'text-[var(--bad)]' : 'text-[var(--ink-2)]'}`}>{headline}</code>
      <span className="text-[11.5px] whitespace-nowrap">
        {failed ? (
          <span className="text-[var(--bad)]">{t('transcript.failed')}</span>
        ) : (
          step.state !== 'running' && (step.ms ?? 0) >= 1000 && formatDuration(step.ms ?? 0)
        )}
      </span>
    </span>
  )
  if (command.length <= LONG_DETAIL && command === headline) return row
  return (
    <Disclosure open={open} onToggle={setOpen} summary={row} className="[&>summary]:w-full">
      <pre className="raw-text quiet-scroll my-1 max-h-[300px] overflow-auto rounded-[8px] border border-[var(--line)] bg-[var(--inset)] p-3 text-[var(--ink-2)]">
        {command}
      </pre>
    </Disclosure>
  )
}

function ActivityGroup({ steps, active = false }: { steps: ToolStep[]; active?: boolean }) {
  const [open, setOpen] = useState(false)
  const failed = steps.filter(isFailed).length
  const firstDesc = describeCall(steps[0].name, steps[0].detail)
  const entry = ACTIVITY_BY_KIND.get(firstDesc.activity) ?? ACTIVITIES[0]
  // Never fall back to raw unsanitized headline in the collapsed summary.
  const label = active ? t(entry.now, { target: firstDesc.target || steps[0].name }) : summarize(steps)
  return (
    <Disclosure
      open={open}
      onToggle={setOpen}
      className="my-[8px]"
      summary={
        <>
          <ChevronRight size={13} className={`shrink-0 transition-transform ${open ? 'rotate-90' : ''}`} />
          <span className={`min-w-0 truncate ${active ? 'shimmer' : ''}`}>{label}</span>
          {failed > 0 && (
            <span className="shrink-0 text-[var(--bad)]">· {t('session.stepsFailed', { n: failed })}</span>
          )}
        </>
      }
    >
      <ul className="mt-[5px] mb-[12px] ml-[6px] border-l border-[var(--line)] py-[2px] pl-[14px]">
        {steps.map((step, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: steps are only appended
          <li key={i}>
            <Call step={step} />
          </li>
        ))}
      </ul>
    </Disclosure>
  )
}

/** Adjacent tool calls form one block; commentary and notices stand between them. */
function blocksOf(steps: Step[]): Step[][] {
  const blocks: Step[][] = []
  for (const step of steps) {
    const last = blocks.at(-1)
    if (last && step.kind === 'tool' && last[0].kind === 'tool') last.push(step)
    else blocks.push([step])
  }
  return blocks
}

const isTool = (step: Step): step is ToolStep => step.kind === 'tool'

/** What the agent is writing or thinking, before any of it reaches the log. */
function Now({
  live = {},
  onCopy,
  onOpenLink,
}: {
  live?: NonNullable<ReadEntry['data']>['live']
  onCopy: OnCopy
  onOpenLink?: OnOpenLink
}) {
  if (live.preview)
    return <Markdown text={live.preview} onCopy={onCopy} onOpenLink={onOpenLink} className="my-[10px] text-[13.5px]!" />
  return (
    <div className="my-[10px] text-[13px]">
      <span className="shimmer">{t('chat.thinking')}</span>
      {live.thinking && <p className="raw-text mt-[6px] text-[var(--ink-4)]">{live.thinking}</p>}
    </div>
  )
}

interface StepListProps {
  turn: Turn
  running: boolean
  live?: NonNullable<ReadEntry['data']>['live']
  onCopy: OnCopy
  onOpenLink?: OnOpenLink
}

// Memoized because the live clock re-renders its parents every second.
export const StepList = memo(function StepList({ turn, running, live, onCopy, onOpenLink }: StepListProps) {
  const visibleSteps = turn.steps.filter((step) => !(step.kind === 'notice' && step.label === 'wakeup'))
  const last = visibleSteps.at(-1)
  const active = running && last && isTool(last) && last.state === 'running' ? last : undefined
  // The preview of a text that has been logged since would only repeat it.
  const logged = last?.kind === 'note' && last.text === live?.preview

  return (
    <div className="pt-[8px]">
      {blocksOf(active ? visibleSteps.slice(0, -1) : visibleSteps).map((block) => {
        const [first] = block
        // Steps are only appended while a turn runs, so position identifies them.
        const key = visibleSteps.indexOf(first)
        if (first.kind === 'tool') return <ActivityGroup key={key} steps={block.filter(isTool)} />
        if (first.kind === 'note') {
          return (
            <Markdown
              key={key}
              text={first.text}
              onCopy={onCopy}
              onOpenLink={onOpenLink}
              className="my-[10px] text-[13.5px]!"
            />
          )
        }
        if (first.label === 'compacted') {
          return (
            <div
              key={key}
              title={first.text || undefined}
              className="my-4 flex items-center gap-3 text-[11px] text-[var(--ink-4)]"
            >
              <span className="h-px flex-1 bg-[var(--line)]" aria-hidden="true" />
              <span>{t('chat.compacted')}</span>
              <span className="h-px flex-1 bg-[var(--line)]" aria-hidden="true" />
            </div>
          )
        }
        if (first.label === 'subagent') {
          return (
            <p key={key} className="my-[6px] flex items-center gap-[7px] text-[12px] wrap-anywhere text-[var(--ink-3)]">
              <GitBranch size={12} className="shrink-0 text-[var(--ink-4)]" aria-hidden="true" />
              <span>{first.text}</span>
            </p>
          )
        }
        return (
          <p key={key} className="my-[8px] flex gap-[7px] text-[13px] wrap-anywhere text-[var(--warn)]">
            <TriangleAlert size={13} className="mt-[3px] shrink-0" />
            {`${first.label}: ${first.text}`}
          </p>
        )
      })}
      {active && <ActivityGroup key="active" steps={[active]} active />}
      {running && !active && <Now live={logged ? undefined : live} onCopy={onCopy} onOpenLink={onOpenLink} />}
    </div>
  )
})
