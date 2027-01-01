// Loopback-only HTTP server: serves the built UI, and a fixed set of API routes behind the security guards.
import { AsyncLocalStorage } from 'node:async_hooks'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import {
  AGENTS,
  type Capabilities,
  type DoctorCheck,
  type SkillTargetId,
  type WebSettings,
} from '../shared/contract.ts'
import { readCoreConfig, writeCoreConfig } from './core-config.ts'
import {
  projectDetail,
  projectDoctorCheck,
  projectPage,
  projectQuotaCache,
  projectQuotaReport,
  projectSwarmSnapshot,
  sanitizeErrorMessage,
} from './dto.ts'
import { HttpError } from './errors.ts'
import { publicIdOf, SESSION_ID_RE } from './identity.ts'
import { LocalLogsError } from './local-logs/errors.ts'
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
import { createSessionService, type SessionSource } from './sessions.ts'
import { loadSettings, saveSettings } from './settings.ts'
import { type SidelitRunner, type SkillAction, sidelitEnvironment } from './sidelit.ts'

// Works from compiled dist/server/http.js (../client) and source server/http.ts (../dist/client).
const DIST =
  [path.resolve(import.meta.dirname, '../client'), path.resolve(import.meta.dirname, '../dist/client')].find((dir) =>
    fs.existsSync(path.join(dir, 'index.html')),
  ) ?? path.resolve(import.meta.dirname, '../dist/client')

const MAX_CLEAN_DAYS = 3650
const SKILL_TARGETS = new Set<SkillTargetId>(['claude', 'agents'])
const SKILL_ACTIONS = new Set<SkillAction>(['install', 'update', 'uninstall'])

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
    if (SESSION_ID_RE.test(id)) return id
  } catch {}
  throw new HttpError(400, 'Invalid session id.')
}

function mapTranscriptError(err: unknown): never {
  if (err instanceof HttpError) throw err
  const isFsError = !(err instanceof LocalLogsError) && typeof err === 'object' && err !== null && 'path' in err
  const code =
    err instanceof LocalLogsError
      ? err.code
      : typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string'
        ? err.code
        : undefined
  const message = err instanceof Error ? err.message : String(err)
  if (isFsError) {
    if (code === 'ENOENT' || /ENOENT/i.test(message)) throw new HttpError(404, 'Transcript file not found.')
    if (code === 'EACCES' || code === 'EPERM') throw new HttpError(403, 'Transcript file could not be read.')
    throw new HttpError(502, 'Transcript file could not be read.')
  }
  if (code === 'not_found') throw new HttpError(404, message)
  if (code === 'forbidden') throw new HttpError(403, message)
  if (code === 'bad_request') throw new HttpError(400, message)
  if (code === 'ENOENT' || /ENOENT/i.test(message)) throw new HttpError(404, 'Transcript file not found.')
  throw new HttpError(502, message)
}

