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
  error?: string
}

export interface ReadEntry {
  version: string
  error: string
  data?: SessionDetail
}

export interface LogEntry {
  version: string
  error: string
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

interface QueuedJob {
  session: Session
  force: boolean
  replay: (session: Session, force: boolean) => void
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
  const queued = useRef(new Map<string, QueuedJob>())

  /** Deduplicates concurrent fetches per job key, replaying the latest trailing request once in-flight work completes. */
  const enqueue = useCallback(
    (
      job: string,
      session: Session,
      entry: Entry | undefined,
      force: boolean,
      run: (version: string) => Promise<void>,
      replay: (next: Session, nextForce: boolean) => void,
    ) => {
      const version = versionOf(session)
      const current = session.status === 'idle' && entry?.version === version && !entry.error
      if (current && !force) return
      if (inFlight.current.has(job)) {
        const prev = queued.current.get(job)
        queued.current.set(job, { session, force: Boolean(prev?.force || force), replay })
        return
      }
      inFlight.current.add(job)
      void run(version).finally(() => {
        inFlight.current.delete(job)
        const pending = queued.current.get(job)
        if (!pending) return
        queued.current.delete(job)
        if (pending.force || versionOf(pending.session) !== version || pending.session.status !== 'idle') {
          pending.replay(pending.session, pending.force)
        }
      })
    },
    [],
  )

  const loadRead = useCallback(
    (session: Session, force = false) => {
      const key = sessionKey(session)
      const read = loaded.current.reads[key]
      enqueue(
        `read:${key}`,
        session,
        read,
        force,
        async (version) => {
          let data = read?.data
          let error = ''
          try {
            data = await api.session(session.id, session.env)
          } catch (err) {
            error = errorText(err)
          }
          setReads((prev) => ({ ...prev, [key]: { data, error, version } }))
        },
        loadRead,
      )
    },
    [enqueue],
  )

  const loadLog = useCallback(
    (session: Session, force = false) => {
      const key = sessionKey(session)
      const log = loaded.current.logs[key]
      enqueue(
        `log:${key}`,
        session,
        log,
        force,
        async (version) => {
          // Native logs re-parse a full file on demand, so always replace from 0 to avoid skipping live open-turn frames.
          if (session.id.startsWith('nat-')) {
            let events = log?.events ?? []
            let since = log?.since ?? 0
            let error = ''
            try {
              const page = await api.events(session.id, 0, session.env)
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
            for (
              let pages = 0, more = true;
              more && pages < MAX_EVENT_PAGES && events.length < MAX_EVENTS;
              pages += 1
            ) {
              const page = await api.events(session.id, since, session.env)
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
        },
        loadLog,
      )
    },
    [enqueue],
  )

  /** A running session is always read again, a finished one only after it changed or failed to load. */
  const load = useCallback(
    (session: Session, force = false) => {
      loadRead(session, force)
      loadLog(session, force)
    },
    [loadRead, loadLog],
  )

  /** Lazily loads a session's read-only Swarm snapshot and refreshes silently while active. */
  const loadSwarm = useCallback(
    (session: Session, force = false) => {
      if (!session.hasSwarm) return
      const key = sessionKey(session)
      const entry = loaded.current.swarms[key]
      enqueue(
        `swarm:${key}`,
        session,
        entry,
        force,
        async (version) => {
          if (entry?.data === undefined) {
            setSwarms((prev) => ({ ...prev, [key]: { ...prev[key], loading: true, version } }))
          }
          let data = entry?.data
          let error = ''
          try {
            data = await api.swarm(session.id, session.env)
          } catch (err) {
            error = errorText(err)
          }
          setSwarms((prev) => ({ ...prev, [key]: { data, loading: false, error: error || undefined, version } }))
        },
        loadSwarm,
      )
    },
    [enqueue],
  )

  return { reads, logs, swarms, load, loadSwarm }
}
