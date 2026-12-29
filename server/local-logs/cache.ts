// Private non-symlink JSON cache persistence and targeted purging for local-log scans (zero node:sqlite import).
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { Usage } from '../../shared/contract.ts'
import type { PriceTier, UsageBucket } from '../../shared/local-logs.ts'
import { resolveCachePath } from './paths.ts'

export const CACHE_VERSION = 3

export interface FileFingerprint {
  mtimeMs: number
  size: number
}

export interface CachedClaudeRecord {
  dedupHash?: string
  slot: number
  tsMs: number
  model: string
  tier?: PriceTier
  usage: Usage
}

export interface CachedCodexEvent {
  /** Hash of `(totalTuple, lastTuple, occurrence)` (timestamp-independent for forked rollouts). */
  eventSig: string
  /** True when delta was computed from a known prior baseline in this file rather than cold-starting at 0. */
  hasPredecessor: boolean
  slot: number
  tsMs: number
  model: string
  usage: Usage
}

export type CacheEntry =
  | (FileFingerprint & {
      kind: 'claude'
      records: CachedClaudeRecord[]
      usagePurged?: true
      titles?: Record<string, string>
      checkedOwnerKeys?: string[]
    })
  | (FileFingerprint & {
      kind: 'codex'
      sessionHash?: string
      forkedFromHash?: string
      events: CachedCodexEvent[]
    })
  | (FileFingerprint & {
      kind: 'agy'
      buckets: UsageBucket[]
      rowsWithoutTokens?: number
      earliestMs?: number
    })
  | (FileFingerprint & {
      kind: 'codex-titles'
      titles: Record<string, string>
      checkedOwnerKeys?: string[]
    })
  | (FileFingerprint & {
      kind: 'agy-titles'
      titles: Record<string, string>
      checkedOwnerKeys?: string[]
    })

export interface ScannerCache {
  version: typeof CACHE_VERSION
  entries: Record<string, CacheEntry>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function assertNotSymlink(target: string): void {
  try {
    if (fs.lstatSync(target).isSymbolicLink()) {
      throw new Error(`Refusing to write cache through symlink: ${path.basename(target)}`)
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
}

export function writePrivateCacheFile(file: string, content: string): void {
  const dir = path.dirname(file)
  assertNotSymlink(dir)
  assertNotSymlink(file)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const temp = path.join(dir, `.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`)
  try {
    fs.writeFileSync(temp, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    fs.renameSync(temp, file)
  } catch (err) {
    fs.rmSync(temp, { force: true })
    throw err
  }
}

function emptyCache(): ScannerCache {
  return { version: CACHE_VERSION, entries: {} }
}

export function loadCache(cachePath: string | null, warnings: string[]): ScannerCache {
  if (!cachePath) return emptyCache()
  try {
    if (fs.lstatSync(cachePath).isSymbolicLink()) {
      warnings.push('Ignoring symlinked local-logs cache file.')
      return emptyCache()
    }
    const parsed: unknown = JSON.parse(fs.readFileSync(cachePath, 'utf8'))
    if (isRecord(parsed) && parsed.version === CACHE_VERSION && isRecord(parsed.entries)) {
      return parsed as unknown as ScannerCache
    }
    return emptyCache()
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      warnings.push(`Ignoring unreadable cache file: ${err instanceof Error ? err.message : String(err)}`)
    }
    return emptyCache()
  }
}

export function saveCache(cachePath: string | null, cache: ScannerCache, warnings: string[]): void {
  if (!cachePath) return
  try {
    writePrivateCacheFile(cachePath, JSON.stringify(cache))
  } catch (err) {
    warnings.push(`Failed to persist local-logs cache: ${err instanceof Error ? err.message : String(err)}`)
  }
}

function removeCacheFile(cachePath: string): void {
  try {
    const stat = fs.lstatSync(cachePath)
    if (stat.isSymbolicLink() || !stat.isFile()) return
    fs.unlinkSync(cachePath)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
}

/** Strips all cached title entries from the private cache file while preserving usage buckets. */
export function purgeCachedTitles(env?: NodeJS.ProcessEnv): void {
  const cachePath = resolveCachePath(env)
  if (!fs.existsSync(cachePath)) return
  const warnings: string[] = []
  const cache = loadCache(cachePath, warnings)
  let changed = false
  for (const [key, entry] of Object.entries(cache.entries)) {
    if (entry.kind === 'codex-titles' || entry.kind === 'agy-titles') {
      delete cache.entries[key]
      changed = true
    } else if (entry.kind === 'claude' && (entry.titles !== undefined || entry.checkedOwnerKeys !== undefined)) {
      if (entry.usagePurged) {
        delete cache.entries[key]
      } else {
        delete entry.titles
        delete entry.checkedOwnerKeys
      }
      changed = true
    }
  }
  if (!changed) return
  if (Object.keys(cache.entries).length === 0) removeCacheFile(cachePath)
  else saveCache(cachePath, cache, warnings)
}

/** Strips all cached usage records from the private cache file while preserving allowlisted titles. */
export function purgeCachedUsage(env?: NodeJS.ProcessEnv): void {
  const cachePath = resolveCachePath(env)
  if (!fs.existsSync(cachePath)) return
  const warnings: string[] = []
  const cache = loadCache(cachePath, warnings)
  let changed = false
  for (const [key, entry] of Object.entries(cache.entries)) {
    if (entry.kind === 'codex' || entry.kind === 'agy') {
      delete cache.entries[key]
      changed = true
    } else if (entry.kind === 'claude') {
      if (entry.titles && Object.keys(entry.titles).length > 0) {
        if (entry.records.length > 0 || !entry.usagePurged) {
          entry.records = []
          entry.usagePurged = true
          changed = true
        }
      } else {
        delete cache.entries[key]
        changed = true
      }
    }
  }
  if (!changed) return
  if (Object.keys(cache.entries).length === 0) removeCacheFile(cachePath)
  else saveCache(cachePath, cache, warnings)
}
