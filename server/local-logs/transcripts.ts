// Child-only lazy single-file native transcript reader for Claude, Codex, and Antigravity logs.
import fs from 'node:fs'
import zlib from 'node:zlib'
import type { Agent, SessionDetail, SessionEvent, Usage, WslTarget } from '../../shared/contract.ts'
import type { NativeTranscript } from '../../shared/local-logs.ts'
import { openCatalogDb } from './catalog-db.ts'
import { type AgentRoots, discoverRoots, isPathInsideRoots, resolveCatalogPath } from './paths.ts'

const MAX_EVENTS = 20_000
const MAX_LOG_FILE_BYTES = 128 * 1024 * 1024
const MAX_DECOMPRESSED_BYTES = 256 * 1024 * 1024
const MAX_TEXT_CHARS = 256 * 1024
const MAX_DETAIL_CHARS = 4 * 1024

export interface ReadTranscriptOptions {
  wslTargets?: WslTarget[]
  roots?: Partial<AgentRoots>
  catalogPath?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function nonNegInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}

function boundText(text: string, maxChars = MAX_TEXT_CHARS): string {
  return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text
}

function isoOf(ts: unknown, fallback: string): string {
  if (typeof ts === 'string' && Number.isFinite(Date.parse(ts))) return ts
  if (typeof ts === 'number' && Number.isFinite(ts) && ts > 0) {
    const ms = ts > 1e12 ? ts : ts * 1000
    if (Number.isFinite(ms)) return new Date(ms).toISOString()
  }
  return fallback
}

function readLogText(filePath: string): string {
  const stat = fs.statSync(filePath)
  if (!stat.isFile() || stat.size > MAX_LOG_FILE_BYTES) {
    throw new Error('Transcript file is missing or exceeds the 128 MB size limit.')
  }
  const text = filePath.endsWith('.zst')
    ? zlib.zstdDecompressSync(fs.readFileSync(filePath), { maxOutputLength: MAX_DECOMPRESSED_BYTES }).toString('utf8')
    : fs.readFileSync(filePath, 'utf8')
  return text.startsWith('\uFEFF') ? text.slice(1) : text
}

function summarizeArgs(args: unknown): string | undefined {
  if (typeof args === 'string') {
    const trimmed = args.trim()
    return trimmed ? boundText(trimmed, MAX_DETAIL_CHARS) : undefined
  }
  if (!isRecord(args)) return undefined
  for (const key of [
    'command',
    'CommandLine',
    'cmd',
    'path',
    'file_path',
    'TargetFile',
    'Path',
    'query',
    'Query',
    'url',
    'Url',
    'pattern',
  ]) {
    if (typeof args[key] === 'string' && args[key].trim()) {
      return boundText(args[key].trim(), MAX_DETAIL_CHARS)
    }
  }
  try {
    const json = JSON.stringify(args)
    return json && json !== '{}' ? boundText(json, MAX_DETAIL_CHARS) : undefined
  } catch {
    return undefined
  }
}

function addUsage(target: Usage | undefined, delta: Usage): Usage {
  if (!target) return { ...delta }
  return {
    inputTokens: target.inputTokens + delta.inputTokens,
    outputTokens: target.outputTokens + delta.outputTokens,
    cachedInputTokens: (target.cachedInputTokens ?? 0) + (delta.cachedInputTokens ?? 0),
    ...(target.cacheWriteInputTokens !== undefined || delta.cacheWriteInputTokens !== undefined
      ? { cacheWriteInputTokens: (target.cacheWriteInputTokens ?? 0) + (delta.cacheWriteInputTokens ?? 0) }
      : {}),
    ...(target.cacheWrite1hInputTokens !== undefined || delta.cacheWrite1hInputTokens !== undefined
      ? { cacheWrite1hInputTokens: (target.cacheWrite1hInputTokens ?? 0) + (delta.cacheWrite1hInputTokens ?? 0) }
      : {}),
  }
}

function buildDetailFromEvents(events: SessionEvent[]): SessionDetail {
  let lastTurn = 0
  let lastReply = ''
  for (const ev of events) {
    if (ev.type === 'input') {
      lastTurn = ev.turn
      lastReply = ''
    } else if (ev.type === 'text' && !ev.commentary) {
      lastReply = ev.text
    }
  }
  return lastTurn > 0 && lastReply ? { reply: { turn: lastTurn, text: lastReply } } : {}
}

