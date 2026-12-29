// Full replies and event logs, loaded when someone opens a session and kept until it changes.
import type { Session, SessionDetail, SessionEvent } from '@shared/contract.ts'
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

const MAX_EVENT_PAGES = 100
const MAX_EVENTS = 20_000

const versionOf = ({ updatedAt, status, turns }: Session) => `${updatedAt}:${status}:${turns.length}`

export function useTranscripts() {
  const [reads, setReads] = useState<Record<string, ReadEntry>>({})
  const [logs, setLogs] = useState<Record<string, LogEntry>>({})
  const loaded = useRef({ reads, logs })
  loaded.current = { reads, logs }
  const inFlight = useRef(new Set<string>())
  const queued = useRef(new Map<string, Session>())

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

    // Logs only grow, so loading resumes where the last page ended.
    refresh('log', log, async () => {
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

  return { reads, logs, load }
}
