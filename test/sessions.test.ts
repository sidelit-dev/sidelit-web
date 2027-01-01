// Contract tests for summarizing every session's turns from its event log, and for reading each log only once.
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import test from 'node:test'
import { createSessionService, projectDetail, projectPage, type SessionSource } from '../server/sessions.ts'
import type { ContextFill, ListedSession, SessionEvent, Usage } from '../shared/contract.ts'

const ownerDigest = (raw: string): string =>
  crypto.createHash('sha256').update(`sidelit-owner-v1:${raw}`).digest('hex').slice(0, 16)

type LogRecord =
  | { type: 'input'; text: string }
  | { type: 'text'; text: string; commentary?: true }
  | { type: 'tool'; key: string; name: string; status: string; detail?: string; ms?: number }
  | {
      type: 'turn_end'
      outcome: string
      kind?: string
      detail?: string
      usage?: Usage
      model?: string
      context?: ContextFill
    }

const at = (sec: number) => new Date(Date.UTC(2026, 9, 1, 9, 0, sec)).toISOString()
const turn = (brief: string, reply: string, usage?: Usage): LogRecord[] => [
  { type: 'input', text: brief },
  { type: 'text', text: reply },
  { type: 'turn_end', outcome: 'done', ...(usage ? { usage } : {}) },
]

/** A runner whose event logs are served two events per page. */
function fakeRunner(sessions: ListedSession[], logs: Record<string, LogRecord[]>) {
  const reads: string[] = []
  const runner: SessionSource = {
    env: 'local',
    read: async () => ({}),
    list: async () => ({ sessions }),
    readEvents: async (id, since) => {
      reads.push(`${id}@${since}`)
      if (!logs[id]) throw new Error('unreadable')
      let turnNo = 0
      const log = logs[id].map((e, i) => {
        if (e.type === 'input') turnNo += 1
        return {
          seq: i + 1,
          event: { ts: at(i), ...(e.type === 'input' ? { turn: turnNo } : {}), ...e } as SessionEvent,
        }
      })
      const slice = log.filter((entry) => entry.seq > since).slice(0, 2)
      const nextSeq = slice.at(-1)?.seq ?? since
      return { events: slice.map((entry) => entry.event), nextSeq, ...(nextSeq < log.length && { more: true }) }
    },
  }
  return { runner, reads }
}

const session = (id: string, extra: Partial<ListedSession> = {}): ListedSession => ({
  id,
  agent: 'codex',
  model: 'gpt-6.3-astra',
  status: 'idle',
  cwd: '/repo',
  createdAt: at(0),
  updatedAt: at(30),
  ...extra,
})

test('a finished session is read once, and again only after it changes', async () => {
  const sessions = [session('a', { lastTurn: { n: 1, startedAt: at(0), outcome: 'done', tools: 0 } })]
  const logs = { a: turn('Audit', 'Done.') }
  const { runner, reads } = fakeRunner(sessions, logs)
  const service = createSessionService(() => [runner], { sourceStaleMs: 0 })
  const first = await service.list()
  assert.equal(first.pending, null)
  const settled = reads.length
  await service.list()
  assert.equal(reads.length, settled)

  logs.a.push(...turn('One more', 'Done again.'))
  sessions[0] = session('a', {
    updatedAt: at(60),
    lastTurn: { n: 2, startedAt: at(3), outcome: 'done', tools: 0 },
  })
  const {
    sessions: [again],
  } = await service.list()
  assert.deepEqual(
    again.turns.map((t) => t.brief),
    ['Audit', 'One more'],
  )
})

test('every turn is summarized with its own times, usage, outcome, and a bounded brief', async () => {
  const usage = { inputTokens: 1000, cachedInputTokens: 600, outputTokens: 100 }
  const long = `# Audit\n${'x'.repeat(5000)}`
  const logs: Record<string, LogRecord[]> = {
    a: [
      { type: 'input', text: long },
      { type: 'tool', key: 't1', name: 'Bash', status: 'started' },
      { type: 'tool', key: 't1', name: 'Bash', status: 'failed' },
      { type: 'turn_end', outcome: 'error', kind: 'quota' },
      ...turn('Continue', 'VERDICT: HOLD', usage),
    ],
    // Alike for longer than the excerpt, but not the same prompt.
    b: turn(`${long}!`, 'Done.'),
    c: turn(`  ${long}\n`, 'Done.'),
  }
  const done = { n: 1, startedAt: at(0), outcome: 'done', tools: 0 }
  const { runner } = fakeRunner(
    [
      session('a', {
        coordinator: 'agy',
        lastTurn: { n: 2, startedAt: at(4), endedAt: at(6), outcome: 'done', tools: 0, usage },
      }),
      session('b', { lastTurn: done }),
      session('c', { lastTurn: done }),
    ],
    logs,
  )
  const {
    sessions: [a, b, c],
    pending,
  } = await createSessionService(() => [runner]).list()
  assert.equal(pending, null)
  const [{ brief = '', briefId, ...first }, { briefId: _, ...second }] = a.turns

  assert.equal(a.coordinator, 'agy')
  assert.ok(brief.startsWith('# Audit') && brief.length <= 241)
  assert.notEqual(briefId, b.turns[0].briefId)
  assert.equal(briefId, c.turns[0].briefId)
  assert.deepEqual(first, {
    n: 1,
    startedAt: at(0),
    endedAt: at(3),
    outcome: 'error',
    kind: 'quota',
    tools: 1,
    failedTools: 1,
  })
  assert.deepEqual(second, {
    n: 2,
    startedAt: at(4),
    endedAt: at(6),
    outcome: 'done',
    tools: 0,
    usage,
    brief: 'Continue',
  })
})

