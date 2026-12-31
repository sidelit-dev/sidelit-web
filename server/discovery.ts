// Resolves the sidelit core engine: either an explicit --sidelit override or the bundled sidelit package.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execSidelitJson } from './sidelit.ts'

const VERSION_TIMEOUT_MS = 8_000

export interface ResolvedEngine {
  scriptPath: string
  wslScriptPath: string | null
  packageRoot: string
  installScriptPath: string | null
  version: string
}

function resolveBundledRoot(): string {
  return path.dirname(fileURLToPath(import.meta.resolve('sidelit/package.json')))
}

function tryResolveBundledRoot(): string | null {
  try {
    return resolveBundledRoot()
  } catch {
    return null
  }
}

function resolveOverrideScript(location: string): string {
  const resolved = path.resolve(location)
  if (resolved.endsWith('.mjs')) return resolved
  const distScript = path.join(resolved, 'dist', 'scripts', 'sidelit.mjs')
  if (fs.existsSync(distScript)) return distScript
  return path.join(resolved, 'scripts', 'sidelit.mjs')
}

function findInstallLocation(
  scriptPath: string,
  fallbackRoot: string | null,
): { packageRoot: string; installScriptPath: string | null } {
  let probe = path.dirname(scriptPath)
  for (let i = 0; i < 4; i += 1) {
    const candidate = path.join(probe, 'tools', 'install.mjs')
    if (fs.existsSync(candidate)) return { packageRoot: probe, installScriptPath: candidate }
    const parent = path.dirname(probe)
    if (parent === probe) break
    probe = parent
  }
  if (fallbackRoot) {
    const fallbackInstall = path.join(fallbackRoot, 'tools', 'install.mjs')
    return {
      packageRoot: fallbackRoot,
      installScriptPath: fs.existsSync(fallbackInstall) ? fallbackInstall : null,
    }
  }
  return { packageRoot: path.dirname(scriptPath), installScriptPath: null }
}

/** Resolves explicit override (--sidelit / SIDELIT_WEB_SIDELIT_PATH) or the bundled sidelit dependency. */
export async function resolveEngine(overridePath?: string | null): Promise<ResolvedEngine> {
  const explicit = overridePath?.trim()
  if (explicit) {
    const scriptPath = resolveOverrideScript(explicit)
    if (!fs.existsSync(scriptPath)) {
      throw new Error(`Configured sidelit path does not exist: ${scriptPath}`)
    }
    const envelope = await execSidelitJson<{ version: string }>(scriptPath, ['version'], {
      timeoutMs: VERSION_TIMEOUT_MS,
    })
    if (!envelope.ok || typeof envelope.result?.version !== 'string' || !envelope.result.version) {
      const reason = envelope.ok ? 'missing version in response' : envelope.error.message
      throw new Error(`Configured sidelit path failed verification (${scriptPath}): ${reason}`)
    }
    const wslCandidate = path.join(path.dirname(scriptPath), 'wsl.mjs')
    const { packageRoot, installScriptPath } = findInstallLocation(scriptPath, tryResolveBundledRoot())
    return {
      scriptPath,
      wslScriptPath: fs.existsSync(wslCandidate) ? wslCandidate : null,
      packageRoot,
      installScriptPath,
      version: envelope.result.version,
    }
  }

  const bundledRoot = resolveBundledRoot()
  const pkg = JSON.parse(fs.readFileSync(path.join(bundledRoot, 'package.json'), 'utf8')) as { version?: string }
  const scriptPath = path.join(bundledRoot, 'dist', 'scripts', 'sidelit.mjs')
  if (!fs.existsSync(scriptPath)) {
    throw new Error(`Bundled sidelit engine is missing: ${scriptPath}`)
  }
  const wslCandidate = path.join(bundledRoot, 'dist', 'scripts', 'wsl.mjs')
  const installCandidate = path.join(bundledRoot, 'tools', 'install.mjs')
  return {
    scriptPath,
    wslScriptPath: fs.existsSync(wslCandidate) ? wslCandidate : null,
    packageRoot: bundledRoot,
    installScriptPath: fs.existsSync(installCandidate) ? installCandidate : null,
    version: typeof pkg.version === 'string' && pkg.version ? pkg.version : '0.0.0',
  }
}
