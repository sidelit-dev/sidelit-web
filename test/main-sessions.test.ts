// Contract tests for grouping sessions by coordinator and their turns into rounds launched together.
import assert from 'node:assert/strict'
import test from 'node:test'
import type { Session, TurnSummary } from '../shared/contract.ts'
import { buildMainSessions, buildProjects, type MainSession, roundHeadline } from '../shared/main-sessions.ts'

const iso = (min: number) => new Date(Date.UTC(2026, 11, 28, 1, min)).toISOString()
const USAGE = { inputTokens: 1_000_000, cachedInputTokens: 0, outputTokens: 0 }

/** A finished turn, five minutes long; `brief` doubles as its identity. */
const turn = (n: number, start: number, brief: string, extra: Partial<TurnSummary> = {}): TurnSummary => ({
  n,
  startedAt: iso(start),
  endedAt: iso(start + 5),
  outcome: 'done',
  tools: n,
  usage: USAGE,
  brief,
  briefId: brief,
  ...extra,
})

const session = (id: string, agent: string, turns: TurnSummary[], extra: Partial<Session> = {}): Session => ({
  id,
  agent,
  cwd: '/repo',
  status: 'idle',
  createdAt: turns[0].startedAt,
  updatedAt: turns.at(-1)?.endedAt ?? turns[0].startedAt,
  turns,
  ...extra,
})

/** Session IDs per round, oldest round first. */
const idsOf = (main: MainSession) => main.rounds.toReversed().map((round) => round.runs.map((run) => run.session.id))

test('sessions of one coordinator form one Main Session across directories, named by what they share', () => {
  const owned = { ownerKey: 'conv-1' }
  const mains = buildMainSessions([
    session('c-1', 'claude', [turn(1, 0, 'Design.')], { ...owned, title: '[web] Product Design' }),
    session('c-2', 'claude', [turn(1, 40, 'Audit.')], { ...owned, cwd: '/repo/web', title: '[web] Cold Audit' }),
    session('x-1', 'codex', [turn(1, 90, 'Redesign.')], { ...owned, cwd: '/gpt', title: '[web] Redesign (GPT)' }),
  ])
  assert.equal(mains.length, 1)
  assert.deepEqual([mains[0].title, mains[0].subtitle], ['web', 'Redesign'])
  assert.deepEqual(mains[0].agents, ['claude', 'codex'])
  assert.deepEqual(idsOf(mains[0]), [['c-1'], ['c-2'], ['x-1']])
})

test('without a coordinator, sessions fall back to their directory however it is spelled', () => {
  const mains = buildMainSessions([
    session('a', 'claude', [turn(1, 0, 'One.')], { cwd: 'D:\\Repo\\Alpha\\' }),
    session('b', 'codex', [turn(1, 30, 'Two.')], { cwd: 'd:/repo/alpha' }),
    session('c', 'codex', [turn(1, 60, 'Three.')], { cwd: '/repo/beta' }),
  ])
  assert.deepEqual(
    mains.map((main) => [main.project, main.rounds.length]),
    [
      ['beta', 1],
      ['Alpha', 2],
    ],
  )
  assert.deepEqual(
    buildProjects(mains).map((project) => project.name),
    ['beta', 'Alpha'],
  )
})

test('different agents launched within 10 minutes share a round; the same agent again starts the next one', () => {
  const [main] = buildMainSessions([
    session('c-1', 'claude', [turn(1, 0, 'Review the API.')]),
    session('x-1', 'codex', [turn(1, 8, 'Review the serializer.')]),
    session('x-2', 'codex', [turn(1, 9, 'Migrate.')]),
    session('c-2', 'claude', [turn(1, 25, 'Too late to join.')]),
  ])
  assert.deepEqual(idsOf(main), [['c-1', 'x-1'], ['x-2'], ['c-2']])
})

