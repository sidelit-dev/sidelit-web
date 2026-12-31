// Parent-side spawner bridge for the isolated local-logs child process (zero node:sqlite import).
import { type ChildProcess, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { SwarmSnapshot, WslTarget } from '../../shared/contract.ts'
import {
  LOCAL_LOGS_PROTOCOL_VERSION,
  type LocalLogsRequest,
  type LocalLogsResponse,
  type LocalLogsSnapshot,
  type NativeTranscript,
} from '../../shared/local-logs.ts'
import { purgeLocalLogsCache } from './cache.ts'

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

function wslKey(targets?: WslTarget[]): string {
  return (targets ?? [])
    .map((t) => `${t.distro.toLowerCase()}:${[...t.agents].sort().join('+')}`)
    .sort()
    .join(',')
}

function flightKeyOf(request: LocalLogsRequest): string {
  if (request.op === 'transcript' || request.op === 'swarm') {
    return `${request.op}|${request.publicId}|${wslKey(request.wslTargets)}`
  }
  return `scan|${wslKey(request.wslTargets)}|${request.budgetMs ?? ''}`
}

/** Deletes the scanner's private SQLite catalog and legacy cache files safely. */
export function clearLocalLogsCache(env?: NodeJS.ProcessEnv): void {
  purgeLocalLogsCache(env)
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

/** Creates a local-logs bridge with serialized scan writes, non-blocking transcript reads, and active child abort. */
export function createLocalLogsClient(options: LocalLogsClientOptions = {}) {
  const inFlight = new Map<string, Promise<LocalLogsResponse>>()
  const active = new Set<ActiveProcess>()
  let scanQueue: Promise<void> = Promise.resolve()
  let abortGen = 0

  const enqueueScan = (req: LocalLogsRequest, callOptions: ExecLocalLogsOptions): Promise<LocalLogsResponse> => {
    const gen = abortGen
    const run = async (): Promise<LocalLogsResponse> => {
      if (gen !== abortGen) return errorResponse('Local-logs scanner aborted.')
      return runLocalLogsChild(req, callOptions, active)
    }
    const result = scanQueue.then(run, run)
    scanQueue = result.then(
      () => {},
      () => {},
    )
    return result
  }

  const request = (req: LocalLogsRequest, callOptions: ExecLocalLogsOptions = {}): Promise<LocalLogsResponse> => {
    const key = flightKeyOf(req)
    let pending = inFlight.get(key)
    if (!pending) {
      const mergedOpts: ExecLocalLogsOptions = {
        timeoutMs: callOptions.timeoutMs ?? options.timeoutMs,
        entryPath: callOptions.entryPath ?? options.entryPath,
        env: callOptions.env,
      }
      // Serialize write scans; run read-only transcript reads immediately against WAL SQLite.
      const job = req.op === 'scan' ? enqueueScan(req, mergedOpts) : runLocalLogsChild(req, mergedOpts, active)
      pending = job.finally(() => {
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
          op: 'scan',
          ...(input.wslTargets ? { wslTargets: input.wslTargets } : {}),
          ...(input.budgetMs !== undefined ? { budgetMs: input.budgetMs } : {}),
        },
        callOptions,
      )
      if (response.ok && response.op === 'scan') return response.data
      throw new Error(response.ok ? `Unexpected response op "${response.op}".` : response.error)
    },

    async readTranscript(
      publicId: string,
      wslTargets?: WslTarget[],
      callOptions: ExecLocalLogsOptions = {},
    ): Promise<NativeTranscript> {
      const response = await request(
        {
          version: LOCAL_LOGS_PROTOCOL_VERSION,
          op: 'transcript',
          publicId,
          ...(wslTargets ? { wslTargets } : {}),
        },
        callOptions,
      )
      if (response.ok && response.op === 'transcript') return response.data
      throw new Error(response.ok ? `Unexpected response op "${response.op}".` : response.error)
    },

    async readSwarm(
      publicId: string,
      wslTargets?: WslTarget[],
      callOptions: ExecLocalLogsOptions = {},
    ): Promise<SwarmSnapshot | null> {
      const response = await request(
        {
          version: LOCAL_LOGS_PROTOCOL_VERSION,
          op: 'swarm',
          publicId,
          ...(wslTargets ? { wslTargets } : {}),
        },
        callOptions,
      )
      if (response.ok && response.op === 'swarm') return response.data
      throw new Error(response.ok ? `Unexpected response op "${response.op}".` : response.error)
    },

    /** Cancels queued scans, kills every active child scanner process, and waits for all to exit. */
    async abortAll(): Promise<void> {
      abortGen += 1
      const running = [...active]
      for (const proc of running) proc.kill()
      await Promise.allSettled(running.map((proc) => proc.exited))
      await scanQueue
    },

    clearCache(env?: NodeJS.ProcessEnv): void {
      purgeLocalLogsCache(env)
    },
  }
}

export type LocalLogsClient = ReturnType<typeof createLocalLogsClient>
