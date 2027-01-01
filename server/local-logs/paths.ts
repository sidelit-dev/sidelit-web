// Cross-platform root and cache-path discovery for local agent stores (macOS, Windows, Linux, and opt-in WSL).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Agent, WslTarget } from '../../shared/contract.ts'

const DISTRO_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/

export interface DiscoveredRoot {
  dir: string
  /** Set for non-local roots such as `wsl:Ubuntu-24.04`. */
  env?: string
}

export interface AgentRoots {
  claude: DiscoveredRoot[]
  codex: DiscoveredRoot[]
  agy: DiscoveredRoot[]
}

export interface UnreachableWslRoot {
  agent: Agent
  env: string
}

export interface DiscoveredRootsResult {
  roots: AgentRoots
  unreachableWsl: UnreachableWslRoot[]
}

export interface DiscoverRootsOptions {
  wslTargets?: WslTarget[]
  platform?: NodeJS.Platform
  homeDir?: string
  env?: NodeJS.ProcessEnv
  /** Current host username override used when disambiguating multiple WSL /home entries in tests. */
  username?: string
  /** Custom UNC-like parent roots for WSL discovery in tests (each expected to contain `<distro>/home/<user>`). */
  wslUncBases?: string[]
}

export function isValidWslDistroName(name: string): boolean {
  return DISTRO_NAME.test(name)
}

/** Canonical order-independent key for a set of per-agent WSL targets. */
export function wslTargetsKey(targets?: WslTarget[]): string {
  return (targets ?? [])
    .map((t) => `${t.distro.toLowerCase()}:${[...t.agents].sort().join('+')}`)
    .sort()
    .join(',')
}

/** Private cache directory (`~/.sidelit-web/cache` or derived from `SIDELIT_WEB_HOME`). */
export function resolveCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  const webHome = env.SIDELIT_WEB_HOME?.trim() || path.join(os.homedir(), '.sidelit-web')
  return path.resolve(webHome, 'cache')
}

/** Fixed private SQLite catalog path owned by the local-logs scanner (env-overrideable for tests). */
export function resolveCatalogPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.SIDELIT_WEB_LOCAL_LOGS_CACHE?.trim()
  if (override) return path.resolve(override)
  return path.join(resolveCacheDir(env), 'catalog-v1.sqlite')
}

/** Legacy JSON cache path cleaned up alongside `catalog-v1.sqlite` on purge. */
export function resolveLegacyCachePath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveCacheDir(env), 'local-logs-v2.json')
}

export const SQLITE_TEMP_NAMESPACE = 'sidelit-web-sqlite-tmp'

/** Dedicated parent directory for ephemeral read-only SQLite copies (`<osTempDir>/sidelit-web-sqlite-tmp`). */
export function resolveSqliteTempRoot(env: NodeJS.ProcessEnv = process.env): string {
  const candidate =
    process.platform === 'win32'
      ? env.TEMP?.trim() || env.TMP?.trim() || env.TMPDIR?.trim()
      : env.TMPDIR?.trim() || env.TMP?.trim() || env.TEMP?.trim()
  const base = candidate ? path.resolve(candidate) : os.tmpdir()
  return path.join(base, SQLITE_TEMP_NAMESPACE)
}

export function realDir(candidate: string): string | null {
  try {
    const resolved = fs.realpathSync(candidate)
    return fs.statSync(resolved).isDirectory() ? resolved : null
  } catch {
    return null
  }
}

function isEntryInsideRoots(targetPath: string, kind: 'file' | 'dir', roots: DiscoveredRoot[]): boolean {
  let resolved: string
  try {
    resolved = fs.realpathSync(targetPath)
    const stat = fs.statSync(resolved)
    if (kind === 'file' ? !stat.isFile() : !stat.isDirectory()) return false
  } catch {
    return false
  }
  const normTarget = process.platform === 'win32' ? resolved.toLowerCase() : resolved
  for (const root of roots) {
    const resolvedRoot = realDir(root.dir)
    if (!resolvedRoot) continue
    const prefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : `${resolvedRoot}${path.sep}`
    const normPrefix = process.platform === 'win32' ? prefix.toLowerCase() : prefix
    if (normTarget.startsWith(normPrefix)) return true
  }
  return false
}

/** Verifies that `filePath` resolves inside one of the allowed discovered roots for `agent`. */
export function isPathInsideRoots(filePath: string, roots: DiscoveredRoot[]): boolean {
  return isEntryInsideRoots(filePath, 'file', roots)
}

/** Verifies that `dirPath` resolves inside one of the allowed discovered roots for `agent`. */
export function isDirInsideRoots(dirPath: string, roots: DiscoveredRoot[]): boolean {
  return isEntryInsideRoots(dirPath, 'dir', roots)
}

