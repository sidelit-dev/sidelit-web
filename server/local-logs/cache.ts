// SQLite-free cache cleanup helper used by the parent process so server startup never triggers ExperimentalWarning: SQLite.
import fs from 'node:fs'
import path from 'node:path'
import { resolveCacheDir, resolveCatalogPath, resolveLegacyCachePath, resolveSqliteTempRoot } from './paths.ts'

const PID_SCOPED_DIR = /^(\d+)-.+$/

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function removeRegularFile(file: string): void {
  try {
    const stat = fs.lstatSync(file)
    if (stat.isSymbolicLink() || !stat.isFile()) return
    fs.rmSync(file, { force: true, maxRetries: 3, retryDelay: 20 })
  } catch {
    // Ignore missing or locked files so remaining targets and temp dirs still get cleaned.
  }
}

/** Sweeps orphan PID-scoped SQLite temp copy directories under the owned namespace without disturbing live processes. */
export function sweepSqliteTempCopies(_maxAgeMs: number, env: NodeJS.ProcessEnv = process.env): void {
  const tempRoot = resolveSqliteTempRoot(env)
  let rootStat: fs.Stats
  try {
    rootStat = fs.lstatSync(tempRoot)
  } catch {
    return
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return

  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(tempRoot, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const match = PID_SCOPED_DIR.exec(entry.name)
    if (!match) continue
    const ownerPid = Number(match[1])
    if (isPidAlive(ownerPid)) continue
    const full = path.join(tempRoot, entry.name)
    try {
      const stat = fs.lstatSync(full)
      if (stat.isSymbolicLink() || !stat.isDirectory()) continue
      const inner = fs.readdirSync(full)
      if (inner.some((name) => name !== 'copy.sqlite' && !name.startsWith('copy.sqlite-'))) continue
      fs.rmSync(full, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 })
    } catch {
      // Ignore transient errors on individual temp directories.
    }
  }
}

/** Deletes catalog-v1.sqlite (plus -wal/-shm), legacy local-logs-v2.json, and orphan SQLite temp dirs safely. */
export function purgeLocalLogsCache(env: NodeJS.ProcessEnv = process.env): void {
  const catalogPath = resolveCatalogPath(env)
  const legacyPath = resolveLegacyCachePath(env)
  const defaultCatalog = path.join(resolveCacheDir(env), 'catalog-v1.sqlite')
  const targets = new Set([
    catalogPath,
    `${catalogPath}-wal`,
    `${catalogPath}-shm`,
    defaultCatalog,
    `${defaultCatalog}-wal`,
    `${defaultCatalog}-shm`,
    legacyPath,
  ])
  for (const file of targets) {
    removeRegularFile(file)
  }
  sweepSqliteTempCopies(0, env)
}
