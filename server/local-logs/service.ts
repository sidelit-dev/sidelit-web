// Non-blocking server coordinator for local-log usage snapshots, allowlisted host titles, and opt-out cleanup.
import type { UsageApiPayload, WebSettings, WslTarget } from '../../shared/contract.ts'
import type { LocalLogsSnapshot } from '../../shared/local-logs.ts'
import { purgeCachedTitles, purgeCachedUsage } from './cache.ts'
import { createLocalLogsClient, type LocalLogsClient } from './client.ts'

const DEFAULT_TITLE_STALE_MS = 30_000
const DEFAULT_REFRESH_WAIT_MS = 800
const DEFAULT_CONTINUE_DELAY_MS = 250
const DEFAULT_MAX_AUTO_PASSES = 12
const OWNER_KEY_PATTERN = /^[0-9a-f]{16}$/

export interface LocalLogsService {
  getUsage(refresh: boolean, wslTargets: WslTarget[]): Promise<UsageApiPayload>
  getMatchedTitles(ownerKeys: string[], wslTargets: WslTarget[]): Record<string, string>
  onSettingsChanged(
    settings: Pick<WebSettings, 'localLogsUsage' | 'localLogsTitles'> & { wslDistros?: WslTarget[] },
  ): Promise<void>
  close?(): Promise<void>
}

export interface LocalLogsServiceOptions {
  titleStaleMs?: number
  refreshWaitMs?: number
  continueDelayMs?: number
  maxAutoPasses?: number
  env?: NodeJS.ProcessEnv
}

type LocalLogsClientLike = Pick<LocalLogsClient, 'scan' | 'clearCache'> & Partial<Pick<LocalLogsClient, 'abortAll'>>

