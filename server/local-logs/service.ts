// Single-toggle server coordinator for local-log usage snapshots, native sessions, and lazy transcript reads.
import type { SwarmSnapshot, UsageApiPayload, WebSettings, WslTarget } from '../../shared/contract.ts'
import type {
  ListedNativeSession,
  LocalLogsSnapshot,
  LocalLogsStreamFrame,
  NativeTranscript,
  ShellLinkHint,
} from '../../shared/local-logs.ts'
import { createLocalLogsClient, type LocalLogsClient } from './client.ts'
import { LocalLogsError } from './errors.ts'
import { wslTargetsKey } from './paths.ts'

const DEFAULT_REFRESH_WAIT_MS = 60
const DEFAULT_SESSION_STALE_MS = 15_000

export interface LocalLogsHistoryStatus {
  ready: boolean
  scanning: boolean
  done: number
  total: number
}

export interface LocalLogsService {
  getUsage(refresh: boolean, wslTargets: WslTarget[]): Promise<UsageApiPayload>
  getNativeSessions(wslTargets: WslTarget[]): ListedNativeSession[]
  getArchivedSelfKeys?(wslTargets: WslTarget[]): string[]
  getShellLinks?(wslTargets: WslTarget[]): ShellLinkHint[]
  warm?(wslTargets: WslTarget[]): void
  getHistoryStatus?(wslTargets: WslTarget[]): LocalLogsHistoryStatus
  readTranscript(publicId: string, wslTargets: WslTarget[]): Promise<NativeTranscript>
  readSwarm(publicId: string, wslTargets: WslTarget[]): Promise<SwarmSnapshot | null>
  onSettingsChanged(settings: Pick<WebSettings, 'localLogs'> & { wslDistros?: WslTarget[] }): Promise<void>
  close(): Promise<void>
}

export interface LocalLogsServiceOptions {
  initialEnabled?: boolean
  initialWslTargets?: WslTarget[]
  refreshWaitMs?: number
  sessionStaleMs?: number
  env?: NodeJS.ProcessEnv
}

type LocalLogsClientLike = Pick<LocalLogsClient, 'scan' | 'readTranscript' | 'clearCache'> &
  Partial<Pick<LocalLogsClient, 'readSwarm' | 'abortAll'>>

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref()
  })
}

