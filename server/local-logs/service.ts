// Single-toggle server coordinator for local-log usage snapshots, native sessions, and lazy transcript reads.
import type { SwarmSnapshot, UsageApiPayload, WebSettings, WslTarget } from '../../shared/contract.ts'
import type {
  ListedNativeSession,
  LocalLogsSnapshot,
  NativeTranscript,
  ShellLinkHint,
} from '../../shared/local-logs.ts'
import { createLocalLogsClient, type LocalLogsClient } from './client.ts'
import { LocalLogsError } from './errors.ts'
import { wslTargetsKey } from './paths.ts'

const DEFAULT_REFRESH_WAIT_MS = 800
const DEFAULT_CONTINUE_DELAY_MS = 250
const DEFAULT_MAX_AUTO_PASSES = 12
const DEFAULT_SESSION_STALE_MS = 15_000

export interface LocalLogsService {
  getUsage(refresh: boolean, wslTargets: WslTarget[]): Promise<UsageApiPayload>
  getNativeSessions(wslTargets: WslTarget[]): ListedNativeSession[]
  getArchivedSelfKeys?(wslTargets: WslTarget[]): string[]
  getShellLinks?(wslTargets: WslTarget[]): ShellLinkHint[]
  readTranscript(publicId: string, wslTargets: WslTarget[]): Promise<NativeTranscript>
  readSwarm(publicId: string, wslTargets: WslTarget[]): Promise<SwarmSnapshot | null>
  onSettingsChanged(settings: Pick<WebSettings, 'localLogs'> & { wslDistros?: WslTarget[] }): Promise<void>
  close(): Promise<void>
}

export interface LocalLogsServiceOptions {
  initialEnabled?: boolean
  initialWslTargets?: WslTarget[]
  refreshWaitMs?: number
  continueDelayMs?: number
  maxAutoPasses?: number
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

/** Coordinates background local-log scans without blocking HTTP bootstrap or session polling. */
export function createLocalLogsService(
  client: LocalLogsClientLike = createLocalLogsClient(),
  options: LocalLogsServiceOptions = {},
): LocalLogsService {
  const refreshWaitMs = options.refreshWaitMs ?? DEFAULT_REFRESH_WAIT_MS
  const continueDelayMs = options.continueDelayMs ?? DEFAULT_CONTINUE_DELAY_MS
  const maxAutoPasses = options.maxAutoPasses ?? DEFAULT_MAX_AUTO_PASSES
  const sessionStaleMs = options.sessionStaleMs ?? DEFAULT_SESSION_STALE_MS

  let enabled = options.initialEnabled ?? true
  let pinnedWsl: WslTarget[] | null = options.initialWslTargets ? [...options.initialWslTargets] : null
  let snapshot: LocalLogsSnapshot | null = null
  let lastCompletedAt = 0
  let lastError: string | undefined
  let inFlight: Promise<void> | null = null
  let continueTimer: ReturnType<typeof setTimeout> | null = null
  let gen = 0
  let activeWslSig: string | null = null
  let lastEnabled: boolean | null = null

  const isScanning = (): boolean => inFlight !== null || continueTimer !== null

  const clearContinueTimer = (): void => {
    if (continueTimer) {
      clearTimeout(continueTimer)
      continueTimer = null
    }
  }

  const resetState = (): void => {
    clearContinueTimer()
    gen += 1
    snapshot = null
    lastCompletedAt = 0
    lastError = undefined
    inFlight = null
  }

  const startScan = (wslTargets: WslTarget[], remainingPasses: number): Promise<void> => {
    if (inFlight) return inFlight
    clearContinueTimer()
    const myGen = gen
    lastError = undefined
    const job = client
      .scan({ wslTargets }, { env: options.env })
      .then((next) => {
        if (myGen !== gen || !enabled) return
        snapshot = next
        lastCompletedAt = Date.now()
        lastError = undefined
        if (next.partial && remainingPasses > 0) {
          continueTimer = setTimeout(() => {
            continueTimer = null
            if (myGen !== gen || !enabled) return
            void startScan(wslTargets, remainingPasses - 1)
          }, continueDelayMs)
          continueTimer.unref()
        }
      })
      .catch((err: unknown) => {
        if (myGen !== gen) return
        lastError = err instanceof Error ? err.message : String(err)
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
      if (refresh || (!snapshot && !isScanning())) {
        const job = startScan(targets, maxAutoPasses)
        if (refreshWaitMs > 0) await Promise.race([job, waitMs(refreshWaitMs)])
      }
      if (!enabled) return { enabled: false, scanning: false, snapshot: null }
      return {
        enabled: true,
        scanning: isScanning(),
        snapshot,
        ...(lastError ? { error: lastError } : {}),
      }
    },

    getNativeSessions(wslTargets: WslTarget[]): ListedNativeSession[] {
      if (!enabled) return []
      const targets = resolveWsl(wslTargets)
      syncWsl(targets)
      const stale = !snapshot || Date.now() - lastCompletedAt > sessionStaleMs
      if (!isScanning() && stale) {
        void startScan(targets, maxAutoPasses)
      }
      return snapshot?.sessions ?? []
    },

    getArchivedSelfKeys(wslTargets: WslTarget[]): string[] {
      if (!enabled) return []
      syncWsl(resolveWsl(wslTargets))
      return snapshot?.archivedSelfKeys ?? []
    },

    getShellLinks(wslTargets: WslTarget[]): ShellLinkHint[] {
      if (!enabled) return []
      syncWsl(resolveWsl(wslTargets))
      return snapshot?.shellLinks ?? []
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
      const turnedOff = !nextEnabled && (enabled || lastEnabled === true || isScanning() || snapshot !== null)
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
      resetState()
      try {
        await client.abortAll?.()
      } catch {
        // Ignore abort errors on shutdown.
      }
    },
  }
}
