// Resolves child sub-sessions referenced inside a coordinator turn's text or tool steps.
import type { Session } from '../../shared/contract.ts'
import { type Run, sessionKey, sessionRuns } from '../../shared/main-sessions.ts'
import { costStatement } from '../../shared/pricing.ts'
import type { Turn } from '../../shared/turns.ts'

const SUB_SESSION_REF_RE = /\b(?:codex|claude|agy)-[0-9a-f]{8}\b|conversation:\/\/([0-9a-f]{16})\b/gi

/** Scans coordinator turn text/steps in order and returns unique referenced child sessions. */
export function extractReferencedSubSessions(
  texts: readonly string[],
  subSessions: ReadonlyMap<string, Session> | undefined,
  selfSessionKey: string,
): Session[] {
  if (!subSessions || subSessions.size === 0) return []
  const seen = new Set<string>([selfSessionKey])
  const matched: Session[] = []
  for (const text of texts) {
    if (!text) continue
    for (const match of text.matchAll(SUB_SESSION_REF_RE)) {
      const lookup = (match[1] ?? match[0]).toLowerCase()
      const candidate = subSessions.get(lookup)
      if (!candidate) continue
      const key = sessionKey(candidate)
      if (seen.has(key)) continue
      seen.add(key)
      matched.push(candidate)
    }
  }
  return matched
}

/** Assigns each referenced child sub-session once to the earliest coordinator turn that mentions it. */
export function assignSubSessionsByTurn(
  turns: ReadonlyArray<{ n: number; texts: readonly string[] }>,
  subSessions: ReadonlyMap<string, Session> | undefined,
  selfSessionKey: string,
): Map<number, Session[]> {
  const byTurn = new Map<number, Session[]>()
  if (!subSessions || subSessions.size === 0) return byTurn
  const claimed = new Set<string>([selfSessionKey])
  for (const turn of turns) {
    const candidates = extractReferencedSubSessions(turn.texts, subSessions, selfSessionKey)
    const fresh: Session[] = []
    for (const candidate of candidates) {
      const key = sessionKey(candidate)
      if (claimed.has(key)) continue
      claimed.add(key)
      fresh.push(candidate)
    }
    if (fresh.length > 0) byTurn.set(turn.n, fresh)
  }
  return byTurn
}

/** Single authoritative cost calculation for a sub-session card, directly from session summary runs. */
export function subSessionCost(session: Session): { usd: number; hasCost: boolean } {
  const { total } = costStatement(sessionRuns(session))
  return { usd: total.usd, hasCost: total.reported > total.unpriced }
}

/** Expands a native session's catalog summary into per-turn runs once its lazy transcript loads. */
export function resolvedSessionRuns(session: Session, turns?: Turn[]): Run[] {
  if (session.origin !== 'native' || !turns || turns.length === 0) return sessionRuns(session)
  const summaries = turns.map((turn) => ({
    n: turn.n,
    startedAt: turn.startedAt || session.createdAt,
    endedAt: turn.endedAt ?? undefined,
    outcome: turn.outcome || undefined,
    kind: turn.kind || undefined,
    tools: turn.toolCount,
    failedTools: turn.failedTools || undefined,
    usage: turn.usage,
    context: turn.context,
    model: turn.model ?? session.model,
    brief: turn.brief || undefined,
  }))
  return sessionRuns({ ...session, turns: summaries }).map((run) => ({ ...run, session }))
}
