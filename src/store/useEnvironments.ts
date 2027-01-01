// Quota windows (probed lazily when Quotas opens) and on-demand Doctor checks (triggered from Settings).
import { AGENTS, type DoctorReport, type QuotaReport, type WslTarget } from '@shared/contract.ts'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api } from './api'
import { errorText } from './format'

const QUOTA_STALE_MS = 5 * 60 * 1000

export interface QuotaTarget {
  key: string
  agent: string
  env: string
  /** Empty for the local environment. */
  distro: string
}

export interface DoctorEnvTarget {
  env: string
  distro: string
}

function buildEnvironments(platform: string, wslDistros: WslTarget[]) {
  const environments: Array<{ env: string; distro: string; agents: readonly string[] }> = [
    { env: 'local', distro: '', agents: AGENTS as readonly string[] },
  ]
  if (platform === 'win32') {
    const seen = new Set<string>(['local'])
    for (const { distro, agents } of wslDistros) {
      const env = `wsl:${distro}`
      if (seen.has(env)) continue
      seen.add(env)
      environments.push({ env, distro, agents })
    }
  }
  return environments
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
  /** True only while the Quotas tab is open, avoiding eager startup CLI spawns. */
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
  const envList = useMemo(() => buildEnvironments(platform, wslDistros), [platform, wslDistros])
  const targets = useMemo<QuotaTarget[]>(
    () =>
      envList.flatMap(({ env, distro, agents }) =>
        agents.map((agent) => ({ key: `${env}:${agent}`, agent, env, distro })),
      ),
    [envList],
  )
  const doctorEnvs = useMemo<DoctorEnvTarget[]>(() => envList.map(({ env, distro }) => ({ env, distro })), [envList])

  const checkQuota = useCallback(
    ({ key, agent, env }: QuotaTarget) => void runQuota(key, api.quota(agent, env)),
    [runQuota],
  )
  const known = useRef(quotas)
  known.current = quotas
  useEffect(() => {
    if (active) targets.filter(({ key }) => isStale(known.current[key])).forEach(checkQuota)
  }, [active, targets, checkQuota])

  return {
    quotas: {
      targets,
      quotas,
      loadingQuotas,
      onCheckQuota: checkQuota,
      onCheckAll: () => targets.forEach(checkQuota),
    },
    doctor: {
      doctorEnvs,
      doctorResults,
      doctorLoading,
      onRunDoctor: (env: string) => void runDoctor(env, api.doctor(env)),
    },
  }
}