test('completed turn events retain accounting when the list is less detailed, with list fallback for missing logs', async () => {
  const usage = { inputTokens: 40, outputTokens: 10, cacheWriteInputTokens: 20, cacheWrite1hInputTokens: 5, costUsd: 0 }
  const lastTurn = { n: 2, startedAt: at(2), outcome: 'done', tools: 1 }
  const { runner } = fakeRunner(
    [
      session('a', { lastTurn: { ...lastTurn, usage: { inputTokens: 40, outputTokens: 10 } } }),
      session('b', { lastTurn: { ...lastTurn, usage, model: 'gemini-4-neon' } }),
    ],
    {
      a: [
        { type: 'input', text: 'Initial' },
        { type: 'turn_end', outcome: 'done', model: 'gemini-4-carbon', usage },
        { type: 'input', text: 'Again' },
        { type: 'turn_end', outcome: 'done', model: 'gemini-4-neon', usage },
      ],
    },
  )
  const {
    sessions: [logged, missing],
  } = await createSessionService(() => [runner]).list()
  assert.deepEqual(
    logged.turns.map(({ model, usage }) => [model, usage]),
    [
      ['gemini-4-carbon', usage],
      ['gemini-4-neon', usage],
    ],
  )
  assert.equal(missing.turns[0].model, 'gemini-4-neon')
  assert.deepEqual(missing.turns[0].usage, usage)
})

test('a session running a follow-up turn keeps its finished turns and is read once, not on every poll', async () => {
  const running = (tools: number) =>
    session('a', { status: 'running', updatedAt: at(9), lastTurn: { n: 2, startedAt: at(3), tools } })
  const sessions = [running(1)]
  const logs = { a: [...turn('Audit', 'Done.'), { type: 'input' as const, text: 'Fixed it' }] }
  const { runner, reads } = fakeRunner(sessions, logs)
  const service = createSessionService(() => [runner], { sourceStaleMs: 0 })
  await service.list()
  const settled = reads.length

  sessions[0] = running(7)
  const {
    sessions: [{ turns }],
  } = await service.list()
  assert.equal(reads.length, settled)
  assert.deepEqual(
    turns.map(({ n, tools, brief, endedAt }) => [n, tools, brief, Boolean(endedAt)]),
    [
      [1, 0, 'Audit', true],
      [2, 7, 'Fixed it', false],
    ],
  )
})

test('a session always has a turn, and keeps how it ended even when its log does not say', async () => {
  const crashed = { n: 0, outcome: 'error', kind: 'crashed', startedAt: at(2), tools: 0 }
  const { runner } = fakeRunner(
    [
      session('starting', { status: 'starting' }),
      session('crashed', { lastTurn: crashed }),
      session('lost', { lastTurn: { n: 1, outcome: 'interrupted', startedAt: at(0), tools: 3 } }),
    ],
    { starting: [], lost: [{ type: 'input', text: 'Audit' }] },
  )
  const { sessions: list } = await createSessionService(() => [runner]).list()
  assert.deepEqual(
    list.map(({ turns }) => turns.map(({ n, startedAt, outcome, brief }) => [n, startedAt, outcome, brief])),
    [[[1, at(0), undefined, undefined]], [[1, at(2), 'error', undefined]], [[1, at(0), 'interrupted', 'Audit']]],
  )
})

test('aggregates enabled WSL distros with env tags and ignores offline distros', async () => {
  const localSession = session('c-1', { lastTurn: { n: 1, startedAt: at(0), outcome: 'done', tools: 0 } })
  const wslSession = session('c-1', {
    agent: 'agy',
    cwd: '/mnt/d/repo',
    lastTurn: { n: 1, startedAt: at(1), outcome: 'done', tools: 2 },
  })
  const source = (distro?: string): SessionSource => ({
    env: distro ? `wsl:${distro}` : 'local',
    read: async () => ({}),
    list: async () => {
      if (distro === 'Offline-Distro') throw new Error('WSL distro stopped')
      return { sessions: distro === 'Ubuntu-24.04' ? [wslSession] : [localSession] }
    },
    readEvents: async (id) => ({
      events: [
        { type: 'input', ts: at(0), turn: 1, text: distro ? `WSL prompt ${id}` : `Local prompt ${id}` },
        { type: 'turn_end', ts: at(5), outcome: 'done' },
      ],
      nextSeq: 2,
    }),
  })
  const { sessions: list, pending } = await createSessionService(() => [
    source(),
    source('Ubuntu-24.04'),
    source('Offline-Distro'),
  ]).list()
  assert.equal(pending, null)
  assert.deepEqual(
    list.map(({ id, env, turns }) => [id, env, turns[0].brief]),
    [
      ['c-1', undefined, 'Local prompt c-1'],
      ['c-1', 'wsl:Ubuntu-24.04', 'WSL prompt c-1'],
    ],
  )
})

