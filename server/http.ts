// Loopback-only HTTP server: serves the built UI, and a fixed set of API routes behind the security guards.
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import {
  AGENTS,
  type Capabilities,
  type DoctorCheck,
  type QuotaReport,
  type QuotaSpendLimit,
  type QuotaWindow,
  type SkillTargetId,
  type SwarmMember,
  type SwarmPlan,
  type SwarmPlanThread,
  type SwarmPost,
  type SwarmSnapshot,
} from '../shared/contract.ts'
import { readCoreConfig, writeCoreConfig } from './core-config.ts'
import { HttpError } from './errors.ts'
import { createLocalLogsService, type LocalLogsService } from './local-logs/service.ts'
import { loadModelsCache, mergeModelsCache } from './models-cache.ts'
import {
  generateToken,
  hasValidBearer,
  isAllowedHost,
  isAllowedOrigin,
  readJsonBody,
  responseHeaders,
} from './security.ts'
import {
  createSessionService,
  projectDetail,
  projectPage,
  redactConversationLinks,
  type SessionSource,
} from './sessions.ts'
import { loadSettings, saveSettings } from './settings.ts'
import { type SidelitRunner, type SkillAction, sidelitEnvironment } from './sidelit.ts'

// Works from compiled dist/server/http.js (../client) and source server/http.ts (../dist/client).
const DIST =
  [path.resolve(import.meta.dirname, '../client'), path.resolve(import.meta.dirname, '../dist/client')].find((dir) =>
    fs.existsSync(path.join(dir, 'index.html')),
  ) ?? path.resolve(import.meta.dirname, '../dist/client')

const SESSION_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/i
const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_CLEAN_DAYS = 3650
const DOCTOR_PROBES = new Set(['auth', 'handshake'])
const WRITE_BOUNDARIES = new Set(['workspace-sandbox', 'auto-mode', 'unrestricted'])
const SKILL_TARGETS = new Set<SkillTargetId>(['claude', 'agents'])
const SKILL_ACTIONS = new Set<SkillAction>(['install', 'update', 'uninstall'])
const SWARM_ROLES = new Set<SwarmMember['role']>(['coordinator', 'worker'])

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
}

/** `id` is the session named in the path, already checked. */
interface ApiRequest {
  id: string
  query: URLSearchParams
  body: Record<string, unknown>
}

type Handler = (request: ApiRequest) => unknown

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function bool(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

function nonNegInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined
}

function boundStr(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== 'string') return undefined
  return value.length > maxChars ? value.slice(0, maxChars) : value
}

function projectSwarmPlan(raw: unknown): SwarmPlan | undefined {
  if (!isRecord(raw)) return undefined
  const goalTitle = boundStr(raw.goalTitle, 512)
  if (!goalTitle) return undefined
  const goalLine = boundStr(raw.goalLine, 1024)
  const tasks: Record<string, string> = {}
  if (isRecord(raw.tasks)) {
    for (const [k, v] of Object.entries(raw.tasks)) {
      const key = boundStr(k, 128)
      const val = boundStr(v, 1024)
      if (key && val !== undefined) tasks[key] = val
    }
  }
  const threads: SwarmPlanThread[] = Array.isArray(raw.threads)
    ? raw.threads.flatMap((entry): SwarmPlanThread[] => {
        if (!isRecord(entry)) return []
        const id = boundStr(entry.id, 128)
        const title = boundStr(entry.title, 512)
        if (!id || !title) return []
        const goal = boundStr(entry.goal, 1024)
        const threadTasks = Array.isArray(entry.tasks)
          ? entry.tasks.map((t) => boundStr(t, 128)).filter((t): t is string => Boolean(t))
          : []
        return [{ id, title, ...(goal !== undefined && { goal }), tasks: threadTasks }]
      })
    : []
  return { goalTitle, ...(goalLine !== undefined && { goalLine }), tasks, threads }
}