test('peers opened with the same brief share a round even as the same agent, unless it was sent again later', () => {
  const [main] = buildMainSessions([
    session('x-1', 'codex', [turn(1, 0, 'Audit.')]),
    session('x-2', 'codex', [turn(1, 1, 'Audit.')]),
    // The excerpt matches, the full prompt does not.
    session('x-3', 'codex', [turn(1, 2, 'Audit.', { briefId: 'another prompt' })]),
    session('x-4', 'codex', [turn(1, 600, 'Audit.')]),
  ])
  assert.deepEqual(idsOf(main), [['x-1', 'x-2'], ['x-3'], ['x-4']])
})

test('a reused session appears once per turn, when each was sent, without counting its cost twice', () => {
  const [main] = buildMainSessions([
    session('c-1', 'claude', [turn(1, 0, 'Audit.', { model: 'claude-sonnet-5-6' }), turn(2, 60, 'Fixed.')], {
      coordinator: 'agy',
      model: 'claude-opus-5-6',
    }),
    session('x-1', 'codex', [turn(1, 0, 'Audit.'), turn(2, 61, 'Fixed.')], {
      coordinator: 'agy',
      model: 'gpt-6.3-astra',
    }),
    session('x-2', 'codex', [turn(1, 20, 'Migrate.')], { model: 'gpt-6.3-astra' }),
  ])
  const timeline = main.rounds.toReversed()
  assert.deepEqual(
    timeline.map((round) => round.runs.map((run) => [run.session.id, run.n, run.totalTurns, run.continuedFrom])),
    [
      [
        ['c-1', 1, 2, null],
        ['x-1', 1, 2, null],
      ],
      [['x-2', 1, 1, null]],
      [
        ['c-1', 2, 2, 1],
        ['x-1', 2, 2, 1],
      ],
    ],
  )
  assert.deepEqual(
    timeline.map((round) => [round.number, round.key, round.coordinator]),
    [
      [1, 'c-1.1', 'agy'],
      [2, 'x-2.1', undefined],
      [3, 'c-1.2', 'agy'],
    ],
  )
  // The first turn observed Sonnet. Older events without a model use the session model.
  assert.equal(timeline[0].runs[0].model, 'claude-sonnet-5-6')
  assert.deepEqual(
    timeline.map((round) => round.estimatedUsd),
    [2 + 8, 8, 4 + 8],
  )
  assert.equal(main.estimatedUsd, 30)
  assert.equal(main.usage?.inputTokens, 5_000_000)
})

test('a run is toned by how it ended or whether it is running, never by what the agent replied', () => {
  const toneOf = (last: Partial<TurnSummary>, extra: Partial<Session> = {}) =>
    buildMainSessions([session('a', 'codex', [turn(1, 0, 'Audit.', last)], extra)])[0].rounds[0].tone
  assert.equal(toneOf({ outcome: 'done' }), 'good')
  assert.equal(toneOf({ outcome: 'stopped' }), 'warn')
  assert.equal(toneOf({ outcome: 'error', kind: 'quota' }), 'bad')
  assert.equal(toneOf({ outcome: 'interrupted' }), 'bad')
  const open = { outcome: undefined, endedAt: undefined }
  assert.equal(toneOf(open, { status: 'starting' }), 'live')
  assert.equal(toneOf(open, { status: 'running' }), 'live')
  assert.equal(toneOf(open, { status: 'running', stalled: true }), 'bad')
})

test('only the newest turn of a reused session is running; an earlier failure stays with its own round', () => {
  const [main] = buildMainSessions([
    session(
      'c-1',
      'claude',
      [
        turn(1, 0, 'Audit.', { outcome: 'error', kind: 'quota' }),
        turn(2, 30, 'Continue.', { outcome: undefined, endedAt: undefined }),
      ],
      { status: 'running' },
    ),
  ])
  assert.deepEqual(
    main.rounds.map((round) => [round.running, round.tone]),
    [
      [true, 'live'],
      [false, 'bad'],
    ],
  )
  assert.equal(main.tone, 'live')
})

test('an untitled session is named by the first line of its brief that says something, without Markdown', () => {
  const [main] = buildMainSessions([session('a', 'codex', [turn(1, 0, '---\n## Explain the **cache**\n\nPlease.')])])
  assert.equal(main.title, 'Explain the cache')
})

