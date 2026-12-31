// Contract tests for sub-session extraction, cross-turn card deduplication, and single-owner cost parity.
import assert from 'node:assert/strict'
import test from 'node:test'
import type { Session } from '../shared/contract.ts'
import { sessionKey } from '../shared/main-sessions.ts'
import type { Turn } from '../shared/turns.ts'
import {
  assignSubSessionsByTurn,
  extractReferencedSubSessions,
  resolvedSessionRuns,
  subSessionCost,
} from '../src/store/sub-sessions.ts'

const makeSession = (id: string, agent: string, selfKey?: string, env?: string): Session => ({
  id,
  agent,
  cwd: '/repo',
  status: 'idle',
  createdAt: '2026-10-22T10:00:00.000Z',
  updatedAt: '2026-10-22T10:05:00.000Z',
  ...(selfKey ? { selfKey } : {}),
  ...(env ? { env } : {}),
  turns: [
    { n: 1, startedAt: '2026-10-22T10:00:00.000Z', endedAt: '2026-10-22T10:05:00.000Z', outcome: 'done', tools: 0 },
  ],
})

test('extractReferencedSubSessions returns unique child sessions in first-seen order across reply and tool steps, excluding self', () => {
  const parentSelfKey = 'aaaa1111bbbb2222'
  const parent = makeSession(`nat-${parentSelfKey}`, 'agy', parentSelfKey)
  const claudeChild = makeSession('claude-1fb990d1', 'claude', '1111222233334444')
  const codexChild = makeSession('codex-a1b2c3d4', 'codex', '5555666677778888')
  const convChildSelfKey = '9999aaaabbbbcccc'
  const convChild = makeSession(`nat-${convChildSelfKey}`, 'agy', convChildSelfKey)

  const subSessions = new Map<string, Session>([
    [parent.id, parent],
    [parentSelfKey, parent],
    [claudeChild.id, claudeChild],
    [claudeChild.selfKey ?? '', claudeChild],
    [codexChild.id, codexChild],
    [convChildSelfKey, convChild],
  ])

  const texts = [
    // Tool step 1: mentions parent (must be ignored) and claudeChild first.
    `Self link conversation://${parentSelfKey} spawned claude-1fb990d1 and unknown codex-deadbeef`,
    // Tool step 2: mentions codexChild and duplicates claudeChild via both uppercase ID and conversation:// selfKey.
    `Follow-up CLAUDE-1FB990D1 / conversation://${claudeChild.selfKey} alongside codex-a1b2c3d4`,
    // Reply: mentions convChild via uppercase hex and repeats codexChild.
    `Final summary references conversation://${convChildSelfKey.toUpperCase()} and codex-a1b2c3d4 again.`,
  ]

  const result = extractReferencedSubSessions(texts, subSessions, sessionKey(parent))
  assert.deepEqual(
    result.map((s) => s.id),
    ['claude-1fb990d1', 'codex-a1b2c3d4', `nat-${convChildSelfKey}`],
  )
  assert.equal(
    result.some((s) => sessionKey(s) === sessionKey(parent)),
    false,
    'parent selfSessionKey must never be included',
  )
})

test('extractReferencedSubSessions returns an empty array when subSessions is missing or empty', () => {
  const texts = ['Check claude-1fb990d1 and conversation://0123456789abcdef']
  assert.deepEqual(extractReferencedSubSessions(texts, undefined, 'nat-aaaa1111bbbb2222'), [])
  assert.deepEqual(extractReferencedSubSessions(texts, new Map(), 'nat-aaaa1111bbbb2222'), [])
})

