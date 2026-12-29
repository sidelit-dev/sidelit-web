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
  const lastRequest = useRef(0)
  const running = sessions?.some((session) => session.status !== 'idle') ?? false

  const reload = useCallback(async () => {
    const request = ++lastRequest.current
    try {
      const next = await api.sessions()
      if (request === lastRequest.current) setSessions(next)
    } catch (err) {
      if (request === lastRequest.current) notify(t('app.loadFailed', { error: errorText(err) }))
    }
  }, [notify])

  useEffect(() => {
    if (enabled) void reload()
    else {
      lastRequest.current += 1
      setSessions(null)
    }
  }, [enabled, reload])

  // A hidden tab only keeps polling while the title has progress to show.
  useEffect(() => {
    if (!enabled) return
    const reloadIfVisible = () => {
      if (document.visibilityState === 'visible') void reload()
    }
    const id = setInterval(running ? reload : reloadIfVisible, running ? ACTIVE_POLL_MS : IDLE_POLL_MS)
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