function addExistingDirs(target: DiscoveredRoot[], seen: Set<string>, candidates: string[], env?: string): void {
  for (const candidate of candidates) {
    if (!candidate) continue
    const dir = realDir(candidate)
    if (!dir) continue
    const key = `${env ?? ''}\0${dir}`
    if (seen.has(key)) continue
    seen.add(key)
    target.push(env ? { dir, env } : { dir })
  }
}

function trimmed(value: string | undefined): string {
  return value?.trim() ?? ''
}

function xdgConfigDir(homeDir: string, env: NodeJS.ProcessEnv): string {
  return trimmed(env.XDG_CONFIG_HOME) || path.join(homeDir, '.config')
}

function currentUsername(override?: string): string {
  if (override !== undefined) return override.trim()
  try {
    return os.userInfo().username.trim()
  } catch {
    return ''
  }
}

function collectHostRoots(
  roots: AgentRoots,
  seen: Record<Agent, Set<string>>,
  platform: NodeJS.Platform,
  homeDir: string,
  env: NodeJS.ProcessEnv,
): void {
  const xdg = xdgConfigDir(homeDir, env)
  const macAppSupport = platform === 'darwin' ? path.join(homeDir, 'Library', 'Application Support') : ''

  // Explicit vendor env overrides replace default host locations instead of merging with them.
  const claudeOverride = trimmed(env.CLAUDE_CONFIG_DIR)
  const claudeCandidates = claudeOverride
    ? [claudeOverride]
    : [
        path.join(homeDir, '.claude'),
        path.join(xdg, 'claude'),
        ...(macAppSupport ? [path.join(macAppSupport, 'Claude')] : []),
      ]
  addExistingDirs(roots.claude, seen.claude, claudeCandidates)

  const codexOverride = trimmed(env.CODEX_HOME)
  const codexCandidates = codexOverride ? [codexOverride] : [path.join(homeDir, '.codex'), path.join(xdg, 'codex')]
  addExistingDirs(roots.codex, seen.codex, codexCandidates)

  const agyOverride = trimmed(env.ANTIGRAVITY_DATA_DIR)
  const agyCandidates = agyOverride
    ? [agyOverride]
    : [
        path.join(homeDir, '.gemini', 'antigravity'),
        path.join(homeDir, '.gemini', 'antigravity-cli'),
        path.join(homeDir, '.gemini', 'antigravity-ide'),
        path.join(homeDir, '.gemini', 'antigravity-acp'),
        path.join(xdg, 'antigravity'),
        ...(macAppSupport ? [path.join(macAppSupport, 'Antigravity'), path.join(macAppSupport, 'antigravity')] : []),
        ...(platform === 'win32'
          ? [
              ...(trimmed(env.APPDATA) ? [path.join(trimmed(env.APPDATA), 'Antigravity')] : []),
              ...(trimmed(env.LOCALAPPDATA) ? [path.join(trimmed(env.LOCALAPPDATA), 'Antigravity')] : []),
            ]
          : []),
      ]
  addExistingDirs(roots.agy, seen.agy, agyCandidates)
}

/** Resolves a single non-root, non-symlink user home under `<distro>/home`, never escaping `<distro>/home`. */
function resolveWslUserHome(distroRoot: string, username: string): string | null {
  const homeParent = path.join(distroRoot, 'home')
  const resolvedHomeParent = realDir(homeParent)
  if (!resolvedHomeParent) return null
  const homePrefix = resolvedHomeParent.endsWith(path.sep) ? resolvedHomeParent : `${resolvedHomeParent}${path.sep}`
  const normPrefix = process.platform === 'win32' ? homePrefix.toLowerCase() : homePrefix

  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(homeParent, { withFileTypes: true })
  } catch {
    return null
  }
  const users: Array<{ name: string; dir: string }> = []
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name === 'lost+found') continue
    if (!entry.isDirectory()) continue
    const dir = realDir(path.join(homeParent, entry.name))
    if (!dir) continue
    const normDir = process.platform === 'win32' ? dir.toLowerCase() : dir
    if (!normDir.startsWith(normPrefix)) continue
    users.push({ name: entry.name, dir })
  }
  if (users.length === 1) return users[0].dir
  if (users.length > 1 && username) {
    const match = users.find((u) => u.name.toLowerCase() === username.toLowerCase())
    if (match) return match.dir
  }
  return null
}

function resolveWslDistroRoot(distro: string, uncBases?: string[]): string | null {
  const roots = uncBases
    ? uncBases.map((base) => path.join(base, distro))
    : [`\\\\wsl.localhost\\${distro}`, `\\\\wsl$\\${distro}`]
  for (const candidate of roots) {
    if (realDir(path.join(candidate, 'home'))) return candidate
  }
  return null
}

