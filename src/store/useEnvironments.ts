// Quota and Doctor checks for every agent in every environment, lazily probed only when Environments is open.
import { AGENTS, type DoctorReport, type QuotaReport, type WslTarget } from '@shared/contract.ts'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api } from './api'
import { errorText, quotaLevel } from './format'

const QUOTA_STALE_MS = 5 * 60 * 1000

export interface QuotaTarget {
  key: string
  agent: string
  env: string
  /** Empty for the local environment. */
  distro: string
}

function quotaTargets(platform: string, wslDistros: WslTarget[]): QuotaTarget[] {
  const environments = [{ env: 'local', distro: '', agents: AGENTS as readonly string[] }]
  if (platform === 'win32') {
    environments.push(...wslDistros.map(({ distro, agents }) => ({ env: `wsl:${distro}`, distro, agents })))
  }
  return environments.flatMap(({ env, distro, agents }) =>
    agents.map((agent) => ({ key: `${env}:${agent}`, agent, env, distro })),
  )
}

/** Results by key, and which keys are being checked right now. */
function useChecks<T>(toFailure: (error: string) => T) {
  const [results, setResults] = useState<Record<string, T>>({})
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set())
  const run = useCallback(
    async (key: string, request: Promise<T>) => {
      setBusy((prev) => new Set(prev).add(key))
      const result = await request.catch((err) => toFailure(errorText(err)))
      setResults((prev) => ({ ...prev, [key]: result }))
      setBusy((prev) => new Set([...prev].filter((k) => k !== key)))
    },
    [toFailure],
  )
  return { results, busy, run }
}

const failedQuota = (error: string): QuotaReport => ({ ok: false, error })
const failedDoctor = (error: string): DoctorReport => ({ checks: [], error })

const isStale = (report?: QuotaReport) =>
  !report?.checkedAt || Date.now() - Date.parse(report.checkedAt) >= QUOTA_STALE_MS

interface EnvironmentOptions {
  /** True only while the Environments tab is open, avoiding eager startup CLI spawns. */
  active: boolean
  platform: string
  wslDistros: WslTarget[]
  /** What the server remembers from before this page was opened. */
  quotaCache: Record<string, QuotaReport>
}

export function useEnvironments({ active, platform, wslDistros, quotaCache }: EnvironmentOptions) {
  const { results, busy: loadingQuotas, run: runQuota } = useChecks(failedQuota)
  const { results: doctorResults, busy: doctorLoading, run: runDoctor } = useChecks(failedDoctor)
  const quotas = useMemo(() => ({ ...quotaCache, ...results }), [quotaCache, results])
  const targets = useMemo(() => quotaTargets(platform, wslDistros), [platform, wslDistros])

  const checkQuota = useCallback(
    ({ key, agent, env }: QuotaTarget) => void runQuota(key, api.quota(agent, env)),
    [runQuota],
  )
  const known = useRef(quotas)
  known.current = quotas
  useEffect(() => {
    if (active) targets.filter(({ key }) => isStale(known.current[key])).forEach(checkQuota)
  }, [active, targets, checkQuota])

  /** The window closest to running out, once it is low enough to mention. */
  const lowestQuota = useMemo(
    () =>
      targets
        .flatMap(({ key, agent }) =>
          (quotas[key]?.windows ?? [])
            .filter(
              (window): window is typeof window & { leftPercent: number } => typeof window.leftPercent === 'number',
            )
            .map(({ leftPercent }) => ({ agent, leftPercent })),
        )
        .filter(({ leftPercent }) => quotaLevel(leftPercent))
        .sort((a, b) => a.leftPercent - b.leftPercent)
        .at(0),
    [targets, quotas],
  )

  return {
    lowestQuota,
    environments: {
      targets,
      quotas,
      loadingQuotas,
      doctorResults,
      doctorLoading,
      onCheckQuota: checkQuota,
      onCheckAll: () => targets.forEach(checkQuota),
      onRunDoctor: (env: string) => void runDoctor(env, api.doctor(env)),
    },
  }
}
