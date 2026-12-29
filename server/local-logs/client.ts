// Parent-side spawner bridge for the isolated local-logs child process with single-flight coalescing and clean abort.
import { type ChildProcess, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { WslTarget } from '../../shared/contract.ts'
import {
  LOCAL_LOGS_PROTOCOL_VERSION,
  type LocalLogsRequest,
  type LocalLogsResponse,
  type LocalLogsSnapshot,
} from '../../shared/local-logs.ts'
import { resolveCachePath } from './paths.ts'

const DEFAULT_TIMEOUT_MS = 30_000
const MAX_STDOUT_CHARS = 32 * 1024 * 1024

export interface LocalLogsClientOptions {
  timeoutMs?: number
  /** Optional override for the child entrypoint path (defaults to sibling index.js or index.ts). */
  entryPath?: string
}

export interface ExecLocalLogsOptions {
  timeoutMs?: number
  entryPath?: string
  env?: NodeJS.ProcessEnv
}

export interface ScanCallInput {
  includeUsage?: boolean
  includeTitles?: boolean
  ownerKeys?: string[]
  wslTargets?: WslTarget[]
  budgetMs?: number
}

interface ActiveProcess {
  kill: () => void
  exited: Promise<void>
}

function defaultEntryPath(): string {
  const ext = path.extname(import.meta.filename) === '.js' ? '.js' : '.ts'
  const primary = path.join(import.meta.dirname, `index${ext}`)
  if (fs.existsSync(primary)) return primary
  const fallback = path.join(import.meta.dirname, ext === '.js' ? 'index.ts' : 'index.js')
  return fs.existsSync(fallback) ? fallback : primary
}

function killTree(child: ChildProcess): void {
  const { pid } = child
  if (!pid) return
  if (process.platform === 'win32') {
    // The local-logs child never spawns grandchildren; direct SIGKILL avoids taskkill.exe startup lag.
    try {
      child.kill('SIGKILL')
    } catch {
      // Child already exited.
    }
    return
  }
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    try {
      child.kill('SIGKILL')
    } catch {
      // The process group has already exited.
    }
  }
}

function parseResponse(stdout: string): LocalLogsResponse | null {
  try {
    const line = stdout.split(/\r?\n/).findLast((item) => item.startsWith('{')) ?? ''
    const parsed: unknown = JSON.parse(line)
    if (
      parsed &&
      typeof parsed === 'object' &&
      'version' in parsed &&
      parsed.version === LOCAL_LOGS_PROTOCOL_VERSION &&
      'ok' in parsed &&
      typeof parsed.ok === 'boolean'
    ) {
      return parsed as LocalLogsResponse
    }
    return null
  } catch {
    return null
  }
}

function errorResponse(error: string): LocalLogsResponse {
  return { version: LOCAL_LOGS_PROTOCOL_VERSION, ok: false, error }
}

function flightKeyOf(request: LocalLogsRequest): string {
  const owners = [...(request.ownerKeys ?? [])].sort().join(',')
  const wsl = (request.wslTargets ?? [])
    .map((t) => `${t.distro.toLowerCase()}:${[...t.agents].sort().join('+')}`)
    .sort()
    .join(',')
  return `${request.includeUsage ? 1 : 0}|${request.includeTitles ? 1 : 0}|${owners}|${wsl}|${request.budgetMs ?? ''}`
}

