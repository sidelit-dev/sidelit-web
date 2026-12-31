// Contract tests for grouping native and orchestrated sessions by proven parent/owner lineage and rounds.
import assert from 'node:assert/strict'
import test from 'node:test'
import type { Session, TurnSummary } from '../shared/contract.ts'
import {
  buildMainSessions,
  buildProjects,
  type MainSession,
  roundHeadline,
  sessionRuns,
} from '../shared/main-sessions.ts'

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

type MainSessionWithSubagents = MainSession & { subagents?: Session[] }

/** Sorted built-in vendor subagent IDs attached to a MainSession. */
const subagentIdsOf = (main: MainSession): string[] => {
  const { subagents } = main as MainSessionWithSubagents
  assert.ok(Array.isArray(subagents), 'expected MainSession.subagents to be an array')
  return subagents.map((s) => s.id).sort()
}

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

test('unowned sidelit and ext sessions remain separate Main Sessions (no cwd merging) while still grouping into normalized projects', () => {
  const mains = buildMainSessions([
    session('a', 'claude', [turn(1, 0, 'One.')], { cwd: 'D:\\Repo\\Alpha\\', title: 'Alpha Task 1' }),
    session('b', 'codex', [turn(1, 30, 'Two.')], {
      cwd: 'd:/repo/alpha',
      origin: 'ext:partner',
      title: 'Alpha Task 2',
    }),
    session('c', 'codex', [turn(1, 60, 'Three.')], { cwd: '/repo/beta', title: 'Beta Task' }),
  ])
  assert.equal(mains.length, 3)
  assert.equal(
    mains.every((main) => main.rounds.length === 1),
    true,
  )
  const projects = buildProjects(mains)
  assert.deepEqual(
    projects.map((project) => [project.name, project.sessions.length]),
    [
      ['beta', 1],
      ['alpha', 2],
    ],
  )
})

test('standalone native session produces a MainSession with root set and empty rounds', () => {
  const native = session('nat-1111222233334444', 'claude', [turn(1, 0, '')], {
    origin: 'native',
    selfKey: '1111222233334444',
    title: 'Direct Claude Refactor',
    branch: 'feat/native',
    model: 'claude-opus-5-6',
  })

  const mains = buildMainSessions([native])
  assert.equal(mains.length, 1)
  assert.equal(mains[0].root?.id, 'nat-1111222233334444')
  assert.deepEqual(mains[0].rounds, [])
  assert.equal(mains[0].title, 'Direct Claude Refactor')
  assert.deepEqual(mains[0].agents, ['claude'])
  assert.equal(mains[0].estimatedUsd, 4)
})

test('coordinator native root attaches proven children, routes built-in subagents out of rounds, and avoids double-counting same-vendor subagent cost', () => {
  const rootKey = 'aaaa1111bbbb2222'
  const rootNative = session('nat-aaaa1111bbbb2222', 'claude', [turn(1, 0, '', { usage: { ...USAGE, costUsd: 10 } })], {
    origin: 'native',
    selfKey: rootKey,
    title: 'Release v0.2.0 Orchestrator',
    model: 'claude-opus-5-6',
  })
  // Same-vendor built-in subagent whose cost is already inside rootNative's whole-tree costUsd.
  const claudeSubagent = session('nat-cccc3333dddd4444', 'claude', [turn(1, 2, 'Explore files.')], {
    origin: 'native',
    selfKey: 'cccc3333dddd4444',
    parent: { selfKey: rootKey, via: 'subagent' },
    model: 'claude-sonnet-5-6',
  })
  // Cross-vendor sidelit child billed independently ($8 for 1M gpt-6.3-astra input).
  const codexChild = session('x-1', 'codex', [turn(1, 3, 'Audit security.')], {
    ownerKey: rootKey,
    model: 'gpt-6.3-astra',
    title: '[release] Security Audit',
  })
  // Cross-agent child spawned via shell (not a built-in vendor subagent) still belongs in rounds.
  const shellChild = session('nat-eeee5555ffff6666', 'agy', [turn(1, 4, 'Check shell.', { usage: undefined })], {
    origin: 'native',
    selfKey: 'eeee5555ffff6666',
    parent: { selfKey: rootKey, via: 'shell' },
  })

  const mains = buildMainSessions([rootNative, claudeSubagent, codexChild, shellChild])
  assert.equal(mains.length, 1)
  const [main] = mains
  assert.equal(main.key, `owner:${rootKey}`)
  assert.equal(main.root?.id, 'nat-aaaa1111bbbb2222')
  assert.equal(main.title, 'Release v0.2.0 Orchestrator')
  assert.deepEqual(idsOf(main), [['x-1', 'nat-eeee5555ffff6666']])
  assert.deepEqual(main.helpers, {})
  assert.deepEqual(subagentIdsOf(main), ['nat-cccc3333dddd4444'])
  // Root whole-tree CLI cost ($10) + cross-vendor Codex child ($8) = $18 (same-vendor subagent $2 NOT double-counted).
  assert.equal(main.estimatedUsd, 18)
  assert.equal(main.usage?.inputTokens, 2_000_000)
  assert.equal(
    main.billableRuns.some((run) => run.session.id === 'nat-cccc3333dddd4444'),
    false,
  )
})

