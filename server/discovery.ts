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
  version: string
}

function resolveBundledRoot(): string {
  return path.dirname(fileURLToPath(import.meta.resolve('sidelit/package.json')))
}

function resolveOverrideScript(location: string): string {
  const resolved = path.resolve(location)
  if (resolved.endsWith('.mjs')) return resolved
  const distScript = path.join(resolved, 'dist', 'scripts', 'sidelit.mjs')
  if (fs.existsSync(distScript)) return distScript
  return path.join(resolved, 'scripts', 'sidelit.mjs')
}

function findPackageRootFor(scriptPath: string, fallbackRoot: string): string {
  let probe = path.dirname(scriptPath)
  for (let i = 0; i < 4; i += 1) {
    if (fs.existsSync(path.join(probe, 'tools', 'install.mjs'))) return probe
    const parent = path.dirname(probe)
    if (parent === probe) break
    probe = parent
  }
  return fallbackRoot
}

/** Resolves explicit override (--sidelit / SIDELIT_WEB_SIDELIT_PATH) or the bundled sidelit dependency. */
export async function resolveEngine(overridePath?: string | null): Promise<ResolvedEngine> {
  const bundledRoot = resolveBundledRoot()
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
    return {
      scriptPath,
      wslScriptPath: fs.existsSync(wslCandidate) ? wslCandidate : null,
      packageRoot: findPackageRootFor(scriptPath, bundledRoot),
      version: envelope.result.version,
    }
  }

  const pkg = JSON.parse(fs.readFileSync(path.join(bundledRoot, 'package.json'), 'utf8')) as { version?: string }
  const scriptPath = path.join(bundledRoot, 'dist', 'scripts', 'sidelit.mjs')
  if (!fs.existsSync(scriptPath)) {
    throw new Error(`Bundled sidelit engine is missing: ${scriptPath}`)
  }
  const wslCandidate = path.join(bundledRoot, 'dist', 'scripts', 'wsl.mjs')
  return {
    scriptPath,
    wslScriptPath: fs.existsSync(wslCandidate) ? wslCandidate : null,
    packageRoot: bundledRoot,
    version: typeof pkg.version === 'string' && pkg.version ? pkg.version : '0.0.0',
  }
}