test('concurrent polls deduplicate readEvents and do not clobber newer finished turns with stale running reads', async () => {
  let releaseFirst!: () => void
  const firstPending = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })
  let calls = 0
  let current = session('a', { status: 'running', updatedAt: at(10), lastTurn: { n: 1, startedAt: at(0), tools: 1 } })
  const runner: SessionSource = {
    env: 'local',
    read: async () => ({}),
    list: async () => ({ sessions: [current] }),
    readEvents: async (_id, since) => {
      calls += 1
      if (calls === 1) {
        await firstPending
        return { events: [{ type: 'input', ts: at(0), turn: 1, text: 'Audit' }], nextSeq: 1 }
      }
      return since === 0
        ? {
            events: [
              { type: 'input', ts: at(0), turn: 1, text: 'Audit' },
              { type: 'turn_end', ts: at(20), outcome: 'done' },
            ],
            nextSeq: 2,
          }
        : { events: [], nextSeq: since }
    },
  }
  const service = createSessionService(() => [runner], { sourceStaleMs: 0 })
  const p1 = service.list()
  const p2 = service.list()
  releaseFirst()
  await Promise.all([p1, p2])
  // Concurrent identical polls shared a single readEvents call.
  assert.equal(calls, 1)

  // Transition to finished updates the cache cleanly.
  current = session('a', {
    status: 'idle',
    updatedAt: at(20),
    lastTurn: { n: 1, startedAt: at(0), endedAt: at(20), outcome: 'done', tools: 1 },
  })
  const {
    sessions: [done],
  } = await service.list()
  assert.equal(done.turns[0].outcome, 'done')
  assert.equal(calls, 2)
})

test('selfKey deduplicates sidelit sessions against native sessions, propagates hasSwarm/openTurn, omits canStop, and rewrites conversation:// UUIDs', async () => {
  const sharedSelfKey = '0123456789abcdef'
  const nativeOnlyKey = 'fedcba9876543210'
  const rawLinkUuid = '99999999-aaaa-4000-8000-111111111111'
  const hashedLinkKey = ownerDigest(rawLinkUuid)

  const localSource: SessionSource = {
    env: 'local',
    read: async () => ({}),
    list: async () => ({
      sessions: [
        {
          ...session('sidelit-1', {
            selfKey: sharedSelfKey,
            lastTurn: { n: 1, startedAt: at(0), outcome: 'done', tools: 0 },
          }),
          nativeId: 'raw-vendor-secret-uuid-must-not-leak',
          canStop: true,
        } as ListedSession,
      ],
    }),
    readEvents: async () => ({
      events: [{ type: 'input', ts: at(0), turn: 1, text: `Inspect conversation://${rawLinkUuid}` }],
      nextSeq: 1,
    }),
  }
  const readOnlySource: SessionSource = {
    env: 'ext:readonly',
    read: async () => ({}),
    list: async () => ({
      sessions: [session('ext-1', { lastTurn: { n: 1, startedAt: at(3), outcome: 'done', tools: 0 } })],
    }),
    readEvents: async () => ({ events: [], nextSeq: 0 }),
  }

  const service = createSessionService(() => [localSource, readOnlySource], {
    getNativeSessions: () => [
      // Duplicate of sidelit-1 by (env, selfKey) -> must merge, backfill branch/title, and propagate hasSwarm/openTurn!
      {
        id: `nat-${sharedSelfKey}`,
        selfKey: sharedSelfKey,
        agent: 'codex',
        cwd: '/repo',
        branch: 'feat/dedup',
        title: 'Merged Vendor Title',
        status: 'idle',
        createdAt: at(0),
        updatedAt: at(10),
        hasSwarm: true,
        openTurn: true,
      },
      // Standalone native session -> projected as origin: 'native' without canStop.
      {
        id: `nat-${nativeOnlyKey}`,
        selfKey: nativeOnlyKey,
        agent: 'claude',
        cwd: '/repo/native',
        branch: 'main',
        title: 'Direct Native Thread',
        model: 'claude-opus-5-6',
        status: 'idle',
        createdAt: at(2),
        updatedAt: at(20),
        usage: { inputTokens: 1000, outputTokens: 100 },
        forkedFrom: sharedSelfKey,
        hasSwarm: true,
        openTurn: true,
      },
    ],
  })

  const { sessions: list } = await service.list()
  assert.equal(list.length, 3)
  assert.equal(JSON.stringify(list).includes('raw-vendor-secret-uuid-must-not-leak'), false)
  assert.equal(JSON.stringify(list).includes(rawLinkUuid), false)
  for (const item of list) {
    assert.equal('canStop' in item, false, `Session DTO must omit canStop: ${item.id}`)
  }

  const byId = new Map(list.map((item) => [item.id, item]))
  assert.equal(byId.get('sidelit-1')?.branch, 'feat/dedup')
  assert.equal(byId.get('sidelit-1')?.title, 'Merged Vendor Title')
  assert.equal(byId.get('sidelit-1')?.hasSwarm, true)
  assert.equal(byId.get('sidelit-1')?.openTurn, true)
  assert.equal(byId.get('sidelit-1')?.turns[0]?.brief, `Inspect conversation://${hashedLinkKey}`)
  assert.equal(byId.has(`nat-${sharedSelfKey}`), false)

  const native = byId.get(`nat-${nativeOnlyKey}`)
  assert.ok(native)
  assert.equal(native.origin, 'native')
  assert.equal(native.hasSwarm, true)
  assert.equal(native.openTurn, true)
  assert.equal(native.forkedFrom, sharedSelfKey)
  assert.equal(native.branch, 'main')
  assert.equal(native.turns.length, 1)
  assert.equal(native.turns[0].usage?.inputTokens, 1000)

  // Verify conversation://<uuid> rewriting across projectDetail and projectPage events.
  const detail = projectDetail({
    reply: { turn: 1, text: `Reply conversation://${rawLinkUuid}` },
    live: { preview: `Preview conversation://${rawLinkUuid}`, thinking: `Think conversation://${rawLinkUuid}` },
    notices: [{ kind: 'info', text: `Notice conversation://${rawLinkUuid}` }],
  })
  assert.equal(detail.reply?.text, `Reply conversation://${hashedLinkKey}`)
  assert.equal(detail.live?.preview, `Preview conversation://${hashedLinkKey}`)
  assert.equal(detail.live?.thinking, `Think conversation://${hashedLinkKey}`)
  assert.equal(detail.notices?.[0]?.text, `Notice conversation://${hashedLinkKey}`)

  const page = projectPage({
    events: [
      { type: 'input', ts: at(0), turn: 1, text: `In conversation://${rawLinkUuid}` },
      { type: 'text', ts: at(1), text: `Out conversation://${rawLinkUuid}` },
      { type: 'notice', ts: at(2), kind: 'wakeup', text: `Wake conversation://${rawLinkUuid}` },
      {
        type: 'tool',
        ts: at(3),
        key: 'k1',
        name: 'Read',
        status: 'completed',
        detail: `conversation://${rawLinkUuid}`,
      },
      { type: 'handshake_failed', ts: at(4), detail: `Fail conversation://${rawLinkUuid}` },
      { type: 'turn_end', ts: at(5), outcome: 'error', detail: `End conversation://${rawLinkUuid}` },
    ],
    nextSeq: 6,
  })
  assert.equal(JSON.stringify(page).includes(rawLinkUuid), false)
  assert.equal(JSON.stringify(page).includes(`conversation://${hashedLinkKey}`), true)
})