function collectWslRoots(
  roots: AgentRoots,
  seen: Record<Agent, Set<string>>,
  unreachableWsl: UnreachableWslRoot[],
  wslTargets: WslTarget[],
  username: string,
  uncBases?: string[],
): void {
  const byDistro = new Map<string, { distro: string; agents: Set<Agent> }>()
  for (const target of wslTargets) {
    const distro = target.distro.trim()
    if (!isValidWslDistroName(distro) || target.agents.length === 0) continue
    const key = distro.toLowerCase()
    const existing = byDistro.get(key)
    if (existing) {
      for (const agent of target.agents) existing.agents.add(agent)
    } else {
      byDistro.set(key, { distro, agents: new Set(target.agents) })
    }
  }

  for (const { distro, agents } of byDistro.values()) {
    const envTag = `wsl:${distro}`
    const distroRoot = resolveWslDistroRoot(distro, uncBases)
    if (!distroRoot) {
      for (const agent of agents) unreachableWsl.push({ agent, env: envTag })
      continue
    }
    const wslHome = resolveWslUserHome(distroRoot, username)
    if (!wslHome) {
      for (const agent of agents) unreachableWsl.push({ agent, env: envTag })
      continue
    }

    if (agents.has('claude')) {
      addExistingDirs(
        roots.claude,
        seen.claude,
        [path.join(wslHome, '.claude'), path.join(wslHome, '.config', 'claude')],
        envTag,
      )
    }
    if (agents.has('codex')) {
      addExistingDirs(
        roots.codex,
        seen.codex,
        [path.join(wslHome, '.codex'), path.join(wslHome, '.config', 'codex')],
        envTag,
      )
    }
    if (agents.has('agy')) {
      addExistingDirs(
        roots.agy,
        seen.agy,
        [
          path.join(wslHome, '.gemini', 'antigravity'),
          path.join(wslHome, '.gemini', 'antigravity-cli'),
          path.join(wslHome, '.gemini', 'antigravity-ide'),
          path.join(wslHome, '.gemini', 'antigravity-acp'),
          path.join(wslHome, '.config', 'antigravity'),
        ],
        envTag,
      )
    }
  }
}

/** Discovers only host OS log/title roots without touching Windows WSL UNC paths. */
export function discoverHostRoots(
  options: Omit<DiscoverRootsOptions, 'wslTargets' | 'username' | 'wslUncBases'> = {},
): AgentRoots {
  const platform = options.platform ?? process.platform
  const homeDir = options.homeDir ?? os.homedir()
  const env = options.env ?? process.env
  const roots: AgentRoots = { claude: [], codex: [], agy: [] }
  const seen: Record<Agent, Set<string>> = { claude: new Set(), codex: new Set(), agy: new Set() }
  collectHostRoots(roots, seen, platform, homeDir, env)
  return roots
}

/** Discovers only consented Windows WSL roots and records temporarily unreachable WSL distros. */
export function discoverWslRoots(options: DiscoverRootsOptions = {}): DiscoveredRootsResult {
  const platform = options.platform ?? process.platform
  const roots: AgentRoots = { claude: [], codex: [], agy: [] }
  const seen: Record<Agent, Set<string>> = { claude: new Set(), codex: new Set(), agy: new Set() }
  const unreachableWsl: UnreachableWslRoot[] = []

  if (platform === 'win32' && options.wslTargets && options.wslTargets.length > 0) {
    collectWslRoots(
      roots,
      seen,
      unreachableWsl,
      options.wslTargets,
      currentUsername(options.username),
      options.wslUncBases,
    )
  }

  return { roots, unreachableWsl }
}

/** Discovers local log roots and records consented WSL targets whose distro/home is temporarily unreachable. */
export function discoverRootsDetailed(options: DiscoverRootsOptions = {}): DiscoveredRootsResult {
  const platform = options.platform ?? process.platform
  const homeDir = options.homeDir ?? os.homedir()
  const env = options.env ?? process.env
  const roots: AgentRoots = { claude: [], codex: [], agy: [] }
  const seen: Record<Agent, Set<string>> = { claude: new Set(), codex: new Set(), agy: new Set() }
  const unreachableWsl: UnreachableWslRoot[] = []

  collectHostRoots(roots, seen, platform, homeDir, env)

  if (platform === 'win32' && options.wslTargets && options.wslTargets.length > 0) {
    collectWslRoots(
      roots,
      seen,
      unreachableWsl,
      options.wslTargets,
      currentUsername(options.username),
      options.wslUncBases,
    )
  }

  return { roots, unreachableWsl }
}

/** Discovers existing local log/title roots across host OS and per-agent-consented Windows WSL targets. */
export function discoverRoots(options: DiscoverRootsOptions = {}): AgentRoots {
  return discoverRootsDetailed(options).roots
}