function parseClaudeTranscript(content: string): NativeTranscript {
  const events: SessionEvent[] = []
  const push = (ev: SessionEvent): void => {
    if (events.length < MAX_EVENTS) events.push(ev)
  }

  let turnNo = 0
  let turnOpen = false
  let lastTs = new Date(0).toISOString()
  let turnModel: string | undefined
  const turnUsageByKey = new Map<string, Usage>()
  const turnUnkeyedUsage: Usage[] = []
  const toolNames = new Map<string, string>()
  const emittedTools = new Set<string>()
  const emittedTextKeys = new Set<string>()

  const closeTurn = (ts: string): void => {
    if (!turnOpen) return
    let usage: Usage | undefined
    for (const u of [...turnUsageByKey.values(), ...turnUnkeyedUsage]) {
      usage = addUsage(usage, u)
    }
    push({
      type: 'turn_end',
      ts,
      outcome: 'done',
      ...(turnModel ? { model: turnModel } : {}),
      ...(usage ? { usage } : {}),
    })
    turnOpen = false
    turnModel = undefined
    turnUsageByKey.clear()
    turnUnkeyedUsage.length = 0
  }

  for (const line of content.split(/\r?\n/)) {
    if (!line.trim() || events.length >= MAX_EVENTS) continue
    let obj: unknown
    try {
      obj = JSON.parse(line)
    } catch {
      continue
    }
    if (!isRecord(obj)) continue
    const ts = isoOf(obj.timestamp, lastTs)
    lastTs = ts

    if (obj.type === 'system' && obj.subtype === 'compact_boundary') {
      push({ type: 'notice', ts, kind: 'compacted', text: 'Context compacted' })
      continue
    }

    if (obj.type === 'user' && isRecord(obj.message)) {
      const contentField = obj.message.content
      const userTexts: string[] = []
      const toolResults: Array<{ id: string; isError: boolean }> = []
      if (typeof contentField === 'string') {
        if (contentField.trim()) userTexts.push(contentField)
      } else if (Array.isArray(contentField)) {
        for (const block of contentField) {
          if (!isRecord(block)) continue
          if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
            userTexts.push(block.text)
          } else if (block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
            toolResults.push({ id: block.tool_use_id, isError: block.is_error === true })
          }
        }
      }

      for (const tr of toolResults) {
        push({
          type: 'tool',
          ts,
          key: tr.id,
          name: toolNames.get(tr.id) ?? 'tool',
          status: tr.isError ? 'failed' : 'completed',
        })
      }

      if (userTexts.length > 0 && toolResults.length === 0) {
        closeTurn(ts)
        turnNo += 1
        turnOpen = true
        push({ type: 'input', ts, turn: turnNo, text: boundText(userTexts.join('\n\n')) })
      }
      continue
    }

    if (obj.type === 'assistant' && isRecord(obj.message)) {
      const msg = obj.message
      const model = typeof msg.model === 'string' ? msg.model.trim() : ''
      if (model && model !== '<synthetic>') turnModel = model

      if (isRecord(msg.usage) && model !== '<synthetic>') {
        const u = msg.usage
        const rawInput = nonNegInt(u.input_tokens)
        const cacheRead = nonNegInt(u.cache_read_input_tokens)
        const cc = isRecord(u.cache_creation) ? u.cache_creation : null
        const cw5m = nonNegInt(cc?.ephemeral_5m_input_tokens)
        const cw1hRaw = nonNegInt(cc?.ephemeral_1h_input_tokens)
        const cw = nonNegInt(u.cache_creation_input_tokens) || cw5m + cw1hRaw
        const cw1h = Math.min(cw, cw1hRaw)
        const inputTokens = rawInput + cacheRead + cw
        const outputTokens = nonNegInt(u.output_tokens)
        if (inputTokens > 0 || outputTokens > 0) {
          const rec: Usage = {
            inputTokens,
            outputTokens,
            cachedInputTokens: cacheRead,
            ...(cw > 0 ? { cacheWriteInputTokens: cw } : {}),
            ...(cw1h > 0 ? { cacheWrite1hInputTokens: cw1h } : {}),
          }
          const msgId = typeof msg.id === 'string' ? msg.id : ''
          const reqId = typeof obj.requestId === 'string' ? obj.requestId : ''
          if (msgId) {
            const key = reqId ? `${msgId}\0${reqId}` : msgId
            const prev = turnUsageByKey.get(key)
            if (!prev || rec.outputTokens >= prev.outputTokens) turnUsageByKey.set(key, rec)
          } else {
            turnUnkeyedUsage.push(rec)
          }
        }
      }

      if (!turnOpen) {
        turnNo += 1
        turnOpen = true
        push({ type: 'input', ts, turn: turnNo, text: '' })
      }

      const blocks = Array.isArray(msg.content) ? msg.content : []
      const hasTools = blocks.some((b) => isRecord(b) && b.type === 'tool_use')
      const msgId = typeof msg.id === 'string' ? msg.id : ''
      for (let i = 0; i < blocks.length; i += 1) {
        const block = blocks[i]
        if (!isRecord(block)) continue
        if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
          const textKey = `${msgId}\0${i}\0${block.text}`
          if (emittedTextKeys.has(textKey)) continue
          emittedTextKeys.add(textKey)
          push({
            type: 'text',
            ts,
            text: boundText(block.text),
            ...(hasTools ? { commentary: true as const } : {}),
          })
        } else if (block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string') {
          if (emittedTools.has(block.id)) continue
          emittedTools.add(block.id)
          toolNames.set(block.id, block.name)
          const detail = summarizeArgs(block.input)
          push({
            type: 'tool',
            ts,
            key: block.id,
            name: block.name,
            status: 'started',
            ...(detail ? { detail } : {}),
          })
        }
      }
    }
  }

  closeTurn(lastTs)
  return { events, detail: buildDetailFromEvents(events) }
}

