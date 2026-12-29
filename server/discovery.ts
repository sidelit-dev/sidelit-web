// Finds installed copies of sidelit and picks the one to use.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Discovery, SidelitInstall } from '../shared/contract.ts'
import { execSidelitJson } from './sidelit.ts'

const VERSION_TIMEOUT_MS = 8_000
/** Accepts the script itself or an installed skill folder. */
const scriptIn = (location: string): string =>
  path.resolve(location.endsWith('.mjs') ? location : path.join(location, 'scripts/sidelit.mjs'))

async function inspect(file: string): Promise<SidelitInstall> {
  if (!fs.existsSync(file)) {
    return { path: file, ok: false, error: `Configured sidelit path does not exist: ${file}` }
  }
  const wslPath = path.join(path.dirname(file), 'wsl.mjs')
  const install = { path: file, ...(fs.existsSync(wslPath) && { wslPath }) }
  const envelope = await execSidelitJson<{ version: string }>(file, ['version'], { timeoutMs: VERSION_TIMEOUT_MS })
  return envelope.ok
    ? { ...install, ok: true, version: envelope.result.version }
    : { ...install, ok: false, error: envelope.error.message }
}

export async function discoverSidelit({
  explicitPath,
  savedPath,
  homeDir = os.homedir(),
  includeSibling = false,
}: {
  explicitPath?: string | null
  savedPath?: string | null
  homeDir?: string
  includeSibling?: boolean
} = {}): Promise<Discovery> {
  const pinned = explicitPath?.trim() || savedPath?.trim()
  const installed = [
    path.join(homeDir, '.agents/skills/sidelit'),
    path.join(homeDir, '.claude/skills/sidelit'),
    ...(includeSibling ? [path.resolve(import.meta.dirname, '../../sidelit/sidelit')] : []),
  ]
    .map(scriptIn)
    .filter((file) => fs.existsSync(file))
  const found = pinned ? [scriptIn(pinned), ...installed] : installed
  // Skill folders are often links to one another, so installs are told apart by where they really are.
  const files = new Set(found.map((file) => (fs.existsSync(file) ? fs.realpathSync.native(file) : file)))
  const candidates = await Promise.all([...files].map(inspect))
  const working = candidates.filter((candidate) => candidate.ok)
  return {
    // A path someone chose must never silently give way to another install.
    selected: (pinned && !candidates[0].ok ? null : working[0]) ?? null,
    candidates,
    versionMismatch: new Set(working.map((candidate) => candidate.version)).size > 1,
  }
}
