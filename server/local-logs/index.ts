// Child-process stdio entrypoint for local-logs catalog scanning and lazy single-file transcript reading.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { AGENTS, type Agent, type WslTarget } from '../../shared/contract.ts'
import {
  LOCAL_LOGS_PROTOCOL_VERSION,
  type LocalLogsRequest,
  type LocalLogsResponse,
  type LocalLogsStreamFrame,
} from '../../shared/local-logs.ts'
import { LocalLogsError } from './errors.ts'
import { scanLocalLogs } from './scanner.ts'
import { readNativeSwarm, readNativeTranscript } from './transcripts.ts'

const PUBLIC_ID_PATTERN = /^nat-[0-9a-f]{16}$/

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
  const wslTargets = raw.wslTargets === undefined ? undefined : parseWslTargets(raw.wslTargets)
  if (raw.wslTargets !== undefined && wslTargets === null) {
    return { ok: false, error: 'wslTargets must be an array of { distro, agents }.' }
  }

  if (raw.op === 'scan') {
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
        op: 'scan',
        ...(wslTargets ? { wslTargets } : {}),
        ...(raw.budgetMs !== undefined ? { budgetMs: raw.budgetMs } : {}),
      },
    }
  }

  if (raw.op === 'transcript' || raw.op === 'swarm') {
    if (typeof raw.publicId !== 'string' || !PUBLIC_ID_PATTERN.test(raw.publicId)) {
      return { ok: false, error: 'publicId must be a valid native session ID.' }
    }
    return {
      ok: true,
      request: {
        version: LOCAL_LOGS_PROTOCOL_VERSION,
        op: raw.op,
        publicId: raw.publicId,
        ...(wslTargets ? { wslTargets } : {}),
      },
    }
  }

  return { ok: false, error: `Unsupported request op: ${String(raw.op)}.` }
}

const SLEEP_ARR = new Int32Array(new SharedArrayBuffer(4))
const MAX_EAGAIN_RETRIES = 250

/** Writes one NDJSON line synchronously to stdout fd 1 so Windows pipes flush immediately during synchronous scans. */
function writeStdoutLineSync(line: string): void {
  const buf = Buffer.from(`${line}\n`, 'utf8')
  let offset = 0
  let retries = 0
  while (offset < buf.length) {
    try {
      const written = fs.writeSync(1, buf, offset, buf.length - offset)
      if (written <= 0) break
      offset += written
      retries = 0
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'EAGAIN' && retries < MAX_EAGAIN_RETRIES) {
        retries += 1
        Atomics.wait(SLEEP_ARR, 0, 0, 2)
        continue
      }
      if (code === 'EPIPE' || code === 'EOF' || code === 'EAGAIN') return
      throw err
    }
  }
}

/** Validates and executes one LocalLogsRequest, always returning a versioned LocalLogsResponse. */
export function handleLocalLogsRequest(
  raw: unknown,
  options: { onFrame?: (frame: LocalLogsStreamFrame) => void } = {},
): LocalLogsResponse {
  const parsed = parseRequest(raw)
  if (!parsed.ok) {
    return { version: LOCAL_LOGS_PROTOCOL_VERSION, ok: false, error: parsed.error, code: 'bad_request' }
  }
  const req = parsed.request
  try {
    if (req.op === 'scan') {
      return {
        version: LOCAL_LOGS_PROTOCOL_VERSION,
        ok: true,
        op: 'scan',
        data: scanLocalLogs({ wslTargets: req.wslTargets, budgetMs: req.budgetMs, onFrame: options.onFrame }),
      }
    }
    if (req.op === 'swarm') {
      return {
        version: LOCAL_LOGS_PROTOCOL_VERSION,
        ok: true,
        op: 'swarm',
        data: readNativeSwarm(req.publicId, { wslTargets: req.wslTargets }),
      }
    }
    return {
      version: LOCAL_LOGS_PROTOCOL_VERSION,
      ok: true,
      op: 'transcript',
      data: readNativeTranscript(req.publicId, { wslTargets: req.wslTargets }),
    }
  } catch (err) {
    if (err instanceof LocalLogsError) {
      return {
        version: LOCAL_LOGS_PROTOCOL_VERSION,
        ok: false,
        error: err.message,
        code: err.code,
      }
    }
    return {
      version: LOCAL_LOGS_PROTOCOL_VERSION,
      ok: false,
      error: 'Local-logs operation failed.',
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
    response = handleLocalLogsRequest(JSON.parse(chunks.join('').trim()), {
      onFrame: (frame) => writeStdoutLineSync(JSON.stringify(frame)),
    })
  } catch {
    response = {
      version: LOCAL_LOGS_PROTOCOL_VERSION,
      ok: false,
      error: 'Invalid JSON request.',
      code: 'bad_request',
    }
  }
  writeStdoutLineSync(JSON.stringify(response))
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
    const response: LocalLogsResponse =
      err instanceof LocalLogsError
        ? { version: LOCAL_LOGS_PROTOCOL_VERSION, ok: false, error: err.message, code: err.code }
        : { version: LOCAL_LOGS_PROTOCOL_VERSION, ok: false, error: 'Local-logs operation failed.' }
    writeStdoutLineSync(JSON.stringify(response))
  })
}
