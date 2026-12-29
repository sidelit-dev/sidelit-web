// The only module that runs sidelit.mjs and wsl.mjs: fixed commands in, plain --json results or HttpErrors out.
import { type ChildProcess, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type {
  Agent,
  AgentModelsReport,
  CleanReport,
  DoctorReport,
  EventPage,
  ListedSession,
  QuotaReport,
  SessionDetail,
} from '../shared/contract.ts'
import { HttpError } from './errors.ts'
import type { SessionSource } from './sessions.ts'

const DEFAULT_TIMEOUT_MS = 20_000
/** Quota and Doctor start every vendor CLI, which takes its time. */
const PROBE_TIMEOUT_MS = 35_000
const MAX_OUTPUT_CHARS = 16 * 1024 * 1024
const NOT_INSTALLED = /not found on PATH|not installed/i
const NODE_SCRIPT_EXT = /\.(?:m?js|cjs|ts)$/i

export const EXTERNAL_SOURCE_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/i

export type Envelope<T = unknown> = { ok: true; result: T } | { ok: false; error: { code?: string; message: string } }

interface ExecOptions {
  timeoutMs?: number
  env?: Record<string, string>
}

interface RunOptions extends ExecOptions {
  distro?: string
}

function killTree(child: ChildProcess): void {
  const { pid } = child
  if (!pid) return
  if (process.platform === 'win32') {
    const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe')
    spawn(taskkill, ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
      .on('error', () => child.kill('SIGKILL'))
      .unref()
    return
  }
  const signalGroup = (signal: NodeJS.Signals) => {
    try {
      process.kill(-pid, signal)
    } catch {
      // The whole group has already exited.
    }
  }
  signalGroup('SIGTERM')
  setTimeout(() => signalGroup('SIGKILL'), 500).unref()
}

function parseEnvelope<T>(stdout: string): Envelope<T> | null {
  try {
    const envelope: unknown = JSON.parse(stdout.split(/\r?\n/).findLast((line) => line.startsWith('{')) ?? '')
    if (envelope && typeof envelope === 'object' && 'ok' in envelope && typeof envelope.ok === 'boolean') {
      return envelope as Envelope<T>
    }
    return null
  } catch {
    return null
  }
}

function execJsonCommand<T = unknown>(
  command: string,
  args: string[],
  label: string,
  { timeoutMs = DEFAULT_TIMEOUT_MS, env }: ExecOptions = {},
): Promise<Envelope<T>> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: os.tmpdir(),
      env: { ...process.env, ...env },
      // A process group of its own lets a timeout end everything the command started.
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    const fail = (message: string) => resolve({ ok: false, error: { message } })
    const timer = setTimeout(() => {
      killTree(child)
      fail(`${label} timed out after ${timeoutMs}ms.`)
    }, timeoutMs)

    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (stdout.length < MAX_OUTPUT_CHARS) stdout += chunk
    })
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-16 * 1024)
    })
    child.on('error', (err) => {
      clearTimeout(timer)
      fail(err.message)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      const envelope = parseEnvelope<T>(stdout)
      if (envelope) resolve(envelope)
      else fail(stderr.trim().split(/\r?\n/).at(-1) || `${label} exited with code ${code ?? 'unknown'}.`)
    })
  })
}

/** Runs one command with --json. Every failure, including a crash or a timeout, comes back as an error envelope. */
export function execSidelitJson<T = unknown>(
  script: string,
  args: string[],
  options: ExecOptions = {},
): Promise<Envelope<T>> {
  return execJsonCommand<T>(process.execPath, [script, ...args, '--json'], 'sidelit', options)
}

/** Read-only external CLI source configured via `--source <name>=<path>` (never exposes `stop`). */
export function externalCliSource(name: string, commandPath: string): SessionSource {
  const run = async <T>(args: string[]): Promise<T> => {
    if (!fs.existsSync(commandPath)) {
      throw new HttpError(503, `External source "${name}" binary not found.`)
    }
    const isNodeScript = NODE_SCRIPT_EXT.test(commandPath)
    const command = isNodeScript ? process.execPath : commandPath
    const argv = isNodeScript ? [commandPath, ...args, '--json'] : [...args, '--json']
    const envelope = await execJsonCommand<T>(command, argv, `source:${name}`)
    if (envelope.ok) return envelope.result
    throw new HttpError(envelope.error.code === 'not_found' ? 404 : 502, envelope.error.message)
  }

  return {
    env: `ext:${name}`,
    list: (limit) => run<{ sessions: ListedSession[] }>(['list', '--all', '--limit', String(limit)]),
    read: (id) => run<SessionDetail>(['read', id]),
    readEvents: (id, since) => run<EventPage>(['read', id, '--events', '--since', String(since)]),
  }
}