test('assignSubSessionsByTurn deduplicates sub-sessions across turns so read/stop follow-ups do not repeat cards', () => {
  const parentSelfKey = 'aaaa1111bbbb2222'
  const parent = makeSession(`nat-${parentSelfKey}`, 'agy', parentSelfKey)
  const claudeChild = makeSession('claude-ee924513', 'claude', '1111222233334444')
  const codexChild = makeSession('codex-a1b2c3d4', 'codex', '5555666677778888')

  const subSessions = new Map<string, Session>([
    [parent.id, parent],
    [parentSelfKey, parent],
    [claudeChild.id, claudeChild],
    [claudeChild.selfKey ?? '', claudeChild],
    [codexChild.id, codexChild],
    [codexChild.selfKey ?? '', codexChild],
  ])

  const readOnlyFollowUp = assignSubSessionsByTurn(
    [
      {
        n: 1,
        texts: ['sidelit.mjs start claude --title "Audit"', 'Dispatched claude-ee924513 for review.'],
      },
      {
        n: 2,
        texts: [
          'sidelit.mjs read claude-ee924513; sidelit.mjs stop claude-ee924513',
          'Reviewed final findings from claude-ee924513.',
        ],
      },
    ],
    subSessions,
    sessionKey(parent),
  )
  assert.deepEqual(
    readOnlyFollowUp.get(1)?.map((s) => s.id),
    ['claude-ee924513'],
  )
  assert.equal(readOnlyFollowUp.get(2), undefined)

  const withNewDispatch = assignSubSessionsByTurn(
    [
      {
        n: 1,
        texts: [`Started claude-ee924513 from conversation://${parentSelfKey}`],
      },
      {
        n: 2,
        texts: [
          'sidelit.mjs read claude-ee924513; sidelit.mjs stop claude-ee924513',
          'Dispatched codex-a1b2c3d4 after stopping claude-ee924513.',
        ],
      },
    ],
    subSessions,
    sessionKey(parent),
  )
  assert.deepEqual(
    withNewDispatch.get(1)?.map((s) => s.id),
    ['claude-ee924513'],
  )
  assert.deepEqual(
    withNewDispatch.get(2)?.map((s) => s.id),
    ['codex-a1b2c3d4'],
  )

  assert.equal(assignSubSessionsByTurn([{ n: 1, texts: ['claude-ee924513'] }], undefined, sessionKey(parent)).size, 0)
  assert.equal(assignSubSessionsByTurn([{ n: 1, texts: ['claude-ee924513'] }], new Map(), sessionKey(parent)).size, 0)
})

test('subSessionCost keeps full native catalog cost across closed and open turns while resolvedSessionRuns maps Turn.usage directly', () => {
  const T0 = '2026-10-22T10:00:00.000Z'
  const T1 = '2026-10-22T10:02:00.000Z'
  const T2 = '2026-10-22T10:03:00.000Z'

  // Catalog total ($4.40) spans closed Turn 1 (100k = $0.40) + open Turn 2 (1M = $4.00).
  const multiTurnNative: Session = {
    id: 'nat-1111222233334444',
    agent: 'claude',
    origin: 'native',
    selfKey: '1111222233334444',
    cwd: '/repo',
    status: 'running',
    model: 'claude-opus-5-6',
    createdAt: T0,
    updatedAt: T2,
    turns: [
      {
        n: 1,
        startedAt: T0,
        tools: 0,
        usage: { inputTokens: 1_100_000, outputTokens: 0 },
        model: 'claude-opus-5-6',
      },
    ],
  }
  const loadedTurns: Turn[] = [
    {
      n: 1,
      startedAt: T0,
      endedAt: T1,
      outcome: 'done',
      kind: '',
      detail: '',
      steps: [],
      toolCount: 2,
      failedTools: 0,
      usage: { inputTokens: 100_000, outputTokens: 0 },
      model: 'claude-opus-5-6',
      reply: 'Done.',
      brief: 'First turn',
    },
    {
      n: 2,
      startedAt: T2,
      endedAt: null,
      outcome: '',
      kind: '',
      detail: '',
      steps: [],
      toolCount: 3,
      failedTools: 0,
      reply: '',
      brief: 'Second turn',
    },
  ]

  // Single-owner subSessionCost matches Collaboration Rail ($4.40), never dropping to $0.40.
  assert.deepEqual(subSessionCost(multiTurnNative), { usd: 4.4, hasCost: true })

  const multiRuns = resolvedSessionRuns(multiTurnNative, loadedTurns)
  assert.equal(multiRuns.length, 2)
  assert.equal(multiRuns[0].tools, 2)
  assert.equal(multiRuns[0].brief, 'First turn')
  assert.deepEqual(multiRuns[0].usage, { inputTokens: 100_000, outputTokens: 0 })
  assert.equal(multiRuns[0].cost?.usd, 0.4)
  assert.equal(multiRuns[1].tools, 3)
  assert.equal(multiRuns[1].brief, 'Second turn')
  assert.equal(multiRuns[1].usage, undefined)
  assert.equal(multiRuns[1].cost, null)

  // Single open turn also leaves per-turn usage untouched (no artificial catalogUsage injection).
  const singleOpenNative: Session = {
    ...multiTurnNative,
    turns: [
      {
        n: 1,
        startedAt: T0,
        tools: 0,
        usage: { inputTokens: 100_000, outputTokens: 5_000 },
        model: 'claude-opus-5-6',
      },
    ],
  }
  const singleOpenTurns: Turn[] = [
    {
      n: 1,
      startedAt: T0,
      endedAt: null,
      outcome: '',
      kind: '',
      detail: '',
      steps: [],
      toolCount: 3,
      failedTools: 0,
      reply: '',
      brief: 'hi',
    },
  ]
  assert.deepEqual(subSessionCost(singleOpenNative), { usd: 0.5, hasCost: true })
  const openRuns = resolvedSessionRuns(singleOpenNative, singleOpenTurns)
  assert.equal(openRuns.length, 1)
  assert.equal(openRuns[0].tools, 3)
  assert.equal(openRuns[0].brief, 'hi')
  assert.equal(openRuns[0].usage, undefined)
  assert.equal(openRuns[0].cost, null)

  assert.deepEqual(subSessionCost(makeSession('codex-00001111', 'codex')), { usd: 0, hasCost: false })
})

