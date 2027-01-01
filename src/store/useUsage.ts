// Usage analytics state: fetches /api/usage lazily when Usage is active, with non-blocking scan polling and sidelit fallback.
import type { Agent, Session, UsageApiPayload, WslTarget } from '@shared/contract.ts'
import type { AgentCoverage, UsageBucket } from '@shared/local-logs.ts'
import {
  bucketsFromSessions,
  formatDateInTimeZone,
  rollupUsage,
  type UsageMeasurement,
  type UsageRollup,
} from '@shared/usage-rollup.ts'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api } from './api'
import { errorText } from './format'

const TIMEZONE_STORAGE_KEY = 'sidelit-web.usage.timeZone'
const TIMEFRAME_STORAGE_KEY = 'sidelit-web.usage.timeframe'
const ROLLOVER_POLL_MS = 60_000
const SCAN_POLL_MS = 2_500
const EMPTY_BUCKETS: UsageBucket[] = []
const EMPTY_TOTALS: UsageRollup['totals'] = {
  inputTokens: 0,
  freshInputTokens: 0,
  cachedInputTokens: 0,
  cacheWriteInputTokens: 0,
  cacheWrite1hInputTokens: 0,
  outputTokens: 0,
  totalTokens: 0,
  requests: 0,
  unpricedRequests: 0,
  usd: 0,
  uncachedUsd: 0,
  cacheSavingsUsd: 0,
  activeDays: 0,
}

/** `0` selects all available dates; `7` and `30` select contiguous calendar windows ending today. */
export type UsageTimeframe = 7 | 30 | 0

export interface UseUsageOptions {
  /** True only while the Usage tab is open, avoiding eager startup fetches and background aggregation. */
  active: boolean
  localLogsEnabled: boolean
  sessions: readonly Session[]
  wslDistros?: readonly WslTarget[]
}

function readStoredTimeZone(): string {
  try {
    return localStorage.getItem(TIMEZONE_STORAGE_KEY) || 'auto'
  } catch {
    return 'auto'
  }
}

function readStoredTimeframe(): UsageTimeframe {
  try {
    const raw = localStorage.getItem(TIMEFRAME_STORAGE_KEY)
    if (raw === '7') return 7
    if (raw === '30') return 30
    if (raw === '0') return 0
  } catch {
    // Storage may be unavailable in restricted browser contexts.
  }
  return 30
}

function detectLocalTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

