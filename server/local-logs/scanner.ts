// Child-only offline local-log scanner writing usage buckets, native conversation metadata, and proven links to SQLite.
import fs from 'node:fs'
import path from 'node:path'
import type { Agent, PriceTier, Usage, UsageSlice, WslTarget } from '../../shared/contract.ts'
import {
  type AgentCoverage,
  type ListedNativeSession,
  LOCAL_LOGS_PROTOCOL_VERSION,
  type LocalLogsSnapshot,
  type LocalLogsStreamFrame,
  type UsageBucket,
} from '../../shared/local-logs.ts'
import { sweepSqliteTempCopies } from './cache.ts'
import {
  CATALOG_PARSER_VERSION,
  type CatalogDb,
  type FileRow,
  openCatalogDb,
  type StoredClaudeRecord,
  type StoredCodexEvent,
  type StoredMetaTitle,
  type StoredShellLink,
} from './catalog-db.ts'
import {
  addUsage,
  codexStateFileKey,
  type FileFingerprint,
  FUTURE_SLACK_MS,
  hash24,
  LIVE_WINDOW_MS,
  matchesNativeShellSpawn,
  mergeBucket,
  statFile,
  statSqliteDb,
  stripWinPrefix,
} from './decode.ts'
import {
  type AgentRoots,
  type DiscoveredRoot,
  discoverHostRoots,
  discoverWslRoots,
  isValidWslDistroName,
  realDir,
  resolveCatalogPath,
  type UnreachableWslRoot,
} from './paths.ts'
import {
  listAgyTranscriptEntries,
  parseAgyAnnotationsFiles,
  parseAgyChildrenFiles,
  parseAgyMetaDb,
  parseAgyTranscriptFile,
  scanAgyAnnotationsMeta,
  scanAgyChildrenMeta,
} from './vendors/agy.ts'
import { listClaudeFiles, parseClaudeFile, pickBetterClaudeRecord } from './vendors/claude.ts'
import {
  buildCodexLineageFinder,
  findNewestCodexStateDb,
  listCodexFiles,
  parseCodexFile,
  parseCodexIndexMeta,
  parseCodexStateDb,
  pickBetterCodexEvent,
} from './vendors/codex.ts'

export { ownerKey } from './decode.ts'

const CHECKPOINT_EVERY = 40
const PROGRESS_INTERVAL_MS = 500
const INITIAL_SNAPSHOT_INTERVAL_MS = 1_000
const MAX_TOP_SESSIONS_PER_AGENT = 300

export interface ScanOptions {
  wslTargets?: WslTarget[]
  budgetMs?: number
  /** Explicit roots for isolated testing; omits real host discovery when provided. */
  roots?: Partial<AgentRoots>
  /** Optional catalog DB path override for unit tests; pass null for in-memory SQLite. */
  catalogPath?: string | null
  /** Optional streaming callback invoked synchronously with warm, progress, and interim snapshot frames. */
  onFrame?: (frame: LocalLogsStreamFrame) => void
}

interface WorkItem {
  agent: Agent
  filePath: string
  fileKey: string
  env: string
  fp: FileFingerprint
}

interface MetaImportDescriptor {
  fileKey: string
  agent: Agent
  env: string
  filePath: string
  fp: FileFingerprint
  parse: () => StoredMetaTitle[] | null
}

function sameFile(cached: FileRow | undefined, fp: FileFingerprint): boolean {
  return Boolean(
    cached && cached.parserVer === CATALOG_PARSER_VERSION && cached.mtimeMs === fp.mtimeMs && cached.size === fp.size,
  )
}

function makeLogFileRow(
  item: WorkItem,
  extra: {
    earliestMs: number | null
    rowsWithoutTokens?: number
    sessionHash?: string | null
    forkedFromHash?: string | null
  },
): FileRow {
  return {
    fileKey: item.fileKey,
    agent: item.agent,
    env: item.env,
    filePath: item.filePath,
    mtimeMs: item.fp.mtimeMs,
    size: item.fp.size,
    parserVer: CATALOG_PARSER_VERSION,
    rowsWithoutTokens: extra.rowsWithoutTokens ?? 0,
    earliestMs: extra.earliestMs,
    sessionHash: extra.sessionHash ?? null,
    forkedFromHash: extra.forkedFromHash ?? null,
  }
}

function makeMetaFileRow(desc: MetaImportDescriptor): FileRow {
  return {
    fileKey: desc.fileKey,
    agent: desc.agent,
    env: desc.env,
    filePath: desc.filePath,
    mtimeMs: desc.fp.mtimeMs,
    size: desc.fp.size,
    parserVer: CATALOG_PARSER_VERSION,
    rowsWithoutTokens: 0,
    earliestMs: null,
    sessionHash: null,
    forkedFromHash: null,
  }
}

interface RootMatcher {
  env: string
  dir: string
  prefix: string
}

function normalizePath(target: string): string {
  return process.platform === 'win32' ? target.toLowerCase() : target
}

function isDirReadable(dir: string): boolean {
  try {
    fs.readdirSync(dir)
    return true
  } catch {
    return false
  }
}

