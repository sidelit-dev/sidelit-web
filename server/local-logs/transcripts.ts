// Child-only lazy single-file native transcript reader and read-only Antigravity swarm board reader.
import fs from 'node:fs'
import path from 'node:path'
import type { Agent, SwarmSnapshot, WslTarget } from '../../shared/contract.ts'
import type { NativeTranscript } from '../../shared/local-logs.ts'
import { openCatalogDb } from './catalog-db.ts'
import { LIVE_WINDOW_MS, LocalLogsError, readLogText } from './decode.ts'
import { type AgentRoots, type DiscoveredRoot, discoverRoots, isPathInsideRoots, resolveCatalogPath } from './paths.ts'
import { parseAgyTranscript, readAgySwarmDir } from './vendors/agy.ts'
import { parseClaudeTranscript } from './vendors/claude.ts'
import { parseCodexTranscript } from './vendors/codex.ts'

export { cleanAgyUserInput, extractAgySystemBlocks } from './vendors/agy.ts'

export interface ReadTranscriptOptions {
  wslTargets?: WslTarget[]
  roots?: Partial<AgentRoots>
  catalogPath?: string
  nowMs?: number
}

function isDirInsideRoots(dirPath: string, roots: DiscoveredRoot[]): boolean {
  let resolvedDir: string
  try {
    resolvedDir = fs.realpathSync(dirPath)
    if (!fs.statSync(resolvedDir).isDirectory()) return false
  } catch {
    return false
  }
  const normDir = process.platform === 'win32' ? resolvedDir.toLowerCase() : resolvedDir
  for (const root of roots) {
    try {
      const resolvedRoot = fs.realpathSync(root.dir)
      if (!fs.statSync(resolvedRoot).isDirectory()) continue
      const prefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : `${resolvedRoot}${path.sep}`
      const normPrefix = process.platform === 'win32' ? prefix.toLowerCase() : prefix
      if (normDir.startsWith(normPrefix)) return true
    } catch {
      // Ignore unreachable root.
    }
  }
  return false
}

function resolveRoots(options: ReadTranscriptOptions): AgentRoots {
  return options.roots
    ? {
        claude: options.roots.claude ?? [],
        codex: options.roots.codex ?? [],
        agy: options.roots.agy ?? [],
      }
    : discoverRoots({ wslTargets: options.wslTargets })
}

/** Parses one native vendor log file directly into normalized SessionEvents and SessionDetail. */
export function parseNativeTranscriptFile(
  filePath: string,
  agent: Agent,
  options: { nowMs?: number; liveHint?: boolean } = {},
): NativeTranscript {
  const nowMs = options.nowMs ?? Date.now()
  const liveHint = options.liveHint ?? false
  const content = readLogText(filePath)
  if (agent === 'claude') return parseClaudeTranscript(content, nowMs, liveHint)
  if (agent === 'codex') return parseCodexTranscript(content, nowMs, liveHint)
  return parseAgyTranscript(content, nowMs, liveHint)
}

/** Looks up `publicId` in catalog-v1.sqlite, verifies root containment, and lazily parses that single file. */
export function readNativeTranscript(publicId: string, options: ReadTranscriptOptions = {}): NativeTranscript {
  const catalogPath = options.catalogPath ?? resolveCatalogPath()
  const db = openCatalogDb(catalogPath)
  let target: ReturnType<typeof db.lookupTranscriptTarget>
  try {
    target = db.lookupTranscriptTarget(publicId)
  } finally {
    db.close()
  }
  if (!target) {
    throw new LocalLogsError('not_found', `Native session "${publicId}" was not found in the local catalog.`)
  }
  const roots = resolveRoots(options)
  if (!isPathInsideRoots(target.filePath, roots[target.agent])) {
    throw new LocalLogsError('forbidden', 'Refusing to read transcript outside allowed local-log roots.')
  }
  const nowMs = options.nowMs ?? Date.now()
  const liveHint = target.lastTurnOpen && nowMs - target.updatedAtMs < LIVE_WINDOW_MS
  return parseNativeTranscriptFile(target.filePath, target.agent, { nowMs, liveHint })
}

/** Reads an Antigravity session's read-only `.system_generated/swarm/` board, hashing all conversation UUIDs. */
export function readNativeSwarm(publicId: string, options: ReadTranscriptOptions = {}): SwarmSnapshot | null {
  const catalogPath = options.catalogPath ?? resolveCatalogPath()
  const db = openCatalogDb(catalogPath)
  let target: ReturnType<typeof db.lookupTranscriptTarget>
  try {
    target = db.lookupTranscriptTarget(publicId)
  } finally {
    db.close()
  }
  if (target?.agent !== 'agy') return null

  const roots = resolveRoots(options)
  if (!isPathInsideRoots(target.filePath, roots.agy)) {
    throw new LocalLogsError('forbidden', 'Refusing to read swarm outside allowed Antigravity roots.')
  }
  const swarmDir = path.resolve(path.dirname(target.filePath), '..', 'swarm')
  if (!fs.existsSync(swarmDir)) return null
  if (!isDirInsideRoots(swarmDir, roots.agy)) {
    throw new LocalLogsError('forbidden', 'Refusing to read swarm outside allowed Antigravity roots.')
  }
  return readAgySwarmDir(swarmDir)
}