export function useUsage({ active, localLogsEnabled, sessions, wslDistros }: UseUsageOptions) {
  const [payload, setPayload] = useState<UsageApiPayload | null>(null)
  const [loading, setLoading] = useState(false)
  const [clientError, setClientError] = useState<string | null>(null)
  const [timeframe, setTimeframeState] = useState<UsageTimeframe>(readStoredTimeframe)
  const [timeZoneSelection, setTimeZoneState] = useState<string>(readStoredTimeZone)
  const [nowMs, setNowMs] = useState(() => Date.now())
  const localTimeZone = useMemo(() => detectLocalTimeZone(), [])
  const requestId = useRef(0)
  const foregroundId = useRef(0)
  const payloadRef = useRef<UsageApiPayload | null>(null)
  payloadRef.current = payload
  const wslKey = useMemo(
    () =>
      (wslDistros ?? [])
        .map((target) => `${target.distro}:${[...target.agents].sort().join(',')}`)
        .sort()
        .join('|'),
    [wslDistros],
  )
  const prevWslKey = useRef(wslKey)

  const setTimeframe = useCallback((next: UsageTimeframe) => {
    setTimeframeState(next)
    try {
      localStorage.setItem(TIMEFRAME_STORAGE_KEY, String(next))
    } catch {
      // Ignore storage quota or privacy-mode failures.
    }
  }, [])

  const setTimeZoneSelection = useCallback((next: string) => {
    const normalized = next.trim() || 'auto'
    setTimeZoneState(normalized)
    try {
      localStorage.setItem(TIMEZONE_STORAGE_KEY, normalized)
    } catch {
      // Ignore storage quota or privacy-mode failures.
    }
  }, [])

  const load = useCallback(
    async (refresh = false, quiet = false) => {
      if (!active || !localLogsEnabled) return
      const current = ++requestId.current
      const fg = quiet ? 0 : ++foregroundId.current
      if (!quiet) {
        setLoading(true)
        setClientError(null)
      }
      try {
        const next = await api.usage(refresh)
        if (current === requestId.current) {
          setPayload(next)
          setClientError(null)
          setNowMs(Date.now())
        }
      } catch (err) {
        if (current !== requestId.current) return
        setClientError(errorText(err))
      } finally {
        if (!quiet && fg === foregroundId.current) setLoading(false)
      }
    },
    [active, localLogsEnabled],
  )

  useEffect(() => {
    if (!localLogsEnabled) {
      requestId.current += 1
      foregroundId.current += 1
      payloadRef.current = null
      setPayload(null)
      setClientError(null)
      setLoading(false)
      prevWslKey.current = wslKey
      return
    }
    let invalidated = false
    if (prevWslKey.current !== wslKey) {
      prevWslKey.current = wslKey
      requestId.current += 1
      payloadRef.current = null
      setPayload(null)
      invalidated = true
    }
    if (!active) return
    void load(false, !invalidated && payloadRef.current !== null)
  }, [active, localLogsEnabled, wslKey, load])

  const scanning = localLogsEnabled && payload?.scanning === true

  // Gently poll while the Usage tab is active and a background local-log scan is in progress.
  useEffect(() => {
    if (!active || !scanning) return
    const pollIfVisible = () => {
      if (document.visibilityState === 'visible') void load(false, true)
    }
    const id = setInterval(pollIfVisible, SCAN_POLL_MS)
    document.addEventListener('visibilitychange', pollIfVisible)
    return () => {
      clearInterval(id)
      document.removeEventListener('visibilitychange', pollIfVisible)
    }
  }, [active, scanning, load])

  const requestedTimeZone = timeZoneSelection === 'auto' ? localTimeZone : timeZoneSelection

  // Advance the 7D/30D window automatically when an active Usage tab crosses local or selected-zone midnight.
  useEffect(() => {
    if (!active) return
    const checkRollover = () => {
      const now = Date.now()
      setNowMs((prev) =>
        formatDateInTimeZone(now, requestedTimeZone) === formatDateInTimeZone(prev, requestedTimeZone) ? prev : now,
      )
    }
    checkRollover()
    const onVisibility = () => {
      if (document.visibilityState === 'visible') checkRollover()
    }
    const id = setInterval(checkRollover, ROLLOVER_POLL_MS)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      clearInterval(id)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [active, requestedTimeZone])

  const snapshot = localLogsEnabled ? (payload?.snapshot ?? null) : null
  const awaitingFirstScan =
    localLogsEnabled &&
    snapshot === null &&
    (loading || scanning || (active && payload === null && clientError === null))
  const usingLocalLogs = localLogsEnabled && snapshot !== null
  const needsSessionBuckets = active && !usingLocalLogs && !awaitingFirstScan
  const sessionBuckets = useMemo(
    () => (needsSessionBuckets ? bucketsFromSessions(sessions) : EMPTY_BUCKETS),
    [needsSessionBuckets, sessions],
  )
  const buckets = usingLocalLogs ? snapshot.buckets : awaitingFirstScan ? EMPTY_BUCKETS : sessionBuckets
  const source: 'local-logs' | 'sidelit' = usingLocalLogs || awaitingFirstScan ? 'local-logs' : 'sidelit'
  const measurement: UsageMeasurement = usingLocalLogs || awaitingFirstScan ? 'requests' : 'turns'
  const scannedAt = usingLocalLogs ? snapshot.scannedAt : null
  const partial = usingLocalLogs ? snapshot.partial : false
  const coverage: Partial<Record<Agent, AgentCoverage>> = usingLocalLogs ? snapshot.coverage : {}
  const warnings = usingLocalLogs ? (snapshot.warnings ?? []) : []
  const error = clientError ?? (localLogsEnabled ? (payload?.error ?? null) : null)

  const rollup: UsageRollup = useMemo(() => {
    if (!active) {
      return {
        timeZone: requestedTimeZone,
        measurement,
        daily: [],
        byAgent: [],
        byModel: [],
        totals: EMPTY_TOTALS,
      }
    }
    return rollupUsage(buckets, {
      timeZone: requestedTimeZone,
      days: timeframe > 0 ? timeframe : undefined,
      nowMs,
      measurement,
    })
  }, [active, buckets, requestedTimeZone, timeframe, nowMs, measurement])

  return {
    localLogsEnabled,
    source,
    loading,
    scanning,
    error,
    partial,
    coverage,
    warnings,
    scannedAt,
    timeframe,
    setTimeframe,
    timeZoneSelection,
    setTimeZoneSelection,
    localTimeZone,
    effectiveTimeZone: rollup.timeZone,
    rollup,
    refresh: () => void load(true, false),
  }
}

export type UsageStore = ReturnType<typeof useUsage>