test('multi-depth lineage rolls 3-level trees into one MainSession, keeps native subagents out of rounds/helpers, strips \\\\?\\ cwd, and never falls back to nat-* titles', () => {
  const rootKey = 'aaaa000011112222'
  const workerKey = 'bbbb000011112222'
  const helperKey = 'cccc000011112222'

  const root = session(`nat-${rootKey}`, 'claude', [turn(1, 0, '', { usage: { ...USAGE, costUsd: 10 } })], {
    origin: 'native',
    selfKey: rootKey,
    cwd: '\\\\?\\C:\\Users\\dev\\my-app',
    title: 'Swarm Coordinator',
    model: 'claude-opus-5-6',
  })
  const worker = session(`nat-${workerKey}`, 'claude', [turn(1, 2, 'Build feature')], {
    origin: 'native',
    selfKey: workerKey,
    cwd: '\\\\?\\C:\\Users\\dev\\my-app',
    parent: { selfKey: rootKey, via: 'subagent' },
    model: 'claude-sonnet-5-6',
  })
  const helper = session(
    `nat-${helperKey}`,
    'codex',
    [turn(1, 4, 'Run deep helper', { outcome: undefined, endedAt: undefined })],
    {
      origin: 'native',
      selfKey: helperKey,
      cwd: '\\\\?\\C:\\Users\\dev\\my-app',
      parent: { selfKey: workerKey, via: 'subagent' },
      model: 'gpt-6.3-astra',
      status: 'running',
    },
  )

  const mains = buildMainSessions([root, worker, helper])
  assert.equal(mains.length, 1)
  const [main] = mains
  assert.equal(main.key, `owner:${rootKey}`)
  assert.equal(main.root?.id, `nat-${rootKey}`)
  assert.equal(main.cwd, 'C:\\Users\\dev\\my-app')
  assert.equal(main.project, 'my-app')
  assert.deepEqual(idsOf(main), [])
  assert.deepEqual(main.helpers, {})
  assert.deepEqual(subagentIdsOf(main), [`nat-${workerKey}`, `nat-${helperKey}`].sort())
  assert.equal(main.running, true)
  assert.deepEqual([...main.agents].sort(), ['claude', 'codex'])
  // Root ($10) + cross-vendor depth-2 Codex subagent ($8) = $18 (same-vendor Claude depth-1 subagent $2 not double-counted).
  assert.equal(main.estimatedUsd, 18)
  assert.equal(main.usage?.inputTokens, 2_000_000)
  assert.deepEqual(main.billableRuns.map((run) => run.session.id).sort(), [`nat-${rootKey}`, `nat-${helperKey}`].sort())

  // Untitled native session never displays opaque nat-* ID as title (uses project or agent instead).
  const untitledWithProject = session('nat-deadbeef00001111', 'codex', [turn(1, 10, '')], {
    origin: 'native',
    selfKey: 'deadbeef00001111',
    cwd: '\\\\?\\D:\\Work\\Demo',
  })
  const [withProjectMain] = buildMainSessions([untitledWithProject])
  assert.equal(withProjectMain.title.startsWith('nat-'), false)
  assert.equal(withProjectMain.title, 'Demo')
  assert.equal(withProjectMain.project, 'Demo')

  const untitledNoCwd = session('nat-deadbeef00002222', 'codex', [turn(1, 10, '')], {
    origin: 'native',
    selfKey: 'deadbeef00002222',
    cwd: '',
  })
  const [noCwdMain] = buildMainSessions([untitledNoCwd])
  assert.equal(noCwdMain.title.startsWith('nat-'), false)
  assert.equal(noCwdMain.title, 'codex')
})

