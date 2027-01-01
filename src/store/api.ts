// Typed client for the server's API, authenticated with the token from the launch URL.
import type {
  Agent,
  AgentModelsReport,
  Bootstrap,
  CleanReport,
  CoreConfig,
  DoctorReport,
  EventPage,
  QuotaReport,
  SavedSettings,
  SessionDetail,
  SessionListPayload,
  SkillStatusPayload,
  SkillTargetId,
  SwarmSnapshot,
  UsageApiPayload,
  WebSettings,
} from '@shared/contract.ts'

const TOKEN_KEY = 'sidelit-web.token'
let authToken = ''

/** Takes the token out of the address bar; the tab remembers it across reloads. */
export function initAuthToken(): boolean {
  const fromUrl = window.location.hash.match(/token=([a-f0-9]+)/i)?.[1]
  if (fromUrl) {
    sessionStorage.setItem(TOKEN_KEY, fromUrl)
    window.history.replaceState(null, '', window.location.pathname + window.location.search)
  }
  authToken = sessionStorage.getItem(TOKEN_KEY) ?? ''
  return authToken !== ''
}

export class ApiError extends Error {
  status: number
  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

async function request<T>(url: string, method: 'GET' | 'POST' | 'PUT' = 'GET', payload?: unknown): Promise<T> {
  const headers = new Headers({ Authorization: `Bearer ${authToken}` })
  if (payload !== undefined) headers.set('Content-Type', 'application/json')
  const res = await fetch(url, { method, headers, body: JSON.stringify(payload) })
  const data = await res.json().catch(() => ({}))
  if (!data.ok) throw new ApiError(data.error ?? `HTTP ${res.status}`, res.status)
  return data.result
}

const sessionUrl = (id: string) => `/api/sessions/${encodeURIComponent(id)}`
const envQuery = (env?: string, extra: Record<string, string> = {}) => {
  const params = new URLSearchParams(extra)
  if (env) params.set('env', env)
  const qs = params.toString()
  return qs ? `?${qs}` : ''
}

export const fetchSwarm = (id: string, env?: string) =>
  request<SwarmSnapshot | null>(`${sessionUrl(id)}/swarm${envQuery(env)}`)

export const api = {
  bootstrap: () => request<Bootstrap>('/api/bootstrap'),
  sessions: () => request<SessionListPayload>('/api/sessions'),
  session: (id: string, env?: string) => request<SessionDetail>(`${sessionUrl(id)}${envQuery(env)}`),
  events: (id: string, since: number, env?: string) =>
    request<EventPage>(`${sessionUrl(id)}/events${envQuery(env, { since: String(since) })}`),
  swarm: fetchSwarm,
  quota: (agent: string, env: string) => request<QuotaReport>(`/api/quota?${new URLSearchParams({ agent, env })}`),
  doctor: (env: string) => request<DoctorReport>('/api/doctor', 'POST', { env }),
  clean: (days: number, dryRun: boolean) =>
    request<CleanReport>('/api/clean', 'POST', { days, dryRun, confirm: !dryRun }),
  coreConfig: () => request<CoreConfig>('/api/core-config'),
  saveCoreConfig: (raw: string, expectedHash: string) =>
    request<CoreConfig>('/api/core-config', 'PUT', { raw, expectedHash }),
  syncModels: (agent?: Agent) =>
    request<Record<string, AgentModelsReport>>('/api/models/sync', 'POST', agent ? { agent } : {}),
  saveSettings: (settings: WebSettings) => request<SavedSettings>('/api/settings', 'PUT', settings),
  usage: (refresh = false) => request<UsageApiPayload>(refresh ? '/api/usage?refresh=1' : '/api/usage'),
  skillStatus: () => request<SkillStatusPayload>('/api/skill'),
  skillAction: (body: {
    target: SkillTargetId
    action: 'install' | 'update' | 'uninstall'
    stamp: string
    confirm: true
  }) => request<SkillStatusPayload>('/api/skill', 'POST', body),
}
