// Persists and reads the cached model/effort catalog in ~/.sidelit-web/models-cache.json.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { AGENTS, type Agent, type AgentModelsReport, type ModelOption } from '../shared/contract.ts'
import { writePrivateFile } from './private-file.ts'

function cachePath(home = process.env.SIDELIT_WEB_HOME?.trim() || path.join(os.homedir(), '.sidelit-web')): string {
  return path.resolve(home, 'models-cache.json')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isAgent(value: string): value is Agent {
  return (AGENTS as readonly string[]).includes(value)
}

function cleanModel(raw: unknown): ModelOption | null {
  if (!isRecord(raw)) return null
  const id = typeof raw.id === 'string' ? raw.id.trim() : ''
  if (!id) return null
  const name = typeof raw.name === 'string' ? raw.name.trim() : ''
  const efforts = Array.isArray(raw.efforts)
    ? raw.efforts.filter((e): e is string => typeof e === 'string' && Boolean(e.trim())).map((e) => e.trim())
    : []
  const defaultEffort = typeof raw.defaultEffort === 'string' ? raw.defaultEffort.trim() : ''
  return {
    id,
    ...(name && { name }),
    ...(efforts.length > 0 && { efforts }),
    ...(raw.default === true && { default: true }),
    ...(defaultEffort && { defaultEffort }),
  }
}

function cleanReport(raw: unknown): AgentModelsReport | null {
  if (!isRecord(raw)) return null
  const models = Array.isArray(raw.models)
    ? raw.models.map(cleanModel).filter((model): model is ModelOption => model !== null)
    : undefined
  const error = typeof raw.error === 'string' ? raw.error : undefined
  const syncedAt = typeof raw.syncedAt === 'string' ? raw.syncedAt : undefined
  return {
    ok: raw.ok === true,
    ...(models && { models }),
    ...(error && { error }),
    ...(syncedAt && { syncedAt }),
  }
}

export function loadModelsCache(home?: string): Record<string, AgentModelsReport> {
  const file = cachePath(home)
  try {
    if (!fs.existsSync(file)) return {}
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!isRecord(parsed)) return {}
    const out: Record<string, AgentModelsReport> = {}
    for (const agent of AGENTS) {
      const report = cleanReport(parsed[agent])
      if (report) out[agent] = report
    }
    return out
  } catch {
    return {}
  }
}

/** Merges freshly probed agent model reports into the persisted cache, keeping earlier models if a refresh fails. */
export function mergeModelsCache(
  incoming: Array<AgentModelsReport & { agent: string }>,
  home?: string,
): Record<string, AgentModelsReport> {
  const next = loadModelsCache(home)
  const syncedAt = new Date().toISOString()
  for (const row of incoming) {
    if (!isAgent(row.agent)) continue
    const clean = cleanReport({ ...row, syncedAt })
    if (!clean) continue
    const prev = next[row.agent]
    if (clean.ok) next[row.agent] = clean
    else next[row.agent] = { ...(prev?.models && { models: prev.models }), ok: false, error: clean.error, syncedAt }
  }
  writePrivateFile(cachePath(home), `${JSON.stringify(next, null, 2)}\n`)
  return next
}
