// The only module that runs sidelit.mjs, wsl.mjs, and tools/install.mjs: fixed commands in, plain --json results or HttpErrors out.
import { type ChildProcess, spawn } from 'node:child_process'
import crypto from 'node:crypto'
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
  SkillStatusPayload,
  SkillTargetId,
  SkillTargetStatus,
  TurnSummary,
} from '../shared/contract.ts'
import { boundStr, isRecord, projectContext, projectUsage, redactConversationLinks, safeTurnNumber } from './dto.ts'
import { HttpError } from './errors.ts'
import { identityDigest, SESSION_ID_RE } from './identity.ts'
import { type SessionSource, truncateBrief } from './sessions.ts'

const DEFAULT_TIMEOUT_MS = 20_000
/** Quota and Doctor start every vendor CLI, which takes its time. */
const PROBE_TIMEOUT_MS = 35_000
const MAX_OUTPUT_CHARS = 16 * 1024 * 1024
const READ_TURNS_CHUNK = 80
const BRIEF_ID_RE = /^[0-9a-f]{16}$/
const NOT_INSTALLED = /not found on PATH|not installed/i
const NODE_SCRIPT_EXT = /\.(?:m?js|cjs|ts)$/i
const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

export const EXTERNAL_SOURCE_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/i

export type SkillAction = 'install' | 'update' | 'uninstall'

export type Envelope<T = unknown> = { ok: true; result: T } | { ok: false; error: { code?: string; message: string } }

interface ExecOptions {
  timeoutMs?: number
  env?: Record<string, string>
}

interface RunOptions extends ExecOptions {
  distro?: string
}

interface InstallerStatusTarget {
  folder: string
  path: string
  state: 'absent' | 'installed' | 'linked' | 'blocked'
  installedVersion?: string
  stamp: string
  reason?: string
}

interface InstallerStatusResult {
  bundledVersion: string
  targets: InstallerStatusTarget[]
}

function pathKey(dir: string): string {
  const resolved = path.resolve(dir)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function resolveSkillFolder(target: SkillTargetId): string {
  const skillsHome = process.env.SIDELIT_WEB_SKILLS_HOME?.trim()
  if (skillsHome) {
    return path.resolve(skillsHome, target === 'claude' ? '.claude' : '.agents', 'skills')
  }
  if (target === 'claude') {
    return path.resolve(process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(os.homedir(), '.claude'), 'skills')
  }
  return path.resolve(os.homedir(), '.agents', 'skills')
}

export function compareSemver(a: string, b: string): number | null {
  const ma = SEMVER.exec(a.trim())
  const mb = SEMVER.exec(b.trim())
  if (!ma || !mb) return null
  for (let i = 1; i <= 3; i += 1) {
    const diff = Number(ma[i]) - Number(mb[i])
    if (diff !== 0) return Math.sign(diff)
  }
  const preA = ma[4]
  const preB = mb[4]
  if (!preA && !preB) return 0
  if (!preA) return 1
  if (!preB) return -1
  const partsA = preA.split('.')
  const partsB = preB.split('.')
  for (let i = 0; i < Math.max(partsA.length, partsB.length); i += 1) {
    const pa = partsA[i]
    const pb = partsB[i]
    if (pa === undefined) return -1
    if (pb === undefined) return 1
    if (pa === pb) continue
    const numA = /^\d+$/.test(pa)
    const numB = /^\d+$/.test(pb)
    if (numA && numB) return Math.sign(Number(pa) - Number(pb))
    if (numA) return -1
    if (numB) return 1
    return pa < pb ? -1 : 1
  }
  return 0
}

function refineSkillState(
  state: InstallerStatusTarget['state'],
  installedVersion: string | undefined,
  bundledVersion: string,
): SkillTargetStatus['state'] {
  if (state !== 'installed') return state
  if (!installedVersion) return 'outdated'
  const cmp = compareSemver(installedVersion, bundledVersion)
  if (cmp === null || cmp < 0) return 'outdated'
  if (cmp > 0) return 'newer'
  return 'installed'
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

function assertSessionId(id: string): string {
  if (!SESSION_ID_RE.test(id)) throw new HttpError(400, 'Invalid session id.')
  return id
}

function nonNegInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined
}

function projectTurnSummary(raw: unknown): TurnSummary | null {
  if (!isRecord(raw)) return null
  const n = safeTurnNumber(raw.n)
  const startedAt = boundStr(raw.startedAt, 64)
  if (n === undefined || n < 1 || !startedAt) return null
  const endedAt = boundStr(raw.endedAt, 64)
  const outcome = boundStr(raw.outcome, 64)
  const kind = boundStr(raw.kind, 128)
  const tools = nonNegInt(raw.tools) ?? 0
  const rawFailedTools = nonNegInt(raw.failedTools)
  const failedTools = rawFailedTools && rawFailedTools > 0 ? rawFailedTools : undefined
  const usage = projectUsage(raw.usage)
  const context = projectContext(raw.context)
  const model = boundStr(raw.model, 256)
  const rawBrief = typeof raw.brief === 'string' ? redactConversationLinks(raw.brief.trim()) : ''
  const brief = rawBrief ? truncateBrief(rawBrief) : undefined
  const briefId = brief
    ? typeof raw.briefId === 'string' && BRIEF_ID_RE.test(raw.briefId)
      ? raw.briefId
      : crypto.hash('sha256', rawBrief).slice(0, 16)
    : undefined

  return {
    n,
    startedAt,
    ...(endedAt && { endedAt }),
    ...(outcome && { outcome }),
    ...(kind && { kind }),
    tools,
    ...(failedTools !== undefined && { failedTools }),
    ...(usage && { usage }),
    ...(context && { context }),
    ...(model && { model }),
    ...(brief && { brief, briefId }),
  }
}

/** Converts raw CLI `nativeId` into a server-safe `selfKey` digest and strips `nativeId` before leaving the transport. */
function normalizeListedSession(raw: ListedSession & { nativeId?: unknown }): ListedSession {
  const { nativeId, ...rest } = raw
  if (typeof rest.selfKey === 'string' && rest.selfKey) return rest
  if (typeof nativeId === 'string' && nativeId.length > 0) {
    return { ...rest, selfKey: identityDigest(nativeId) }
  }
  return rest
}

/** Read-only external CLI source configured via `--source <name>=<path>`. */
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
    list: async (limit) => {
      const result = await run<{ sessions: Array<ListedSession & { nativeId?: unknown }> }>([
        'list',
        '--all',
        '--limit',
        String(limit),
      ])
      return {
        sessions: Array.isArray(result?.sessions) ? result.sessions.map(normalizeListedSession) : [],
      }
    },
    read: async (id) => run<SessionDetail>(['read', assertSessionId(id)]),
    readEvents: async (id, since) =>
      run<EventPage>(['read', assertSessionId(id), '--events', '--since', String(since)]),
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
    readTurns: (ids) => runner.readTurns(ids, distro),
    quota: (agent) => runner.quota(agent, distro),
    doctor: () => runner.doctor(distro),
  }
}