function buildRootMatchers(roots: DiscoveredRoot[], requireAccessible: boolean): RootMatcher[] {
  const matchers: RootMatcher[] = []
  const seen = new Set<string>()
  const add = (env: string, dirPath: string): void => {
    const normEnv = env.toLowerCase()
    const normDir = normalizePath(dirPath)
    const normPrefix = normDir.endsWith(path.sep) ? normDir : `${normDir}${path.sep}`
    const key = `${normEnv}\0${normDir}`
    if (seen.has(key)) return
    seen.add(key)
    matchers.push({ env: normEnv, dir: normDir, prefix: normPrefix })
  }

  for (const root of roots) {
    const env = root.env ?? ''
    const resolved = path.resolve(root.dir)
    if (requireAccessible) {
      const real = realDir(root.dir)
      if (!real) continue
      add(env, real)
      add(env, resolved)
    } else {
      add(env, resolved)
    }
  }
  return matchers
}

function matchesRootPrefix(filePath: string, env: string, matchers: RootMatcher[]): boolean {
  if (matchers.length === 0) return false
  const normEnv = env.toLowerCase()
  const norm = normalizePath(path.resolve(filePath))
  return matchers.some((m) => m.env === normEnv && (norm.startsWith(m.prefix) || norm === m.dir))
}

function buildConsentedWslMap(wslTargets?: WslTarget[]): Map<string, Set<Agent>> {
  const map = new Map<string, Set<Agent>>()
  for (const target of wslTargets ?? []) {
    const distro = target.distro.trim()
    if (!isValidWslDistroName(distro) || target.agents.length === 0) continue
    const envKey = `wsl:${distro.toLowerCase()}`
    let agents = map.get(envKey)
    if (!agents) {
      agents = new Set()
      map.set(envKey, agents)
    }
    for (const agent of target.agents) agents.add(agent)
  }
  return map
}

function cloneCoverage(coverage: Partial<Record<Agent, AgentCoverage>>): Partial<Record<Agent, AgentCoverage>> {
  const out: Partial<Record<Agent, AgentCoverage>> = {}
  for (const agent of ['claude', 'codex', 'agy'] as const) {
    const cov = coverage[agent]
    if (cov) out[agent] = { ...cov }
  }
  return out
}

function splitExplicitRoots(roots: Partial<AgentRoots>): { host: AgentRoots; wsl: AgentRoots } {
  const split = (list: DiscoveredRoot[] = []) => ({
    host: list.filter((r) => !r.env),
    wsl: list.filter((r) => Boolean(r.env)),
  })
  const claude = split(roots.claude)
  const codex = split(roots.codex)
  const agy = split(roots.agy)
  return {
    host: { claude: claude.host, codex: codex.host, agy: agy.host },
    wsl: { claude: claude.wsl, codex: codex.wsl, agy: agy.wsl },
  }
}

function resolveEffectiveCatalogPath(options: ScanOptions): string | null {
  if (options.catalogPath === null) return null
  if (typeof options.catalogPath === 'string') return options.catalogPath
  if (options.roots) return process.env.SIDELIT_WEB_LOCAL_LOGS_CACHE?.trim() || null
  return resolveCatalogPath()
}

function ensureCoverage(map: Partial<Record<Agent, AgentCoverage>>, agent: Agent): AgentCoverage {
  let cov = map[agent]
  if (!cov) {
    cov = { filesSeen: 0, filesRead: 0, filesSkipped: 0 }
    map[agent] = cov
  }
  return cov
}

function sortBuckets(buckets: UsageBucket[]): UsageBucket[] {
  return buckets.sort(
    (a, b) =>
      a.slot - b.slot ||
      a.agent.localeCompare(b.agent) ||
      a.model.localeCompare(b.model) ||
      (a.tier ?? '').localeCompare(b.tier ?? '') ||
      (a.env ?? '').localeCompare(b.env ?? ''),
  )
}

