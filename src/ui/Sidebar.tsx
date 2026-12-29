// Project and session navigation, workspace search, preferences, and footer shortcuts.
import { type MainSession, needsAttention, type Project, type Round } from '@shared/main-sessions.ts'
import {
  BarChart3,
  ChevronRight,
  ChevronsUp,
  Ellipsis,
  Folder,
  Languages,
  Monitor,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Search,
  Server,
  Settings2,
  Sun,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { LOCALES, t } from '../i18n'
import { agentDisplayName, formatAge, quotaLevel, shortAgentName } from '../store/format'
import type { AppStore } from '../store/useAppStore'
import type { TabId } from '../store/useNavigation'
import { BrandMark } from './icons'
import { Dot, Usd, useMedia } from './kit'
import { Resizable } from './Resizable'

const RECENT_LIMIT = 5
const IDLE_COLLAPSE_MS = 14 * 24 * 60 * 60 * 1000
const THEMES = ['system', 'light', 'dark'] as const

// A search hit inside a session leads to the round that matched.
function matchSession(session: MainSession, query: string) {
  const matches = (value?: string) => value?.toLowerCase().includes(query)
  if ([session.title, session.subtitle, session.project, session.cwd].some(matches)) return session.rounds[0]
  return session.rounds.find(
    ({ title, tag, runs }) =>
      [title, tag].some(matches) ||
      runs.some(({ model, session }) => [session.id, session.agent, model, session.title].some(matches)),
  )
}

function SessionRow({
  session,
  match,
  active,
  onSelect,
}: {
  session: MainSession
  match?: Round
  active: boolean
  onSelect: () => void
}) {
  const single = session.rounds.length === 1
  const subject = single ? session.rounds[0] : match
  const title = session.hasHostTitle
    ? session.title
    : subject?.title || (session.title === session.project && session.subtitle) || session.title
  const troubled = needsAttention(session)

  return (
    <li className="min-w-0">
      <button
        type="button"
        aria-current={active || undefined}
        title={title === session.title ? title : `${session.title} · ${title}`}
        onClick={onSelect}
        className={`block w-full min-w-0 cursor-pointer rounded-[9px] px-3 pt-[9px] pb-[10px] text-left transition-colors ${active ? 'nav-selected' : 'hover:bg-[var(--hover)]'}`}
      >
        <span className="flex items-center gap-[7px]">
          {(session.running || troubled) && (
            <span data-tone={session.tone} className={`led ${session.running ? '' : 'animate-none!'}`}>
              <span className="sr-only">{t(troubled ? 'tree.issue' : 'state.running')}</span>
            </span>
          )}
          <span
            className={`min-w-0 truncate text-[13.5px] leading-[19px] tracking-[-0.012em] ${active ? 'font-semibold' : 'font-medium'}`}
          >
            {title}
          </span>
          <span className="ml-auto shrink-0 text-[11.5px] text-[var(--ink-3)]">{formatAge(session.updatedAt)}</span>
        </span>
        <span className="mt-[4px] flex items-center gap-[6px] text-[12px] leading-[17px] whitespace-nowrap text-[var(--ink-3)]">
          <span className="min-w-0 truncate">
            {match && !single ? session.title : t('session.rounds', { n: session.rounds.length })}
          </span>
          {session.estimatedUsd > 0 && (
            <>
              <Dot />
              <span className="font-mono text-[11.5px] font-medium text-[var(--ink-2)]">
                <Usd value={session.estimatedUsd} />
              </span>
            </>
          )}
          <span
            className="ml-auto flex shrink-0 items-center gap-[4px]"
            title={session.agents.map(shortAgentName).join(', ')}
          >
            {session.agents.map((agent) => (
              <span
                key={agent}
                data-agent={agent}
                className="size-[5px] rounded-full bg-[color-mix(in_oklab,var(--hue,var(--ink-3))_72%,#85878c)]"
              />
            ))}
          </span>
        </span>
      </button>
    </li>
  )
}

function ProjectSection({
  project,
  selectedKey,
  matches,
  onSelect,
}: {
  project: Project
  selectedKey: string
  matches: Map<string, Round> | null
  onSelect: (key: string) => void
}) {
  const [open, setOpen] = useState<boolean>()
  const [showAll, setShowAll] = useState(false)
  const selected = project.sessions.find((s) => s.key === selectedKey)
  const recent = Date.now() - Date.parse(project.updatedAt) <= IDLE_COLLAPSE_MS
  const expanded = !!matches || (open ?? (recent || !!selected || project.running))
  const preview = project.sessions.filter((s, i) => i < RECENT_LIMIT || s === selected || s.running)
  const remaining = project.sessions.length - preview.length
  const visible = matches ? project.sessions.filter((s) => matches.has(s.key)) : showAll ? project.sessions : preview

  // Keyboard navigation can land inside a previously collapsed project.
  useEffect(() => {
    if (selected?.key) setOpen(true)
  }, [selected?.key])

  if (!visible.length) return null
  return (
    <section className="min-w-0">
      <button
        type="button"
        disabled={!!matches}
        aria-expanded={expanded}
        title={project.cwd}
        onClick={() => setOpen(!expanded)}
        className="flex h-[35px] w-full min-w-0 items-center gap-2 rounded-[7px] px-2.5 text-left text-[13px] font-semibold text-[var(--ink-2)] enabled:cursor-pointer enabled:hover:bg-[var(--hover)] enabled:hover:text-[var(--ink)]"
      >
        <Folder size={15} className="shrink-0 text-[var(--ink-3)]" />
        <span className="truncate">{project.name || t('tree.other')}</span>
        <span className="text-[12px] font-normal text-[var(--ink-3)]">
          {matches ? visible.length : project.sessions.length}
        </span>
        {project.running && !expanded && <span className="led" title={t('state.running')} />}
        {!matches && (
          <ChevronRight
            size={13}
            className={`ml-auto shrink-0 text-[var(--ink-3)] transition-transform ${expanded ? 'rotate-90' : ''}`}
          />
        )}
      </button>

      {expanded && (
        <div className="min-w-0">
          <ul className="flex min-w-0 flex-col gap-[2px]">
            {visible.map((session) => (
              <SessionRow
                key={session.key}
                session={session}
                match={matches?.get(session.key)}
                active={session === selected}
                onSelect={() => onSelect(matches?.get(session.key)?.key ?? session.key)}
              />
            ))}
          </ul>
          {!matches && remaining > 0 && (
            <button
              type="button"
              aria-expanded={showAll}
              onClick={() => setShowAll(!showAll)}
              className="flex h-[29px] w-full cursor-pointer items-center gap-2 rounded-[7px] px-3 text-[12px] text-[var(--ink-3)] hover:bg-[var(--hover)] hover:text-[var(--ink)]"
            >
              {showAll ? <ChevronsUp size={14} /> : <Ellipsis size={14} />}
              {showAll ? t('tree.less') : t('tree.more', { n: remaining })}
            </button>
          )}
        </div>
      )}
    </section>
  )
}

export function Sidebar(props: AppStore['sidebar']) {
  const [query, setQuery] = useState('')
  const [collapsed, setCollapsed] = useState(false)
  const narrow = useMedia('(width < 960px)')
  const drawer = useRef<HTMLDialogElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLElement>(null)
  const compact = !narrow && collapsed
  const selectedKey = props.tab === 'sessions' ? props.selectedSessionKey : ''

  const revealSelection = useCallback(() => {
    list.current?.querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest' })
  }, [])

  useEffect(() => {
    if (!selectedKey || compact || query.trim()) return
    const frame = requestAnimationFrame(revealSelection)
    return () => cancelAnimationFrame(frame)
  }, [selectedKey, compact, query, revealSelection])

  const openSearch = useCallback(() => {
    drawer.current?.showModal()
    setCollapsed(false)
    requestAnimationFrame(() => search.current?.select())
  }, [])

  useEffect(() => {
    if (!props.capabilities.sessions) return
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key !== '/' || ev.ctrlKey || ev.altKey || ev.metaKey) return
      if (document.activeElement?.matches('input, textarea, select, [contenteditable]')) return
      ev.preventDefault()
      openSearch()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [openSearch, props.capabilities.sessions])

  const q = query.trim().toLowerCase()
  const matches = useMemo(() => {
    if (!q) return null
    const hits = new Map<string, Round>()
    for (const session of props.projects.flatMap((project) => project.sessions)) {
      const round = matchSession(session, q)
      if (round) hits.set(session.key, round)
    }
    return hits
  }, [props.projects, q])

  const select = (key: string) => {
    drawer.current?.close()
    props.onSelectKey(key)
  }
  const navigate = (tab: TabId) => {
    drawer.current?.close()
    props.onSwitchTab(tab)
  }
  const nextTheme = THEMES[(THEMES.indexOf(props.theme) + 1) % THEMES.length]
  const ThemeIcon = props.theme === 'dark' ? Moon : props.theme === 'light' ? Sun : Monitor
  const themeLabel = t(`theme.${props.theme}`)
  const quota = props.lowestQuota

  const hasSessions = props.capabilities.sessions
  const brand = (
    <button
      type="button"
      onClick={() => navigate(hasSessions ? 'sessions' : 'usage')}
      className="mr-auto flex min-w-0 cursor-pointer items-center gap-[7px] text-[21px] font-semibold tracking-[-0.05em]"
    >
      <BrandMark />
      sidelit
    </button>
  )
  const expand = (
    <button
      type="button"
      title={t('nav.expand')}
      aria-label={t('nav.expand')}
      className="nav-icon"
      onClick={() => {
        if (narrow) {
          drawer.current?.showModal()
          revealSelection()
        } else setCollapsed(false)
      }}
    >
      <PanelLeftOpen size={17} />
    </button>
  )
  const find = props.capabilities.sessions && (
    <button type="button" className="nav-icon" title={t('tree.find')} aria-label={t('tree.find')} onClick={openSearch}>
      <Search size={16} />
    </button>
  )
  const navTabs = (
    <nav
      className={`flex shrink-0 flex-col gap-0.5 px-[11px] ${hasSessions ? 'border-t border-[var(--line)] py-3' : 'pt-1 pb-3'}`}
    >
      {(['usage', 'environments', 'settings'] as const).map((tab) => {
        if (tab === 'environments' && !props.capabilities.environments) return null
        const Icon = tab === 'settings' ? Settings2 : tab === 'usage' ? BarChart3 : Server
        const label = tab === 'settings' ? t('nav.settings') : tab === 'usage' ? t('nav.usage') : t('nav.environments')
        const active = props.tab === tab
        return (
          <button
            key={tab}
            type="button"
            aria-current={active ? 'page' : undefined}
            title={label}
            aria-label={compact ? label : undefined}
            onClick={() => navigate(tab)}
            className={`relative flex h-[38px] min-w-0 cursor-pointer items-center gap-[11px] rounded-[8px] text-[13.5px] font-medium transition-colors ${compact ? 'justify-center' : 'px-3'} ${active ? 'nav-selected' : 'text-[var(--ink-2)] hover:bg-[var(--hover)] hover:text-[var(--ink)]'}`}
          >
            <Icon size={16} className="shrink-0" />
            {!compact && label}
            {tab === 'environments' && quota && (
              <span
                className={`rounded-full text-[11px] font-medium ${quotaLevel(quota.leftPercent) === 'bad' ? 'text-[var(--bad)]' : 'text-[var(--warn)]'} ${compact ? 'absolute top-1 right-1 size-[6px] bg-current' : 'ml-auto truncate'}`}
              >
                {!compact && `${agentDisplayName(quota.agent)} ${quota.leftPercent}%`}
              </span>
            )}
          </button>
        )
      })}
    </nav>
  )
  const panel = (
    <aside className="flex h-full min-h-0 w-full min-w-0 flex-col bg-[var(--rail)] text-[var(--ink)]">
      {compact && (
        <div className="flex flex-1 flex-col items-center gap-2 pt-[24px]">
          {expand}
          {find}
          {!hasSessions && <div className="mt-2 w-full">{navTabs}</div>}
        </div>
      )}
      <div className={compact ? 'hidden' : 'flex min-h-0 flex-1 flex-col'}>
        <div className="flex h-[76px] shrink-0 items-center pr-[11px] pl-[19px]">
          {brand}
          <label title={t('language.choose')} className="nav-icon relative focus-within:outline-2">
            <Languages size={16} />
            <select
              aria-label={t('language.choose')}
              value={props.lang}
              onChange={(e) => props.onSavePreference({ lang: e.target.value })}
              className="absolute inset-0 w-full cursor-pointer opacity-0"
            >
              <option value="auto">{t('language.auto')}</option>
              {LOCALES.map((loc) => (
                <option key={loc.tag} value={loc.tag}>
                  {loc.name}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            title={themeLabel}
            aria-label={themeLabel}
            className="nav-icon"
            onClick={() => props.onSavePreference({ theme: nextTheme })}
          >
            <ThemeIcon size={16} />
          </button>
          <button
            type="button"
            className="nav-icon"
            title={t('nav.collapse')}
            aria-label={t('nav.collapse')}
            onClick={() => (narrow ? drawer.current?.close() : setCollapsed(true))}
          >
            <PanelLeftClose size={17} />
          </button>
        </div>
        {hasSessions ? (
          <>
            <label className="mx-[15px] mb-[14px] flex h-[36px] shrink-0 items-center gap-2 rounded-[9px] border border-[var(--line)] bg-[var(--inset)] pr-[9px] pl-[11px] text-[var(--ink-3)] transition-colors hover:border-[var(--line-strong)] focus-within:border-[var(--select)]">
              <Search size={15} className="shrink-0" />
              <input
                ref={search}
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
                  const first = matches?.values().next().value
                  if (first) select(first.key)
                }}
                placeholder={t('tree.find')}
                aria-label={t('tree.find')}
                aria-keyshortcuts="/"
                className="min-w-0 flex-1 text-[13px] text-[var(--ink)] outline-none! placeholder:text-[var(--ink-3)]"
              />
              {!query && (
                <kbd className="rounded-[5px] border border-[var(--line)] px-[5px] font-mono text-[11px]">/</kbd>
              )}
            </label>
            <nav
              ref={list}
              className="quiet-scroll min-h-0 min-w-0 flex-1 space-y-[14px] overflow-x-hidden overflow-y-auto px-[11px] pb-5"
              aria-label={t('session.list')}
            >
              {(!props.projects.length || matches?.size === 0) && (
                <p className="px-3 py-5 text-[12px] text-[var(--ink-3)]">
                  {!props.loaded ? t('app.loading') : q ? t('tree.noMatch') : t('tree.empty')}
                </p>
              )}
              {props.projects.map((project) => (
                <ProjectSection
                  key={project.key}
                  project={project}
                  matches={matches}
                  selectedKey={selectedKey}
                  onSelect={select}
                />
              ))}
            </nav>
          </>
        ) : (
          <>
            {navTabs}
            <div className="flex-1" />
          </>
        )}
      </div>

      {hasSessions && navTabs}
    </aside>
  )

  if (narrow)
    return (
      <>
        <div className="flex h-[44px] shrink-0 items-center gap-3 border-b border-[var(--line)] bg-[var(--rail)] px-3">
          {expand}
          {brand}
          {find}
        </div>
        <dialog
          ref={drawer}
          aria-label={t('session.list')}
          className="m-0 h-dvh max-h-none w-[300px] max-w-[92vw] overflow-hidden bg-[var(--rail)] backdrop:bg-black/35"
          onPointerDown={(e) => {
            if (e.target === e.currentTarget) drawer.current?.close()
          }}
        >
          {panel}
        </dialog>
      </>
    )

  return (
    <Resizable
      edge="right"
      label={t('nav.resize')}
      storageKey="sidelit-web:sidebar-width"
      initial={248}
      min={200}
      max={360}
      fixed={compact ? 51 : undefined}
      className={compact ? 'border-r border-[var(--line)]' : ''}
    >
      {panel}
    </Resizable>
  )
}