/** Deletes the scanner's private cache file safely (refuses symlinks, ignores missing file). */
export function clearLocalLogsCache(env?: NodeJS.ProcessEnv): void {
  const file = resolveCachePath(env)
  try {
    const stat = fs.lstatSync(file)
    if (stat.isSymbolicLink() || !stat.isFile()) return
    fs.unlinkSync(file)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
}

function runLocalLogsChild(
  request: LocalLogsRequest,
  options: ExecLocalLogsOptions,
  active?: Set<ActiveProcess>,
): Promise<LocalLogsResponse> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const entryPath = options.entryPath ?? defaultEntryPath()

  return new Promise((resolve) => {
    let settled = false
    const finish = (response: LocalLogsResponse) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(response)
    }

    const child = spawn(process.execPath, ['--no-warnings=ExperimentalWarning', entryPath], {
      cwd: os.tmpdir(),
      env: options.env ?? process.env,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })

    let resolveExited!: () => void
    const exited = new Promise<void>((res) => {
      resolveExited = res
    })
    const proc: ActiveProcess = {
      kill: () => {
        killTree(child)
        finish(errorResponse('Local-logs scanner aborted.'))
      },
      exited,
    }
    active?.add(proc)

    const markExited = () => {
      active?.delete(proc)
      resolveExited()
    }

    const timer = setTimeout(() => {
      killTree(child)
      finish(errorResponse(`Local-logs scanner timed out after ${timeoutMs}ms.`))
    }, timeoutMs)

    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (stdout.length + chunk.length > MAX_STDOUT_CHARS) {
        killTree(child)
        finish(errorResponse('Local-logs scanner output exceeded maximum size limit.'))
        return
      }
      stdout += chunk
    })
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-16 * 1024)
    })

    child.stdin.on('error', () => {
      // Child may exit before consuming stdin.
    })
    child.stdin.end(`${JSON.stringify(request)}\n`)

    child.on('error', (err) => {
      markExited()
      finish(errorResponse(err.message))
    })

    child.on('close', (code) => {
      markExited()
      const response = parseResponse(stdout)
      if (response) {
        finish(response)
      } else {
        const detail =
          stderr.trim().split(/\r?\n/).at(-1) || `Local-logs scanner exited with code ${code ?? 'unknown'}.`
        finish(errorResponse(detail))
      }
    })
  })
}

/** Spawns the isolated local-logs child process for a single stdio JSON request. */
export function execLocalLogsRequest(
  request: LocalLogsRequest,
  options: ExecLocalLogsOptions = {},
): Promise<LocalLogsResponse> {
  return runLocalLogsChild(request, options)
}

/** Creates a local-logs bridge with single-flight coalescing, serialized cache writes, active abort, and cleanup. */
export function createLocalLogsClient(options: LocalLogsClientOptions = {}) {
  const inFlight = new Map<string, Promise<LocalLogsResponse>>()
  const active = new Set<ActiveProcess>()
  let queue: Promise<void> = Promise.resolve()
  let abortGen = 0

  const enqueue = (req: LocalLogsRequest, callOptions: ExecLocalLogsOptions): Promise<LocalLogsResponse> => {
    const gen = abortGen
    const run = async (): Promise<LocalLogsResponse> => {
      if (gen !== abortGen) return errorResponse('Local-logs scanner aborted.')
      return runLocalLogsChild(
        req,
        {
          timeoutMs: callOptions.timeoutMs ?? options.timeoutMs,
          entryPath: callOptions.entryPath ?? options.entryPath,
          env: callOptions.env,
        },
        active,
      )
    }
    const result = queue.then(run, run)
    queue = result.then(
      () => {},
      () => {},
    )
    return result
  }

  const request = (req: LocalLogsRequest, callOptions: ExecLocalLogsOptions = {}): Promise<LocalLogsResponse> => {
    const key = flightKeyOf(req)
    let pending = inFlight.get(key)
    if (!pending) {
      pending = enqueue(req, callOptions).finally(() => {
        if (inFlight.get(key) === pending) inFlight.delete(key)
      })
      inFlight.set(key, pending)
    }
    return pending
  }

  return {
    request,

    async scan(input: ScanCallInput = {}, callOptions: ExecLocalLogsOptions = {}): Promise<LocalLogsSnapshot> {
      const response = await request(
        {
          version: LOCAL_LOGS_PROTOCOL_VERSION,
          includeUsage: input.includeUsage ?? true,
          includeTitles: input.includeTitles ?? true,
          ...(input.ownerKeys ? { ownerKeys: input.ownerKeys } : {}),
          ...(input.wslTargets ? { wslTargets: input.wslTargets } : {}),
          ...(input.budgetMs !== undefined ? { budgetMs: input.budgetMs } : {}),
        },
        callOptions,
      )
      if (response.ok) return response.data
      throw new Error(response.error)
    },

    /** Cancels queued scans, kills every active child scanner process, and waits for all to exit. */
    async abortAll(): Promise<void> {
      abortGen += 1
      const running = [...active]
      for (const proc of running) proc.kill()
      await Promise.allSettled(running.map((proc) => proc.exited))
      await queue
    },

    clearCache(env?: NodeJS.ProcessEnv): void {
      clearLocalLogsCache(env)
    },
  }
}

export type LocalLogsClient = ReturnType<typeof createLocalLogsClient>