function collectMetaImports(roots: AgentRoots, warnings: string[]): MetaImportDescriptor[] {
  const descriptors: MetaImportDescriptor[] = []

  for (const root of roots.codex) {
    const env = root.env ?? ''
    const label = env ? `${env}/${path.basename(root.dir)}` : path.basename(root.dir)
    const stateDbPath = findNewestCodexStateDb(root.dir)
    const stateFp = stateDbPath ? statSqliteDb(stateDbPath) : null
    if (stateDbPath && stateFp) {
      descriptors.push({
        fileKey: codexStateFileKey(env, stateDbPath),
        agent: 'codex',
        env,
        filePath: stateDbPath,
        fp: stateFp,
        parse: () => parseCodexStateDb(stateDbPath, env, label, warnings),
      })
    }

    const indexFile = path.join(root.dir, 'session_index.jsonl')
    const indexFp = statFile(indexFile)
    if (indexFp) {
      descriptors.push({
        fileKey: hash24(`codex-meta\0${env}\0${indexFile}`),
        agent: 'codex',
        env,
        filePath: indexFile,
        fp: indexFp,
        parse: () => {
          const items = parseCodexIndexMeta(indexFile, env)
          if (!items) warnings.push(`Skipped unreadable Codex session index (${path.basename(root.dir)}).`)
          return items
        },
      })
    }
  }

  for (const root of roots.agy) {
    const env = root.env ?? ''
    const label = env ? `${env}/${path.basename(root.dir)}` : path.basename(root.dir)
    const dbPath = path.join(root.dir, 'conversation_summaries.db')
    const dbFp = statSqliteDb(dbPath)
    if (dbFp) {
      descriptors.push({
        fileKey: hash24(`agy-meta\0${env}\0${dbPath}`),
        agent: 'agy',
        env,
        filePath: dbPath,
        fp: dbFp,
        parse: () => parseAgyMetaDb(dbPath, env, label, warnings),
      })
    }

    const annDir = path.join(root.dir, 'annotations')
    const annScan = scanAgyAnnotationsMeta(annDir, root.dir)
    if (annScan) {
      descriptors.push({
        fileKey: hash24(`agy-annotations\0${env}\0${annDir}`),
        agent: 'agy',
        env,
        filePath: annDir,
        fp: annScan.fp,
        parse: () => parseAgyAnnotationsFiles(annScan.files, env, root.dir),
      })
    }

    const brainDir = path.join(root.dir, 'brain')
    const childScan = scanAgyChildrenMeta(brainDir, root.dir)
    if (childScan) {
      descriptors.push({
        fileKey: hash24(`agy-children\0${env}\0${brainDir}`),
        agent: 'agy',
        env,
        filePath: brainDir,
        fp: childScan.fp,
        parse: () => parseAgyChildrenFiles(childScan.files, env, root.dir),
      })
    }
  }

  return descriptors
}

