// Resolves child sub-sessions referenced inside a coordinator turn's text or tool steps.
import type { Session, TurnSummary, Usage } from '../../shared/contract.ts'
import { type Run, sessionKey, sessionRuns } from '../../shared/main-sessions.ts'
import { costStatement } from '../../shared/pricing.ts'
import type { Turn } from '../../shared/turns.ts'

const SUB_SESSION_REF_RE = /\b(?:codex|claude|agy)-[0-9a-f]{8}\b|conversation:\/\/([0-9a-f]{16})\b/gi

function collectReferencedSubSessions(
  texts: readonly string[],
  subSessions: ReadonlyMap<string, Session>,
  seen: Set<string>,
): Session[] {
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

/** Scans coordinator turn text/steps in order and returns unique referenced child sessions. */
export function extractReferencedSubSessions(
  texts: readonly string[],
  subSessions: ReadonlyMap<string, Session> | undefined,
  selfSessionKey: string,
): Session[] {
  if (!subSessions || subSessions.size === 0) return []
  return collectReferencedSubSessions(texts, subSessions, new Set<string>([selfSessionKey]))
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
    const fresh = collectReferencedSubSessions(turn.texts, subSessions, claimed)
    if (fresh.length > 0) byTurn.set(turn.n, fresh)
  }
  return byTurn
}

/** Single authoritative cost calculation for a sub-session card, directly from session summary runs. */
export function subSessionCost(session: Session): { usd: number; hasCost: boolean } {
  const { total } = costStatement(sessionRuns(session))
  return { usd: total.usd, hasCost: total.reported > total.unpriced }
}

/** Expands a native session or truncated historical sidelit session once its full turn log loads. */
export function resolvedSessionRuns(session: Session, turns?: Turn[]): Run[] {
  if (!turns || turns.length === 0) return sessionRuns(session)
  if (session.origin === 'native') {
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
  if (turns.length <= session.turns.length) return sessionRuns(session)
  const byTurn = new Map(session.turns.map((turn) => [turn.n, turn]))
  const merged: TurnSummary[] = turns.map((turn): TurnSummary => {
    const summary = byTurn.get(turn.n)
    return {
      n: turn.n,
      startedAt: summary?.startedAt || turn.startedAt || session.createdAt,
      endedAt: summary?.endedAt ?? turn.endedAt ?? undefined,
      outcome: summary?.outcome ?? (turn.outcome || undefined),
      kind: summary?.kind ?? (turn.kind || undefined),
      tools: Math.max(turn.toolCount, summary?.tools ?? 0),
      failedTools: summary?.failedTools ?? (turn.failedTools || undefined),
      usage: turn.usage || summary?.usage ? ({ ...turn.usage, ...summary?.usage } as Usage) : undefined,
      context: summary?.context ?? turn.context,
      model: summary?.model ?? turn.model ?? session.model,
      brief: summary?.brief ?? (turn.brief || undefined),
      briefId: summary?.briefId,
    }
  })
  const lastLoggedN = turns[turns.length - 1].n
  for (const summary of session.turns) {
    if (summary.n > lastLoggedN) merged.push(summary)
  }
  return sessionRuns({ ...session, turns: merged }).map((run) => ({ ...run, session }))
}
