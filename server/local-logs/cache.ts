// SQLite-free cache cleanup helper used by the parent process so server startup never triggers ExperimentalWarning: SQLite.
import fs from 'node:fs'
import path from 'node:path'
import { resolveCacheDir, resolveCatalogPath, resolveLegacyCachePath } from './paths.ts'

function removeRegularFile(file: string): void {
  try {
    const stat = fs.lstatSync(file)
    if (stat.isSymbolicLink() || !stat.isFile()) return
    fs.unlinkSync(file)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code !== 'ENOENT') throw err
  }
}

/** Deletes catalog-v1.sqlite (plus -wal/-shm side files) and legacy local-logs-v2.json safely (refusing symlinks). */
export function purgeLocalLogsCache(cacheDirOrEnv?: string | NodeJS.ProcessEnv): void {
  if (typeof cacheDirOrEnv === 'string') {
    const dir = path.resolve(cacheDirOrEnv)
    const db = path.join(dir, 'catalog-v1.sqlite')
    for (const file of [db, `${db}-wal`, `${db}-shm`, path.join(dir, 'local-logs-v2.json')]) {
      removeRegularFile(file)
    }
    return
  }

  const env = cacheDirOrEnv ?? process.env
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
}
