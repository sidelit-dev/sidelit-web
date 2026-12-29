// Contract tests for turning a session's event log into readable turns.
import assert from 'node:assert/strict'
import test from 'node:test'
import type { ContextFill, SessionEvent, Usage } from '../shared/contract.ts'
import { buildTurns, type Turn } from '../shared/turns.ts'

type TestRecord =
  | { type: 'input'; text: string }
  | { type: 'text'; text: string; commentary?: true }
  | { type: 'notice'; kind: string; text: string }
  | { type: 'tool'; key: string; name: string; status: string; detail?: string; ms?: number }
  | { type: 'turn_end'; outcome: string; kind?: string; detail?: string; usage?: Usage; context?: ContextFill }
  | { type: 'sparkle'; text: string }

const at = (sec: number) => new Date(Date.UTC(2026, 9, 1, 9, 0, sec)).toISOString()

/** Numbers records and assigns each one to the turn opened by the latest input, as the core does. */
function turnsOf(records: TestRecord[]): Turn[] {
  let turn = 0
  const events = records.map((record, i) => {
    if (record.type === 'input') turn += 1
    return { ts: at(i), ...(record.type === 'input' ? { turn } : {}), ...record } as unknown as SessionEvent
  })
  return buildTurns(events)
}

const notesOf = (turn: Turn) => turn.steps.filter((s) => s.kind === 'note')

test('each input opens a turn whose reply is only settled, and kept apart from the notes, once the turn ends', () => {
  const brief = '  Audit the upload path.\n\n- be strict\n'
  const usage = { inputTokens: 1200, outputTokens: 80 }
  const turns = turnsOf([
    { type: 'input', text: brief },
    { type: 'text', text: 'First impression' },
    { type: 'text', text: 'Reading the tests', commentary: true },
    { type: 'text', text: 'Final answer' },
    { type: 'text', text: 'Wrapping up', commentary: true },
    { type: 'turn_end', outcome: 'done', usage },
    { type: 'input', text: 'Rebut finding 2' },
    { type: 'text', text: 'Only thinking aloud', commentary: true },
    { type: 'turn_end', outcome: 'error', kind: 'rate_limit', detail: 'Try again later' },
    { type: 'input', text: 'Try again' },
    { type: 'text', text: 'Half a rebuttal' },
  ])

  assert.deepEqual(
    turns.map((t) => [t.n, t.brief, t.startedAt, t.endedAt, t.reply]),
    [
      [1, brief, at(0), at(5), 'Final answer'],
      [2, 'Rebut finding 2', at(6), at(8), ''],
      [3, 'Try again', at(9), null, ''],
    ],
  )
  assert.deepEqual(turns.map(notesOf), [
    [
      { kind: 'note', at: at(1), text: 'First impression' },
      { kind: 'note', at: at(2), text: 'Reading the tests' },
      { kind: 'note', at: at(4), text: 'Wrapping up' },
    ],
    [{ kind: 'note', at: at(7), text: 'Only thinking aloud' }],
    [{ kind: 'note', at: at(10), text: 'Half a rebuttal' }],
  ])
  assert.equal(turns[0].outcome, 'done')
  assert.deepEqual(turns[0].usage, usage)
  assert.deepEqual([turns[1].outcome, turns[1].kind, turns[1].detail], ['error', 'rate_limit', 'Try again later'])
})

test('the trace shows each tool call once, at its start, in order with notes and notices', () => {
  const [first, second] = turnsOf([
    { type: 'input', text: 'Audit' },
    { type: 'tool', key: 'k1', name: 'Read', status: 'started', detail: 'src/upload.mjs' },
    { type: 'tool', key: 'k2', name: 'Shell', status: 'started', detail: 'npm test' },
    { type: 'sparkle', text: 'from a newer core' },
    { type: 'tool', key: 'k1', name: 'Read', status: 'completed', ms: 120 },
    { type: 'notice', kind: 'retry', text: 'Reconnected' },
    { type: 'tool', key: 'k2', name: 'Shell', status: 'failed', ms: 900 },
    { type: 'text', text: 'Answer' },
    { type: 'turn_end', outcome: 'done' },
    { type: 'input', text: 'Continue' },
    { type: 'tool', key: 'k1', name: 'Grep', status: 'started' },
    { type: 'text', text: 'Searching', commentary: true },
  ])

  assert.deepEqual(first.steps, [
    { kind: 'tool', at: at(1), name: 'Read', detail: 'src/upload.mjs', ms: 120, state: 'completed' },
    { kind: 'tool', at: at(2), name: 'Shell', detail: 'npm test', ms: 900, state: 'failed' },
    { kind: 'notice', at: at(5), label: 'retry', text: 'Reconnected' },
  ])
  assert.deepEqual([first.toolCount, first.failedTools], [2, 1])

  // A key reused by a later turn is a new call.
  assert.deepEqual(
    second.steps.map((s) => [
      s.kind,
      s.at,
      s.kind === 'tool' ? s.name : s.text,
      s.kind === 'tool' ? s.state : undefined,
    ]),
    [
      ['tool', at(10), 'Grep', 'running'],
      ['note', at(11), 'Searching', undefined],
    ],
  )
  assert.deepEqual([second.toolCount, second.failedTools], [1, 0])
})

