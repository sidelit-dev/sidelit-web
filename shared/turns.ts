// Pure conversion of a session's event log into the turns a person would describe: brief, work, reply.
import type { ContextFill, SessionEvent, Usage } from './contract.ts'

export type Step =
  | { kind: 'note'; at: string; text: string }
  | { kind: 'notice'; at: string; label: string; text: string }
  | { kind: 'tool'; at: string; name: string; detail: string; ms: number | undefined; state: string }

export interface Turn {
  n: number
  brief: string
  startedAt: string
  endedAt: string | null
  reply: string
  outcome: string
  kind: string
  detail: string
  usage?: Usage
  model?: string
  context?: ContextFill
  steps: Step[]
  toolCount: number
  failedTools: number
}

export function buildTurns(events: SessionEvent[]): Turn[] {
  const turns: Turn[] = []
  let calls = new Map<string, Extract<Step, { kind: 'tool' }>>()
  let answer: Step | undefined

  for (const ev of events) {
    if (ev.type === 'input') {
      turns.push({
        n: ev.turn,
        brief: ev.text,
        startedAt: ev.ts,
        endedAt: null,
        reply: '',
        outcome: '',
        kind: '',
        detail: '',
        steps: [],
        toolCount: 0,
        failedTools: 0,
      })
      calls = new Map()
      answer = undefined
      continue
    }
    const turn = turns.at(-1)
    if (!turn) continue

    if (ev.type === 'text') {
      const note: Step = { kind: 'note', at: ev.ts, text: ev.text }
      turn.steps.push(note)
      if (!ev.commentary) answer = note
    } else if (ev.type === 'notice') {
      turn.steps.push({ kind: 'notice', at: ev.ts, label: ev.kind, text: ev.text })
    } else if (ev.type === 'handshake_failed') {
      turn.steps.push({ kind: 'notice', at: ev.ts, label: ev.kind || 'error', text: ev.detail || '' })
    } else if (ev.type === 'tool') {
      const started = calls.get(ev.key)
      if (started) {
        const wasFailed = started.state === 'failed'
        started.state = ev.status
        started.ms = ev.ms ?? Date.parse(ev.ts) - Date.parse(started.at)
        if (!wasFailed && ev.status === 'failed') turn.failedTools += 1
      } else {
        const call: Extract<Step, { kind: 'tool' }> = {
          kind: 'tool',
          at: ev.ts,
          name: ev.name,
          detail: ev.detail ?? '',
          ms: ev.ms,
          state: ev.status === 'started' ? 'running' : ev.status,
        }
        calls.set(ev.key, call)
        turn.steps.push(call)
        turn.toolCount += 1
        if (ev.status === 'failed') turn.failedTools += 1
      }
      // Once the agent runs a tool, any earlier text was interim commentary, matching core session.ts.
      if (!started || ev.status === 'started') answer = undefined
    } else if (ev.type === 'turn_end') {
      // Until now the latest text could still be followed by another, so it counted as a note.
      if (answer?.kind === 'note') {
        turn.reply = answer.text
        turn.steps = turn.steps.filter((step) => step !== answer)
      }
      turn.endedAt = ev.ts
      turn.outcome = ev.outcome
      turn.kind = ev.kind ?? ''
      turn.detail = ev.detail ?? ''
      turn.usage = ev.usage
      turn.model = ev.model
      turn.context = ev.context
      answer = undefined
    }
  }
  return turns
}