function buildSessionsView(
  db: CatalogDb,
  allowedKeys: Set<string>,
  nowMs: number,
  usageData?: {
    fileUsage: Map<string, Usage>
    fileSlices: Map<string, Map<string, UsageSlice>>
  },
): {
  sessions: ListedNativeSession[]
  archivedSelfKeys: string[]
  shellLinks: StoredShellLink[]
} {
  const metaOverlay = new Map<string, StoredMetaTitle>()
  for (const m of db.readMetaTitles(allowedKeys)) {
    const key = `${m.agent}\0${m.env}\0${m.selfKey}`
    const prev = metaOverlay.get(key)
    metaOverlay.set(key, {
      selfKey: m.selfKey,
      agent: m.agent,
      env: m.env,
      title: m.title ?? prev?.title ?? null,
      cwd: m.cwd ?? prev?.cwd ?? null,
      parentSelfKey: m.parentSelfKey ?? prev?.parentSelfKey ?? null,
      archived: Boolean(m.archived || prev?.archived),
      isInternal: Boolean(m.isInternal || prev?.isInternal),
    })
  }

  const allShellLinks = db.readShellLinks(allowedKeys)
  const shellLinksByTarget = new Map<string, StoredShellLink[]>()
  for (const link of allShellLinks) {
    const key = `${link.targetAgent}\0${link.targetSelfKey}`
    const list = shellLinksByTarget.get(key)
    if (list) list.push(link)
    else shellLinksByTarget.set(key, [link])
  }

  const scopeKey = (env: string, selfKey: string): string => (env ? `${env}\0${selfKey}` : selfKey)
  const archivedSelfKeys = new Set<string>()
  const parentBySelfKey = new Map<string, string>()
  for (const meta of metaOverlay.values()) {
    const scoped = scopeKey(meta.env, meta.selfKey)
    if (meta.archived || meta.isInternal) archivedSelfKeys.add(scoped)
    if (meta.parentSelfKey && !parentBySelfKey.has(scoped)) {
      parentBySelfKey.set(scoped, scopeKey(meta.env, meta.parentSelfKey))
    }
  }

  const allConvs = db.readConversations(allowedKeys)
  for (const conv of allConvs) {
    const meta = metaOverlay.get(`${conv.agent}\0${conv.env}\0${conv.selfKey}`)
    const scoped = scopeKey(conv.env, conv.selfKey)
    if (conv.archived || meta?.archived || meta?.isInternal) archivedSelfKeys.add(scoped)
    const explicitParent = conv.parentSelfKey ?? meta?.parentSelfKey ?? null
    if (explicitParent) parentBySelfKey.set(scoped, scopeKey(conv.env, explicitParent))
  }

  const createsParentCycle = (childKey: string, candidateParent: string): boolean => {
    const visited = new Set<string>([childKey])
    let cur: string | undefined = candidateParent
    while (cur) {
      if (visited.has(cur)) return true
      visited.add(cur)
      cur = parentBySelfKey.get(cur)
    }
    return false
  }

  const resolved = allConvs.map((conv) => {
    const scoped = scopeKey(conv.env, conv.selfKey)
    const meta = metaOverlay.get(`${conv.agent}\0${conv.env}\0${conv.selfKey}`)
    let parentSelfKey = conv.parentSelfKey ?? meta?.parentSelfKey ?? null
    let parentVia: 'subagent' | 'shell' | null = parentSelfKey ? (conv.parentVia ?? 'subagent') : null
    if (!parentSelfKey) {
      const candidates = shellLinksByTarget.get(`${conv.agent}\0${conv.selfKey}`)
      const match = candidates?.find(
        (link) =>
          matchesNativeShellSpawn(link, conv.createdAtMs) &&
          !createsParentCycle(scoped, scopeKey(conv.env, link.parentSelfKey)),
      )
      if (match) {
        parentSelfKey = match.parentSelfKey
        parentVia = 'shell'
        parentBySelfKey.set(scoped, scopeKey(conv.env, parentSelfKey))
      }
    }
    return { conv, meta, parentSelfKey, parentVia }
  })

  let changed = true
  while (changed) {
    changed = false
    for (const [childKey, parentKey] of parentBySelfKey) {
      if (archivedSelfKeys.has(parentKey) && !archivedSelfKeys.has(childKey)) {
        archivedSelfKeys.add(childKey)
        changed = true
      }
    }
  }

  const enriched: ListedNativeSession[] = []
  for (const { conv, meta, parentSelfKey, parentVia } of resolved) {
    const scoped = scopeKey(conv.env, conv.selfKey)
    const parentScoped = parentSelfKey !== null ? scopeKey(conv.env, parentSelfKey) : null
    // Exclude archived/internal sessions and their descendants from ListedNativeSession (usage buckets stay untouched).
    if (archivedSelfKeys.has(scoped) || (parentScoped !== null && archivedSelfKeys.has(parentScoped))) {
      archivedSelfKeys.add(scoped)
      continue
    }

    const title = conv.vendorTitle || meta?.title || undefined
    const cwd = stripWinPrefix(conv.cwd || meta?.cwd || '')
    const headlessRoot =
      !parentSelfKey &&
      conv.agent === 'agy' &&
      conv.filePath.split(/[\\/]/).some((seg) => seg === 'antigravity-cli' || seg === 'antigravity-acp')
    const isLive = conv.lastTurnOpen && nowMs - conv.updatedAtMs < LIVE_WINDOW_MS
    const ZERO_USAGE: Usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 }
    const baseUsage = usageData ? (usageData.fileUsage.get(conv.fileKey) ?? ZERO_USAGE) : conv.usage
    const slices = usageData ? [...(usageData.fileSlices.get(conv.fileKey)?.values() ?? [])] : []
    const needsBreakdown =
      slices.length > 1 ||
      slices.some((s) => s.tier !== undefined) ||
      (slices.length === 1 && slices[0].model !== (conv.model ?? ''))
    const sessionUsage: Usage = needsBreakdown ? { ...baseUsage, breakdown: slices } : baseUsage
    const hasUsage = sessionUsage.inputTokens > 0 || sessionUsage.outputTokens > 0
    enriched.push({
      id: conv.publicId,
      selfKey: conv.selfKey,
      agent: conv.agent,
      ...(conv.env ? { env: conv.env } : {}),
      cwd,
      ...(conv.branch ? { branch: conv.branch } : {}),
      ...(title ? { title } : {}),
      ...(conv.model ? { model: conv.model } : {}),
      ...(conv.effort ? { effort: conv.effort } : {}),
      status: isLive ? 'running' : 'idle',
      createdAt: new Date(conv.createdAtMs).toISOString(),
      updatedAt: new Date(conv.updatedAtMs).toISOString(),
      ...(hasUsage ? { usage: sessionUsage } : {}),
      ...(parentSelfKey && parentVia ? { parent: { selfKey: parentSelfKey, via: parentVia } } : {}),
      ...(conv.forkedFromSelfKey ? { forkedFrom: conv.forkedFromSelfKey } : {}),
      ...(conv.hasSwarm ? { hasSwarm: true } : {}),
      ...(conv.lastTurnOpen ? { openTurn: true } : {}),
      ...(headlessRoot ? { headlessRoot: true } : {}),
    })
  }

  return {
    sessions: selectCappedWithClosure(enriched, MAX_TOP_SESSIONS_PER_AGENT),
    archivedSelfKeys: [...archivedSelfKeys].sort(),
    shellLinks: allShellLinks,
  }
}

