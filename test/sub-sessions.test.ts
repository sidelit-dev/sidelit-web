// Contract tests for extracting unique referenced child sessions from reply and tool step strings.
import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import type { Session } from '../shared/contract.ts'
import { type Run, sessionKey } from '../shared/main-sessions.ts'
import type { Turn } from '../shared/turns.ts'

interface SubSessionsModule {
  extractReferencedSubSessions: (
    texts: readonly string[],
    subSessions: ReadonlyMap<string, Session> | undefined,
    selfSessionKey: string,
  ) => Session[]
  resolvedSessionRuns: (session: Session, turns?: Turn[]) => Run[]
}

const SUB_SESSIONS_URL = pathToFileURL(path.resolve(import.meta.dirname, '../src/store/sub-sessions.ts')).href
const loadSubSessions = (): Promise<SubSessionsModule> => import(SUB_SESSIONS_URL)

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

test('extractReferencedSubSessions returns unique child sessions in first-seen order across reply and tool steps, excluding self', async () => {
  const { extractReferencedSubSessions } = await loadSubSessions()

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

test('extractReferencedSubSessions returns an empty array when subSessions is missing or empty', async () => {
  const { extractReferencedSubSessions } = await loadSubSessions()
  const texts = ['Check claude-1fb990d1 and conversation://0123456789abcdef']
  assert.deepEqual(extractReferencedSubSessions(texts, undefined, 'nat-aaaa1111bbbb2222'), [])
  assert.deepEqual(extractReferencedSubSessions(texts, new Map(), 'nat-aaaa1111bbbb2222'), [])
})

test('resolvedSessionRuns preserves native catalog usage and cost when an open transcript turn lacks usage', async () => {
  const { resolvedSessionRuns } = await loadSubSessions()
  const T0 = '2026-10-22T10:00:00.000Z'
  const nativeSession: Session = {
    id: 'nat-1111222233334444',
    agent: 'claude',
    origin: 'native',
    selfKey: '1111222233334444',
    cwd: '/repo',
    status: 'running',
    model: 'claude-opus-5-6',
    createdAt: T0,
    updatedAt: T0,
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
  const openTurns: Turn[] = [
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

  const runs = resolvedSessionRuns(nativeSession, openTurns)
  assert.equal(runs.length, 1)
  assert.equal(runs[0].tools, 3)
  assert.equal(runs[0].brief, 'hi')
  assert.equal(runs[0].usage?.inputTokens, 100_000)
  assert.equal(runs[0].usage?.outputTokens, 5_000)
  assert.notEqual(runs[0].cost, null)
  assert.ok((runs[0].cost?.usd ?? 0) > 0)
})