/** Coordinates single-pass streaming local-log scans without blocking HTTP bootstrap or session polling. */
export function createLocalLogsService(
  client: LocalLogsClientLike = createLocalLogsClient(),
  options: LocalLogsServiceOptions = {},
): LocalLogsService & Required<Pick<LocalLogsService, 'warm' | 'getHistoryStatus'>> {
  const refreshWaitMs = options.refreshWaitMs ?? DEFAULT_REFRESH_WAIT_MS
  const sessionStaleMs = options.sessionStaleMs ?? DEFAULT_SESSION_STALE_MS

  let enabled = options.initialEnabled ?? true
  let pinnedWsl: WslTarget[] | null = options.initialWslTargets ? [...options.initialWslTargets] : null
  let sessionSnapshot: LocalLogsSnapshot | null = null
  let usageSnapshot: LocalLogsSnapshot | null = null
  let progress = { ready: false, done: 0, total: 0 }
  let lastSettledAt = 0
  let lastError: string | undefined
  let inFlight: Promise<void> | null = null
  let gen = 0
  let activeWslSig: string | null = null
  let lastEnabled: boolean | null = null

  const isScanning = (): boolean => inFlight !== null
  const isDue = (): boolean => !inFlight && Date.now() - lastSettledAt > sessionStaleMs

  const resetState = (): void => {
    gen += 1
    sessionSnapshot = null
    usageSnapshot = null
    progress = { ready: false, done: 0, total: 0 }
    lastSettledAt = 0
    lastError = undefined
    inFlight = null
  }

  const startScan = (wslTargets: WslTarget[]): Promise<void> => {
    if (inFlight) return inFlight
    const myGen = gen
    lastError = undefined
    progress = { ready: sessionSnapshot !== null || lastSettledAt > 0, done: 0, total: 0 }

    const onFrame = (frame: LocalLogsStreamFrame): void => {
      if (myGen !== gen || !enabled) return
      if (frame.kind === 'progress') {
        progress = { ready: sessionSnapshot !== null || lastSettledAt > 0, done: frame.done, total: frame.total }
        return
      }
      if (frame.kind === 'snapshot') {
        if (frame.includesBuckets === false && usageSnapshot !== null) return
        sessionSnapshot = frame.data
        if (frame.includesBuckets !== false) {
          usageSnapshot = frame.data
        }
        progress = { ready: true, done: frame.done, total: frame.total }
      }
    }

    const job = client
      .scan({ wslTargets }, { env: options.env, onFrame })
      .then((next) => {
        if (myGen !== gen || !enabled) return
        sessionSnapshot = next
        usageSnapshot = next
        lastSettledAt = Date.now()
        progress = { ready: true, done: progress.total, total: progress.total }
        lastError = undefined
      })
      .catch((err: unknown) => {
        if (myGen !== gen) return
        lastError = err instanceof Error ? err.message : String(err)
        lastSettledAt = Date.now()
        progress = { ...progress, ready: true }
      })
      .finally(() => {
        if (inFlight === job) inFlight = null
      })
    inFlight = job
    return job
  }

  const resolveWsl = (callerTargets: WslTarget[]): WslTarget[] => pinnedWsl ?? callerTargets

  const syncWsl = (wslTargets: WslTarget[]): void => {
    const sig = wslTargetsKey(wslTargets)
    if (activeWslSig !== null && sig !== activeWslSig) resetState()
    activeWslSig = sig
  }

  return {
    async getUsage(refresh: boolean, wslTargets: WslTarget[]): Promise<UsageApiPayload> {
      if (!enabled) return { enabled: false, scanning: false, snapshot: null }
      const targets = resolveWsl(wslTargets)
      syncWsl(targets)
      if (refresh || (!usageSnapshot && isDue())) {
        const job = startScan(targets)
        if (refreshWaitMs > 0) await Promise.race([job, waitMs(refreshWaitMs)])
      } else if (!usageSnapshot && inFlight && refreshWaitMs > 0) {
        await Promise.race([inFlight, waitMs(refreshWaitMs)])
      }
      if (!enabled) return { enabled: false, scanning: false, snapshot: null }
      return {
        enabled: true,
        scanning: isScanning(),
        snapshot: usageSnapshot,
        ...(lastError ? { error: lastError } : {}),
      }
    },

    getNativeSessions(wslTargets: WslTarget[]): ListedNativeSession[] {
      if (!enabled) return []
      const targets = resolveWsl(wslTargets)
      syncWsl(targets)
      if (isDue()) {
        void startScan(targets)
      }
      return sessionSnapshot?.sessions ?? []
    },

    getArchivedSelfKeys(wslTargets: WslTarget[]): string[] {
      if (!enabled) return []
      syncWsl(resolveWsl(wslTargets))
      return sessionSnapshot?.archivedSelfKeys ?? []
    },

    getShellLinks(wslTargets: WslTarget[]): ShellLinkHint[] {
      if (!enabled) return []
      syncWsl(resolveWsl(wslTargets))
      return sessionSnapshot?.shellLinks ?? []
    },

    warm(wslTargets: WslTarget[]): void {
      if (!enabled) return
      const targets = resolveWsl(wslTargets)
      syncWsl(targets)
      if (sessionSnapshot === null && lastSettledAt === 0 && !isScanning()) {
        void startScan(targets)
      }
    },

    getHistoryStatus(wslTargets: WslTarget[]): LocalLogsHistoryStatus {
      if (!enabled) return { ready: true, scanning: false, done: 0, total: 0 }
      syncWsl(resolveWsl(wslTargets))
      return {
        ready: sessionSnapshot !== null || lastSettledAt > 0,
        scanning: isScanning() && lastSettledAt === 0,
        done: progress.done,
        total: progress.total,
      }
    },

    readTranscript(publicId: string, wslTargets: WslTarget[]): Promise<NativeTranscript> {
      if (!enabled) return Promise.reject(new LocalLogsError('forbidden', 'Local log reading is disabled.'))
      return client.readTranscript(publicId, resolveWsl(wslTargets), { env: options.env })
    },

    readSwarm(publicId: string, wslTargets: WslTarget[]): Promise<SwarmSnapshot | null> {
      if (!enabled) return Promise.reject(new LocalLogsError('forbidden', 'Local log reading is disabled.'))
      const targets = resolveWsl(wslTargets)
      return client.readSwarm ? client.readSwarm(publicId, targets, { env: options.env }) : Promise.resolve(null)
    },

    async onSettingsChanged(settings: Pick<WebSettings, 'localLogs'> & { wslDistros?: WslTarget[] }): Promise<void> {
      const nextEnabled = settings.localLogs === true
      if (settings.wslDistros !== undefined) pinnedWsl = [...settings.wslDistros]
      const nextWslSig = settings.wslDistros !== undefined ? wslTargetsKey(settings.wslDistros) : null
      const wslChanged = nextWslSig !== null && activeWslSig !== null && nextWslSig !== activeWslSig
      const turnedOff =
        !nextEnabled &&
        (enabled || lastEnabled === true || isScanning() || sessionSnapshot !== null || usageSnapshot !== null)
      const prevEnabled = lastEnabled
      enabled = nextEnabled
      lastEnabled = nextEnabled

      if (turnedOff || wslChanged) {
        resetState()
      }
      if (nextWslSig !== null) activeWslSig = nextWslSig

      const myGen = gen
      if (turnedOff || wslChanged) {
        try {
          await client.abortAll?.()
        } catch {
          // Ignore abort errors during cleanup.
        }
      }

      if (!enabled && prevEnabled !== false && gen === myGen) {
        try {
          client.clearCache(options.env)
        } catch {
          // Ignore cache cleanup errors when toggling off.
        }
      }
    },

    async close(): Promise<void> {
      enabled = false
      resetState()
      try {
        await client.abortAll?.()
      } catch {
        // Ignore abort errors on shutdown.
      }
    },
  }
}