/** Runs one single-pass streaming scan into SQLite catalog-v1.sqlite, returning usage buckets and capped native sessions. */
export function scanLocalLogs(options: ScanOptions = {}): LocalLogsSnapshot {
  sweepSqliteTempCopies(10 * 60_000)

  const budgetMs = options.budgetMs
  const onFrame = options.onFrame
  const nowMs = Date.now()
  const maxValidMs = nowMs + FUTURE_SLACK_MS
  const warnings: string[] = []
  const coverage: Partial<Record<Agent, AgentCoverage>> = {}
  const explicitSplit = options.roots ? splitExplicitRoots(options.roots) : null
  // Discover host roots only before Phase 0 so warm hydration never blocks on WSL UNC paths.
  const hostRoots: AgentRoots = explicitSplit ? explicitSplit.host : discoverHostRoots()
  const catalogPath = resolveEffectiveCatalogPath(options)

  const db = openCatalogDb(catalogPath)
  try {
    const existingFiles = db.loadFiles()

    // Phase 0: Warm catalog hydration (host rows against accessible host roots, WSL rows in-memory by consent).
    if (onFrame && existingFiles.size > 0) {
      const hostWarmMatchers: Record<Agent, RootMatcher[]> = {
        claude: buildRootMatchers(hostRoots.claude, true),
        codex: buildRootMatchers(hostRoots.codex, true),
        agy: buildRootMatchers(hostRoots.agy, true),
      }
      const explicitWslMatchers: Record<Agent, RootMatcher[]> | null = explicitSplit
        ? {
            claude: buildRootMatchers(explicitSplit.wsl.claude, false),
            codex: buildRootMatchers(explicitSplit.wsl.codex, false),
            agy: buildRootMatchers(explicitSplit.wsl.agy, false),
          }
        : null
      const consentedWsl = explicitSplit ? null : buildConsentedWslMap(options.wslTargets)
      const warmAllowedKeys = new Set<string>()
      for (const [fileKey, row] of existingFiles) {
        if (row.parserVer !== CATALOG_PARSER_VERSION) continue
        if (
          row.agent === 'codex' &&
          row.filePath.toLowerCase().endsWith('.sqlite') &&
          fileKey !== codexStateFileKey(row.env, row.filePath)
        ) {
          continue
        }
        if (!row.env) {
          if (matchesRootPrefix(row.filePath, '', hostWarmMatchers[row.agent])) warmAllowedKeys.add(fileKey)
        } else if (explicitWslMatchers) {
          if (matchesRootPrefix(row.filePath, row.env, explicitWslMatchers[row.agent])) warmAllowedKeys.add(fileKey)
        } else if (row.env.startsWith('wsl:') && consentedWsl?.get(row.env.toLowerCase())?.has(row.agent)) {
          warmAllowedKeys.add(fileKey)
        }
      }
      if (warmAllowedKeys.size > 0) {
        const warmView = buildSessionsView(db, warmAllowedKeys, nowMs)
        onFrame({
          version: LOCAL_LOGS_PROTOCOL_VERSION,
          kind: 'snapshot',
          includesBuckets: false,
          done: 0,
          total: 0,
          data: {
            version: LOCAL_LOGS_PROTOCOL_VERSION,
            scannedAt: new Date(nowMs).toISOString(),
            partial: true,
            buckets: [],
            sessions: warmView.sessions,
            coverage: {},
            archivedSelfKeys: warmView.archivedSelfKeys,
            shellLinks: warmView.shellLinks,
          },
        })
      }
    }

    if (onFrame) {
      onFrame({ version: LOCAL_LOGS_PROTOCOL_VERSION, kind: 'progress', done: 0, total: 0 })
    }

    // Phase 1: Walk host roots first, then discover & walk WSL roots, import metadata before sessions, and stream newest-first.
    const seenKeys = new Set<string>()
    const workItems: WorkItem[] = []
    const walkableRoots: AgentRoots = { claude: [], codex: [], agy: [] }
    const unwalkableRoots: Array<{ agent: Agent; env: string; dir: string }> = []

    const addWork = (agent: Agent, filePath: string, env = '', existingFp?: FileFingerprint): void => {
      const fp = existingFp ?? statFile(filePath)
      if (!fp) return
      const fileKey = hash24(`${agent}\0${env}\0${filePath}`)
      seenKeys.add(fileKey)
      ensureCoverage(coverage, agent).filesSeen += 1
      workItems.push({ agent, filePath, fileKey, env, fp })
    }

    const walkRootsSet = (rootSet: AgentRoots): void => {
      for (const agent of ['claude', 'codex', 'agy'] as const) {
        for (const root of rootSet[agent]) {
          const env = root.env ?? ''
          if (!isDirReadable(root.dir)) {
            unwalkableRoots.push({ agent, env, dir: root.dir })
            continue
          }
          walkableRoots[agent].push(root)
          const onDirError = (failedDir: string): void => {
            unwalkableRoots.push({ agent, env, dir: failedDir })
          }
          if (agent === 'claude') {
            for (const file of listClaudeFiles(root.dir, onDirError)) addWork('claude', file, env)
          } else if (agent === 'codex') {
            for (const file of listCodexFiles(root.dir, onDirError)) addWork('codex', file, env)
          } else {
            for (const entry of listAgyTranscriptEntries(root.dir, onDirError)) {
              addWork('agy', entry.filePath, env, entry.fp)
            }
          }
        }
      }
    }

    walkRootsSet(hostRoots)

    let wslRoots: AgentRoots
    let unreachableWsl: UnreachableWslRoot[]
    if (explicitSplit) {
      wslRoots = explicitSplit.wsl
      unreachableWsl = []
    } else {
      const discoveredWsl = discoverWslRoots({ wslTargets: options.wslTargets })
      wslRoots = discoveredWsl.roots
      unreachableWsl = discoveredWsl.unreachableWsl
    }
    walkRootsSet(wslRoots)

    // Preserve cached keys of temporarily unreachable/unwalkable folders (local or WSL) without blocking pruning of healthy folders.
    if (unreachableWsl.length > 0 || unwalkableRoots.length > 0) {
      const unreachableAgentEnvs = new Set(unreachableWsl.map((item) => `${item.agent}\0${item.env.toLowerCase()}`))
      const unwalkableByAgent: AgentRoots = { claude: [], codex: [], agy: [] }
      for (const u of unwalkableRoots) {
        unwalkableByAgent[u.agent].push(u.env ? { dir: u.dir, env: u.env } : { dir: u.dir })
      }
      const unwalkableMatchers: Record<Agent, RootMatcher[]> = {
        claude: buildRootMatchers(unwalkableByAgent.claude, false),
        codex: buildRootMatchers(unwalkableByAgent.codex, false),
        agy: buildRootMatchers(unwalkableByAgent.agy, false),
      }
      for (const [fk, row] of existingFiles) {
        if (row.parserVer !== CATALOG_PARSER_VERSION) continue
        if (
          (row.env && unreachableAgentEnvs.has(`${row.agent}\0${row.env.toLowerCase()}`)) ||
          matchesRootPrefix(row.filePath, row.env, unwalkableMatchers[row.agent])
        ) {
          seenKeys.add(fk)
        }
      }
    }

    let inTx = false
    const ensureTx = (): void => {
      if (!inTx) {
        db.begin()
        inTx = true
      }
    }
    const flushTx = (): void => {
      if (inTx) {
        db.commit()
        inTx = false
      }
    }

    // Commit vendor metadata (titles, archive flags, parent links) BEFORE publishing any newly parsed sessions.
    for (const desc of collectMetaImports(walkableRoots, warnings)) {
      seenKeys.add(desc.fileKey)
      if (sameFile(existingFiles.get(desc.fileKey), desc.fp)) continue
      const items = desc.parse()
      if (!items) continue
      ensureTx()
      const fileRow = makeMetaFileRow(desc)
      db.saveMetaTitlesFile(fileRow, items)
      existingFiles.set(desc.fileKey, fileRow)
    }
    flushTx()

    const total = workItems.length
    const uncachedItems: WorkItem[] = []
    let alreadyCached = 0
    for (const item of workItems) {
      if (sameFile(existingFiles.get(item.fileKey), item.fp)) {
        ensureCoverage(coverage, item.agent).filesRead += 1
        alreadyCached += 1
      } else {
        uncachedItems.push(item)
      }
    }
    uncachedItems.sort((a, b) => b.fp.mtimeMs - a.fp.mtimeMs)

    const parseAndSave = (item: WorkItem): boolean => {
      if (item.agent === 'claude') {
        const parsed = parseClaudeFile(item.filePath, item.fileKey, item.env, maxValidMs)
        if (!parsed) return false
        ensureTx()
        const fileRow = makeLogFileRow(item, { earliestMs: parsed.earliestMs })
        db.saveClaudeFile(fileRow, parsed.records, parsed.conversation, parsed.shellLinks)
        existingFiles.set(item.fileKey, fileRow)
        return true
      }
      if (item.agent === 'codex') {
        const parsed = parseCodexFile(item.filePath, item.fileKey, item.env, maxValidMs)
        if (!parsed) return false
        ensureTx()
        const fileRow = makeLogFileRow(item, {
          earliestMs: parsed.earliestMs,
          sessionHash: parsed.sessionHash,
          forkedFromHash: parsed.forkedFromHash,
        })
        db.saveCodexFile(fileRow, parsed.events, parsed.conversation, parsed.shellLinks)
        existingFiles.set(item.fileKey, fileRow)
        return true
      }
      const parsed = parseAgyTranscriptFile(item.filePath, item.fileKey, item.env, maxValidMs)
      if (!parsed) return false
      ensureTx()
      const fileRow = makeLogFileRow(item, {
        earliestMs: parsed.earliestMs,
        rowsWithoutTokens: parsed.rowsWithoutTokens,
      })
      db.saveAgyFile(fileRow, parsed.buckets, parsed.conversation, parsed.shellLinks)
      existingFiles.set(item.fileKey, fileRow)
      return true
    }

    let done = alreadyCached
    let lastReportedDone = done
    if (onFrame) {
      onFrame({ version: LOCAL_LOGS_PROTOCOL_VERSION, kind: 'progress', done, total })
    }

    const parseStartMs = Date.now()
    let lastProgressMs = parseStartMs
    let nextSnapshotIntervalMs = INITIAL_SNAPSHOT_INTERVAL_MS
    let nextSnapshotAtMs = parseStartMs + nextSnapshotIntervalMs
    let parsedSinceLastSnapshot = 0
    let partial = false
    let newlyParsed = 0

    for (const item of uncachedItems) {
      const cov = ensureCoverage(coverage, item.agent)
      if (budgetMs !== undefined && Date.now() - parseStartMs >= budgetMs) {
        partial = true
        cov.filesRemaining = (cov.filesRemaining ?? 0) + 1
        continue
      }

      if (!parseAndSave(item)) {
        cov.filesSkipped += 1
      } else {
        cov.filesRead += 1
        newlyParsed += 1
        parsedSinceLastSnapshot += 1
      }
      done += 1

      if (newlyParsed > 0 && newlyParsed % CHECKPOINT_EVERY === 0) flushTx()

      if (onFrame) {
        const now = Date.now()
        if (parsedSinceLastSnapshot > 0 && now >= nextSnapshotAtMs) {
          // Commit before publishing so concurrent readTranscript calls never 404 on streamed IDs.
          flushTx()
          const interim = buildSessionsView(db, seenKeys, now)
          onFrame({
            version: LOCAL_LOGS_PROTOCOL_VERSION,
            kind: 'snapshot',
            includesBuckets: false,
            done,
            total,
            data: {
              version: LOCAL_LOGS_PROTOCOL_VERSION,
              scannedAt: new Date(now).toISOString(),
              partial: true,
              buckets: [],
              sessions: interim.sessions,
              coverage: cloneCoverage(coverage),
              archivedSelfKeys: interim.archivedSelfKeys,
              shellLinks: interim.shellLinks,
            },
          })
          parsedSinceLastSnapshot = 0
          lastProgressMs = now
          lastReportedDone = done
          while (parseStartMs + nextSnapshotIntervalMs <= now) {
            nextSnapshotIntervalMs *= 2
          }
          nextSnapshotAtMs = parseStartMs + nextSnapshotIntervalMs
        } else if (now - lastProgressMs >= PROGRESS_INTERVAL_MS) {
          onFrame({ version: LOCAL_LOGS_PROTOCOL_VERSION, kind: 'progress', done, total })
          lastProgressMs = now
          lastReportedDone = done
        }
      }
    }

    flushTx()
    if (onFrame && done !== lastReportedDone) {
      onFrame({ version: LOCAL_LOGS_PROTOCOL_VERSION, kind: 'progress', done, total })
    }

    // Phase 2: Prune deleted files (preserving unwalkable folders already in seenKeys) and deduplicate usage buckets ONCE.
    if (!partial) {
      ensureTx()
      db.pruneMissingFiles(seenKeys)
      flushTx()
    }

    // Aggregate deduplicated usage buckets, per-file usage slices, and coverage from SQLite for active seen files.
    const mergedBuckets = new Map<string, UsageBucket>()
    const fileUsage = new Map<string, Usage>()
    const fileSlices = new Map<string, Map<string, UsageSlice>>()
    const cloneBaseUsage = (usage: Usage): Omit<Usage, 'costUsd' | 'breakdown'> => ({
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cachedInputTokens: usage.cachedInputTokens ?? 0,
      ...(usage.cacheWriteInputTokens !== undefined ? { cacheWriteInputTokens: usage.cacheWriteInputTokens } : {}),
      ...(usage.cacheWrite1hInputTokens !== undefined
        ? { cacheWrite1hInputTokens: usage.cacheWrite1hInputTokens }
        : {}),
    })
    const recordFileUsage = (fileKey: string, model: string, tier: PriceTier | undefined, usage: Usage): void => {
      const existingTotal = fileUsage.get(fileKey)
      if (existingTotal) addUsage(existingTotal, usage)
      else fileUsage.set(fileKey, cloneBaseUsage(usage))

      let slices = fileSlices.get(fileKey)
      if (!slices) {
        slices = new Map()
        fileSlices.set(fileKey, slices)
      }
      const sliceKey = `${model}\0${tier ?? ''}`
      const existingSlice = slices.get(sliceKey)
      if (existingSlice) {
        addUsage(existingSlice.usage, usage)
      } else {
        slices.set(sliceKey, {
          model,
          ...(tier ? { tier } : {}),
          usage: cloneBaseUsage(usage),
        })
      }
    }

    const earliestByAgent: Partial<Record<Agent, number>> = {}
    const recordEarliest = (agent: Agent, tsMs: number): void => {
      const prev = earliestByAgent[agent]
      if (prev === undefined || tsMs < prev) earliestByAgent[agent] = tsMs
    }

    for (const fk of seenKeys) {
      const row = existingFiles.get(fk)
      if (!row) continue
      if (row.agent === 'agy' && row.rowsWithoutTokens > 0) {
        const cov = ensureCoverage(coverage, 'agy')
        cov.rowsWithoutTokens = (cov.rowsWithoutTokens ?? 0) + row.rowsWithoutTokens
      }
      if (row.earliestMs !== null) recordEarliest(row.agent, row.earliestMs)
    }

    // Claude global dedup across all active Claude files.
    const claudeDedup = new Map<string, { fileKey: string; record: StoredClaudeRecord; env: string }>()
    const claudeUnkeyed: Array<{ fileKey: string; record: StoredClaudeRecord; env: string }> = []
    for (const { fileKey, record, env } of db.readClaudeRecords(seenKeys)) {
      recordEarliest('claude', record.tsMs)
      if (record.dedupHash) {
        const existing = claudeDedup.get(record.dedupHash)
        if (!existing) claudeDedup.set(record.dedupHash, { fileKey, record, env })
        else {
          const better = pickBetterClaudeRecord(existing.record, record)
          claudeDedup.set(record.dedupHash, better === existing.record ? existing : { fileKey, record, env })
        }
      } else {
        claudeUnkeyed.push({ fileKey, record, env })
      }
    }
    for (const { fileKey, record, env } of [...claudeDedup.values(), ...claudeUnkeyed]) {
      const tier = record.tier ?? undefined
      mergeBucket(mergedBuckets, record.slot, 'claude', record.model, tier, env || undefined, record.usage)
      recordFileUsage(fileKey, record.model, tier, record.usage)
    }

    // Codex lineage-dedup across all active Codex files.
    const codexEventsByFile = db.readCodexEvents(seenKeys)
    const codexFileMeta = [...codexEventsByFile.keys()].map((fk) => {
      const row = existingFiles.get(fk)
      return {
        fileKey: fk,
        env: row?.env ?? '',
        sessionHash: row?.sessionHash ?? null,
        forkedFromHash: row?.forkedFromHash ?? null,
      }
    })
    const lineageOf = buildCodexLineageFinder(codexFileMeta)
    const codexDedup = new Map<string, { fileKey: string; event: StoredCodexEvent; env: string }>()
    for (const meta of codexFileMeta) {
      const lineage = lineageOf(meta)
      for (const ev of codexEventsByFile.get(meta.fileKey) ?? []) {
        const key = `${lineage}\0${meta.env}\0${ev.eventSig}`
        const existing = codexDedup.get(key)
        if (!existing) {
          codexDedup.set(key, { fileKey: meta.fileKey, event: ev, env: meta.env })
        } else {
          const better = pickBetterCodexEvent(existing.event, ev)
          codexDedup.set(key, {
            fileKey: better === existing.event ? existing.fileKey : meta.fileKey,
            event: better,
            env: existing.env || meta.env,
          })
        }
      }
    }
    for (const { fileKey, event, env } of codexDedup.values()) {
      recordEarliest('codex', event.tsMs)
      mergeBucket(mergedBuckets, event.slot, 'codex', event.model, undefined, env || undefined, event.usage)
      recordFileUsage(fileKey, event.model, undefined, event.usage)
    }

    // Antigravity buckets.
    for (const b of db.readAgyBuckets(seenKeys)) {
      mergeBucket(mergedBuckets, b.slot, 'agy', b.model, undefined, b.env, b.usage, b.requests)
      recordFileUsage(b.fileKey, b.model, undefined, b.usage)
    }

    for (const agent of ['claude', 'codex', 'agy'] as const) {
      const cov = coverage[agent]
      const earliest = earliestByAgent[agent]
      if (cov && earliest !== undefined) cov.earliestTs = new Date(earliest).toISOString()
    }

    const finalNowMs = Date.now()
    const finalView = buildSessionsView(db, seenKeys, finalNowMs, { fileUsage, fileSlices })
    const uniqueWarnings = [...new Set(warnings)]

    return {
      version: LOCAL_LOGS_PROTOCOL_VERSION,
      scannedAt: new Date(finalNowMs).toISOString(),
      partial,
      buckets: sortBuckets([...mergedBuckets.values()]),
      sessions: finalView.sessions,
      coverage,
      archivedSelfKeys: finalView.archivedSelfKeys,
      shellLinks: finalView.shellLinks,
      ...(uniqueWarnings.length > 0 ? { warnings: uniqueWarnings } : {}),
    }
  } finally {
    db.close()
  }
}