function extractCodexMessageText(content: unknown): string {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const part of content) {
    if (!isRecord(part)) continue
    if (typeof part.text === 'string' && part.text.trim()) parts.push(part.text)
  }
  return parts.join('\n\n').trim()
}

function parseCodexTranscript(content: string): NativeTranscript {
  const events: SessionEvent[] = []
  const push = (ev: SessionEvent): void => {
    if (events.length < MAX_EVENTS) events.push(ev)
  }

  let turnNo = 0
  let turnOpen = false
  let lastTs = new Date(0).toISOString()
  let currentModel: string | undefined
  let turnUsage: Usage | undefined
  let baseline: { input: number; cached: number; cacheWrite: number; output: number } | null = null
  const toolNames = new Map<string, string>()

  const closeTurn = (ts: string): void => {
    if (!turnOpen) return
    push({
      type: 'turn_end',
      ts,
      outcome: 'done',
      ...(currentModel ? { model: currentModel } : {}),
      ...(turnUsage ? { usage: turnUsage } : {}),
    })
    turnOpen = false
    turnUsage = undefined
  }

  for (const line of content.split(/\r?\n/)) {
    if (!line.trim() || events.length >= MAX_EVENTS) continue
    let obj: unknown
    try {
      obj = JSON.parse(line)
    } catch {
      continue
    }
    if (!isRecord(obj)) continue
    const ts = isoOf(obj.timestamp, lastTs)
    lastTs = ts
    const payload = isRecord(obj.payload) ? obj.payload : null

    if (obj.type === 'turn_context' && payload && typeof payload.model === 'string' && payload.model.trim()) {
      currentModel = payload.model.trim()
      continue
    }

    if (obj.type === 'event_msg' && payload?.type === 'token_count' && isRecord(payload.info)) {
      const info = payload.info
      const incR = info.last_usage_includes_reasoning !== false
      const readC = (r: Record<string, unknown>) => ({
        input: nonNegInt(r.input_tokens),
        cached: nonNegInt(r.cached_input_tokens),
        cacheWrite: nonNegInt(r.cache_write_input_tokens),
        output: incR ? nonNegInt(r.output_tokens) : nonNegInt(r.output_tokens) + nonNegInt(r.reasoning_output_tokens),
      })
      const total = isRecord(info.total_token_usage) ? readC(info.total_token_usage) : null
      const last = isRecord(info.last_token_usage) ? readC(info.last_token_usage) : null
      let delta: { input: number; cached: number; cacheWrite: number; output: number } | null = null
      if (total) {
        if (baseline) {
          if (
            total.input === baseline.input &&
            total.cached === baseline.cached &&
            total.cacheWrite === baseline.cacheWrite &&
            total.output === baseline.output
          ) {
            continue
          }
          delta =
            total.input < baseline.input || total.output < baseline.output
              ? (last ?? total)
              : {
                  input: total.input - baseline.input,
                  cached: Math.max(0, total.cached - baseline.cached),
                  cacheWrite: Math.max(0, total.cacheWrite - baseline.cacheWrite),
                  output: total.output - baseline.output,
                }
        } else {
          delta = last && last.input <= total.input && last.output <= total.output ? last : total
        }
        baseline = total
      } else if (last) {
        delta = last
        baseline = baseline
          ? {
              input: baseline.input + last.input,
              cached: baseline.cached + last.cached,
              cacheWrite: baseline.cacheWrite + last.cacheWrite,
              output: baseline.output + last.output,
            }
          : last
      }
      if (delta && (delta.input > 0 || delta.output > 0)) {
        turnUsage = addUsage(turnUsage, {
          inputTokens: delta.input,
          outputTokens: delta.output,
          cachedInputTokens: delta.cached,
          ...(delta.cacheWrite > 0 ? { cacheWriteInputTokens: delta.cacheWrite } : {}),
        })
      }
      continue
    }

    if (obj.type === 'compacted' || (obj.type === 'event_msg' && payload?.type === 'context_compacted')) {
      push({ type: 'notice', ts, kind: 'compacted', text: 'Context compacted' })
      continue
    }

    if (obj.type !== 'response_item' || !payload) continue

    if (payload.type === 'message') {
      const role = typeof payload.role === 'string' ? payload.role : ''
      const text = extractCodexMessageText(payload.content)
      if (!text) continue
      if (role === 'user') {
        closeTurn(ts)
        turnNo += 1
        turnOpen = true
        push({ type: 'input', ts, turn: turnNo, text: boundText(text) })
      } else if (role === 'assistant') {
        if (!turnOpen) {
          turnNo += 1
          turnOpen = true
          push({ type: 'input', ts, turn: turnNo, text: '' })
        }
        push({ type: 'text', ts, text: boundText(text) })
      }
      continue
    }

    if (payload.type === 'function_call' || payload.type === 'custom_tool_call') {
      if (!turnOpen) {
        turnNo += 1
        turnOpen = true
        push({ type: 'input', ts, turn: turnNo, text: '' })
      }
      const key =
        (typeof payload.call_id === 'string' && payload.call_id) ||
        (typeof payload.id === 'string' && payload.id) ||
        `call-${events.length}`
      const name = typeof payload.name === 'string' && payload.name ? payload.name : 'tool'
      toolNames.set(key, name)
      const rawArgs = payload.arguments ?? payload.input
      let parsedArgs: unknown = rawArgs
      if (typeof rawArgs === 'string') {
        try {
          parsedArgs = JSON.parse(rawArgs)
        } catch {
          parsedArgs = rawArgs
        }
      }
      const detail = summarizeArgs(parsedArgs)
      push({ type: 'tool', ts, key, name, status: 'started', ...(detail ? { detail } : {}) })
      continue
    }

    if (payload.type === 'function_call_output' || payload.type === 'custom_tool_call_output') {
      const key = typeof payload.call_id === 'string' ? payload.call_id : ''
      if (!key) continue
      const out = typeof payload.output === 'string' ? payload.output : ''
      const failed = /"exit_code"\s*:\s*[1-9]|Process exited with code [1-9]/i.test(out)
      push({
        type: 'tool',
        ts,
        key,
        name: toolNames.get(key) ?? 'tool',
        status: failed ? 'failed' : 'completed',
      })
    }
  }

  closeTurn(lastTs)
  return { events, detail: buildDetailFromEvents(events) }
}

