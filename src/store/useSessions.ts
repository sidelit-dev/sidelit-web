// The live session list: polled faster while something runs, with the clock that running durations follow.
import type { Session } from '@shared/contract.ts'
import { useCallback, useEffect, useRef, useState } from 'react'
import { t } from '../i18n'
import { api } from './api'
import { errorText } from './format'

const ACTIVE_POLL_MS = 3_000
const IDLE_POLL_MS = 15_000

export function useSessions(enabled: boolean, notify: (text: string) => void) {
  const [sessions, setSessions] = useState<Session[] | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const inFlightRef = useRef(false)
  const queuedRef = useRef(false)
  const genRef = useRef(0)
  const enabledRef = useRef(enabled)
  enabledRef.current = enabled
  const running = sessions?.some((session) => session.status !== 'idle') ?? false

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
        if (myGen === genRef.current) setSessions(next)
      } catch (err) {
        if (myGen === genRef.current) notify(t('app.loadFailed', { error: errorText(err) }))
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
      setSessions(null)
    }
  }, [enabled, reload])

  // A hidden tab only keeps polling while the title has progress to show.
  useEffect(() => {
    if (!enabled) return
    const poll = () => {
      if (running || document.visibilityState === 'visible') void reload(true)
    }
    const reloadIfVisible = () => {
      if (document.visibilityState === 'visible') void reload(false)
    }
    const id = setInterval(poll, running ? ACTIVE_POLL_MS : IDLE_POLL_MS)
    document.addEventListener('visibilitychange', reloadIfVisible)
    return () => {
      clearInterval(id)
      document.removeEventListener('visibilitychange', reloadIfVisible)
    }
  }, [enabled, running, reload])

  useEffect(() => {
    if (!running) return
    const tick = () => setNow(Date.now())
    tick()
    const id = setInterval(tick, 1000)
    return () => clearInterval(id)
  }, [running])

  return { sessions, now, reload }
}