test('pre-tool text stays in steps as a note instead of becoming the reply when no text follows tools', () => {
  const [interrupted, afterTool] = turnsOf([
    { type: 'input', text: 'Audit the connector' },
    { type: 'text', text: 'Checking the connector next.' },
    { type: 'tool', key: 'k1', name: 'Read', status: 'started', detail: 'src/connector.ts' },
    { type: 'turn_end', outcome: 'error', kind: 'quota', detail: 'Quota exceeded' },
    { type: 'input', text: 'Check the logs' },
    { type: 'text', text: 'Reading the error log.' },
    { type: 'tool', key: 'k2', name: 'Read', status: 'started', detail: 'app.log' },
    { type: 'tool', key: 'k2', name: 'Read', status: 'completed', ms: 40 },
    { type: 'turn_end', outcome: 'error', kind: 'quota', detail: 'Quota exceeded' },
  ])

  assert.equal(interrupted.reply, '')
  assert.deepEqual(notesOf(interrupted), [{ kind: 'note', at: at(1), text: 'Checking the connector next.' }])
  assert.deepEqual(
    interrupted.steps.map((s) => s.kind),
    ['note', 'tool'],
  )
  assert.deepEqual([interrupted.outcome, interrupted.kind, interrupted.detail], ['error', 'quota', 'Quota exceeded'])

  assert.equal(afterTool.reply, '')
  assert.deepEqual(afterTool.steps, [
    { kind: 'note', at: at(5), text: 'Reading the error log.' },
    { kind: 'tool', at: at(6), name: 'Read', detail: 'app.log', ms: 40, state: 'completed' },
  ])
  assert.deepEqual([afterTool.outcome, afterTool.kind, afterTool.detail], ['error', 'quota', 'Quota exceeded'])
})

test('post-tool text becomes the reply while pre-tool text remains a note in steps', () => {
  const [turn] = turnsOf([
    { type: 'input', text: 'Audit the connector' },
    { type: 'text', text: 'Checking the connector next.' },
    { type: 'tool', key: 'k1', name: 'Read', status: 'started', detail: 'src/connector.ts' },
    { type: 'tool', key: 'k1', name: 'Read', status: 'completed', ms: 85 },
    { type: 'text', text: 'Connector retry backoff looks safe.' },
    { type: 'turn_end', outcome: 'done' },
  ])

  assert.equal(turn.reply, 'Connector retry backoff looks safe.')
  assert.deepEqual(turn.steps, [
    { kind: 'note', at: at(1), text: 'Checking the connector next.' },
    { kind: 'tool', at: at(2), name: 'Read', detail: 'src/connector.ts', ms: 85, state: 'completed' },
  ])
  assert.equal(turn.outcome, 'done')
})

test('single-event failed tools increment failedTools, clear prior interim text, and duplicate failures do not double-count', () => {
  const [turn] = turnsOf([
    { type: 'input', text: 'Run checks' },
    { type: 'text', text: 'Running the check now.' },
    { type: 'tool', key: 'single-fail', name: 'Bash', status: 'failed', detail: 'npm test', ms: 50 },
    { type: 'tool', key: 'single-fail', name: 'Bash', status: 'failed', detail: 'npm test', ms: 50 },
    { type: 'turn_end', outcome: 'error', kind: 'other', detail: 'Command failed' },
  ])

  assert.equal(turn.reply, '')
  assert.deepEqual([turn.toolCount, turn.failedTools], [1, 1])
  assert.deepEqual(
    turn.steps.map((s) => s.kind),
    ['note', 'tool'],
  )
})

test('turn_end context fill flows through buildTurns while turns without context omit it', () => {
  const [withContext, withoutContext] = turnsOf([
    { type: 'input', text: 'First turn' },
    { type: 'text', text: 'Done.' },
    { type: 'turn_end', outcome: 'done', context: { used: 128_000, size: 512_000 } },
    { type: 'input', text: 'Second turn' },
    { type: 'text', text: 'Done again.' },
    { type: 'turn_end', outcome: 'done' },
  ])

  assert.deepEqual(withContext.context, { used: 128_000, size: 512_000 })
  assert.equal(withoutContext.context, undefined)
})