function projectSwarmMember(raw: unknown): SwarmMember | null {
  if (!isRecord(raw)) return null
  const name = boundStr(raw.name, 128)
  const role =
    typeof raw.role === 'string' && SWARM_ROLES.has(raw.role as SwarmMember['role'])
      ? (raw.role as SwarmMember['role'])
      : undefined
  if (!name || !role) return null
  const rawSelfKey = boundStr(raw.selfKey, 64)
  const selfKey = rawSelfKey && !CANONICAL_UUID.test(rawSelfKey) ? rawSelfKey : undefined
  const model = boundStr(raw.model, 256)
  const phase = boundStr(raw.phase, 64)
  const wakeMode = boundStr(raw.wakeMode, 64)
  const waitSince = nonNegInt(raw.waitSince)
  const lastReadSeq = nonNegInt(raw.lastReadSeq)
  const killed = bool(raw.killed)
  return {
    name,
    role,
    ...(selfKey !== undefined && { selfKey }),
    ...(model !== undefined && { model }),
    ...(phase !== undefined && { phase }),
    ...(wakeMode !== undefined && { wakeMode }),
    ...(waitSince !== undefined && { waitSince }),
    ...(lastReadSeq !== undefined && { lastReadSeq }),
    ...(killed !== undefined && { killed }),
  }
}

function projectSwarmPost(raw: unknown): SwarmPost | null {
  if (!isRecord(raw)) return null
  const seq = nonNegInt(raw.seq)
  const agent = boundStr(raw.agent, 128)
  if (seq === undefined || !agent || typeof raw.text !== 'string') return null
  const redacted = redactConversationLinks(raw.text)
  const text = redacted.length > 32768 ? redacted.slice(0, 32768) : redacted
  const time = boundStr(raw.time, 64)
  return { seq, agent, text, ...(time !== undefined && { time }) }
}

function projectSwarmSnapshot(raw: SwarmSnapshot | null): SwarmSnapshot | null {
  const source: unknown = raw
  if (!isRecord(source)) return null
  const title = boundStr(source.title, 512)
  const plan = projectSwarmPlan(source.plan)
  const members = Array.isArray(source.members)
    ? source.members.map(projectSwarmMember).filter((m): m is SwarmMember => m !== null)
    : []
  const posts = Array.isArray(source.posts)
    ? source.posts.map(projectSwarmPost).filter((p): p is SwarmPost => p !== null)
    : []
  return {
    ...(title !== undefined && { title }),
    ...(plan !== undefined && { plan }),
    members,
    posts,
  }
}

function projectQuotaWindow(raw: unknown): QuotaWindow | null {
  if (!isRecord(raw)) return null
  const label = str(raw.label)
  if (!label) return null
  const usedPercent = num(raw.usedPercent)
  const leftPercent = num(raw.leftPercent)
  const remaining = num(raw.remaining)
  const scope = str(raw.scope)
  const severity = str(raw.severity)
  const active = bool(raw.active)
  const resetsAt = str(raw.resetsAt)
  return {
    label,
    ...(usedPercent !== undefined && { usedPercent }),
    ...(leftPercent !== undefined && { leftPercent }),
    ...(remaining !== undefined && { remaining }),
    ...(scope !== undefined && { scope }),
    ...(severity !== undefined && { severity }),
    ...(active !== undefined && { active }),
    ...(resetsAt !== undefined && { resetsAt }),
  }
}