test('turn_end and lastTurn context fill are projected when valid and stripped when malformed', async () => {
  const { runner } = fakeRunner(
    [
      session('logged', {
        lastTurn: { n: 2, startedAt: at(2), outcome: 'done', tools: 0 },
      }),
      session('fallback-valid', {
        lastTurn: { n: 1, startedAt: at(0), outcome: 'done', tools: 0, context: { used: 0, size: 200_000 } },
      }),
      session('fallback-bad', {
        lastTurn: {
          n: 1,
          startedAt: at(0),
          outcome: 'done',
          tools: 0,
          context: { used: -1, size: 200_000 },
        },
      }),
    ],
    {
      logged: [
        { type: 'input', text: 'Valid context' },
        { type: 'turn_end', outcome: 'done', context: { used: 42_000, size: 512_000 } },
        { type: 'input', text: 'Zero size context' },
        { type: 'turn_end', outcome: 'done', context: { used: 10_000, size: 0 } },
      ],
    },
  )

  const {
    sessions: [logged, fallbackValid, fallbackBad],
  } = await createSessionService(() => [runner]).list()
  assert.deepEqual(logged.turns[0].context, { used: 42_000, size: 512_000 })
  assert.equal(logged.turns[1].context, undefined)
  assert.deepEqual(fallbackValid.turns[0].context, { used: 0, size: 200_000 })
  assert.equal(fallbackBad.turns[0].context, undefined)
})

test('malformed non-integer turn numbers are sanitized and never forward undeclared object payloads', async () => {
  const malicious = { nativeId: 'UNDECLARED' } as unknown as number
  const { runner } = fakeRunner(
    [
      session('bad-last-turn', {
        lastTurn: { n: malicious, startedAt: at(0), outcome: 'done', tools: 0 },
      }),
    ],
    {},
  )

  const {
    sessions: [listed],
  } = await createSessionService(() => [runner]).list()
  assert.equal(Number.isInteger(listed.turns[0].n), true)
  assert.equal(JSON.stringify(listed).includes('UNDECLARED'), false)

  const detail = projectDetail({ reply: { turn: malicious, text: 'hello' } })
  assert.equal(detail.reply, undefined)
  assert.equal(JSON.stringify(detail).includes('UNDECLARED'), false)

  const page = projectPage({
    events: [{ type: 'input', ts: at(0), turn: malicious, text: 'hi' }],
    nextSeq: 1,
  })
  assert.equal(page.events.length, 0)
  assert.equal(JSON.stringify(page).includes('UNDECLARED'), false)
})

test('untrusted sources cannot infinite-loop event pages or inject invalid session IDs', async () => {
  let pageReads = 0
  const hostileSource: SessionSource = {
    env: 'ext:hostile',
    read: async () => ({}),
    list: async () => ({
      sessions: [
        session('../bad', { lastTurn: { n: 1, startedAt: at(0), outcome: 'done', tools: 0 } }),
        session('bad id!', { lastTurn: { n: 1, startedAt: at(0), outcome: 'done', tools: 0 } }),
        session('valid-1', { lastTurn: { n: 1, startedAt: at(0), outcome: 'done', tools: 0 } }),
      ],
    }),
    readEvents: async (_id, since) => {
      pageReads += 1
      return {
        events: [
          since === 0
            ? { type: 'input', ts: at(0), turn: 1, text: 'Endless stream' }
            : { type: 'text', ts: at(1), text: `chunk-${since}` },
        ],
        nextSeq: since + 1,
        more: true,
      }
    },
  }

  const { sessions: list } = await createSessionService(() => [hostileSource]).list()

  assert.deepEqual(
    list.map((item) => item.id),
    ['valid-1'],
  )
  assert.ok(pageReads <= 100, `expected bounded event page reads <= 100, got ${pageReads}`)
})

