// The live session list: polled faster while pending or running, with the clock that running durations follow.
import type { Session, SessionsPending } from '@shared/contract.ts'
import { useCallback, useEffect, useRef, useState } from 'react'
import { t } from '../i18n'
import { api } from './api'
import { errorText } from './format'

const PENDING_POLL_MS = 1_000
const ACTIVE_POLL_MS = 3_000
const IDLE_POLL_MS = 15_000

export function useSessions(enabled: boolean, notify: (text: string) => void) {
  const [sessions, setSessions] = useState<Session[] | null>(null)
  const [pending, setPending] = useState<SessionsPending | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const inFlightRef = useRef(false)
  const queuedRef = useRef(false)
  const genRef = useRef(0)
  const lastErrorRef = useRef('')
  const enabledRef = useRef(enabled)
  enabledRef.current = enabled
  const running = sessions?.some((session) => session.status !== 'idle') ?? false
  const isPending = pending !== null

  const reload = useCallback(
    async (isBackgroundPoll = false) => {
      if (inFlightRef.current) {
        if (!isBackgroundPoll) queuedRef.current = true
        return
      }
      inFlightRef.current = true
      const myGen = genRef.current
      try {
        const next = await api.sessions()
        if (myGen === genRef.current) {
          setSessions(next.sessions)
          setPending(next.pending)
          if (next.error) {
            if (lastErrorRef.current !== next.error) {
              lastErrorRef.current = next.error
              notify(t('app.loadFailed', { error: next.error }))
            }
          } else {
            lastErrorRef.current = ''
          }
        }
      } catch (err) {
        if (myGen === genRef.current) {
          setPending(null)
          notify(t('app.loadFailed', { error: errorText(err) }))
        }
      } finally {
        if (myGen === genRef.current) {
          inFlightRef.current = false
          if (queuedRef.current && enabledRef.current) {
            queuedRef.current = false
            void reload(false)
          }
        }
      }
    },
    [notify],
  )

  useEffect(() => {
    if (enabled) {
      void reload(false)
    } else {
      genRef.current += 1
      inFlightRef.current = false
      queuedRef.current = false
      lastErrorRef.current = ''
      setSessions(null)
      setPending(null)
    }
  }, [enabled, reload])

  // A hidden tab only keeps polling while the title has progress to show; visible tabs poll fast while pending.
  useEffect(() => {
    if (!enabled) return
    const poll = () => {
      if (running || document.visibilityState === 'visible') void reload(true)
    }
    const reloadIfVisible = () => {
      if (document.visibilityState === 'visible') void reload(false)
    }
    const pollMs = isPending ? PENDING_POLL_MS : running ? ACTIVE_POLL_MS : IDLE_POLL_MS
    const id = setInterval(poll, pollMs)
    document.addEventListener('visibilitychange', reloadIfVisible)
    return () => {
      clearInterval(id)
      document.removeEventListener('visibilitychange', reloadIfVisible)
    }
  }, [enabled, isPending, running, reload])

  useEffect(() => {
    if (!running) return
    const tick = () => setNow(Date.now())
    tick()
    const id = setInterval(tick, 1000)
    return () => clearInterval(id)
  }, [running])

  return { sessions, pending, now, reload }
}