test('different agents launched within 10 minutes under one owner share a round; the same agent again starts the next one', () => {
  const owned = { ownerKey: 'conv-round' }
  const [main] = buildMainSessions([
    session('c-1', 'claude', [turn(1, 0, 'Review the API.')], owned),
    session('x-1', 'codex', [turn(1, 8, 'Review the serializer.')], owned),
    session('x-2', 'codex', [turn(1, 9, 'Migrate.')], owned),
    session('c-2', 'claude', [turn(1, 25, 'Too late to join.')], owned),
  ])
  assert.deepEqual(idsOf(main), [['c-1', 'x-1'], ['x-2'], ['c-2']])
})

test('peers opened with the same brief under one owner share a round even as the same agent, unless sent again later', () => {
  const owned = { ownerKey: 'conv-brief' }
  const [main] = buildMainSessions([
    session('x-1', 'codex', [turn(1, 0, 'Audit.')], owned),
    session('x-2', 'codex', [turn(1, 1, 'Audit.')], owned),
    session('x-3', 'codex', [turn(1, 2, 'Audit.', { briefId: 'another prompt' })], owned),
    session('x-4', 'codex', [turn(1, 600, 'Audit.')], owned),
  ])
  assert.deepEqual(idsOf(main), [['x-1', 'x-2'], ['x-3'], ['x-4']])
})