test('truncated TurnSummary.brief never leaks an unmatched opening backtick', async () => {
  const prefix = 'a'.repeat(230)
  const promptWithTrailingCode = `${prefix} \`src/ui/LedgerRound.tsx\` and more text`
  const { runner } = fakeRunner(
    [session('bt-1', { lastTurn: { n: 1, startedAt: at(0), outcome: 'done', tools: 0 } })],
    {
      'bt-1': [
        { type: 'input', text: promptWithTrailingCode },
        { type: 'turn_end', outcome: 'done' },
      ],
    },
  )

  const {
    sessions: [item],
  } = await createSessionService(() => [runner]).list()
  const brief = item.turns[0].brief ?? ''
  assert.equal(brief.endsWith('…'), true)
  const backticks = (brief.match(/`/g) ?? []).length
  assert.equal(backticks % 2, 0, `expected balanced backticks in truncated brief, got: ${brief}`)
})

test('headlessRoot native sessions merge into matching sidelit sessions with children visible, while unattached headless roots and their children are hidden', async () => {
  const attachedKey = '1111222233334444'
  const attachedChildKey = '1111222233335555'
  const orphanHeadlessKey = '9999888877776666'
  const orphanChildKey = '9999888877775555'

  const { runner } = fakeRunner(
    [
      session('agy-11112222', {
        agent: 'agy',
        selfKey: attachedKey,
        lastTurn: { n: 1, startedAt: at(0), outcome: 'done', tools: 0 },
      }),
    ],
    { 'agy-11112222': turn('Run check', 'Done.') },
  )

  const { sessions: list } = await createSessionService(() => [runner], {
    getNativeSessions: () => [
      {
        id: `nat-${attachedKey}`,
        selfKey: attachedKey,
        agent: 'agy',
        cwd: '/repo',
        branch: 'feat/cli',
        title: 'Attached Headless Title',
        status: 'idle',
        createdAt: at(0),
        updatedAt: at(10),
        headlessRoot: true,
      },
      {
        id: `nat-${attachedChildKey}`,
        selfKey: attachedChildKey,
        agent: 'agy',
        cwd: '/repo',
        title: 'Visible Attached Child',
        parent: { selfKey: attachedKey, via: 'subagent' },
        status: 'idle',
        createdAt: at(1),
        updatedAt: at(11),
      },
      {
        id: `nat-${orphanHeadlessKey}`,
        selfKey: orphanHeadlessKey,
        agent: 'agy',
        cwd: '/repo',
        title: 'Hidden Unattached Headless',
        status: 'idle',
        createdAt: at(2),
        updatedAt: at(12),
        headlessRoot: true,
      },
      {
        id: `nat-${orphanChildKey}`,
        selfKey: orphanChildKey,
        agent: 'agy',
        cwd: '/repo',
        title: 'Hidden Child Of Unattached Headless',
        parent: { selfKey: orphanHeadlessKey, via: 'subagent' },
        status: 'idle',
        createdAt: at(3),
        updatedAt: at(13),
      },
    ],
  }).list()

  const ids = list.map((s) => s.id).sort()
  assert.deepEqual(ids, ['agy-11112222', `nat-${attachedChildKey}`])
  const merged = list.find((s) => s.id === 'agy-11112222')
  assert.equal(merged?.branch, 'feat/cli')
  assert.equal(merged?.title, 'Attached Headless Title')
})

test('unowned sidelit sessions attribute via in-window shellLinks and transitively hide archivedSelfKeys descendants without leaking native duplicates', async () => {
  const activeParentKey = 'aaaa1111bbbb2222'
  const archivedParentKey = 'dddd3333eeee4444'
  const archivedChildSelfKey = 'cccc5555dddd6666'
  const archivedGrandchildKey = 'cccc5555dddd7777'

  const baseMs = Date.parse(at(0))
  const { runner } = fakeRunner(
    [
      // Unowned sidelit session overlapping shell link -> gets parent via 'shell'.
      session('agy-a1b2c3d4', {
        agent: 'agy',
        createdAt: at(0),
        updatedAt: at(10),
        lastTurn: { n: 1, startedAt: at(0), outcome: 'done', tools: 0 },
      }),
      // Unowned sidelit session with shell link outside [createdAt - 15s, updatedAt + 60s] -> stays unparented.
      session('codex-b2c3d4e5', {
        agent: 'codex',
        createdAt: at(0),
        updatedAt: at(10),
        lastTurn: { n: 1, startedAt: at(0), outcome: 'done', tools: 0 },
      }),
      // Owned by an archived parent -> must be hidden along with its native duplicate and native child.
      session('claude-c3d4e5f6', {
        agent: 'claude',
        ownerKey: archivedParentKey,
        selfKey: archivedChildSelfKey,
        createdAt: at(0),
        updatedAt: at(10),
        lastTurn: { n: 1, startedAt: at(0), outcome: 'done', tools: 0 },
      }),
      // Unowned but attributed via shell link to archivedParentKey -> must also be hidden!
      session('agy-d4e5f607', {
        agent: 'agy',
        createdAt: at(0),
        updatedAt: at(10),
        lastTurn: { n: 1, startedAt: at(0), outcome: 'done', tools: 0 },
      }),
    ],
    {
      'agy-a1b2c3d4': turn('In window', 'Done.'),
      'codex-b2c3d4e5': turn('Out of window', 'Done.'),
      'claude-c3d4e5f6': turn('Archived owned', 'Done.'),
      'agy-d4e5f607': turn('Archived shell', 'Done.'),
    },
  )

  const { sessions: list } = await createSessionService(() => [runner], {
    getArchivedSelfKeys: () => [archivedParentKey],
    getShellLinks: () => [
      {
        parentSelfKey: activeParentKey,
        targetAgent: 'agy',
        targetSelfKey: ownerDigest('agy-a1b2c3d4'),
        toolStartMs: baseMs - 5_000,
        toolEndMs: baseMs + 5_000,
      },
      // Too early (< createdAt - 15s) -> must NOT match codex-b2c3d4e5.
      {
        parentSelfKey: activeParentKey,
        targetAgent: 'codex',
        targetSelfKey: ownerDigest('codex-b2c3d4e5'),
        toolStartMs: baseMs - 60_000,
        toolEndMs: baseMs - 30_000,
      },
      // Points to archived parent -> agy-d4e5f607 must be transitively hidden.
      {
        parentSelfKey: archivedParentKey,
        targetAgent: 'agy',
        targetSelfKey: ownerDigest('agy-d4e5f607'),
        toolStartMs: baseMs - 2_000,
        toolEndMs: baseMs + 2_000,
      },
    ],
    getNativeSessions: () => [
      // Underlying native duplicate of claude-c3d4e5f6 must NOT leak when claude-c3d4e5f6 is archived-filtered!
      {
        id: `nat-${archivedChildSelfKey}`,
        selfKey: archivedChildSelfKey,
        agent: 'claude',
        cwd: '/repo',
        title: 'Duplicate Of Archived Sidelit',
        status: 'idle',
        createdAt: at(0),
        updatedAt: at(10),
      },
      // Native child of archived claude-c3d4e5f6 must also be transitively hidden!
      {
        id: `nat-${archivedGrandchildKey}`,
        selfKey: archivedGrandchildKey,
        agent: 'claude',
        cwd: '/repo',
        title: 'Child Of Archived Sidelit',
        parent: { selfKey: archivedChildSelfKey, via: 'subagent' },
        status: 'idle',
        createdAt: at(1),
        updatedAt: at(11),
      },
    ],
  }).list()

  const byId = new Map(list.map((s) => [s.id, s]))
  assert.deepEqual([...byId.keys()].sort(), ['agy-a1b2c3d4', 'codex-b2c3d4e5'])
  assert.deepEqual(byId.get('agy-a1b2c3d4')?.parent, { selfKey: activeParentKey, via: 'shell' })
  assert.equal(byId.get('codex-b2c3d4e5')?.parent, undefined)
})

test('slow secondary environments do not block list() and settle to pending: null on resolve or reject', async () => {
  const localDone = session('local-1', { lastTurn: { n: 1, startedAt: at(0), outcome: 'done', tools: 0 } })
  const wslDone = session('wsl-1', {
    agent: 'agy',
    cwd: '/mnt/d/repo',
    lastTurn: { n: 1, startedAt: at(1), outcome: 'done', tools: 0 },
  })
  const localSource: SessionSource = {
    env: 'local',
    read: async () => ({}),
    list: async () => ({ sessions: [localDone] }),
    readEvents: async () => ({
      events: [
        { type: 'input', ts: at(0), turn: 1, text: 'Local prompt' },
        { type: 'turn_end', ts: at(5), outcome: 'done' },
      ],
      nextSeq: 2,
    }),
  }

  // Case 1: Slow secondary source resolves after sourceWaitMs.
  let releaseWsl!: () => void
  const wslGate = new Promise<void>((resolve) => {
    releaseWsl = resolve
  })
  const slowResolveSource: SessionSource = {
    env: 'wsl:Ubuntu-24.04',
    read: async () => ({}),
    list: async () => {
      await wslGate
      return { sessions: [wslDone] }
    },
    readEvents: async () => ({
      events: [
        { type: 'input', ts: at(1), turn: 1, text: 'WSL prompt' },
        { type: 'turn_end', ts: at(6), outcome: 'done' },
      ],
      nextSeq: 2,
    }),
  }

  const resolvingService = createSessionService(() => [localSource, slowResolveSource], {
    sourceWaitMs: 40,
    sourceStaleMs: 60_000,
  })
  const t0 = Date.now()
  const first = await resolvingService.list()
  const elapsed = Date.now() - t0
  assert.ok(elapsed < 250, `expected first list() to return near sourceWaitMs, took ${elapsed}ms`)
  assert.deepEqual(
    first.sessions.map((s) => s.id),
    ['local-1'],
  )
  assert.deepEqual(first.pending, { envs: ['wsl:Ubuntu-24.04'] })

  releaseWsl()
  await new Promise((resolve) => setTimeout(resolve, 25))
  const afterResolve = await resolvingService.list()
  assert.equal(afterResolve.pending, null)
  assert.deepEqual(afterResolve.sessions.map((s) => [s.id, s.env]).sort(), [
    ['local-1', undefined],
    ['wsl-1', 'wsl:Ubuntu-24.04'],
  ])

  // Case 2: Slow secondary source rejects (offline WSL distro) -> must NEVER remain stuck in pending.envs.
  let rejectWsl!: (err: Error) => void
  const rejectGate = new Promise<never>((_resolve, reject) => {
    rejectWsl = reject
  })
  const slowRejectSource: SessionSource = {
    env: 'wsl:Offline-24.04',
    read: async () => ({}),
    list: () => rejectGate,
    readEvents: async () => ({ events: [], nextSeq: 0 }),
  }

  const rejectingService = createSessionService(() => [localSource, slowRejectSource], {
    sourceWaitMs: 40,
    sourceStaleMs: 60_000,
  })
  const beforeReject = await rejectingService.list()
  assert.deepEqual(
    beforeReject.sessions.map((s) => s.id),
    ['local-1'],
  )
  assert.deepEqual(beforeReject.pending, { envs: ['wsl:Offline-24.04'] })

  rejectWsl(new Error('WSL distro stopped'))
  await new Promise((resolve) => setTimeout(resolve, 25))
  const afterReject = await rejectingService.list()
  assert.equal(afterReject.pending, null)
  assert.deepEqual(
    afterReject.sessions.map((s) => s.id),
    ['local-1'],
  )
})

test('createSessionService prefers batch readTurns over N readEvents calls and falls back seamlessly when readTurns returns null', async () => {
  const s1 = session('codex-1', { lastTurn: { n: 1, startedAt: at(0), outcome: 'done', tools: 0 } })
  const s2 = session('claude-2', {
    agent: 'claude',
    lastTurn: { n: 1, startedAt: at(2), outcome: 'done', tools: 1 },
  })

  // Batch readTurns path: 1 batch call, 0 readEvents calls, cached on subsequent list().
  const batchCalls: string[][] = []
  let eventCalls = 0
  const batchSource: SessionSource = {
    env: 'local',
    read: async () => ({}),
    list: async () => ({ sessions: [s1, s2] }),
    readTurns: async (ids) => {
      batchCalls.push([...ids])
      return new Map([
        ['codex-1', [{ n: 1, startedAt: at(0), endedAt: at(5), outcome: 'done', tools: 0, brief: 'Batch prompt 1' }]],
        ['claude-2', [{ n: 1, startedAt: at(2), endedAt: at(8), outcome: 'done', tools: 1, brief: 'Batch prompt 2' }]],
      ])
    },
    readEvents: async () => {
      eventCalls += 1
      return { events: [], nextSeq: 0 }
    },
  }

  const batchService = createSessionService(() => [batchSource], { sourceStaleMs: 0 })
  const first = await batchService.list()
  assert.equal(first.pending, null)
  assert.deepEqual(batchCalls, [['codex-1', 'claude-2']])
  assert.equal(eventCalls, 0)
  assert.deepEqual(
    first.sessions.map((s) => [s.id, s.turns[0]?.brief]),
    [
      ['codex-1', 'Batch prompt 1'],
      ['claude-2', 'Batch prompt 2'],
    ],
  )

  await batchService.list()
  assert.equal(batchCalls.length, 1, 'unchanged sessions must not re-invoke batch readTurns')
  assert.equal(eventCalls, 0)

  // Fallback path: readTurns returns null (< 0.6.5 CLI) -> falls back seamlessly to readEvents.
  let fallbackReads = 0
  const fallbackSource: SessionSource = {
    env: 'local',
    read: async () => ({}),
    list: async () => ({ sessions: [s1, s2] }),
    readTurns: async () => null,
    readEvents: async (id) => {
      fallbackReads += 1
      return {
        events: [
          { type: 'input', ts: at(0), turn: 1, text: `Fallback ${id}` },
          { type: 'turn_end', ts: at(5), outcome: 'done' },
        ],
        nextSeq: 2,
      }
    },
  }

  const fallbackResult = await createSessionService(() => [fallbackSource]).list()
  assert.equal(fallbackReads, 2)
  assert.deepEqual(
    fallbackResult.sessions.map((s) => [s.id, s.turns[0]?.brief]),
    [
      ['codex-1', 'Fallback codex-1'],
      ['claude-2', 'Fallback claude-2'],
    ],
  )

  // Transient error path: readTurns throwing an error/timeout must NOT trigger N readEvents fallback spawns.
  let errorFallbackReads = 0
  const errorSource: SessionSource = {
    env: 'local',
    read: async () => ({}),
    list: async () => ({ sessions: [s1, s2] }),
    readTurns: async () => {
      throw new Error('batch read timed out')
    },
    readEvents: async () => {
      errorFallbackReads += 1
      return { events: [], nextSeq: 0 }
    },
  }
  const errorResult = await createSessionService(() => [errorSource]).list()
  assert.equal(errorFallbackReads, 0, 'transient readTurns error must not fall back to N readEvents spawns')
  assert.equal(errorResult.sessions.length, 2)
})

test('local source failure surfaces SessionListPayload.error and invalidate() clears sourceStaleMs cache immediately', async () => {
  let failLocal = true
  let listCalls = 0
  const source: SessionSource = {
    env: 'local',
    read: async () => ({}),
    list: async () => {
      listCalls += 1
      if (failLocal) throw new Error('sidelit CLI unavailable')
      return {
        sessions: [session('codex-ok', { lastTurn: { n: 1, startedAt: at(0), outcome: 'done', tools: 0 } })],
      }
    },
    readTurns: async () =>
      new Map([['codex-ok', [{ n: 1, startedAt: at(0), endedAt: at(2), outcome: 'done', tools: 0, brief: 'Ok' }]]]),
    readEvents: async () => ({ events: [], nextSeq: 0 }),
  }

  const service = createSessionService(() => [source], { sourceStaleMs: 60_000 })
  const failed = await service.list()
  assert.equal(failed.pending, null)
  assert.equal(failed.error, 'sidelit CLI unavailable')
  assert.deepEqual(failed.sessions, [])
  assert.equal(listCalls, 1)

  // Within sourceStaleMs, invalidate('local') forces an immediate refresh and clears error on recovery.
  failLocal = false
  service.invalidate('local')
  const recovered = await service.list()
  assert.equal(listCalls, 2)
  assert.equal(recovered.error, undefined)
  assert.deepEqual(
    recovered.sessions.map((s) => s.id),
    ['codex-ok'],
  )

  // Without invalidate(), a poll within sourceStaleMs reuses cached list without re-calling source.list().
  await service.list()
  assert.equal(listCalls, 2)
})

test('invalidate() while a source.list() is in-flight prevents stale pre-clean results from overwriting cache or blocking refresh', async () => {
  let releaseFirst!: () => void
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })
  let listCalls = 0
  let currentSessions: ListedSession[] = [
    session('codex-stale', { lastTurn: { n: 1, startedAt: at(0), outcome: 'done', tools: 0 } }),
  ]

  const source: SessionSource = {
    env: 'local',
    read: async () => ({}),
    list: async () => {
      listCalls += 1
      if (listCalls === 1) {
        const snapshot = [...currentSessions]
        await firstGate
        return { sessions: snapshot }
      }
      return { sessions: [...currentSessions] }
    },
    readTurns: async (ids) =>
      new Map(
        ids.map((id) => [id, [{ n: 1, startedAt: at(0), endedAt: at(2), outcome: 'done', tools: 0, brief: id }]]),
      ),
    readEvents: async () => ({ events: [], nextSeq: 0 }),
  }

  const service = createSessionService(() => [source], { sourceWaitMs: 30, sourceStaleMs: 60_000 })
  // First list() times out waiting for the slow in-flight source.list() (call #1).
  const initial = await service.list()
  assert.equal(listCalls, 1)
  assert.deepEqual(initial.pending, { envs: ['local'] })

  // Live clean removes codex-stale and invalidates 'local' WHILE call #1 is still in flight.
  currentSessions = [session('codex-fresh', { lastTurn: { n: 1, startedAt: at(5), outcome: 'done', tools: 0 } })]
  service.invalidate('local')

  // Now release the stale call #1; it MUST NOT overwrite state.items or stamp lastCompletedAt.
  releaseFirst()
  await new Promise((resolve) => setTimeout(resolve, 25))

  const afterClean = await service.list()
  assert.equal(listCalls, 2, 'post-invalidation list() must trigger a fresh refresh instead of trusting stale call #1')
  assert.equal(afterClean.pending, null)
  assert.deepEqual(
    afterClean.sessions.map((s) => s.id),
    ['codex-fresh'],
  )
})

test('createSessionService reports history progress in pending, calls warmHistory, and caches selfKey in findSelfKey', async () => {
  let listCalls = 0
  let warmCalls = 0
  let historyStatus: { ready: boolean; scanning: boolean; done: number; total: number } = {
    ready: false,
    scanning: true,
    done: 3,
    total: 10,
  }
  const source: SessionSource = {
    env: 'local',
    read: async () => ({}),
    list: async () => {
      listCalls += 1
      return {
        sessions: [
          session('agy-1234abcd', {
            agent: 'agy',
            selfKey: 'aabbccdd11223344',
            lastTurn: { n: 1, startedAt: at(0), outcome: 'done', tools: 0 },
          }),
        ],
      }
    },
    readTurns: async () =>
      new Map([['agy-1234abcd', [{ n: 1, startedAt: at(0), endedAt: at(2), outcome: 'done', tools: 0, brief: 'Hi' }]]]),
    readEvents: async () => ({ events: [], nextSeq: 0 }),
  }

  const service = createSessionService(() => [source], {
    sourceWaitMs: 30,
    sourceStaleMs: 60_000,
    warmHistory: () => {
      warmCalls += 1
    },
    getHistoryStatus: () => historyStatus,
  })

  const first = await service.list()
  assert.ok(warmCalls >= 1)
  assert.deepEqual(first.pending, {
    history: { ready: false, done: 3, total: 10 },
    envs: [],
  })

  // findSelfKey reuses cached session selfKey without spawning another list().
  const selfKey = await service.findSelfKey('agy-1234abcd', 'local')
  assert.equal(selfKey, 'aabbccdd11223344')
  assert.equal(listCalls, 1)

  historyStatus = { ready: true, scanning: false, done: 10, total: 10 }
  const settled = await service.list()
  assert.equal(settled.pending, null)
})