function parseAgyTranscript(content: string): NativeTranscript {
  const events: SessionEvent[] = []
  const push = (ev: SessionEvent): void => {
    if (events.length < MAX_EVENTS) events.push(ev)
  }

  let turnNo = 0
  let turnOpen = false
  let lastTs = new Date(0).toISOString()
  let turnModel: string | undefined
  let turnUsage: Usage | undefined
  let initialSystemMsg: { ts: string; text: string } | null = null
  let lastTool: { key: string; name: string } | null = null

  const closeTurn = (ts: string): void => {
    if (!turnOpen) return
    push({
      type: 'turn_end',
      ts,
      outcome: 'done',
      ...(turnModel ? { model: turnModel } : {}),
      ...(turnUsage ? { usage: turnUsage } : {}),
    })
    turnOpen = false
    turnModel = undefined
    turnUsage = undefined
  }

  for (const line of content.split(/\r?\n/)) {
    if (!line.trim() || events.length >= MAX_EVENTS) continue
    let obj: unknown
    try {
      obj = JSON.parse(line)
    } catch {
      continue
    }
    if (!isRecord(obj) || typeof obj.type !== 'string') continue
    const ts = isoOf(obj.created_at ?? obj.timestamp, lastTs)
    lastTs = ts

    if (obj.type === 'SYSTEM_MESSAGE' && turnNo === 0 && !initialSystemMsg && typeof obj.content === 'string') {
      const stepIdx = typeof obj.step_index === 'number' ? obj.step_index : 0
      if (stepIdx <= 1 && obj.content.trim()) {
        initialSystemMsg = { ts, text: obj.content.trim() }
      }
      continue
    }

    if (obj.type === 'USER_INPUT') {
      const text = typeof obj.content === 'string' ? obj.content : ''
      closeTurn(ts)
      turnNo += 1
      turnOpen = true
      lastTool = null
      push({ type: 'input', ts, turn: turnNo, text: boundText(text) })
      continue
    }

    if (obj.type === 'CHECKPOINT') {
      push({ type: 'notice', ts, kind: 'compacted', text: 'Context compacted' })
      continue
    }

    if (obj.type === 'GENERIC') {
      const exitCode = typeof obj.exit_code === 'number' ? obj.exit_code : 0
      if ((exitCode !== 0 || obj.status === 'ERROR') && lastTool) {
        push({ type: 'tool', ts, key: lastTool.key, name: lastTool.name, status: 'failed' })
        lastTool = null
      }
      continue
    }

    if (obj.type === 'PLANNER_RESPONSE') {
      if (!turnOpen) {
        turnNo += 1
        turnOpen = true
        push({
          type: 'input',
          ts: initialSystemMsg?.ts ?? ts,
          turn: turnNo,
          text: boundText(initialSystemMsg?.text ?? ''),
        })
      }
      const model = typeof obj.model === 'string' && obj.model.trim() ? obj.model.trim() : undefined
      if (model) turnModel = model

      const uncached = nonNegInt(obj.input_tokens)
      const cacheRead = nonNegInt(obj.cache_read_tokens)
      const output = nonNegInt(obj.output_tokens)
      if (uncached + cacheRead > 0 || output > 0) {
        turnUsage = addUsage(turnUsage, {
          inputTokens: uncached + cacheRead,
          outputTokens: output,
          cachedInputTokens: cacheRead,
        })
      }

      const toolCalls = Array.isArray(obj.tool_calls) ? obj.tool_calls : []
      const text = typeof obj.content === 'string' ? obj.content.trim() : ''
      if (text) {
        push({
          type: 'text',
          ts,
          text: boundText(text),
          ...(toolCalls.length > 0 ? { commentary: true as const } : {}),
        })
      }

      const stepIdx = typeof obj.step_index === 'number' ? obj.step_index : events.length
      for (let i = 0; i < toolCalls.length; i += 1) {
        const call = toolCalls[i]
        if (!isRecord(call)) continue
        const name = typeof call.name === 'string' && call.name ? call.name : 'tool'
        const key = `agy-${stepIdx}-${i}`
        const detail = summarizeArgs(call.args)
        lastTool = { key, name }
        push({ type: 'tool', ts, key, name, status: 'completed', ...(detail ? { detail } : {}) })
      }
    }
  }

  closeTurn(lastTs)
  return { events, detail: buildDetailFromEvents(events) }
}

