// Full replies, event logs, and Swarm boards, loaded lazily when opened and refreshed while active.
import type { Session, SessionDetail, SessionEvent, SwarmSnapshot } from '@shared/contract.ts'
import { sessionKey } from '@shared/main-sessions.ts'
import { buildTurns, type Turn } from '@shared/turns.ts'
import { useCallback, useRef, useState } from 'react'
import { api } from './api'
import { errorText } from './format'

interface Entry {
  /** The state of the session that was loaded. */
  version: string
  error: string
}

export interface ReadEntry extends Entry {
  data?: SessionDetail
}

export interface LogEntry extends Entry {
  events: SessionEvent[]
  turns: Turn[]
  since: number
}

export interface SwarmEntry {
  data?: SwarmSnapshot | null
  loading?: boolean
  error?: string
  version: string
}

const MAX_EVENT_PAGES = 100
const MAX_EVENTS = 20_000

const versionOf = ({ updatedAt, status, turns, openTurn }: Session) =>
  `${updatedAt}:${status}:${turns.length}:${openTurn ? 1 : 0}`

export function useTranscripts() {
  const [reads, setReads] = useState<Record<string, ReadEntry>>({})
  const [logs, setLogs] = useState<Record<string, LogEntry>>({})
  const [swarms, setSwarms] = useState<Record<string, SwarmEntry>>({})
  const loaded = useRef({ reads, logs, swarms })
  loaded.current = { reads, logs, swarms }
  const inFlight = useRef(new Set<string>())
  const queued = useRef(new Map<string, Session>())
  const queuedSwarm = useRef(new Map<string, { session: Session; force: boolean }>())

  /** A running session is always read again, a finished one only after it changed or failed to load. */
  const load = useCallback((session: Session, force = false) => {
    const key = sessionKey(session)
    const { id, env } = session
    const version = versionOf(session)
    const read = loaded.current.reads[key]
    const log = loaded.current.logs[key]

    const refresh = (kind: string, entry: Entry | undefined, run: () => Promise<void>) => {
      const job = `${kind}:${key}`
      const current = session.status === 'idle' && entry?.version === version && !entry.error
      if (current && !force) return
      if (inFlight.current.has(job)) {
        // Keep the latest state so a running -> idle transition is never dropped mid-fetch.
        queued.current.set(job, session)
        return
      }
      inFlight.current.add(job)
      void run().finally(() => {
        inFlight.current.delete(job)
        const pending = queued.current.get(job)
        if (pending) {
          queued.current.delete(job)
          if (versionOf(pending) !== version || pending.status !== 'idle') load(pending)
        }
      })
    }

    refresh('read', read, async () => {
      let data = read?.data
      let error = ''
      try {
        data = await api.session(id, env)
      } catch (err) {
        error = errorText(err)
      }
      setReads((prev) => ({ ...prev, [key]: { data, error, version } }))
    })

    // Native logs re-parse a full file on demand, so always replace from 0 to avoid skipping live open-turn frames.
    refresh('log', log, async () => {
      if (id.startsWith('nat-')) {
        let events = log?.events ?? []
        let since = log?.since ?? 0
        let error = ''
        try {
          const page = await api.events(id, 0, env)
          events = page.events.slice(0, MAX_EVENTS)
          since = page.nextSeq
        } catch (err) {
          error = errorText(err)
        }
        setLogs((prev) => ({ ...prev, [key]: { events, turns: buildTurns(events), since, error, version } }))
        return
      }

      // Sidelit logs only append, so loading resumes where the last page ended.
      const events = [...(log?.events ?? [])]
      let since = log?.since ?? 0
      let error = ''
      try {
        for (let pages = 0, more = true; more && pages < MAX_EVENT_PAGES && events.length < MAX_EVENTS; pages += 1) {
          const page = await api.events(id, since, env)
          if (page.nextSeq > since) {
            events.push(...page.events.slice(0, MAX_EVENTS - events.length))
            since = page.nextSeq
            more = page.more === true && events.length < MAX_EVENTS
          } else {
            more = false
          }
        }
      } catch (err) {
        error = errorText(err)
      }
      setLogs((prev) => ({ ...prev, [key]: { events, turns: buildTurns(events), since, error, version } }))
    })
  }, [])

  /** Lazily loads a session's read-only Swarm snapshot and refreshes silently while active. */
  const loadSwarm = useCallback((session: Session, force = false) => {
    if (!session.hasSwarm) return
    const key = sessionKey(session)
    const version = versionOf(session)
    const entry = loaded.current.swarms[key]
    const current = session.status === 'idle' && entry?.version === version && !entry.error
    if (current && !force) return

    const job = `swarm:${key}`
    if (inFlight.current.has(job)) {
      queuedSwarm.current.set(job, { session, force })
      return
    }
    inFlight.current.add(job)
    if (entry?.data === undefined) {
      setSwarms((prev) => ({ ...prev, [key]: { ...prev[key], loading: true, version } }))
    }

    void (async () => {
      let data = entry?.data
      let error = ''
      try {
        data = await api.swarm(session.id, session.env)
      } catch (err) {
        error = errorText(err)
      }
      setSwarms((prev) => ({ ...prev, [key]: { data, loading: false, error: error || undefined, version } }))
    })().finally(() => {
      inFlight.current.delete(job)
      const pending = queuedSwarm.current.get(job)
      if (pending) {
        queuedSwarm.current.delete(job)
        loadSwarm(pending.session, pending.force)
      }
    })
  }, [])

  return { reads, logs, swarms, load, loadSwarm }
}
