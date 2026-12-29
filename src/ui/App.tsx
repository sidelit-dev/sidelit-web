// Pure App Shell: connects useAppStore state to the persistent Sidebar and active workspace view.
import { AnimatePresence, MotionConfig, motion } from 'motion/react'
import { useEffect, useRef } from 'react'
import { t } from '../i18n'
import { type ToastItem, useAppStore } from '../store/useAppStore'
import { CollaborationView } from './CollaborationView'
import { EnvironmentsView } from './EnvironmentsView'
import { SettingsView } from './SettingsView'
import { Sidebar } from './Sidebar'
import { UsageView } from './UsageView'

function Toasts({ items }: { items: ToastItem[] }) {
  const layer = useRef<HTMLDivElement>(null)

  // Showing the popover again lifts it above any modal opened since.
  // biome-ignore lint/correctness/useExhaustiveDependencies: every new toast must re-raise the layer
  useEffect(() => {
    const el = layer.current
    if (!el) return
    if (el.matches(':popover-open')) el.hidePopover()
    el.showPopover()
  }, [items.at(-1)?.id])

  return (
    <div
      ref={layer}
      popover="manual"
      className="pointer-events-none fixed inset-auto right-5 bottom-5 justify-items-end gap-2 bg-transparent open:grid"
      aria-live="polite"
    >
      <AnimatePresence>
        {items.map((item) => (
          <motion.div
            key={item.id}
            initial={{ opacity: 0, y: 8, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 4, scale: 0.96 }}
            transition={{ duration: 0.16 }}
            className="rounded-md bg-[var(--ink)] px-3.5 py-2 text-xs text-[var(--canvas)] shadow-[var(--float)]"
          >
            {item.text}
          </motion.div>
        ))}
      </AnimatePresence>
    </div>
  )
}

function needsUpgrade(version?: string): boolean {
  const match = version?.match(/^v?(\d+)\.(\d+)\.(\d+)(-)?/)
  if (!match) return false
  const [, major, minor, patch, prerelease] = match
  return (
    Number(major) === 0 &&
    (Number(minor) < 5 || (Number(minor) === 5 && (Number(patch) === 0 || (Number(patch) === 1 && !!prerelease))))
  )
}

export function App() {
  const store = useAppStore()

  const storeRef = useRef(store)
  storeRef.current = store

  // Leave typing and modal shortcuts to their own controls.
  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      const current = storeRef.current
      if (ev.defaultPrevented || current.tab !== 'sessions' || ev.ctrlKey || ev.metaKey || ev.altKey) return
      if (document.activeElement?.matches('input, textarea, select')) return
      const step = { j: 1, k: -1 }[ev.key]
      if (!step) return
      const at = current.mainSessions.findIndex((s) => s.key === current.activeSession?.key)
      const next = current.mainSessions[at < 0 ? 0 : at + step]
      if (next) {
        ev.preventDefault()
        current.selectKey(next.key)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  if (store.bootState !== 'ready') {
    return (
      <div className="grid h-screen place-items-center bg-[var(--canvas)] p-8">
        {store.bootState === 'no-token' && (
          <div className="card grid max-w-md gap-3 p-6">
            <h1 className="text-xl font-semibold text-[var(--ink)]">{t('app.needsLaunchUrl')}</h1>
            <p className="text-[13px] text-[var(--ink-2)]">{t('app.needsLaunchUrlHelp')}</p>
          </div>
        )}
        {store.bootState === 'error' && (
          <div className="note max-w-md" data-tone="bad">
            {t('app.startFailed', { error: store.bootError })}
          </div>
        )}
      </div>
    )
  }

  const showCoreError =
    !store.capabilities.sessions &&
    (Boolean(store.preferences.settings.sidelitPath) ||
      store.discovery.candidates.some((c) => !c.ok) ||
      !store.capabilities.localLogsUsage)

  return (
    <MotionConfig reducedMotion="user">
      <div className="flex h-dvh flex-col overflow-hidden bg-[var(--canvas)] text-[var(--ink)] min-[960px]:flex-row">
        <Sidebar {...store.sidebar} />

        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {store.settingsError && (
            <div className="flex items-center gap-3 border-b border-[var(--line)] bg-[var(--bad-fill)] px-5 py-2 text-xs text-[var(--bad)]">
              <span>{t('app.settingsBroken', { path: store.settingsPath, error: store.settingsError })}</span>
            </div>
          )}
          {showCoreError && (
            <div className="flex items-center justify-between gap-3 border-b border-[var(--line)] bg-[var(--bad-fill)] px-5 py-2 text-xs text-[var(--bad)]">
              <span>{store.discovery.candidates[0]?.error || t('app.coreMissing')}</span>
            </div>
          )}

          {needsUpgrade(store.discovery.selected?.version) && (
            <p className="border-b border-[var(--line)] px-5 py-2 text-xs text-[var(--ink-3)]">{t('app.upgrade')}</p>
          )}

          <main className="flex min-h-0 min-w-0 flex-1">
            {store.tab === 'sessions' && <CollaborationView {...store.collaboration} />}
            {store.tab === 'usage' && <UsageView {...store.usage} />}
            {store.tab === 'environments' && <EnvironmentsView {...store.environments} />}
            {store.tab === 'settings' && <SettingsView {...store.preferences} />}
          </main>
        </div>

        <Toasts items={store.toasts} />
      </div>
    </MotionConfig>
  )
}