/** Parses one native vendor log file directly into normalized SessionEvents and SessionDetail. */
export function parseNativeTranscriptFile(filePath: string, agent: Agent): NativeTranscript {
  const content = readLogText(filePath)
  if (agent === 'claude') return parseClaudeTranscript(content)
  if (agent === 'codex') return parseCodexTranscript(content)
  return parseAgyTranscript(content)
}

/** Looks up `publicId` in catalog-v1.sqlite, verifies root containment, and lazily parses that single file. */
export function readNativeTranscript(publicId: string, options: ReadTranscriptOptions = {}): NativeTranscript {
  const catalogPath = options.catalogPath ?? resolveCatalogPath()
  const db = openCatalogDb(catalogPath)
  let target: ReturnType<typeof db.lookupTranscriptTarget>
  try {
    target = db.lookupTranscriptTarget(publicId)
  } finally {
    db.close()
  }
  if (!target) {
    throw new Error(`Native session "${publicId}" was not found in the local catalog.`)
  }
  const roots: AgentRoots = options.roots
    ? {
        claude: options.roots.claude ?? [],
        codex: options.roots.codex ?? [],
        agy: options.roots.agy ?? [],
      }
    : discoverRoots({ wslTargets: options.wslTargets })

  if (!isPathInsideRoots(target.filePath, roots[target.agent])) {
    throw new Error('Refusing to read transcript outside allowed local-log roots.')
  }
  return parseNativeTranscriptFile(target.filePath, target.agent)
}