function projectQuotaCredits(raw: unknown): QuotaReport['credits'] | undefined {
  if (!isRecord(raw)) return undefined
  const balance = num(raw.balance)
  const unlimited = bool(raw.unlimited)
  const unit = str(raw.unit)
  const used = num(raw.used)
  const limit = num(raw.limit)
  const usedPercent = num(raw.usedPercent)
  const limitReached = bool(raw.limitReached)
  const resetsAt = str(raw.resetsAt)
  const out = {
    ...(balance !== undefined && { balance }),
    ...(unlimited !== undefined && { unlimited }),
    ...(unit !== undefined && { unit }),
    ...(used !== undefined && { used }),
    ...(limit !== undefined && { limit }),
    ...(usedPercent !== undefined && { usedPercent }),
    ...(limitReached !== undefined && { limitReached }),
    ...(resetsAt !== undefined && { resetsAt }),
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function projectQuotaSpendLimit(raw: unknown): QuotaSpendLimit | undefined {
  if (!isRecord(raw)) return undefined
  const unit = str(raw.unit)
  if (!unit) return undefined
  const used = num(raw.used)
  const limit = num(raw.limit)
  const unlimited = bool(raw.unlimited)
  const usedPercent = num(raw.usedPercent)
  const limitReached = bool(raw.limitReached)
  const resetsAt = str(raw.resetsAt)
  return {
    unit,
    ...(used !== undefined && { used }),
    ...(limit !== undefined && { limit }),
    ...(unlimited !== undefined && { unlimited }),
    ...(usedPercent !== undefined && { usedPercent }),
    ...(limitReached !== undefined && { limitReached }),
    ...(resetsAt !== undefined && { resetsAt }),
  }
}

function projectQuotaReport(raw: QuotaReport): QuotaReport {
  const source: unknown = raw
  if (!isRecord(source)) return { ok: false, error: 'Malformed quota report.' }
  const windows = Array.isArray(source.windows)
    ? source.windows.map(projectQuotaWindow).filter((w): w is QuotaWindow => w !== null)
    : undefined
  const credits = projectQuotaCredits(source.credits)
  const spendLimit = projectQuotaSpendLimit(source.spendLimit)
  const missing = bool(source.missing)
  const plan = str(source.plan)
  const workspace = str(source.workspace)
  const note = str(source.note)
  const error = str(source.error)
  const checkedAt = str(source.checkedAt)
  return {
    ok: source.ok === true,
    ...(missing !== undefined && { missing }),
    ...(plan !== undefined && { plan }),
    ...(workspace !== undefined && { workspace }),
    ...(windows !== undefined && { windows }),
    ...(credits !== undefined && { credits }),
    ...(spendLimit !== undefined && { spendLimit }),
    ...(note !== undefined && { note }),
    ...(error !== undefined && { error }),
    ...(checkedAt !== undefined && { checkedAt }),
  }
}

function projectDoctorCheck(raw: unknown): DoctorCheck | null {
  if (!isRecord(raw)) return null
  const check = str(raw.check)
  if (!check || typeof raw.ok !== 'boolean') return null
  const agent = str(raw.agent)
  const version = str(raw.version)
  const probe =
    typeof raw.probe === 'string' && DOCTOR_PROBES.has(raw.probe) ? (raw.probe as DoctorCheck['probe']) : undefined
  const writeBoundary =
    typeof raw.writeBoundary === 'string' && WRITE_BOUNDARIES.has(raw.writeBoundary)
      ? (raw.writeBoundary as DoctorCheck['writeBoundary'])
      : undefined
  const status = str(raw.status)
  const warning = str(raw.warning)
  const filePath = str(raw.path)
  const file = str(raw.file)
  const dir = str(raw.dir)
  const problem = str(raw.problem)
  const fix = str(raw.fix)
  return {
    check,
    ok: raw.ok,
    ...(agent !== undefined && { agent }),
    ...(version !== undefined && { version }),
    ...(probe !== undefined && { probe }),
    ...(writeBoundary !== undefined && { writeBoundary }),
    ...(status !== undefined && { status }),
    ...(warning !== undefined && { warning }),
    ...(filePath !== undefined && { path: filePath }),
    ...(file !== undefined && { file }),
    ...(dir !== undefined && { dir }),
    ...(problem !== undefined && { problem }),
    ...(fix !== undefined && { fix }),
  }
}

function projectQuotaCache(cache: Record<string, QuotaReport>): Record<string, QuotaReport> {
  const projected: Record<string, QuotaReport> = {}
  for (const [key, report] of Object.entries(cache)) {
    projected[key] = projectQuotaReport(report)
  }
  return projected
}

function sendJson(res: http.ServerResponse, status: number, payload: object): void {
  res.writeHead(status, responseHeaders('application/json; charset=utf-8'))
  res.end(JSON.stringify(payload))
}

function sendAsset(res: http.ServerResponse, pathname: string): void {
  const file = path.join(DIST, pathname === '/' ? 'index.html' : pathname)
  const type = MIME[path.extname(file)]
  if (!type || !file.startsWith(DIST + path.sep) || !fs.statSync(file, { throwIfNoEntry: false })?.isFile()) {
    throw pathname === '/'
      ? new HttpError(500, 'index.html missing. Run npm run build first.')
      : new HttpError(404, 'Not found.')
  }
  const content = fs.readFileSync(file)
  res.writeHead(200, responseHeaders(type, true))
  res.end(content)
}

function sessionId(encoded: string): string {
  try {
    const id = decodeURIComponent(encoded)
    if (SESSION_ID.test(id)) return id
  } catch {}
  throw new HttpError(400, 'Invalid session id.')
}

function mapTranscriptError(err: unknown): never {
  if (err instanceof HttpError) throw err
  const message = err instanceof Error ? err.message : String(err)
  if (/not found|ENOENT/i.test(message)) throw new HttpError(404, message)
  if (/refusing to read/i.test(message)) throw new HttpError(403, message)
  throw new HttpError(502, message)
}

export function createAppServer({
  runner,
  engineVersion = '0.0.0',
  externalSources = [],
  localLogs = createLocalLogsService(),
  disableLocalLogs = false,
  settingsHome,
  token = generateToken(),
}: {
  runner: SidelitRunner
  engineVersion?: string
  externalSources?: SessionSource[]
  localLogs?: LocalLogsService
  disableLocalLogs?: boolean
  settingsHome?: string
  token?: string
}) {
  const local = sidelitEnvironment(runner)
  const enabledTargets = () => (process.platform === 'win32' ? loadSettings(settingsHome).settings.wslDistros : [])
  const sidelitSources = () => [local, ...enabledTargets().map(({ distro }) => sidelitEnvironment(runner, distro))]
  const sources = (): SessionSource[] => [...sidelitSources(), ...externalSources]
  const localLogsEnabled = (): boolean => !disableLocalLogs && loadSettings(settingsHome).settings.localLogs === true
  const sessions = createSessionService(sources, {
    getNativeSessions: () => (localLogsEnabled() ? localLogs.getNativeSessions(enabledTargets()) : []),
    getArchivedSelfKeys: () => (localLogsEnabled() ? (localLogs.getArchivedSelfKeys?.(enabledTargets()) ?? []) : []),
    getShellLinks: () => (localLogsEnabled() ? (localLogs.getShellLinks?.(enabledTargets()) ?? []) : []),
  })
  const capabilities = (): Capabilities => {
    const { settings } = loadSettings(settingsHome)
    return {
      localLogs: disableLocalLogs ? 'locked' : settings.localLogs ? 'on' : 'off',
      coreSettings: runner.hasCore?.() ?? true,
      externalSources: externalSources.map((source) => source.env),
    }
  }
  let boundPort = 0

  /** Accept only enabled session sources (local, enabled WSL, and CLI-registered external sources). */
  const sourceOf = (env: unknown = 'local'): SessionSource => {
    const source = sources().find((candidate) => candidate.env === env)
    if (!source) throw new HttpError(403, 'Environment is not enabled in settings.')
    return source
  }

  /** Quota and Doctor belong strictly to local and enabled WSL sidelit environments. */
  const sidelitSourceOf = (env: unknown = 'local') => {
    if (env === local.env) return local
    const source = sidelitSources().find((candidate) => candidate.env === env)
    if (!source) throw new HttpError(403, 'Environment is not enabled in settings.')
    return source
  }

  const readNative = async (id: string) => {
    if (!localLogsEnabled()) throw new HttpError(403, 'Local log reading is disabled.')
    try {
      return await localLogs.readTranscript(id, enabledTargets())
    } catch (err) {
      return mapTranscriptError(err)
    }
  }

  const readNativeSwarm = async (id: string) => {
    if (!localLogsEnabled()) throw new HttpError(403, 'Local log reading is disabled.')
    if (!id.startsWith('nat-')) return null
    try {
      return projectSwarmSnapshot(await localLogs.readSwarm(id, enabledTargets()))
    } catch (err) {
      return mapTranscriptError(err)
    }
  }

  /** `:id` stands for a session. */
  const routes: Record<string, Handler> = {
    'GET /api/bootstrap': () => {
      const { settings, path: settingsPath, loadError } = loadSettings(settingsHome)
      return {
        platform: process.platform,
        capabilities: capabilities(),
        settings,
        settingsPath,
        engineVersion,
        settingsError: loadError,
        quotaCache: projectQuotaCache(runner.getQuotaCache()),
        modelsCache: loadModelsCache(settingsHome),
      }
    },
    'GET /api/sessions': () => sessions.list(),
    'GET /api/sessions/:id': async ({ id, query }) => {
      if (id.startsWith('nat-')) return projectDetail((await readNative(id)).detail)
      return projectDetail(await sourceOf(query.get('env') ?? undefined).read(id))
    },
    'GET /api/sessions/:id/events': async ({ id, query }) => {
      const since = Number(query.get('since') ?? 0)
      if (!Number.isInteger(since) || since < 0) throw new HttpError(400, 'since must be a non-negative integer.')
      if (id.startsWith('nat-')) {
        const { events } = await readNative(id)
        const slice = since < events.length ? events.slice(since) : []
        const projected = projectPage({ events: slice, nextSeq: events.length })
        return { events: projected.events, nextSeq: events.length, more: false }
      }
      return projectPage(await sourceOf(query.get('env') ?? undefined).readEvents(id, since))
    },
    'GET /api/sessions/:id/swarm': ({ id }) => readNativeSwarm(id),
    'GET /api/usage': ({ query }) => {
      if (!localLogsEnabled()) {
        return { enabled: false, scanning: false, snapshot: null }
      }
      const refresh = query.get('refresh') === '1' || query.get('refresh') === 'true'
      return localLogs.getUsage(refresh, enabledTargets())
    },
    'GET /api/skill': () => runner.getSkillStatus(),
    'POST /api/skill': ({ body }) => {
      if (body.confirm !== true) throw new HttpError(400, 'Skill changes require { "confirm": true }.')
      if (typeof body.target !== 'string' || !SKILL_TARGETS.has(body.target as SkillTargetId)) {
        throw new HttpError(400, 'target must be "claude" or "agents".')
      }
      if (typeof body.action !== 'string' || !SKILL_ACTIONS.has(body.action as SkillAction)) {
        throw new HttpError(400, 'action must be "install", "update", or "uninstall".')
      }
      if (typeof body.stamp !== 'string' || !body.stamp.trim()) {
        throw new HttpError(400, 'stamp must be a non-empty string.')
      }
      return runner.runSkillAction({
        target: body.target as SkillTargetId,
        action: body.action as SkillAction,
        stamp: body.stamp.trim(),
      })
    },
    'GET /api/quota': async ({ query }) => {
      const agent = AGENTS.find((name) => name === query.get('agent'))
      if (!agent) throw new HttpError(400, `agent must be one of: ${AGENTS.join(', ')}.`)
      return projectQuotaReport(await sidelitSourceOf(query.get('env') ?? undefined).quota(agent))
    },
    'POST /api/doctor': async ({ body }) => {
      const { checks } = await sidelitSourceOf(body.env).doctor()
      const projected = Array.isArray(checks)
        ? checks.map(projectDoctorCheck).filter((item): item is DoctorCheck => item !== null)
        : []
      return { checks: projected, checkedAt: new Date().toISOString() }
    },
    'POST /api/clean': ({ body: { days = 30, dryRun = true, confirm } }) => {
      if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > MAX_CLEAN_DAYS) {
        throw new HttpError(400, `days must be an integer between 1 and ${MAX_CLEAN_DAYS}.`)
      }
      if (dryRun === false && confirm !== true) {
        throw new HttpError(400, 'Live clean requires { "dryRun": false, "confirm": true }.')
      }
      return runner.clean({ days, dryRun: dryRun !== false })
    },
    'GET /api/core-config': () => readCoreConfig(runner),
    'PUT /api/core-config': ({ body }) => writeCoreConfig(runner, body),
    'POST /api/models/sync': async ({ body }) => {
      const requested = body.agent === undefined ? undefined : AGENTS.find((name) => name === body.agent)
      if (body.agent !== undefined && !requested) {
        throw new HttpError(400, `agent must be one of: ${AGENTS.join(', ')}.`)
      }
      const { agents = [] } = await runner.models(requested)
      return mergeModelsCache(agents, settingsHome)
    },
    'PUT /api/settings': async ({ body }) => {
      const { settings, path: settingsPath } = saveSettings(body, settingsHome)
      await localLogs.onSettingsChanged({
        localLogs: !disableLocalLogs && settings.localLogs === true,
        wslDistros: process.platform === 'win32' ? settings.wslDistros : [],
      })
      return {
        capabilities: capabilities(),
        settings,
        settingsPath,
        engineVersion,
      }
    },
  }

  const handle = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    if (!isAllowedHost(req.headers.host, boundPort)) throw new HttpError(403, 'Invalid Host header.')
    const url = URL.parse(req.url ?? '/', `http://127.0.0.1:${boundPort}`)
    if (!url) throw new HttpError(400, 'Malformed request URL.')
    const { method = 'GET' } = req
    const readsOnly = method === 'GET' || method === 'HEAD'

    // The UI itself holds no secrets, so it loads before the page can present its token.
    if (!url.pathname.startsWith('/api/')) {
      if (!readsOnly) throw new HttpError(405, 'Method not allowed.')
      return sendAsset(res, url.pathname)
    }

    if (!hasValidBearer(req.headers.authorization, token)) {
      throw new HttpError(401, 'Unauthorized. Open the launch URL containing the session token.')
    }
    if (!readsOnly && !isAllowedOrigin(req.headers.origin, boundPort)) {
      throw new HttpError(403, 'Forbidden Origin header.')
    }

    const [prefix, id] = url.pathname.match(/^\/api\/sessions\/([^/]+)/) ?? []
    const route = prefix ? `/api/sessions/:id${url.pathname.slice(prefix.length)}` : url.pathname
    const handler = routes[`${method} ${route}`]
    if (!handler) throw new HttpError(404, 'API route not found.')
    const result = await handler({
      id: id ? sessionId(id) : '',
      query: url.searchParams,
      body: readsOnly ? {} : await readJsonBody(req),
    })
    sendJson(res, 200, { ok: true, result })
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      if (res.headersSent) {
        res.destroy()
        return
      }
      const status = err instanceof HttpError ? err.status : 500
      const message = err instanceof Error ? err.message : String(err)
      sendJson(res, status, { ok: false, error: message })
    })
  })

  return {
    server,
    /** Binds strictly to 127.0.0.1. `port` 0 picks a free one. */
    start(port = 0): Promise<{ port: number; url: string }> {
      return new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, '127.0.0.1', () => {
          server.off('error', reject)
          boundPort = (server.address() as AddressInfo).port
          resolve({ port: boundPort, url: `http://127.0.0.1:${boundPort}/#token=${token}` })
        })
      })
    },
    async close(): Promise<void> {
      await localLogs.close?.()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}