test('a follow-up round is named by its own prompt, everything else by what its sessions are called', () => {
  const headlines = (sessions: Session[]) =>
    buildMainSessions(sessions)[0]
      .rounds.toReversed()
      .map((round) => roundHeadline(round))
  const build = session(
    'c-1',
    'claude',
    [turn(1, 0, 'Implement it.'), turn(2, 60, '# Self-Review & Follow-up\n\nFix the findings.'), turn(3, 120, '')],
    { title: '[web] Stage 8.12 implementation' },
  )
  assert.deepEqual(headlines([build]), [
    'Stage 8.12 implementation',
    'Self-Review & Follow-up',
    'Stage 8.12 implementation',
  ])
  // Joined by a new agent, the round is no longer just a follow-up.
  const joined = session('x-1', 'codex', [turn(1, 61, 'Second opinion.')], { title: '[web] Second opinion' })
  assert.equal(headlines([build, joined])[1], 'Stage 8.12 implementation')
})

test('WSL /mnt/<drive> paths normalize to Windows projects and unowned WSL peers join concurrent owned rounds', () => {
  const localClaude = session('c-1', 'claude', [turn(1, 0, 'Audit.')], {
    ownerKey: 'conv-42',
    cwd: 'D:\\Repos\\Acme',
    title: '[Acme 5.0] Blind Audit (Claude)',
  })
  const wslAgy = session('a-1', 'agy', [turn(1, 2, 'WSL Audit.')], {
    cwd: '/mnt/d/Repos/Acme',
    env: 'wsl:Ubuntu-24.04',
    title: '[Acme 5.0] Blind Audit (WSL agy)',
  })
  const standaloneWsl = session('a-2', 'agy', [turn(1, 90, 'Solo.')], {
    cwd: '/mnt/d/Repos/Acme',
    env: 'wsl:Ubuntu-24.04',
    title: '[Acme] Solo Check',
  })
  const mains = buildMainSessions([localClaude, wslAgy, standaloneWsl])
  assert.equal(mains.length, 2)
  const owned = mains.find((m) => m.key === 'owner:conv-42')
  assert.ok(owned)
  assert.deepEqual(idsOf(owned), [['c-1', 'a-1']])
  assert.equal(owned.cwd, 'D:\\Repos\\Acme')
  // Both sessions land under one normalized Windows project.
  const projects = buildProjects(mains)
  assert.equal(projects.length, 1)
  assert.equal(projects[0].name, 'Acme')
})

test('main session prefers server-joined hostTitle for exact ownerKey and ignores hostTitle on unowned legacy sessions', () => {
  const ownedWithHost = session('c-1', 'claude', [turn(1, 0, 'Audit.')], {
    ownerKey: '0123456789abcdef',
    title: '[web] Subtask Title',
    hostTitle: 'v0.2.0 Architecture & Release',
  })
  const unownedPeer = session('a-1', 'agy', [turn(1, 2, 'Parallel audit.')], {
    cwd: '/repo',
    title: '[web] Unowned Peer',
    hostTitle: 'Should Never Override Owned Group',
  })
  const legacyUnowned = session('x-1', 'codex', [turn(1, 90, 'Standalone work.')], {
    cwd: '/other',
    title: '[legacy] Derived Title',
    hostTitle: 'Must Be Ignored Without ownerKey',
  })

  const mains = buildMainSessions([ownedWithHost, unownedPeer, legacyUnowned])
  const ownedMain = mains.find((m) => m.key === 'owner:0123456789abcdef')
  const legacyMain = mains.find((m) => m.key !== 'owner:0123456789abcdef')

  assert.ok(ownedMain)
  assert.equal(ownedMain.title, 'v0.2.0 Architecture & Release')
  assert.equal(ownedMain.hasHostTitle, true)

  assert.ok(legacyMain)
  assert.equal(legacyMain.title, 'legacy · Derived Title')
  assert.equal(Boolean(legacyMain.hasHostTitle), false)
})