export function createAppServer({
  runner,
  engineVersion = '0.0.0',
  externalSources = [],
  localLogs: providedLocalLogs,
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
  const bootSettings = loadSettings(settingsHome).settings
  const localLogs =
    providedLocalLogs ??
    createLocalLogsService(undefined, {
      initialEnabled: !disableLocalLogs && bootSettings.localLogs === true,
      initialWslTargets: process.platform === 'win32' ? bootSettings.wslDistros : [],
    })
  const local = sidelitEnvironment(runner)
  // Per-request settings snapshot avoids reading settings.json repeatedly within one poll while never serving stale state.
  const requestSettings = new AsyncLocalStorage<{ current?: ReturnType<typeof loadSettings> }>()
  const readSettings = (): ReturnType<typeof loadSettings> => {
    const store = requestSettings.getStore()
    if (!store) return loadSettings(settingsHome)
    store.current ??= loadSettings(settingsHome)
    return store.current
  }

  const enabledTargets = () => (process.platform === 'win32' ? readSettings().settings.wslDistros : [])
  const sidelitSources = () => [local, ...enabledTargets().map(({ distro }) => sidelitEnvironment(runner, distro))]
  const sources = (): SessionSource[] => [...sidelitSources(), ...externalSources]
  const localLogsEnabled = (): boolean => !disableLocalLogs && readSettings().settings.localLogs === true
  const sessions = createSessionService(sources, {
    getNativeSessions: () => (localLogsEnabled() ? localLogs.getNativeSessions(enabledTargets()) : []),
    getArchivedSelfKeys: () => (localLogsEnabled() ? (localLogs.getArchivedSelfKeys?.(enabledTargets()) ?? []) : []),
    getShellLinks: () => (localLogsEnabled() ? (localLogs.getShellLinks?.(enabledTargets()) ?? []) : []),
    getHistoryStatus: () => (localLogsEnabled() ? (localLogs.getHistoryStatus?.(enabledTargets()) ?? null) : null),
    warmHistory: () => {
      if (localLogsEnabled()) localLogs.warm?.(enabledTargets())
    },
  })
  const capabilities = (settings: WebSettings = readSettings().settings): Capabilities => ({
    localLogs: disableLocalLogs ? 'locked' : settings.localLogs ? 'on' : 'off',
    externalSources: externalSources.map((source) => source.env),
  })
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

  const readNativeSwarm = async (id: string, envParam?: string) => {
    if (!localLogsEnabled()) throw new HttpError(403, 'Local log reading is disabled.')
    let targetId = id
    if (!targetId.startsWith('nat-')) {
      if (!targetId.startsWith('agy-')) return null
      const source = sourceOf(envParam)
      const selfKey = await sessions.findSelfKey(id, source.env)
      if (!selfKey) return null
      const nativeEnv = envParam && envParam !== 'local' ? envParam : ''
      targetId = publicIdOf('agy', nativeEnv, selfKey)
    }
    try {
      return projectSwarmSnapshot(await localLogs.readSwarm(targetId, enabledTargets()))
    } catch (err) {
      return mapTranscriptError(err)
    }
  }

  /** `:id` stands for a session. */
  const routes: Record<string, Handler> = {
    'GET /api/bootstrap': () => {
      const { settings, path: settingsPath, loadError } = readSettings()
      return {
        platform: process.platform,
        capabilities: capabilities(settings),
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
    'GET /api/sessions/:id/swarm': ({ id, query }) => readNativeSwarm(id, query.get('env') ?? undefined),
    'GET /api/usage': async ({ query }) => {
      if (!localLogsEnabled()) {
        return { enabled: false, scanning: false, snapshot: null }
      }
      const refresh = query.get('refresh') === '1' || query.get('refresh') === 'true'
      const usagePayload = await localLogs.getUsage(refresh, enabledTargets())
      return {
        ...usagePayload,
        ...(usagePayload.error ? { error: sanitizeErrorMessage(usagePayload.error) } : {}),
        snapshot: usagePayload.snapshot
          ? { ...usagePayload.snapshot, sessions: [], archivedSelfKeys: undefined, shellLinks: undefined }
          : null,
      }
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
    'POST /api/clean': async ({ body: { days = 30, dryRun = true, confirm } }) => {
      if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > MAX_CLEAN_DAYS) {
        throw new HttpError(400, `days must be an integer between 1 and ${MAX_CLEAN_DAYS}.`)
      }
      if (dryRun === false && confirm !== true) {
        throw new HttpError(400, 'Live clean requires { "dryRun": false, "confirm": true }.')
      }
      const report = await runner.clean({ days, dryRun: dryRun !== false })
      if (dryRun === false) sessions.invalidate('local')
      return report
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
      const store = requestSettings.getStore()
      if (store) store.current = { settings, path: settingsPath, loadError: null }
      await localLogs.onSettingsChanged({
        localLogs: !disableLocalLogs && settings.localLogs === true,
        wslDistros: process.platform === 'win32' ? settings.wslDistros : [],
      })
      return {
        capabilities: capabilities(settings),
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
    const body = readsOnly ? {} : await readJsonBody(req)
    const result = await requestSettings.run({}, () =>
      handler({
        id: id ? sessionId(id) : '',
        query: url.searchParams,
        body,
      }),
    )
    sendJson(res, 200, { ok: true, result })
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      if (res.headersSent) {
        res.destroy()
        return
      }
      const isHttp = err instanceof HttpError
      const status = isHttp ? err.status : 500
      const message = isHttp ? sanitizeErrorMessage(err.message) : 'Internal server error.'
      sendJson(res, status, { ok: false, error: message })
    })
  })

  return {
    server,
    warm(): void {
      sessions.warm()
    },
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
