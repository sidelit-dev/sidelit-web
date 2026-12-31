// Composes the app's state: startup, settings, skill management, filtering, and selection.
import type { Agent, Bootstrap, Session, SkillStatusPayload, SkillTargetId, WebSettings } from '@shared/contract.ts'
import { buildMainSessions, buildProjects } from '@shared/main-sessions.ts'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { setLocale, t } from '../i18n'
import { ApiError, api, initAuthToken } from './api'
import { agentDisplayName, errorText } from './format'
import { useEnvironments } from './useEnvironments'
import { useNavigation } from './useNavigation'
import { useSessions } from './useSessions'
import { useTranscripts } from './useTranscripts'
import { useUsage } from './useUsage'

const TOAST_MS = 2800

export type AgentFilter = 'all' | Agent

export interface ToastItem {
  id: number
  text: string
}

const BEFORE_START: Bootstrap = {
  platform: '',
  capabilities: {
    localLogs: 'off',
    coreSettings: false,
    externalSources: [],
  },
  settings: {
    theme: 'system',
    lang: 'auto',
    wslDistros: [],
    localLogs: false,
  },
  settingsPath: '',
  engineVersion: '',
  settingsError: null,
  quotaCache: {},
  modelsCache: {},
}

export function useAppStore() {
  const [bootState, setBootState] = useState<'booting' | 'no-token' | 'error' | 'ready'>('booting')
  const [bootError, setBootError] = useState('')
  const [boot, setBoot] = useState(BEFORE_START)
  const [syncingModels, setSyncingModels] = useState(false)
  const [skillStatus, setSkillStatus] = useState<SkillStatusPayload | null>(null)
  const [skillLoading, setSkillLoading] = useState(false)
  const [skillError, setSkillError] = useState<string | null>(null)
  const [skillBusyTarget, setSkillBusyTarget] = useState<SkillTargetId | null>(null)
  const [agentFilter, setAgentFilter] = useState<AgentFilter>('all')
  const [language, setLanguage] = useState('')
  const [toasts, setToasts] = useState<ToastItem[]>([])
  const { platform, capabilities, settings, settingsPath, engineVersion, settingsError, quotaCache, modelsCache } = boot

  const lastToast = useRef(0)
  const notify = useCallback((text: string) => {
    const id = ++lastToast.current
    setToasts((prev) => [...prev, { id, text }])
    setTimeout(() => setToasts((prev) => prev.filter((item) => item.id !== id)), TOAST_MS)
  }, [])

  const ready = bootState === 'ready'
  const { tab, selectedKey, switchTab, selectKey } = useNavigation()
  const { sessions, now, reload } = useSessions(ready, notify)
  const { reads, logs, load } = useTranscripts()
  const usage = useUsage({
    localLogsEnabled: ready && capabilities.localLogs === 'on',
    sessions: sessions ?? [],
    wslDistros: settings.wslDistros,
  })
  const { lowestQuota, environments } = useEnvironments({
    active: ready && tab === 'environments',
    platform,
    wslDistros: settings.wslDistros,
    quotaCache,
  })

  const applyAppearance = useCallback(async ({ theme, lang }: WebSettings) => {
    if (theme === 'system') delete document.documentElement.dataset.theme
    else document.documentElement.dataset.theme = theme
    const locale = await setLocale(lang)
    document.documentElement.lang = locale
    setLanguage(locale)
  }, [])

  useEffect(() => {
    const start = async () => {
      if (!initAuthToken()) {
        await applyAppearance(BEFORE_START.settings)
        return setBootState('no-token')
      }
      try {
        const data = await api.bootstrap()
        await applyAppearance(data.settings)
        setBoot(data)
        if (data.skillStatus) setSkillStatus(data.skillStatus)
        setBootState('ready')
      } catch (err) {
        await applyAppearance(BEFORE_START.settings)
        setBootError(errorText(err))
        setBootState('error')
      }
    }
    void start()
  }, [applyAppearance])

  const loadSkillStatus = useCallback(async () => {
    setSkillLoading(true)
    setSkillError(null)
    try {
      setSkillStatus(await api.skillStatus())
    } catch (err) {
      setSkillError(errorText(err))
    } finally {
      setSkillLoading(false)
    }
  }, [])

  // Lazily check installed skill status only when Settings is open.
  useEffect(() => {
    if (ready && tab === 'settings') void loadSkillStatus()
  }, [ready, tab, loadSkillStatus])

  const runSkillAction = useCallback(
    async (target: SkillTargetId, action: 'install' | 'update' | 'uninstall', stamp: string) => {
      const targetName = t(target === 'claude' ? 'skill.claude' : 'skill.agents')
      if (action === 'update' && !window.confirm(t('skill.confirmUpdate', { target: targetName }))) return
      if (action === 'uninstall' && !window.confirm(t('skill.confirmUninstall', { target: targetName }))) return
      setSkillBusyTarget(target)
      try {
        const updated = await api.skillAction({ target, action, stamp, confirm: true })
        setSkillStatus(updated)
        setSkillError(null)
        const toastKey =
          action === 'install'
            ? 'skill.installedToast'
            : action === 'update'
              ? 'skill.updatedToast'
              : 'skill.uninstalledToast'
        notify(t(toastKey, { target: targetName }))
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) {
          notify(t('skill.conflict'))
          void loadSkillStatus()
        } else {
          notify(t('skill.actionFailed', { error: errorText(err) }))
        }
      } finally {
        setSkillBusyTarget(null)
      }
    },
    [notify, loadSkillStatus],
  )

  const mainSessions = useMemo(() => buildMainSessions(sessions ?? []), [sessions])
  const filteredMainSessions = useMemo(
    () =>
      agentFilter === 'all'
        ? mainSessions
        : mainSessions.filter((main) => main.agents.includes(agentFilter) || main.root?.agent === agentFilter),
    [mainSessions, agentFilter],
  )
  const projects = useMemo(() => buildProjects(filteredMainSessions), [filteredMainSessions])

  // Without a selection, newer activity elsewhere must not swap the session someone is reading.
  const shownKey = useRef('')
  const { activeSession, focusedKey } = useMemo(() => {
    const rounds = mainSessions.flatMap((main) => main.rounds)
    const focused =
      rounds.find((round) => round.key === selectedKey) ??
      rounds.find((round) => round.runs.some((run) => run.session.id === selectedKey))
    const active =
      mainSessions.find(
        (main) =>
          main.key === selectedKey ||
          main.root?.id === selectedKey ||
          (focused !== undefined && main.rounds.includes(focused)),
      ) ??
      filteredMainSessions.find((main) => main.key === shownKey.current) ??
      mainSessions.find((main) => main.key === shownKey.current) ??
      filteredMainSessions.find((main) => main.running) ??
      filteredMainSessions[0] ??
      mainSessions[0]
    return { activeSession: active ?? null, focusedKey: focused?.key ?? '' }
  }, [mainSessions, filteredMainSessions, selectedKey])
  useEffect(() => {
    shownKey.current = activeSession?.key ?? ''
  }, [activeSession])

  // biome-ignore lint/correctness/useExhaustiveDependencies: the title follows the language too
  useEffect(() => {
    const working = sessions?.filter((session) => session.status !== 'idle') ?? []
    const stalled = working.filter((session) => session.stalled)
    if (stalled.length > 0) document.title = t('title.stalled', { n: stalled.length })
    else if (working.length > 0) document.title = t('title.working', { n: working.length })
    else document.title = 'sidelit'
  }, [sessions, language])

  /** Takes effect at once; the settings form saves through `saveSettings`, which reports its own errors. */
  async function savePreference(change: Partial<WebSettings>) {
    if (settingsError) return notify(t('app.fixSettings'))
    const next = { ...settings, ...change }
    setBoot((prev) => ({ ...prev, settings: next }))
    await applyAppearance(next)
    try {
      const saved = await api.saveSettings(next)
      setBoot((prev) => ({ ...prev, ...saved }))
      if (change.localLogs !== undefined || change.wslDistros !== undefined) void reload()
    } catch (err) {
      notify(t('app.saveFailed', { error: errorText(err) }))
    }
  }

  async function saveSettings(next: WebSettings) {
    const saved = await api.saveSettings(next)
    setBoot((prev) => ({ ...prev, ...saved }))
    await applyAppearance(saved.settings)
    void reload()
  }

  async function cleanSessions(days: number, dryRun: boolean) {
    const report = await api.clean(days, dryRun)
    if (!dryRun) void reload()
    return report
  }

  async function syncModels() {
    setSyncingModels(true)
    try {
      const next = await api.syncModels()
      setBoot((prev) => ({ ...prev, modelsCache: next }))
      const failed = Object.values(next).filter((r) => !r.ok).length
      notify(failed > 0 ? t('core.modelsPartial', { n: failed }) : t('core.modelsSynced'))
    } catch (err) {
      notify(t('core.modelsSyncFailed', { error: errorText(err) }))
    } finally {
      setSyncingModels(false)
    }
  }

  const stopSession = useCallback(
    async ({ id, agent, env }: Session) => {
      const who = `${id} (${agentDisplayName(agent)})`
      if (!window.confirm(t('round.confirmStop', { who }))) return
      try {
        await api.stopSession(id, env)
        notify(t('round.stopped', { who }))
        void reload()
      } catch (err) {
        notify(t('round.stopFailed', { error: errorText(err) }))
      }
    },
    [notify, reload],
  )

  const copyText = useCallback(
    async (text: string, done: string) => {
      try {
        await navigator.clipboard.writeText(text)
        notify(done)
      } catch {
        notify(t('app.clipboardFailed'))
      }
    },
    [notify],
  )

  const loaded = sessions !== null
  return {
    bootState,
    bootError,
    capabilities,
    settingsPath,
    engineVersion,
    settingsError,
    toasts,
    tab,
    switchTab,
    selectKey,
    mainSessions: filteredMainSessions,
    activeSession,
    sidebar: {
      tab,
      loaded,
      projects,
      agentFilter,
      selectedSessionKey: activeSession?.key ?? '',
      theme: settings.theme,
      lang: settings.lang,
      lowestQuota,
      onAgentFilter: setAgentFilter,
      onSelectKey: selectKey,
      onSwitchTab: switchTab,
      onSavePreference: savePreference,
    },
    collaboration: {
      localLogs: capabilities.localLogs,
      loaded,
      session: activeSession,
      allSessions: mainSessions,
      focusedKey,
      now,
      reads,
      logs,
      onLoad: load,
      onStop: stopSession,
      onCopy: copyText,
      onSelectKey: selectKey,
      onSwitchTab: switchTab,
      onEnableLocalLogs: capabilities.localLogs === 'off' ? () => void savePreference({ localLogs: true }) : undefined,
    },
    usage: {
      ...usage,
      localLogsState: capabilities.localLogs,
      onOpenSettings: () => switchTab('settings'),
    },
    environments: { ...environments, onCopy: copyText },
    preferences: {
      capabilities,
      settings,
      settingsPath,
      engineVersion,
      platform,
      modelsCache,
      syncingModels,
      skillStatus,
      skillLoading,
      skillError,
      skillBusyTarget,
      onLoadSkill: loadSkillStatus,
      onSkillAction: runSkillAction,
      onSyncModels: syncModels,
      onSave: saveSettings,
      onClean: cleanSessions,
      onNotify: notify,
    },
  }
}

export type AppStore = ReturnType<typeof useAppStore>
