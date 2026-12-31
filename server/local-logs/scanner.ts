// Child-only offline local-log scanner writing usage buckets, native conversation metadata, and proven links to SQLite.
import path from 'node:path'
import type { Agent, WslTarget } from '../../shared/contract.ts'
import {
  type AgentCoverage,
  type ListedNativeSession,
  LOCAL_LOGS_PROTOCOL_VERSION,
  type LocalLogsSnapshot,
  type UsageBucket,
} from '../../shared/local-logs.ts'
import {
  CATALOG_PARSER_VERSION,
  type FileRow,
  openCatalogDb,
  type StoredClaudeRecord,
  type StoredCodexEvent,
  type StoredMetaTitle,
  type StoredShellLink,
} from './catalog-db.ts'
import {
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
import { type AgentRoots, discoverRoots, resolveCatalogPath } from './paths.ts'
import {
  listAgyTranscripts,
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
export { decodeWorkspaceUri } from './vendors/agy.ts'

const DEFAULT_BUDGET_MS = 15_000
const CHECKPOINT_EVERY = 40
const MAX_TOP_SESSIONS_PER_AGENT = 300

export interface ScanOptions {
  wslTargets?: WslTarget[]
  budgetMs?: number
  /** Explicit roots for isolated testing; omits real host discovery when provided. */
  roots?: Partial<AgentRoots>
  /** Optional catalog DB path override for unit tests; pass null for in-memory SQLite. */
  catalogPath?: string | null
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

function resolveRoots(options: ScanOptions): AgentRoots {
  if (options.roots) {
    return {
      claude: options.roots.claude ?? [],
      codex: options.roots.codex ?? [],
      agy: options.roots.agy ?? [],
    }
  }
  return discoverRoots({ wslTargets: options.wslTargets })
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
        fileKey: hash24(`codex-state\0${env}\0${stateDbPath}`),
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
    const annScan = scanAgyAnnotationsMeta(annDir)
    if (annScan) {
      descriptors.push({
        fileKey: hash24(`agy-annotations\0${env}\0${annDir}`),
        agent: 'agy',
        env,
        filePath: annDir,
        fp: annScan.fp,
        parse: () => parseAgyAnnotationsFiles(annScan.files, env),
      })
    }

    const brainDir = path.join(root.dir, 'brain')
    const childScan = scanAgyChildrenMeta(brainDir)
    if (childScan) {
      descriptors.push({
        fileKey: hash24(`agy-children\0${env}\0${brainDir}`),
        agent: 'agy',
        env,
        filePath: brainDir,
        fp: childScan.fp,
        parse: () => parseAgyChildrenFiles(childScan.files, env),
      })
    }
  }

  return descriptors
}

/** Runs one unified time-budgeted scan into SQLite catalog-v1.sqlite, returning usage buckets and capped native sessions. */
export function scanLocalLogs(options: ScanOptions = {}): LocalLogsSnapshot {
  const budgetMs = options.budgetMs ?? DEFAULT_BUDGET_MS
  const nowMs = Date.now()
  const maxValidMs = nowMs + FUTURE_SLACK_MS
  const warnings: string[] = []
  const coverage: Partial<Record<Agent, AgentCoverage>> = {}
  const roots = resolveRoots(options)
  const catalogPath = resolveEffectiveCatalogPath(options)

  const db = openCatalogDb(catalogPath)
  try {
    const existingFiles = db.loadFiles()
    const seenKeys = new Set<string>()
    const workItems: WorkItem[] = []

    const addWork = (agent: Agent, filePath: string, env = ''): void => {
      const fp = statFile(filePath)
      if (!fp) return
      const fileKey = hash24(`${agent}\0${env}\0${filePath}`)
      seenKeys.add(fileKey)
      ensureCoverage(coverage, agent).filesSeen += 1
      workItems.push({ agent, filePath, fileKey, env, fp })
    }

    for (const root of roots.claude) {
      for (const file of listClaudeFiles(root.dir)) addWork('claude', file, root.env ?? '')
    }
    for (const root of roots.codex) {
      for (const file of listCodexFiles(root.dir)) addWork('codex', file, root.env ?? '')
    }
    for (const root of roots.agy) {
      for (const file of listAgyTranscripts(root.dir)) addWork('agy', file, root.env ?? '')
    }

    workItems.sort((a, b) => b.fp.mtimeMs - a.fp.mtimeMs)

    let partial = false
    let newlyParsed = 0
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

    // 1. Parse uncached/changed conversation log files newest-first under budgetMs.
    for (const item of workItems) {
      const cov = ensureCoverage(coverage, item.agent)
      if (sameFile(existingFiles.get(item.fileKey), item.fp)) {
        cov.filesRead += 1
        continue
      }
      if (Date.now() - nowMs >= budgetMs) {
        partial = true
        cov.filesRemaining = (cov.filesRemaining ?? 0) + 1
        continue
      }

      if (item.agent === 'claude') {
        const parsed = parseClaudeFile(item.filePath, item.fileKey, item.env, maxValidMs)
        if (!parsed) {
          cov.filesSkipped += 1
          continue
        }
        ensureTx()
        const fileRow: FileRow = {
          fileKey: item.fileKey,
          agent: 'claude',
          env: item.env,
          filePath: item.filePath,
          mtimeMs: item.fp.mtimeMs,
          size: item.fp.size,
          parserVer: CATALOG_PARSER_VERSION,
          rowsWithoutTokens: 0,
          earliestMs: parsed.earliestMs,
          sessionHash: null,
          forkedFromHash: null,
        }
        db.saveClaudeFile(fileRow, parsed.records, parsed.conversation, parsed.shellLinks)
        existingFiles.set(item.fileKey, fileRow)
      } else if (item.agent === 'codex') {
        const parsed = parseCodexFile(item.filePath, item.fileKey, item.env, maxValidMs)
        if (!parsed) {
          cov.filesSkipped += 1
          continue
        }
        ensureTx()
        const fileRow: FileRow = {
          fileKey: item.fileKey,
          agent: 'codex',
          env: item.env,
          filePath: item.filePath,
          mtimeMs: item.fp.mtimeMs,
          size: item.fp.size,
          parserVer: CATALOG_PARSER_VERSION,
          rowsWithoutTokens: 0,
          earliestMs: parsed.earliestMs,
          sessionHash: parsed.sessionHash,
          forkedFromHash: parsed.forkedFromHash,
        }
        db.saveCodexFile(fileRow, parsed.events, parsed.conversation, parsed.shellLinks)
        existingFiles.set(item.fileKey, fileRow)
      } else {
        const parsed = parseAgyTranscriptFile(item.filePath, item.fileKey, item.env, maxValidMs)
        if (!parsed) {
          cov.filesSkipped += 1
          continue
        }
        ensureTx()
        const fileRow: FileRow = {
          fileKey: item.fileKey,
          agent: 'agy',
          env: item.env,
          filePath: item.filePath,
          mtimeMs: item.fp.mtimeMs,
          size: item.fp.size,
          parserVer: CATALOG_PARSER_VERSION,
          rowsWithoutTokens: parsed.rowsWithoutTokens,
          earliestMs: parsed.earliestMs,
          sessionHash: null,
          forkedFromHash: null,
        }
        db.saveAgyFile(fileRow, parsed.buckets, parsed.conversation, parsed.shellLinks)
        existingFiles.set(item.fileKey, fileRow)
      }

      cov.filesRead += 1
      newlyParsed += 1
      if (newlyParsed % CHECKPOINT_EVERY === 0) flushTx()
    }

    // 2. Refresh lightweight vendor metadata stores lazily (reading contents only when fingerprints change).
    for (const desc of collectMetaImports(roots, warnings)) {
      seenKeys.add(desc.fileKey)
      if (sameFile(existingFiles.get(desc.fileKey), desc.fp)) continue
      const items = desc.parse()
      if (!items) continue
      ensureTx()
      const fileRow = makeMetaFileRow(desc)
      db.saveMetaTitlesFile(fileRow, items)
      existingFiles.set(desc.fileKey, fileRow)
    }

    if (!partial) {
      ensureTx()
      db.pruneMissingFiles(seenKeys)
    }
    flushTx()

    // 3. Aggregate deduplicated usage buckets and coverage from SQLite for active seen files.
    const mergedBuckets = new Map<string, UsageBucket>()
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
    const claudeDedup = new Map<string, { record: StoredClaudeRecord; env: string }>()
    const claudeUnkeyed: Array<{ record: StoredClaudeRecord; env: string }> = []
    for (const { record, env } of db.readClaudeRecords(seenKeys)) {
      recordEarliest('claude', record.tsMs)
      if (record.dedupHash) {
        const existing = claudeDedup.get(record.dedupHash)
        if (!existing) claudeDedup.set(record.dedupHash, { record, env })
        else {
          const better = pickBetterClaudeRecord(existing.record, record)
          claudeDedup.set(record.dedupHash, { record: better, env: better === existing.record ? existing.env : env })
        }
      } else {
        claudeUnkeyed.push({ record, env })
      }
    }
    for (const { record, env } of [...claudeDedup.values(), ...claudeUnkeyed]) {
      mergeBucket(
        mergedBuckets,
        record.slot,
        'claude',
        record.model,
        record.tier ?? undefined,
        env || undefined,
        record.usage,
      )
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
    const codexDedup = new Map<string, { event: StoredCodexEvent; env: string }>()
    for (const meta of codexFileMeta) {
      const lineage = lineageOf(meta)
      for (const ev of codexEventsByFile.get(meta.fileKey) ?? []) {
        const key = `${lineage}\0${meta.env}\0${ev.eventSig}`
        const existing = codexDedup.get(key)
        if (!existing) codexDedup.set(key, { event: ev, env: meta.env })
        else codexDedup.set(key, { event: pickBetterCodexEvent(existing.event, ev), env: existing.env || meta.env })
      }
    }
    for (const { event, env } of codexDedup.values()) {
      recordEarliest('codex', event.tsMs)
      mergeBucket(mergedBuckets, event.slot, 'codex', event.model, undefined, env || undefined, event.usage)
    }

    // Antigravity buckets.
    for (const b of db.readAgyBuckets(seenKeys)) {
      mergeBucket(mergedBuckets, b.slot, 'agy', b.model, undefined, b.env, b.usage, b.requests)
    }

    for (const agent of ['claude', 'codex', 'agy'] as const) {
      const cov = coverage[agent]
      const earliest = earliestByAgent[agent]
      if (cov && earliest !== undefined) cov.earliestTs = new Date(earliest).toISOString()
    }

    // 4. Build capped native sessions list with single-pass parentage resolution and transitive archive closure.
    const metaOverlay = new Map<string, StoredMetaTitle>()
    for (const m of db.readMetaTitles(seenKeys)) {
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

    const allShellLinks = db.readShellLinks(seenKeys)
    const shellLinksByTarget = new Map<string, StoredShellLink[]>()
    for (const link of allShellLinks) {
      const key = `${link.targetAgent}\0${link.targetSelfKey}`
      const list = shellLinksByTarget.get(key)
      if (list) list.push(link)
      else shellLinksByTarget.set(key, [link])
    }

    const archivedSelfKeys = new Set<string>()
    const parentBySelfKey = new Map<string, string>()
    for (const meta of metaOverlay.values()) {
      if (meta.archived || meta.isInternal) archivedSelfKeys.add(meta.selfKey)
      if (meta.parentSelfKey && !parentBySelfKey.has(meta.selfKey)) {
        parentBySelfKey.set(meta.selfKey, meta.parentSelfKey)
      }
    }

    const allConvs = db.readConversations(seenKeys)
    for (const conv of allConvs) {
      const meta = metaOverlay.get(`${conv.agent}\0${conv.env}\0${conv.selfKey}`)
      if (conv.archived || meta?.archived || meta?.isInternal) archivedSelfKeys.add(conv.selfKey)
      const explicitParent = conv.parentSelfKey ?? meta?.parentSelfKey ?? null
      if (explicitParent) parentBySelfKey.set(conv.selfKey, explicitParent)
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
      const meta = metaOverlay.get(`${conv.agent}\0${conv.env}\0${conv.selfKey}`)
      let parentSelfKey = conv.parentSelfKey ?? meta?.parentSelfKey ?? null
      let parentVia: 'subagent' | 'shell' | null = parentSelfKey ? (conv.parentVia ?? 'subagent') : null
      if (!parentSelfKey) {
        const candidates = shellLinksByTarget.get(`${conv.agent}\0${conv.selfKey}`)
        const match = candidates?.find(
          (link) =>
            matchesNativeShellSpawn(link, conv.createdAtMs) && !createsParentCycle(conv.selfKey, link.parentSelfKey),
        )
        if (match) {
          parentSelfKey = match.parentSelfKey
          parentVia = 'shell'
          parentBySelfKey.set(conv.selfKey, parentSelfKey)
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
      // Exclude archived/internal sessions and their descendants from ListedNativeSession (usage buckets stay untouched).
      if (archivedSelfKeys.has(conv.selfKey) || (parentSelfKey !== null && archivedSelfKeys.has(parentSelfKey))) {
        archivedSelfKeys.add(conv.selfKey)
        continue
      }

      const title = conv.vendorTitle || meta?.title || undefined
      const cwd = stripWinPrefix(conv.cwd || meta?.cwd || '')
      const headlessRoot =
        !parentSelfKey &&
        conv.agent === 'agy' &&
        conv.filePath.split(/[\\/]/).some((seg) => seg === 'antigravity-cli' || seg === 'antigravity-acp')
      const isLive = conv.lastTurnOpen && nowMs - conv.updatedAtMs < LIVE_WINDOW_MS
      const hasUsage = conv.usage.inputTokens > 0 || conv.usage.outputTokens > 0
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
        ...(hasUsage ? { usage: conv.usage } : {}),
        ...(parentSelfKey && parentVia ? { parent: { selfKey: parentSelfKey, via: parentVia } } : {}),
        ...(conv.forkedFromSelfKey ? { forkedFrom: conv.forkedFromSelfKey } : {}),
        ...(conv.hasSwarm ? { hasSwarm: true } : {}),
        ...(conv.lastTurnOpen ? { openTurn: true } : {}),
        ...(headlessRoot ? { headlessRoot: true } : {}),
      })
    }

    // Cap newest top-level roots per agent and expand downward to their descendants (dropping orphan subagents).
    const selected = selectCappedWithClosure(enriched, MAX_TOP_SESSIONS_PER_AGENT)
    const uniqueWarnings = [...new Set(warnings)]

    return {
      version: LOCAL_LOGS_PROTOCOL_VERSION,
      scannedAt: new Date(nowMs).toISOString(),
      partial,
      buckets: sortBuckets([...mergedBuckets.values()]),
      sessions: selected,
      coverage,
      archivedSelfKeys: [...archivedSelfKeys].sort(),
      shellLinks: allShellLinks,
      ...(uniqueWarnings.length > 0 ? { warnings: uniqueWarnings } : {}),
    }
  } finally {
    db.close()
  }
}

function selectCappedWithClosure(sessions: ListedNativeSession[], limitPerAgent: number): ListedNativeSession[] {
  const childrenByParent = new Map<string, ListedNativeSession[]>()
  const topLevel: ListedNativeSession[] = []
  for (const s of sessions) {
    if (s.parent?.selfKey) {
      const ch = childrenByParent.get(s.parent.selfKey)
      if (ch) ch.push(s)
      else childrenByParent.set(s.parent.selfKey, [s])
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
    for (const child of childrenByParent.get(cur.selfKey) ?? []) {
      if (!kept.has(child.id)) {
        kept.set(child.id, child)
        queue.push(child)
      }
    }
  }

  return [...kept.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
}
