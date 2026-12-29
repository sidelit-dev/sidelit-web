// Composes the app's state: startup, settings, and selection, handed to each page as ready-made props.
import type { Bootstrap, Session, WebSettings } from '@shared/contract.ts'
import { buildMainSessions, buildProjects } from '@shared/main-sessions.ts'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { setLocale, t } from '../i18n'
import { api, initAuthToken } from './api'
import { agentDisplayName, errorText } from './format'
import { useEnvironments } from './useEnvironments'
import { useNavigation } from './useNavigation'
import { useSessions } from './useSessions'
import { useTranscripts } from './useTranscripts'
import { useUsage } from './useUsage'

const TOAST_MS = 2800

export interface ToastItem {
  id: number
  text: string
}

const BEFORE_START: Bootstrap = {
  platform: '',
  capabilities: {
    sessions: false,
    stop: false,
    environments: false,
    coreSettings: false,
    localLogsUsage: false,
    localLogsTitles: false,
  },
  discovery: { selected: null, candidates: [], versionMismatch: false },
  settings: {
    theme: 'system',
    lang: 'auto',
    sidelitPath: null,
    wslDistros: [],
    localLogsUsage: false,
    localLogsTitles: false,
  },
  settingsPath: '',
  settingsError: null,
  quotaCache: {},
  modelsCache: {},
}

export function useAppStore() {
  const [bootState, setBootState] = useState<'booting' | 'no-token' | 'error' | 'ready'>('booting')
  const [bootError, setBootError] = useState('')
  const [boot, setBoot] = useState(BEFORE_START)
  const [syncingModels, setSyncingModels] = useState(false)
  const [language, setLanguage] = useState('')
  const [toasts, setToasts] = useState<ToastItem[]>([])
  const { platform, capabilities, discovery, settings, settingsPath, settingsError, quotaCache, modelsCache } = boot

  const lastToast = useRef(0)
  const notify = useCallback((text: string) => {
    const id = ++lastToast.current
    setToasts((prev) => [...prev, { id, text }])
    setTimeout(() => setToasts((prev) => prev.filter((item) => item.id !== id)), TOAST_MS)
  }, [])

  const { tab: requestedTab, explicitTab, selectedKey, switchTab, selectKey } = useNavigation()
  const tab =
    requestedTab === 'settings' || requestedTab === 'usage' || capabilities[requestedTab]
      ? requestedTab
      : !explicitTab && capabilities.localLogsUsage
        ? 'usage'
        : 'settings'
  const { sessions, now, reload } = useSessions(capabilities.sessions, notify)
  const { reads, logs, load } = useTranscripts()
  const usage = useUsage({
    localLogsEnabled: capabilities.localLogsUsage,
    sessions: sessions ?? [],
    wslDistros: settings.wslDistros,
  })
  const { lowestQuota, environments } = useEnvironments({
    enabled: capabilities.environments,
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
        setBootState('ready')
      } catch (err) {
        await applyAppearance(BEFORE_START.settings)
        setBootError(errorText(err))
        setBootState('error')
      }
    }
    void start()
  }, [applyAppearance])

  const mainSessions = useMemo(() => buildMainSessions(sessions ?? []), [sessions])
  const projects = useMemo(() => buildProjects(mainSessions), [mainSessions])

  // Without a selection, newer activity elsewhere must not swap the session someone is reading.
  const shownKey = useRef('')
  const { activeSession, focusedKey } = useMemo(() => {
    const rounds = mainSessions.flatMap((main) => main.rounds)
    const focused =
      rounds.find((round) => round.key === selectedKey) ??
      rounds.find((round) => round.runs.some((run) => run.session.id === selectedKey))
    const active =
      mainSessions.find((main) => main.key === selectedKey || (focused && main.rounds.includes(focused))) ??
      mainSessions.find((main) => main.key === shownKey.current) ??
      mainSessions.find((main) => main.running) ??
      mainSessions[0]
    return { activeSession: active ?? null, focusedKey: focused?.key ?? '' }
  }, [mainSessions, selectedKey])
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
      const { discovery, capabilities } = await api.saveSettings(next)
      setBoot((prev) => ({ ...prev, discovery, capabilities }))
    } catch (err) {
      notify(t('app.saveFailed', { error: errorText(err) }))
    }
  }

  async function saveSettings(next: WebSettings) {
    const saved = await api.saveSettings(next)
    setBoot((prev) => ({ ...prev, ...saved }))
    await applyAppearance(saved.settings)
    // Enabling sessions triggers the initial load in useSessions.
    if (saved.capabilities.sessions && capabilities.sessions) void reload()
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

  const loaded = sessions !== null || !capabilities.sessions
  return {
    bootState,
    bootError,
    capabilities,
    discovery,
    settingsPath,
    settingsError,
    toasts,
    tab,
    switchTab,
    selectKey,
    mainSessions,
    activeSession,
    sidebar: {
      capabilities,
      tab,
      loaded,
      projects,
      selectedSessionKey: activeSession?.key ?? '',
      theme: settings.theme,
      lang: settings.lang,
      lowestQuota,
      onSelectKey: selectKey,
      onSwitchTab: switchTab,
      onSavePreference: savePreference,
    },
    collaboration: {
      canCheck: capabilities.environments,
      loaded,
      session: activeSession,
      focusedKey,
      now,
      reads,
      logs,
      onLoad: load,
      onStop: capabilities.stop ? stopSession : undefined,
      onCopy: copyText,
      onSwitchTab: switchTab,
    },
    usage: {
      ...usage,
      hasSessions: capabilities.sessions,
      localLogsLocked: Boolean(capabilities.localLogsLocked),
      onOpenSettings: () => switchTab('settings'),
    },
    environments: { ...environments, onCopy: copyText },
    preferences: {
      discovery,
      capabilities,
      settings,
      settingsPath,
      platform,
      modelsCache,
      syncingModels,
      onSyncModels: syncModels,
      onSave: saveSettings,
      onClean: cleanSessions,
      onNotify: notify,
    },
  }
}

export type AppStore = ReturnType<typeof useAppStore>