export type SidelitRunner = ReturnType<typeof createSidelitRunner>

interface SidelitEnvironment extends SessionSource {
  quota(agent: Agent): Promise<QuotaReport>
  doctor(): Promise<DoctorReport>
}

/** Bind the CLI transport once so session consumers only deal in environment names. */
export function sidelitEnvironment(runner: SidelitRunner, distro?: string): SidelitEnvironment {
  return {
    env: distro ? `wsl:${distro}` : 'local',
    list: (limit) => runner.list(limit, distro),
    read: (id) => runner.read(id, distro),
    readEvents: (id, since) => runner.readEvents(id, since, distro),
    stop: (id) => runner.stop(id, distro),
    quota: (agent) => runner.quota(agent, distro),
    doctor: () => runner.doctor(distro),
  }
}

/** Exposes an allowlist of commands. Starting sessions and sending turns stay with their coordinator, on purpose. */
export function createSidelitRunner({
  sidelitPath,
  wslPath = null,
}: {
  sidelitPath: string | null
  wslPath?: string | null
}) {
  const quotasInFlight = new Map<string, Promise<QuotaReport>>()
  const quotaCache = new Map<string, QuotaReport>()

  const exec = <T>(args: string[], { distro, ...opts }: RunOptions = {}): Promise<Envelope<T>> => {
    const script = distro ? wslPath : sidelitPath
    if (!script || !fs.existsSync(script)) {
      const hint = 'sidelit.mjs not found. Choose an install in Settings or pass --sidelit.'
      throw new HttpError(503, distro ? 'wsl.mjs was not found next to sidelit.mjs.' : hint)
    }
    return execSidelitJson<T>(script, distro ? [distro, ...args] : args, opts)
  }

  const run = async <T>(args: string[], opts?: RunOptions): Promise<T> => {
    const envelope = await exec<T>(args, opts)
    if (envelope.ok) return envelope.result
    throw new HttpError(envelope.error.code === 'not_found' ? 404 : 502, envelope.error.message)
  }

  const probeQuota = async (agent: Agent, distro?: string): Promise<QuotaReport> => {
    const envelope = await exec<{ quotas?: QuotaReport[] }>(['quota', agent], { distro, timeoutMs: PROBE_TIMEOUT_MS })
    const report: QuotaReport = envelope.ok
      ? (envelope.result?.quotas?.[0] ?? { ok: false, error: 'Empty quota response.' })
      : { ok: false, error: envelope.error.message }
    return { ...report, missing: NOT_INSTALLED.test(report.error ?? ''), checkedAt: new Date().toISOString() }
  }

  return {
    setPaths(nextSidelit: string | null, nextWsl: string | null): void {
      if (nextSidelit !== sidelitPath || nextWsl !== wslPath) {
        quotaCache.clear()
      }
      sidelitPath = nextSidelit
      wslPath = nextWsl
    },

    /** Includes where the core config lives and what is wrong with it. */
    help: (env?: Record<string, string>) => run<{ configPath: string; configError?: string }>(['help'], { env }),

    list: (limit: number, distro?: string) =>
      run<{ sessions: ListedSession[] }>(['list', '--all', '--limit', String(limit)], { distro }),

    read: (id: string, distro?: string) => run<SessionDetail>(['read', id, '--full'], { distro }),

    readEvents: (id: string, since: number, distro?: string) =>
      run<EventPage>(['read', id, '--events', '--since', String(since)], { distro }),

    stop: (id: string, distro?: string) => run<Record<string, unknown>>(['stop', id], { distro }),

    clean: ({ days, dryRun }: { days: number; dryRun: boolean }) =>
      run<CleanReport>(['clean', '--days', String(days), ...(dryRun ? ['--dry-run'] : [])]),

    doctor: (distro?: string) => run<DoctorReport>(['doctor'], { distro, timeoutMs: PROBE_TIMEOUT_MS }),

    models: (agent?: Agent) =>
      run<{ agents: Array<AgentModelsReport & { agent: string }> }>(agent ? ['models', agent] : ['models'], {
        timeoutMs: PROBE_TIMEOUT_MS,
      }),

    getQuotaCache: (): Record<string, QuotaReport> => Object.fromEntries(quotaCache),

    /** Requests for a quota that is already being checked share its result. */
    quota(agent: Agent, distro?: string): Promise<QuotaReport> {
      const key = distro ? `wsl:${distro}:${agent}` : `local:${agent}`
      let probe = quotasInFlight.get(key)
      if (!probe) {
        probe = probeQuota(agent, distro)
          .then((report) => {
            quotaCache.set(key, report)
            return report
          })
          .finally(() => quotasInFlight.delete(key))
        quotasInFlight.set(key, probe)
      }
      return probe
    },
  }
}