test('a reused session appears once per turn, when each was sent, without counting its cost twice', () => {
  const owned = { ownerKey: 'conv-reuse' }
  const [main] = buildMainSessions([
    session('c-1', 'claude', [turn(1, 0, 'Audit.', { model: 'claude-sonnet-5-6' }), turn(2, 60, 'Fixed.')], {
      ...owned,
      coordinator: 'agy',
      model: 'claude-opus-5-6',
    }),
    session('x-1', 'codex', [turn(1, 0, 'Audit.'), turn(2, 61, 'Fixed.')], {
      ...owned,
      coordinator: 'agy',
      model: 'gpt-6.3-astra',
    }),
    session('x-2', 'codex', [turn(1, 20, 'Migrate.')], { ...owned, model: 'gpt-6.3-astra' }),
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

test('an untitled session is named by the first line of its brief that says something, without Markdown', () => {
  const [main] = buildMainSessions([session('a', 'codex', [turn(1, 0, '---\n## Explain the **cache**\n\nPlease.')])])
  assert.equal(main.title, 'Explain the cache')
})

test('a follow-up round is named by its own prompt, everything else by what its sessions are called', () => {
  const owned = { ownerKey: 'conv-followup' }
  const headlines = (sessions: Session[]) =>
    buildMainSessions(sessions)[0]
      .rounds.toReversed()
      .map((round) => roundHeadline(round))
  const build = session(
    'c-1',
    'claude',
    [turn(1, 0, 'Implement it.'), turn(2, 60, '# Self-Review & Follow-up\n\nFix the findings.'), turn(3, 120, '')],
    { ...owned, title: '[web] Stage 8.12 implementation' },
  )
  assert.deepEqual(headlines([build]), [
    'Stage 8.12 implementation',
    'Self-Review & Follow-up',
    'Stage 8.12 implementation',
  ])
  const joined = session('x-1', 'codex', [turn(1, 61, 'Second opinion.')], { ...owned, title: '[web] Second opinion' })
  assert.equal(headlines([build, joined])[1], 'Stage 8.12 implementation')
})

test('WSL /mnt/<drive> paths normalize to Windows projects and owned WSL peers stay separate from unowned sessions', () => {
  const localClaude = session('c-1', 'claude', [turn(1, 0, 'Audit.')], {
    ownerKey: 'conv-42',
    cwd: 'D:\\Work\\Joint',
    title: '[JointJS 5.0] Blind Audit (Claude)',
  })
  const wslAgyOwned = session('a-1', 'agy', [turn(1, 2, 'WSL Audit.')], {
    ownerKey: 'conv-42',
    cwd: '/mnt/d/Work/Joint',
    env: 'wsl:Ubuntu-24.04',
    title: '[JointJS 5.0] Blind Audit (WSL agy)',
  })
  const unownedWsl = session('a-2', 'agy', [turn(1, 2, 'Unowned WSL.')], {
    cwd: '/mnt/d/Work/Joint',
    env: 'wsl:Ubuntu-24.04',
    title: '[JointJS] Unowned Check',
  })
  const mains = buildMainSessions([localClaude, wslAgyOwned, unownedWsl])
  assert.equal(mains.length, 2)
  const owned = mains.find((m) => m.key === 'owner:conv-42')
  assert.ok(owned)
  assert.deepEqual(idsOf(owned), [['c-1', 'a-1']])
  assert.equal(owned.cwd, 'D:\\Work\\Joint')
  const projects = buildProjects(mains)
  assert.equal(projects.length, 1)
  assert.equal(projects[0].name, 'Joint')
})

test('Codex Desktop and Antigravity scratch directories group into a single empty-name Other project bucket', () => {
  const mains = buildMainSessions([
    session('nat-1000000000000001', 'codex', [turn(1, 0, 'Quick chat')], {
      origin: 'native',
      selfKey: '1000000000000001',
      cwd: 'C:\\Users\\dev\\Documents\\Codex\\2026-08-30\\new-chat',
      title: 'Quick chat',
    }),
    session('nat-1000000000000002', 'codex', [turn(1, 10, 'Another quick')], {
      origin: 'native',
      selfKey: '1000000000000002',
      cwd: '/Users/dev/Documents/Codex/2026-09-12/run-a-quick-round-of-item',
      title: 'Another quick',
    }),
    session('nat-1000000000000003', 'agy', [turn(1, 20, 'Playground')], {
      origin: 'native',
      selfKey: '1000000000000003',
      cwd: '/home/dev/.gemini/antigravity/playground/demo-slug',
      title: 'Playground',
    }),
    session('nat-1000000000000004', 'agy', [turn(1, 30, 'Scratch')], {
      origin: 'native',
      selfKey: '1000000000000004',
      cwd: 'C:\\Users\\dev\\.gemini\\antigravity\\scratch',
      title: 'Scratch',
    }),
    session('nat-1000000000000005', 'claude', [turn(1, 40, 'Real repo')], {
      origin: 'native',
      selfKey: '1000000000000005',
      cwd: '/repo/real-project',
      title: 'Real repo',
    }),
  ])

  const scratchMains = mains.filter((m) => m.title !== 'Real repo')
  assert.equal(scratchMains.length, 4)
  assert.equal(
    scratchMains.every((m) => m.project === ''),
    true,
  )

  const projects = buildProjects(mains)
  assert.deepEqual(
    projects.map((p) => [p.key, p.name, p.sessions.length]),
    [
      ['/repo/real-project', 'real-project', 1],
      ['', '', 4],
    ],
  )
})

test('resumed starting session with completed sole turn is not marked running while open turns stay running', () => {
  const relaunching = session('claude-relaunch', 'claude', [turn(1, 0, 'Turn 1 complete.')], { status: 'starting' })
  const relaunchRuns = sessionRuns(relaunching)
  assert.equal(relaunchRuns.length, 1)
  assert.equal(relaunchRuns[0].running, false)
  assert.equal(relaunchRuns[0].tone, 'good')

  const openTurn = turn(1, 0, 'Still running.', { outcome: undefined, endedAt: undefined })
  const runningRuns = sessionRuns(session('codex-live', 'codex', [openTurn], { status: 'running' }))
  assert.equal(runningRuns[0].running, true)
  assert.equal(runningRuns[0].tone, 'live')

  const startingOpenRuns = sessionRuns(session('codex-starting', 'codex', [openTurn], { status: 'starting' }))
  assert.equal(startingOpenRuns[0].running, true)
  assert.equal(startingOpenRuns[0].tone, 'live')
})

test('depth>=2 native subagent cost is deduplicated against a depth-1 worker reporting costUsd and matches billableRuns', () => {
  const rootKey = 'root000000000001'
  const workerKey = 'work000000000001'
  const subagentKey = 'sub0000000000001'

  const root = session(`nat-${rootKey}`, 'agy', [turn(1, 0, 'Coordinate.', { usage: undefined })], {
    origin: 'native',
    selfKey: rootKey,
    title: 'Agy Coordinator',
  })
  const worker = session(
    'claude-11112222',
    'claude',
    [turn(1, 1, 'Implement feature.', { usage: { inputTokens: 10_000, outputTokens: 1_000, costUsd: 1.25 } })],
    {
      selfKey: workerKey,
      ownerKey: rootKey,
    },
  )
  const subagent = session(
    'nat-sub1',
    'claude',
    [turn(1, 2, 'Explore files.', { usage: { inputTokens: 500_000, outputTokens: 50_000 } })],
    {
      origin: 'native',
      selfKey: subagentKey,
      parent: { selfKey: workerKey, via: 'subagent' },
      model: 'claude-opus-5-6',
    },
  )

  const mains = buildMainSessions([root, worker, subagent])
  assert.equal(mains.length, 1)
  const [main] = mains
  assert.equal(main.root?.id, `nat-${rootKey}`)
  assert.deepEqual(idsOf(main), [['claude-11112222']])
  assert.deepEqual(main.helpers, {})
  assert.deepEqual(subagentIdsOf(main), ['nat-sub1'])
  assert.equal(main.estimatedUsd, 1.25)

  const billableRuns = (
    main as MainSession & { billableRuns?: Array<{ session: Session; cost?: { usd: number } | null }> }
  ).billableRuns
  assert.ok(Array.isArray(billableRuns), 'expected MainSession.billableRuns to be an array')
  assert.equal(
    billableRuns.some((run) => run.session.id === 'nat-sub1'),
    false,
    'depth-2 Claude subagent covered by depth-1 Claude costUsd must be excluded from billableRuns',
  )
  assert.equal(
    billableRuns.reduce((sum, run) => sum + (run.cost?.usd ?? 0), 0),
    main.estimatedUsd,
  )
})

test('built-in subagent stays in subagents while its cross-agent sidelit child promotes to rounds, and costUsd dedup does not climb past via: shell', () => {
  const rootKey = 'root11110000aaaa'
  const selfSubagentKey = 'self11110000bbbb'

  const root = session(`nat-${rootKey}`, 'claude', [turn(1, 0, 'Coordinate.', { usage: { ...USAGE, costUsd: 10 } })], {
    origin: 'native',
    selfKey: rootKey,
    title: 'Coordinator',
    model: 'claude-opus-5-6',
  })
  const natSelf = session('nat-self', 'claude', [turn(1, 2, 'Delegate to Codex.')], {
    origin: 'native',
    selfKey: selfSubagentKey,
    parent: { selfKey: rootKey, via: 'subagent' },
    model: 'claude-sonnet-5-6',
  })
  const codexChild = session('codex-12345678', 'codex', [turn(1, 3, 'Review patch.')], {
    ownerKey: selfSubagentKey,
    model: 'gpt-6.3-astra',
    title: '[review] Codex Check',
  })

  const mains = buildMainSessions([root, natSelf, codexChild])
  assert.equal(mains.length, 1)
  const [main] = mains
  assert.equal(main.root?.id, `nat-${rootKey}`)
  assert.deepEqual(idsOf(main), [['codex-12345678']])
  assert.deepEqual(main.helpers, {})
  assert.deepEqual(subagentIdsOf(main), ['nat-self'])
  assert.equal(main.estimatedUsd, 18)
  assert.equal(main.usage?.inputTokens, 2_000_000)
  assert.deepEqual(main.billableRuns.map((run) => run.session.id).sort(), ['codex-12345678', `nat-${rootKey}`].sort())

  // A child launched via `shell` starts a separate CLI process: its own built-in subagent must NOT be deduped against root's costUsd.
  const shellRootKey = 'root22220000aaaa'
  const shellChildKey = 'shcl22220000bbbb'
  const shellSubKey = 'shsb22220000cccc'

  const shellRoot = session(
    `nat-${shellRootKey}`,
    'claude',
    [turn(1, 10, 'Outer Claude.', { usage: { ...USAGE, costUsd: 10 } })],
    {
      origin: 'native',
      selfKey: shellRootKey,
      title: 'Outer Claude',
      model: 'claude-opus-5-6',
    },
  )
  const shellChild = session(`nat-${shellChildKey}`, 'claude', [turn(1, 12, 'Inner shell Claude.')], {
    origin: 'native',
    selfKey: shellChildKey,
    parent: { selfKey: shellRootKey, via: 'shell' },
    model: 'claude-sonnet-5-6',
  })
  const shellSubagent = session(
    `nat-${shellSubKey}`,
    'claude',
    [turn(1, 13, 'Inner subagent.', { outcome: undefined, endedAt: undefined })],
    {
      origin: 'native',
      selfKey: shellSubKey,
      parent: { selfKey: shellChildKey, via: 'subagent' },
      model: 'claude-sonnet-5-6',
      status: 'running',
    },
  )

  const shellMains = buildMainSessions([shellRoot, shellChild, shellSubagent])
  assert.equal(shellMains.length, 1)
  const [shellMain] = shellMains
  assert.deepEqual(idsOf(shellMain), [[`nat-${shellChildKey}`]])
  assert.deepEqual(shellMain.helpers, {})
  assert.deepEqual(subagentIdsOf(shellMain), [`nat-${shellSubKey}`])
  assert.equal(shellMain.running, true)
  // Root ($10) + shellChild ($2) + shellSubagent ($2) = $14 (dedup must not climb past `via: 'shell'`).
  assert.equal(shellMain.estimatedUsd, 14)
  assert.equal(shellMain.usage?.inputTokens, 3_000_000)
  assert.equal(
    shellMain.billableRuns.some((run) => run.session.id === `nat-${shellSubKey}`),
    true,
    'subagent under a via: shell boundary must stay billable when its direct shell parent has no costUsd',
  )
  assert.equal(
    shellMain.billableRuns.reduce((sum, run) => sum + (run.cost?.usd ?? 0), 0),
    shellMain.estimatedUsd,
  )
})

test('colliding selfKey across local and WSL environments produces separate MainSessions in both input orders', () => {
  const localRoot = session('nat-localroot0000001', 'claude', [turn(1, 0, 'Local root.')], {
    origin: 'native',
    selfKey: 'samekey000000001',
    cwd: '/app',
    model: 'claude-opus-5-6',
  })
  const localChild = session('claude-11111111', 'claude', [turn(1, 1, 'Local child.')], {
    ownerKey: 'samekey000000001',
    cwd: '/app',
    model: 'claude-sonnet-5-6',
  })
  const wslRoot = session('nat-wslroot000000001', 'codex', [turn(1, 2, 'WSL root.')], {
    origin: 'native',
    env: 'wsl:Ubuntu-24.04',
    selfKey: 'samekey000000001',
    cwd: '/app',
    model: 'gpt-6.3-astra',
  })
  const wslChild = session('codex-22222222', 'codex', [turn(1, 3, 'WSL child.')], {
    env: 'wsl:Ubuntu-24.04',
    ownerKey: 'samekey000000001',
    cwd: '/app',
    model: 'gpt-6.3-astra',
  })

  for (const input of [
    [localRoot, localChild, wslRoot, wslChild],
    [wslChild, localChild, wslRoot, localRoot],
  ]) {
    const mains = buildMainSessions(input)
    assert.equal(mains.length, 2)

    const localMain = mains.find((m) => m.key === 'owner:samekey000000001')
    const wslMain = mains.find((m) => m.key === 'owner:wsl:Ubuntu-24.04:samekey000000001')
    assert.ok(localMain, 'expected local MainSession keyed owner:samekey000000001')
    assert.ok(wslMain, 'expected WSL MainSession keyed owner:wsl:Ubuntu-24.04:samekey000000001')

    assert.equal(localMain.root?.id, 'nat-localroot0000001')
    assert.deepEqual(idsOf(localMain), [['claude-11111111']])
    assert.equal(wslMain.root?.id, 'nat-wslroot000000001')
    assert.deepEqual(idsOf(wslMain), [['codex-22222222']])

    const allBillableIds = [...localMain.billableRuns, ...wslMain.billableRuns].map((run) => run.session.id).sort()
    assert.deepEqual(allBillableIds, [
      'claude-11111111',
      'codex-22222222',
      'nat-localroot0000001',
      'nat-wslroot000000001',
    ])
  }
})

test('per-turn costUsd deduplicates subagents within a costUsd turn without suppressing subagents on later turns lacking costUsd', () => {
  // Turn 1 (10:00–10:05) reports costUsd covering nat-sub1 (10:01),
  // while Turn 2 (10:10–10:15) has no costUsd so nat-sub2 (10:11) must stay billable.
  const coordKey = 'coord999900001111'
  const workerKey = 'workr999900002222'
  const coord = session(
    `nat-${coordKey}`,
    'agy',
    [
      {
        n: 1,
        startedAt: '2026-12-28T09:59:00.000Z',
        endedAt: '2026-12-28T10:16:00.000Z',
        outcome: 'done',
        tools: 1,
        brief: 'Coordinate turns',
        briefId: 'coord-turns',
      },
    ],
    { origin: 'native', selfKey: coordKey, title: 'Coordinator' },
  )
  const worker = session(
    'claude-33334444',
    'claude',
    [
      {
        n: 1,
        startedAt: '2026-12-28T10:00:00.000Z',
        endedAt: '2026-12-28T10:05:00.000Z',
        outcome: 'done',
        tools: 1,
        usage: { inputTokens: 10_000, outputTokens: 1_000, costUsd: 1.25 },
        brief: 'Turn 1 with costUsd',
        briefId: 'turn-1',
      },
      {
        n: 2,
        startedAt: '2026-12-28T10:10:00.000Z',
        endedAt: '2026-12-28T10:15:00.000Z',
        outcome: 'done',
        tools: 2,
        usage: { inputTokens: 100_000, outputTokens: 0 },
        brief: 'Turn 2 without costUsd',
        briefId: 'turn-2',
      },
    ],
    {
      selfKey: workerKey,
      ownerKey: coordKey,
      model: 'claude-opus-5-6',
    },
  )
  const sub1 = session(
    'nat-sub1',
    'claude',
    [
      {
        n: 1,
        startedAt: '2026-12-28T10:01:00.000Z',
        endedAt: '2026-12-28T10:02:00.000Z',
        outcome: 'done',
        tools: 1,
        usage: { inputTokens: 100_000, outputTokens: 0 },
        brief: 'Turn 1 subagent',
        briefId: 'sub-1',
      },
    ],
    {
      origin: 'native',
      selfKey: 'sub1000000000001',
      parent: { selfKey: workerKey, via: 'subagent' },
      model: 'claude-sonnet-5-6',
    },
  )
  const sub2 = session(
    'nat-sub2',
    'claude',
    [
      {
        n: 1,
        startedAt: '2026-12-28T10:11:00.000Z',
        endedAt: '2026-12-28T10:12:00.000Z',
        outcome: 'done',
        tools: 1,
        usage: { inputTokens: 100_000, outputTokens: 0 },
        brief: 'Turn 2 subagent',
        briefId: 'sub-2',
      },
    ],
    {
      origin: 'native',
      selfKey: 'sub2000000000002',
      parent: { selfKey: workerKey, via: 'subagent' },
      model: 'claude-sonnet-5-6',
    },
  )

  const [main] = buildMainSessions([coord, worker, sub1, sub2])
  assert.deepEqual(subagentIdsOf(main), ['nat-sub1', 'nat-sub2'])
  assert.equal(
    main.billableRuns.some((run) => run.session.id === 'nat-sub1'),
    false,
    'nat-sub1 during Turn 1 (with costUsd) must be deduplicated',
  )
  assert.equal(
    main.billableRuns.some((run) => run.session.id === 'nat-sub2'),
    true,
    'nat-sub2 during Turn 2 (without costUsd) must not be suppressed',
  )
  assert.ok(Math.abs(main.estimatedUsd - 1.85) < 1e-9, `expected 1.85, got ${main.estimatedUsd}`)
  assert.ok(Math.abs(main.billableRuns.reduce((sum, run) => sum + (run.cost?.usd ?? 0), 0) - main.estimatedUsd) < 1e-9)
})

test('exact interval containment beats ±5s tolerance on adjacent turns when attributing subagent costUsd', () => {
  const workerKey = 'workadj000000001'
  const worker = session(
    'claude-55556666',
    'claude',
    [
      {
        n: 1,
        startedAt: '2026-10-22T00:00:00.000Z',
        endedAt: '2026-10-22T00:00:05.000Z',
        outcome: 'done',
        tools: 1,
        usage: { inputTokens: 100_000, outputTokens: 0 },
        brief: 'Turn 1 without costUsd',
        briefId: 'adj-turn-1',
      },
      {
        n: 2,
        startedAt: '2026-10-22T00:00:06.000Z',
        endedAt: '2026-10-22T00:00:15.000Z',
        outcome: 'done',
        tools: 2,
        usage: { inputTokens: 100_000, outputTokens: 0, costUsd: 1.0 },
        brief: 'Turn 2 with costUsd',
        briefId: 'adj-turn-2',
      },
    ],
    {
      selfKey: workerKey,
      model: 'claude-opus-5-6',
    },
  )
  const subagent = session(
    'nat-sub-adj',
    'claude',
    [
      {
        n: 1,
        startedAt: '2026-10-22T00:00:03.000Z',
        endedAt: '2026-10-22T00:00:05.000Z',
        outcome: 'done',
        tools: 1,
        usage: { inputTokens: 100_000, outputTokens: 0 },
        brief: 'Subagent inside Turn 1',
        briefId: 'adj-sub-1',
      },
    ],
    {
      origin: 'native',
      selfKey: 'subadj0000000001',
      parent: { selfKey: workerKey, via: 'subagent' },
      model: 'claude-sonnet-5-6',
    },
  )

  const mains = buildMainSessions([worker, subagent])
  assert.equal(mains.length, 1)
  const [main] = mains
  assert.deepEqual(subagentIdsOf(main), ['nat-sub-adj'])
  assert.equal(
    main.billableRuns.some((run) => run.session.id === 'nat-sub-adj'),
    true,
    'subagent strictly inside Turn 1 must not be suppressed by Turn 2 costUsd within ±5s',
  )
  assert.ok(Math.abs(main.estimatedUsd - 1.6) < 1e-9, `expected 1.6, got ${main.estimatedUsd}`)
})

test('truncated >80th sidelit session exposing only its priced Turn 2 does not suppress an earlier Turn 1 subagent', () => {
  const workerKey = 'worktrunc0000001'
  const worker = session(
    'claude-81819999',
    'claude',
    [
      {
        n: 2,
        startedAt: '2026-10-22T00:01:00.000Z',
        endedAt: '2026-10-22T00:01:10.000Z',
        outcome: 'done',
        tools: 1,
        usage: { inputTokens: 100_000, outputTokens: 0, costUsd: 1.0 },
        brief: 'Turn 2 with costUsd',
        briefId: 'trunc-turn-2',
      },
    ],
    {
      origin: 'sidelit',
      selfKey: workerKey,
      model: 'claude-opus-5-6',
      createdAt: '2026-10-22T00:00:00.000Z',
      updatedAt: '2026-10-22T00:01:10.000Z',
    },
  )
  const subagent = session(
    'nat-sub-early',
    'claude',
    [
      {
        n: 1,
        startedAt: '2026-10-22T00:00:00.000Z',
        endedAt: '2026-10-22T00:00:10.000Z',
        outcome: 'done',
        tools: 1,
        usage: { inputTokens: 1_000_000, outputTokens: 0 },
        brief: 'Early Turn 1 subagent',
        briefId: 'trunc-sub-1',
      },
    ],
    {
      origin: 'native',
      selfKey: 'subearly00000001',
      parent: { selfKey: workerKey, via: 'subagent' },
      model: 'claude-sonnet-5-6',
    },
  )

  const mains = buildMainSessions([worker, subagent])
  assert.equal(mains.length, 1)
  const [main] = mains
  assert.deepEqual(subagentIdsOf(main), ['nat-sub-early'])
  assert.equal(
    main.billableRuns.some((run) => run.session.id === 'nat-sub-early'),
    true,
    'early Turn 1 subagent must not be suppressed when truncated worker only exposes priced Turn 2',
  )
  assert.equal(main.estimatedUsd, 3.0)
})