test('resolvedSessionRuns expands historical turns on >80th sidelit sessions while preserving authoritative latest summary fields', () => {
  const T1Start = '2026-10-22T10:00:00.000Z'
  const T1End = '2026-10-22T10:05:00.000Z'
  const T2Start = '2026-10-22T10:10:00.000Z'
  const T2End = '2026-10-22T10:15:00.000Z'

  const olderSidelit: Session = {
    id: 'codex-81818181',
    agent: 'codex',
    origin: 'sidelit',
    cwd: '/repo',
    status: 'idle',
    model: 'gpt-6.3-astra',
    createdAt: T1Start,
    updatedAt: T2End,
    turns: [
      {
        n: 2,
        startedAt: T2Start,
        endedAt: T2End,
        outcome: 'done',
        tools: 4,
        failedTools: 1,
        usage: { inputTokens: 200_000, outputTokens: 10_000 },
        model: 'gpt-6.3-astra',
        brief: 'Authoritative Turn 2 summary',
        briefId: 'brief-turn-2',
      },
    ],
  }

  const loadedTurns: Turn[] = [
    {
      n: 1,
      startedAt: T1Start,
      endedAt: T1End,
      outcome: 'done',
      kind: '',
      detail: '',
      steps: [],
      toolCount: 3,
      failedTools: 0,
      usage: { inputTokens: 100_000, outputTokens: 5_000 },
      model: 'gpt-6.3-astra',
      reply: 'Turn 1 done.',
      brief: 'Historical Turn 1 brief',
    },
    {
      n: 2,
      startedAt: T2Start,
      endedAt: T2End,
      outcome: 'done',
      kind: '',
      detail: '',
      steps: [],
      toolCount: 2,
      failedTools: 0,
      usage: { inputTokens: 150_000, outputTokens: 5_000 },
      model: 'gpt-6.3-astra',
      reply: 'Turn 2 done.',
      brief: 'Transcript Turn 2 brief',
    },
  ]

  const runs = resolvedSessionRuns(olderSidelit, loadedTurns)
  assert.equal(runs.length, 2)
  assert.deepEqual(
    runs.map((r) => r.n),
    [1, 2],
  )

  assert.equal(runs[0].brief, 'Historical Turn 1 brief')
  assert.equal(runs[0].tools, 3)
  assert.deepEqual(runs[0].usage, { inputTokens: 100_000, outputTokens: 5_000 })
  assert.equal(runs[0].totalTurns, 2)
  assert.equal(runs[0].session, olderSidelit)

  assert.equal(runs[1].brief, 'Authoritative Turn 2 summary')
  assert.equal(runs[1].briefId, 'brief-turn-2')
  assert.equal(runs[1].tools, 4)
  assert.equal(runs[1].failedTools, 1)
  assert.deepEqual(runs[1].usage, { inputTokens: 200_000, outputTokens: 10_000 })
  assert.equal(runs[1].totalTurns, 2)
  assert.equal(runs[1].session, olderSidelit)
})