function wslSignature(targets: WslTarget[]): string {
  return targets
    .map((t) => `${t.distro.toLowerCase()}:${[...t.agents].sort().join(',')}`)
    .sort()
    .join('|')
}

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
  const titleStaleMs = options.titleStaleMs ?? DEFAULT_TITLE_STALE_MS
  const refreshWaitMs = options.refreshWaitMs ?? DEFAULT_REFRESH_WAIT_MS
  const continueDelayMs = options.continueDelayMs ?? DEFAULT_CONTINUE_DELAY_MS
  const maxAutoPasses = options.maxAutoPasses ?? DEFAULT_MAX_AUTO_PASSES

  let usageSnapshot: LocalLogsSnapshot | null = null
  let usageScanning = false
  let usageError: string | undefined
  let usageInFlight: Promise<void> | null = null
  let continueTimer: ReturnType<typeof setTimeout> | null = null
  let usageGen = 0
  let usageWslSig: string | null = null

  let titlesMap: Record<string, string> = {}
  let titlesScannedAt = 0
  let titlesScanning = false
  let titlesGen = 0
  let titlesWslSig: string | null = null
  const titlesRequested = new Set<string>()
  let lastSettingsWslSig: string | null = null
  let lastUsageOn: boolean | null = null
  let lastTitlesOn: boolean | null = null

  const clearContinueTimer = (): void => {
    if (continueTimer) {
      clearTimeout(continueTimer)
      continueTimer = null
    }
  }

  const resetUsageState = (): void => {
    clearContinueTimer()
    usageGen += 1
    usageSnapshot = null
    usageScanning = false
    usageError = undefined
    usageInFlight = null
  }

  const resetTitlesState = (): void => {
    titlesGen += 1
    titlesMap = {}
    titlesScannedAt = 0
    titlesScanning = false
    titlesRequested.clear()
  }

  const startUsageScan = (wslTargets: WslTarget[], remainingPasses: number): Promise<void> => {
    if (usageInFlight) return usageInFlight
    clearContinueTimer()
    const gen = usageGen
    usageScanning = true
    usageError = undefined
    const job = client
      .scan({ includeUsage: true, includeTitles: false, wslTargets }, { env: options.env })
      .then((snapshot) => {
        if (gen !== usageGen) return
        usageSnapshot = snapshot
        usageError = undefined
        if (snapshot.partial && remainingPasses > 0) {
          continueTimer = setTimeout(() => {
            continueTimer = null
            if (gen !== usageGen) return
            void startUsageScan(wslTargets, remainingPasses - 1)
          }, continueDelayMs)
          continueTimer.unref()
        } else {
          usageScanning = false
        }
      })
      .catch((err: unknown) => {
        if (gen !== usageGen) return
        usageError = err instanceof Error ? err.message : String(err)
        usageScanning = false
      })
      .finally(() => {
        if (usageInFlight === job) usageInFlight = null
      })
    usageInFlight = job
    return job
  }

  return {
    async getUsage(refresh: boolean, wslTargets: WslTarget[]): Promise<UsageApiPayload> {
      const sig = wslSignature(wslTargets)
      if (usageWslSig !== null && sig !== usageWslSig) {
        resetUsageState()
      }
      usageWslSig = sig

      if (refresh) {
        clearContinueTimer()
        const job = startUsageScan(wslTargets, maxAutoPasses)
        if (refreshWaitMs > 0) {
          await Promise.race([job, waitMs(refreshWaitMs)])
        }
      } else if (!usageSnapshot && !usageScanning) {
        const job = startUsageScan(wslTargets, maxAutoPasses)
        if (refreshWaitMs > 0) {
          await Promise.race([job, waitMs(refreshWaitMs)])
        }
      }
      return {
        enabled: true,
        scanning: usageScanning,
        snapshot: usageSnapshot,
        ...(usageError ? { error: usageError } : {}),
      }
    },

    getMatchedTitles(ownerKeys: string[], wslTargets: WslTarget[]): Record<string, string> {
      const sig = wslSignature(wslTargets)
      if (titlesWslSig !== null && sig !== titlesWslSig) {
        resetTitlesState()
      }
      titlesWslSig = sig

      const keys = [...new Set(ownerKeys.filter((key) => OWNER_KEY_PATTERN.test(key)))]
      if (keys.length === 0) return {}

      const hasNewKey = keys.some((key) => !titlesRequested.has(key))
      const stale = titlesScannedAt === 0 || Date.now() - titlesScannedAt > titleStaleMs

      if (!titlesScanning && (hasNewKey || stale)) {
        const gen = titlesGen
        titlesScanning = true
        for (const key of keys) titlesRequested.add(key)
        void client
          .scan({ includeUsage: false, includeTitles: true, ownerKeys: keys, wslTargets }, { env: options.env })
          .then((snapshot) => {
            if (gen !== titlesGen) return
            titlesMap = { ...titlesMap, ...snapshot.titles }
            titlesScannedAt = Date.now()
          })
          .catch(() => {})
          .finally(() => {
            if (gen === titlesGen) titlesScanning = false
          })
      }

      const matched: Record<string, string> = {}
      for (const key of keys) {
        if (titlesMap[key]) matched[key] = titlesMap[key]
      }
      return matched
    },

    async onSettingsChanged(
      settings: Pick<WebSettings, 'localLogsUsage' | 'localLogsTitles'> & { wslDistros?: WslTarget[] },
    ): Promise<void> {
      const usageOn = settings.localLogsUsage === true
      const titlesOn = settings.localLogsTitles === true
      const nextWslSig = settings.wslDistros !== undefined ? wslSignature(settings.wslDistros) : null
      const wslChanged =
        nextWslSig !== null &&
        ((lastSettingsWslSig !== null && nextWslSig !== lastSettingsWslSig) ||
          (usageWslSig !== null && nextWslSig !== usageWslSig) ||
          (titlesWslSig !== null && nextWslSig !== titlesWslSig))

      const hadUsageState = usageScanning || usageSnapshot !== null
      const hadTitlesState = titlesScanning || Object.keys(titlesMap).length > 0
      const usageTurnedOff = !usageOn && (lastUsageOn === true || hadUsageState)
      const titlesTurnedOff = !titlesOn && (lastTitlesOn === true || hadTitlesState)
      const prevUsageOn = lastUsageOn
      const prevTitlesOn = lastTitlesOn

      if (nextWslSig !== null) lastSettingsWslSig = nextWslSig
      lastUsageOn = usageOn
      lastTitlesOn = titlesOn

      if (usageTurnedOff || wslChanged) {
        resetUsageState()
        if (nextWslSig !== null) usageWslSig = nextWslSig
      }
      if (titlesTurnedOff || wslChanged) {
        resetTitlesState()
        if (nextWslSig !== null) titlesWslSig = nextWslSig
      }

      const genAtOptOut = { usage: usageGen, titles: titlesGen }
      if (usageTurnedOff || titlesTurnedOff || wslChanged) {
        try {
          await client.abortAll?.()
        } catch {
          // Ignore abort errors during cleanup.
        }
      }

      if (!usageOn && !titlesOn) {
        if (
          (prevUsageOn !== false || prevTitlesOn !== false) &&
          usageGen === genAtOptOut.usage &&
          titlesGen === genAtOptOut.titles
        ) {
          try {
            client.clearCache(options.env)
          } catch {
            // Ignore cache cleanup errors when toggling off.
          }
        }
      } else if (!usageOn && titlesOn) {
        if (prevUsageOn !== false && usageGen === genAtOptOut.usage) {
          try {
            purgeCachedUsage(options.env)
          } catch {
            // Ignore cache cleanup errors when toggling usage off.
          }
        }
      } else if (!titlesOn && usageOn && prevTitlesOn !== false && titlesGen === genAtOptOut.titles) {
        try {
          purgeCachedTitles(options.env)
        } catch {
          // Ignore cache cleanup errors when toggling titles off.
        }
      }
    },

    async close(): Promise<void> {
      resetUsageState()
      resetTitlesState()
      try {
        await client.abortAll?.()
      } catch {
        // Ignore abort errors on shutdown.
      }
    },
  }
}
