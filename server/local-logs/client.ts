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
  type LocalLogsStreamFrame,
  type NativeTranscript,
} from '../../shared/local-logs.ts'
import { purgeLocalLogsCache } from './cache.ts'
import { LocalLogsError } from './errors.ts'
import { wslTargetsKey } from './paths.ts'

const DEFAULT_TIMEOUT_MS = 30_000
const DEFAULT_SCAN_TIMEOUT_MS = 120_000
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
  onFrame?: (frame: LocalLogsStreamFrame) => void
}

export interface ScanCallInput {
  wslTargets?: WslTarget[]
  budgetMs?: number
  onFrame?: (frame: LocalLogsStreamFrame) => void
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

function parseStreamFrame(parsed: Record<string, unknown>): LocalLogsStreamFrame | null {
  if (parsed.kind === 'progress') {
    if (typeof parsed.done === 'number' && typeof parsed.total === 'number') {
      return parsed as LocalLogsStreamFrame
    }
    return null
  }
  if (parsed.kind === 'snapshot') {
    if (
      typeof parsed.done === 'number' &&
      typeof parsed.total === 'number' &&
      parsed.data &&
      typeof parsed.data === 'object'
    ) {
      return parsed as LocalLogsStreamFrame
    }
    return null
  }
  return null
}

function errorResponse(error: string): LocalLogsResponse {
  return { version: LOCAL_LOGS_PROTOCOL_VERSION, ok: false, error }
}

function flightKeyOf(request: LocalLogsRequest): string {
  if (request.op === 'transcript' || request.op === 'swarm') {
    return `${request.op}|${request.publicId}|${wslTargetsKey(request.wslTargets)}`
  }
  return `scan|${wslTargetsKey(request.wslTargets)}|${request.budgetMs ?? ''}`
}

function toClientError(response: LocalLogsResponse): Error {
  if (response.ok) return new Error(`Unexpected response op "${response.op}".`)
  return response.code ? new LocalLogsError(response.code, response.error) : new Error(response.error)
}

function runLocalLogsChild(
  request: LocalLogsRequest,
  options: ExecLocalLogsOptions,
  active?: Set<ActiveProcess>,
): Promise<LocalLogsResponse> {
  const timeoutMs = options.timeoutMs ?? (request.op === 'scan' ? DEFAULT_SCAN_TIMEOUT_MS : DEFAULT_TIMEOUT_MS)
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

    const onTimeout = () => {
      killTree(child)
      finish(errorResponse(`Local-logs scanner timed out after ${timeoutMs}ms.`))
    }
    let timer = setTimeout(onTimeout, timeoutMs)
    const resetTimer = () => {
      if (settled) return
      clearTimeout(timer)
      timer = setTimeout(onTimeout, timeoutMs)
    }

    let lineBuf = ''
    let finalResponse: LocalLogsResponse | null = null
    let stderr = ''

    const processLine = (rawLine: string): void => {
      if (settled) return
      const line = rawLine.trim()
      if (!line.startsWith('{')) return
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch {
        return
      }
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        Array.isArray(parsed) ||
        !('version' in parsed) ||
        parsed.version !== LOCAL_LOGS_PROTOCOL_VERSION
      ) {
        return
      }
      if ('ok' in parsed && typeof parsed.ok === 'boolean') {
        finalResponse = parsed as LocalLogsResponse
        return
      }
      if ('kind' in parsed) {
        const frame = parseStreamFrame(parsed as Record<string, unknown>)
        if (frame) {
          try {
            options.onFrame?.(frame)
          } catch {
            // Isolate listener errors so the child IPC stream never breaks.
          }
        }
      }
    }

    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (settled) return
      resetTimer()
      let nl = chunk.indexOf('\n')
      if (nl === -1) {
        if (lineBuf.length + chunk.length > MAX_STDOUT_CHARS) {
          killTree(child)
          finish(errorResponse('Local-logs scanner output exceeded maximum size limit.'))
          return
        }
        lineBuf += chunk
        return
      }
      if (lineBuf.length + nl > MAX_STDOUT_CHARS) {
        killTree(child)
        finish(errorResponse('Local-logs scanner output exceeded maximum size limit.'))
        return
      }
      processLine(lineBuf + chunk.slice(0, nl))
      let start = nl + 1
      nl = chunk.indexOf('\n', start)
      while (nl !== -1) {
        if (nl - start > MAX_STDOUT_CHARS) {
          killTree(child)
          finish(errorResponse('Local-logs scanner output exceeded maximum size limit.'))
          return
        }
        processLine(chunk.slice(start, nl))
        start = nl + 1
        nl = chunk.indexOf('\n', start)
      }
      lineBuf = chunk.slice(start)
      if (lineBuf.length > MAX_STDOUT_CHARS) {
        killTree(child)
        finish(errorResponse('Local-logs scanner output exceeded maximum size limit.'))
      }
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
      if (lineBuf.trim()) {
        processLine(lineBuf)
        lineBuf = ''
      }
      if (finalResponse) {
        finish(finalResponse)
      } else {
        const detail =
          stderr.trim().split(/\r?\n/).at(-1) || `Local-logs scanner exited with code ${code ?? 'unknown'}.`
        finish(errorResponse(detail))
      }
    })
  })
}

/** Creates a local-logs bridge with serialized scan writes, non-blocking transcript reads, and active child abort. */
export function createLocalLogsClient(options: LocalLogsClientOptions = {}) {
  const inFlight = new Map<
    string,
    { promise: Promise<LocalLogsResponse>; listeners: Set<(frame: LocalLogsStreamFrame) => void> }
  >()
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
    let entry = inFlight.get(key)
    if (!entry) {
      const listeners = new Set<(frame: LocalLogsStreamFrame) => void>()
      if (callOptions.onFrame) listeners.add(callOptions.onFrame)
      const mergedOpts: ExecLocalLogsOptions = {
        timeoutMs: callOptions.timeoutMs ?? options.timeoutMs,
        entryPath: callOptions.entryPath ?? options.entryPath,
        env: callOptions.env,
        onFrame: (frame) => {
          for (const listener of listeners) {
            try {
              listener(frame)
            } catch {
              // Isolate listener errors across concurrent callers.
            }
          }
        },
      }
      // Serialize write scans; run read-only transcript reads immediately against WAL SQLite.
      const job = req.op === 'scan' ? enqueueScan(req, mergedOpts) : runLocalLogsChild(req, mergedOpts, active)
      const promise = job.finally(() => {
        if (inFlight.get(key)?.promise === promise) inFlight.delete(key)
      })
      entry = { promise, listeners }
      inFlight.set(key, entry)
    } else if (callOptions.onFrame) {
      entry.listeners.add(callOptions.onFrame)
    }
    return entry.promise
  }

  return {
    request,

    async scan(input: ScanCallInput = {}, callOptions: ExecLocalLogsOptions = {}): Promise<LocalLogsSnapshot> {
      const onFrame = callOptions.onFrame ?? input.onFrame
      const response = await request(
        {
          version: LOCAL_LOGS_PROTOCOL_VERSION,
          op: 'scan',
          ...(input.wslTargets ? { wslTargets: input.wslTargets } : {}),
          ...(input.budgetMs !== undefined ? { budgetMs: input.budgetMs } : {}),
        },
        onFrame ? { ...callOptions, onFrame } : callOptions,
      )
      if (response.ok && response.op === 'scan') return response.data
      throw toClientError(response)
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
      throw toClientError(response)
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
      throw toClientError(response)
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