export function selectCappedWithClosure(sessions: ListedNativeSession[], limitPerAgent: number): ListedNativeSession[] {
  const scopedKey = (env: string | undefined, selfKey: string): string => `${env ?? ''}\0${selfKey}`
  const childrenByParent = new Map<string, ListedNativeSession[]>()
  const topLevel: ListedNativeSession[] = []
  for (const s of sessions) {
    if (s.parent?.selfKey) {
      const parentKey = scopedKey(s.env, s.parent.selfKey)
      const ch = childrenByParent.get(parentKey)
      if (ch) ch.push(s)
      else childrenByParent.set(parentKey, [s])
    } else {
      topLevel.push(s)
    }
  }

  topLevel.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  const kept = new Map<string, ListedNativeSession>()
  const queue: ListedNativeSession[] = []
  const countByAgent: Record<Agent, number> = { claude: 0, codex: 0, agy: 0 }
  for (const s of topLevel) {
    if (countByAgent[s.agent] >= limitPerAgent) continue
    countByAgent[s.agent] += 1
    kept.set(s.id, s)
    queue.push(s)
  }

  while (queue.length > 0) {
    const cur = queue.pop()
    if (!cur) break
    for (const child of childrenByParent.get(scopedKey(cur.env, cur.selfKey)) ?? []) {
      if (!kept.has(child.id)) {
        kept.set(child.id, child)
        queue.push(child)
      }
    }
  }

  return [...kept.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
}