/** Exposes an allowlist of commands. Starting sessions and sending turns stay with their coordinator, on purpose. */
export function createSidelitRunner({
  sidelitPath,
  wslPath = null,
  packageRoot = null,
  installScriptPath,
}: {
  sidelitPath: string | null
  wslPath?: string | null
  packageRoot?: string | null
  installScriptPath?: string | null
}) {
  const quotasInFlight = new Map<string, Promise<QuotaReport>>()
  const quotaCache = new Map<string, QuotaReport>()
  const turnsUnsupported = new Set<string>()

  const exec = <T>(args: string[], { distro, ...opts }: RunOptions = {}): Promise<Envelope<T>> => {
    const script = distro ? wslPath : sidelitPath
    if (!script || !fs.existsSync(script)) {
      const hint = 'sidelit.mjs not found. Reinstall sidelit-web or pass --sidelit.'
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
    return {
      ...report,
      missing: report.errorCode === 'not_installed' || NOT_INSTALLED.test(report.error ?? ''),
      checkedAt: new Date().toISOString(),
    }
  }

  const requireInstallScript = (): string => {
    const candidate =
      installScriptPath !== undefined
        ? installScriptPath
        : packageRoot
          ? path.join(packageRoot, 'tools', 'install.mjs')
          : null
    if (!candidate || !fs.existsSync(candidate)) {
      throw new HttpError(503, 'sidelit skill installer (tools/install.mjs) was not found.')
    }
    return candidate
  }

  const getSkillStatus = async (): Promise<SkillStatusPayload> => {
    const installScript = requireInstallScript()
    const claudeFolder = resolveSkillFolder('claude')
    const agentsFolder = resolveSkillFolder('agents')
    const claudeKey = pathKey(claudeFolder)
    const agentsKey = pathKey(agentsFolder)
    const statusArgs =
      claudeKey === agentsKey
        ? [installScript, '--to', claudeFolder, '--status', '--json']
        : [installScript, '--to', claudeFolder, '--to', agentsFolder, '--status', '--json']
    const envelope = await execJsonCommand<InstallerStatusResult>(process.execPath, statusArgs, 'sidelit-install')
    if (!envelope.ok) throw new HttpError(502, envelope.error.message)
    const { bundledVersion = '', targets: rawTargets = [] } = envelope.result ?? {}
    const used = new Set<SkillTargetId>()
    const targets: SkillTargetStatus[] = rawTargets.map((entry, index) => {
      const entryKey = pathKey(entry.folder)
      let id: SkillTargetId
      if (entryKey === claudeKey && !used.has('claude')) id = 'claude'
      else if (entryKey === agentsKey && !used.has('agents')) id = 'agents'
      else id = index === 0 && !used.has('claude') ? 'claude' : 'agents'
      used.add(id)
      return {
        id,
        folder: entry.folder,
        path: entry.path,
        state: refineSkillState(entry.state, entry.installedVersion, bundledVersion),
        ...(entry.installedVersion !== undefined && { installedVersion: entry.installedVersion }),
        stamp: entry.stamp,
        ...(entry.reason !== undefined && { reason: entry.reason }),
      }
    })
    return { bundledVersion, targets }
  }

  const runSkillAction = async ({
    target,
    action,
    stamp,
  }: {
    target: SkillTargetId
    action: SkillAction
    stamp: string
  }): Promise<SkillStatusPayload> => {
    const installScript = requireInstallScript()
    const folder = resolveSkillFolder(target)
    if (action === 'install' || action === 'update') {
      const current = await getSkillStatus()
      const existing = current.targets.find((entry) => entry.id === target)
      if (existing?.state === 'newer') {
        throw new HttpError(400, 'Installed sidelit skill is newer than the bundled version; refusing to downgrade.')
      }
    }
    const args = [
      installScript,
      '--to',
      folder,
      ...(action === 'uninstall' ? ['--uninstall'] : []),
      '--expect-stamp',
      stamp,
      '--json',
    ]
    const envelope = await execJsonCommand(process.execPath, args, 'sidelit-install')
    if (!envelope.ok) {
      const { code, message } = envelope.error
      if (code === 'conflict') throw new HttpError(409, message)
      if (code === 'blocked' || code === 'usage') throw new HttpError(400, message)
      throw new HttpError(502, message)
    }
    return getSkillStatus()
  }

  return {
    /** Includes where the core config lives and what is wrong with it. */
    help: (env?: Record<string, string>) => run<{ configPath: string; configError?: string }>(['help'], { env }),

    list: async (limit: number, distro?: string) => {
      const result = await run<{ sessions: Array<ListedSession & { nativeId?: unknown }> }>(
        ['list', '--all', '--limit', String(limit)],
        { distro },
      )
      return {
        sessions: Array.isArray(result?.sessions) ? result.sessions.map(normalizeListedSession) : [],
      }
    },

    read: async (id: string, distro?: string) =>
      run<SessionDetail>(['read', assertSessionId(id), '--full'], { distro }),

    readEvents: async (id: string, since: number, distro?: string) =>
      run<EventPage>(['read', assertSessionId(id), '--events', '--since', String(since)], { distro }),

    async readTurns(ids: string[], distro?: string): Promise<Map<string, TurnSummary[]> | null> {
      const uniqueIds = [...new Set(ids.filter((id) => SESSION_ID_RE.test(id)))]
      if (uniqueIds.length === 0) return new Map()
      const targetKey = distro ? `wsl:${distro}` : 'local'
      if (turnsUnsupported.has(targetKey)) return null
      const turnsById = new Map<string, TurnSummary[]>()
      for (let i = 0; i < uniqueIds.length; i += READ_TURNS_CHUNK) {
        const chunk = uniqueIds.slice(i, i + READ_TURNS_CHUNK)
        const envelope = await exec<{ sessions?: Array<{ id?: unknown; turns?: unknown }> }>(
          ['read', ...chunk, '--turns'],
          { distro },
        )
        if (!envelope.ok) {
          if (envelope.error.code === 'usage') {
            turnsUnsupported.add(targetKey)
            return null
          }
          throw new HttpError(envelope.error.code === 'not_found' ? 404 : 502, envelope.error.message)
        }
        const entries = Array.isArray(envelope.result?.sessions) ? envelope.result.sessions : []
        for (const entry of entries) {
          if (!isRecord(entry) || typeof entry.id !== 'string' || !SESSION_ID_RE.test(entry.id)) continue
          const turns = Array.isArray(entry.turns)
            ? entry.turns.map(projectTurnSummary).filter((turn): turn is TurnSummary => turn !== null)
            : []
          turnsById.set(entry.id, turns)
        }
      }
      return turnsById
    },

    clean: ({ days, dryRun }: { days: number; dryRun: boolean }) =>
      run<CleanReport>(['clean', '--days', String(days), ...(dryRun ? ['--dry-run'] : [])]),

    doctor: (distro?: string) => run<DoctorReport>(['doctor'], { distro, timeoutMs: PROBE_TIMEOUT_MS }),

    models: (agent?: Agent) =>
      run<{ agents: Array<AgentModelsReport & { agent: string }> }>(agent ? ['models', agent] : ['models'], {
        timeoutMs: PROBE_TIMEOUT_MS,
      }),

    getSkillStatus,
    runSkillAction,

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
