// Child-process stdio entrypoint for opt-in local-log usage and host-title scanning.
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { AGENTS, type Agent, type WslTarget } from '../../shared/contract.ts'
import { LOCAL_LOGS_PROTOCOL_VERSION, type LocalLogsRequest, type LocalLogsResponse } from '../../shared/local-logs.ts'
import { scanLocalLogs } from './scanner.ts'

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function parseWslTargets(raw: unknown): WslTarget[] | null {
  if (!Array.isArray(raw)) return null
  const targets: WslTarget[] = []
  for (const item of raw) {
    if (!isRecord(item) || typeof item.distro !== 'string' || !Array.isArray(item.agents)) return null
    const agents: Agent[] = []
    for (const agent of item.agents) {
      if (typeof agent !== 'string' || !(AGENTS as readonly string[]).includes(agent)) return null
      agents.push(agent as Agent)
    }
    targets.push({ distro: item.distro, agents })
  }
  return targets
}

function parseRequest(raw: unknown): { ok: true; request: LocalLogsRequest } | { ok: false; error: string } {
  if (!isRecord(raw)) return { ok: false, error: 'Request must be a JSON object.' }
  if (raw.version !== LOCAL_LOGS_PROTOCOL_VERSION) {
    return { ok: false, error: `Unsupported protocol version: ${String(raw.version)}.` }
  }
  if (typeof raw.includeUsage !== 'boolean' || typeof raw.includeTitles !== 'boolean') {
    return { ok: false, error: 'includeUsage and includeTitles must be booleans.' }
  }
  if (
    raw.ownerKeys !== undefined &&
    (!Array.isArray(raw.ownerKeys) || raw.ownerKeys.some((item) => typeof item !== 'string'))
  ) {
    return { ok: false, error: 'ownerKeys must be an array of strings.' }
  }
  const wslTargets = raw.wslTargets === undefined ? undefined : parseWslTargets(raw.wslTargets)
  if (raw.wslTargets !== undefined && wslTargets === null) {
    return { ok: false, error: 'wslTargets must be an array of { distro, agents }.' }
  }
  if (
    raw.budgetMs !== undefined &&
    (typeof raw.budgetMs !== 'number' || !Number.isFinite(raw.budgetMs) || raw.budgetMs < 0)
  ) {
    return { ok: false, error: 'budgetMs must be a non-negative finite number.' }
  }

  return {
    ok: true,
    request: {
      version: LOCAL_LOGS_PROTOCOL_VERSION,
      includeUsage: raw.includeUsage,
      includeTitles: raw.includeTitles,
      ...(raw.ownerKeys !== undefined ? { ownerKeys: raw.ownerKeys as string[] } : {}),
      ...(wslTargets ? { wslTargets } : {}),
      ...(raw.budgetMs !== undefined ? { budgetMs: raw.budgetMs } : {}),
    },
  }
}

/** Validates and executes one LocalLogsRequest, always returning a versioned LocalLogsResponse. */
export function handleLocalLogsRequest(raw: unknown): LocalLogsResponse {
  const parsed = parseRequest(raw)
  if (!parsed.ok) {
    return { version: LOCAL_LOGS_PROTOCOL_VERSION, ok: false, error: parsed.error }
  }
  const { includeUsage, includeTitles, ownerKeys, wslTargets, budgetMs } = parsed.request
  try {
    return {
      version: LOCAL_LOGS_PROTOCOL_VERSION,
      ok: true,
      data: scanLocalLogs({ includeUsage, includeTitles, ownerKeys, wslTargets, budgetMs }),
    }
  } catch (err) {
    return {
      version: LOCAL_LOGS_PROTOCOL_VERSION,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

async function runStdio(): Promise<void> {
  const chunks: string[] = []
  process.stdin.setEncoding('utf8')
  for await (const chunk of process.stdin) {
    chunks.push(String(chunk))
  }
  let response: LocalLogsResponse
  try {
    response = handleLocalLogsRequest(JSON.parse(chunks.join('').trim()))
  } catch (err) {
    response = {
      version: LOCAL_LOGS_PROTOCOL_VERSION,
      ok: false,
      error: `Invalid JSON request: ${err instanceof Error ? err.message : String(err)}`,
    }
  }
  process.stdout.write(`${JSON.stringify(response)}\n`)
}

function isMainEntry(): boolean {
  const entry = process.argv[1]
  if (!entry) return false
  const a = path.resolve(entry)
  const b = path.resolve(fileURLToPath(import.meta.url))
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

if (isMainEntry()) {
  runStdio().catch((err: unknown) => {
    const response: LocalLogsResponse = {
      version: LOCAL_LOGS_PROTOCOL_VERSION,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    }
    process.stdout.write(`${JSON.stringify(response)}\n`)
  })
}
