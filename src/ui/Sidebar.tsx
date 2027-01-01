// Project and session navigation, vendor filter pills, workspace search, preferences, and footer shortcuts.
import { AGENTS, type Agent } from '@shared/contract.ts'
import { type MainSession, needsAttention, type Project, type Round } from '@shared/main-sessions.ts'
import {
  BarChart3,
  ChevronRight,
  ChevronsUp,
  Ellipsis,
  Folder,
  Gauge,
  GitBranch,
  Languages,
  Monitor,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Search,
  Settings2,
  Sun,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { LOCALES, t } from '../i18n'
import { agentDisplayName, formatAge, shortAgentName } from '../store/format'
import type { AgentFilter, AppStore } from '../store/useAppStore'
import type { TabId } from '../store/useNavigation'
import { AgentMark, BrandMark } from './icons'
import { Dot, Usd, useMedia } from './kit'
import { Resizable } from './Resizable'

const RECENT_LIMIT = 5
const IDLE_COLLAPSE_MS = 14 * 24 * 60 * 60 * 1000
const INDEXING_DELAY_MS = 500
const THEMES = ['system', 'light', 'dark'] as const
const FILTER_AGENT_ORDER: Record<Agent, number> = { claude: 0, codex: 1, agy: 2 }
const FILTER_AGENTS = [...AGENTS].sort(
  (a, b) => FILTER_AGENT_ORDER[a] - FILTER_AGENT_ORDER[b],
) satisfies readonly Agent[]

// A search hit inside a session leads to the round that matched, or the root session itself.
function matchSession(session: MainSession, query: string): { matched: boolean; round?: Round } {
  const matches = (value?: string) => value?.toLowerCase().includes(query)
  if (
    [
      session.title,
      session.subtitle,
      session.project,
      session.cwd,
      session.root?.id,
      session.root?.branch,
      session.root?.model,
      session.root?.agent,
    ].some(matches)
  ) {
    return { matched: true, round: session.rounds[0] }
  }
  const round = session.rounds.find(
    ({ title, tag, runs }) =>
      [title, tag].some(matches) ||
      runs.some(({ model, session: runSession }) =>
        [runSession.id, runSession.agent, model, runSession.title, runSession.branch].some(matches),
      ),
  )
  if (round) return { matched: true, round }
  const helperMatched = Object.values(session.helpers)
    .flat()
    .some((helper) => [helper.id, helper.agent, helper.model, helper.title, helper.branch].some(matches))
  return helperMatched ? { matched: true, round: session.rounds[0] } : { matched: false }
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
  const subject = single && !session.root ? session.rounds[0] : match
  const title = subject?.title || (session.title === session.project && session.subtitle) || session.title
  const troubled = !(session.root?.origin === 'native' && session.root.status === 'idle') && needsAttention(session)
  const leadAgent = session.root?.agent ?? (session.agents.length === 1 ? session.agents[0] : undefined)
  const branch = session.root?.branch
  const hasRounds = session.rounds.length > 0
  const hasSwarm = session.root?.hasSwarm === true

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
          {leadAgent && <AgentMark agent={leadAgent} size={15} />}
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
          {hasRounds ? (
            <span className="min-w-0 truncate">
              {match && !single
                ? session.title
                : hasSwarm
                  ? `${t('session.rounds', { n: session.rounds.length })} · Swarm`
                  : t('session.rounds', { n: session.rounds.length })}
            </span>
          ) : hasSwarm ? (
            <span className="min-w-0 truncate">{branch ? `${branch} · Swarm` : 'Swarm'}</span>
          ) : branch ? (
            <span className="flex min-w-0 items-center gap-1 font-mono text-[11px]">
              <GitBranch size={11} className="shrink-0 opacity-75" aria-hidden="true" />
              <span className="truncate">{branch}</span>
            </span>
          ) : (
            <span className="min-w-0 truncate">{shortAgentName(session.root?.agent ?? '')}</span>
          )}
          {session.estimatedUsd > 0 && (
            <>
              <Dot />
              <span className="font-mono text-[11.5px] font-medium text-[var(--ink-2)]">
                <Usd value={session.estimatedUsd} />
              </span>
            </>
          )}
          {session.agents.length > 1 && (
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
          )}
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
  matches: Map<string, Round | undefined> | null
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

function AgentFilterBar({ value, onChange }: { value: AgentFilter; onChange: (next: AgentFilter) => void }) {
  return (
    <fieldset
      aria-label={t('tree.filterAgent')}
      className="mx-[15px] mb-[12px] grid shrink-0 grid-cols-4 gap-0.5 rounded-[8px] border border-[var(--line)] bg-[var(--inset)] p-[2px]"
    >
      <button
        type="button"
        aria-pressed={value === 'all'}
        onClick={() => onChange('all')}
        className={`flex h-[26px] cursor-pointer items-center justify-center rounded-[6px] text-[11.5px] font-medium transition-colors ${value === 'all' ? 'bg-[var(--raised)] text-[var(--ink)] shadow-[inset_0_0_0_1px_var(--line)]' : 'text-[var(--ink-3)] hover:text-[var(--ink)]'}`}
      >
        {t('flow.all')}
      </button>
      {FILTER_AGENTS.map((agent) => {
        const active = value === agent
        const name = agentDisplayName(agent)
        return (
          <button
            key={agent}
            type="button"
            aria-pressed={active}
            aria-label={name}
            title={name}
            onClick={() => onChange(agent)}
            className={`flex h-[26px] cursor-pointer items-center justify-center rounded-[6px] transition-colors ${active ? 'bg-[var(--raised)] text-[var(--ink)] shadow-[inset_0_0_0_1px_var(--line)]' : 'opacity-65 hover:bg-[var(--hover)] hover:opacity-100'}`}
          >
            <AgentMark agent={agent} size={14} />
          </button>
        )
      })}
    </fieldset>
  )
}

export function Sidebar(props: AppStore['sidebar']) {
  const [query, setQuery] = useState('')
  const [collapsed, setCollapsed] = useState(false)
  const [showIndexing, setShowIndexing] = useState(false)
  const narrow = useMedia('(width < 960px)')
  const drawer = useRef<HTMLDialogElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLElement>(null)
  const compact = !narrow && collapsed
  const selectedKey = props.tab === 'sessions' ? props.selectedSessionKey : ''
  const hasHistoryProgress = props.historyProgress !== null

  useEffect(() => {
    if (!hasHistoryProgress) {
      setShowIndexing(false)
      return
    }
    const id = setTimeout(() => setShowIndexing(true), INDEXING_DELAY_MS)
    return () => clearTimeout(id)
  }, [hasHistoryProgress])

  useEffect(() => {
    if (!narrow && drawer.current?.open) drawer.current.close()
  }, [narrow])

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
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key !== '/' || ev.ctrlKey || ev.altKey || ev.metaKey) return
      if (document.activeElement?.matches('input, textarea, select, [contenteditable]')) return
      ev.preventDefault()
      openSearch()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [openSearch])

  const q = query.trim().toLowerCase()
  const matches = useMemo(() => {
    if (!q) return null
    const hits = new Map<string, Round | undefined>()
    for (const session of props.projects.flatMap((project) => project.sessions)) {
      const hit = matchSession(session, q)
      if (hit.matched) hits.set(session.key, hit.round)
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

  const brand = (
    <button
      type="button"
      onClick={() => navigate('sessions')}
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
  const find = (
    <button type="button" className="nav-icon" title={t('tree.find')} aria-label={t('tree.find')} onClick={openSearch}>
      <Search size={16} />
    </button>
  )
  const panel = (
    <aside className="flex h-full min-h-0 w-full min-w-0 flex-col bg-[var(--rail)] text-[var(--ink)]">
      {compact && (
        <div className="flex flex-1 flex-col items-center gap-2 pt-[24px]">
          {expand}
          {find}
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

        <label className="mx-[15px] mb-[8px] flex h-[36px] shrink-0 items-center gap-2 rounded-[9px] border border-[var(--line)] bg-[var(--inset)] pr-[9px] pl-[11px] text-[var(--ink-3)] transition-colors hover:border-[var(--line-strong)] focus-within:border-[var(--select)]">
          <Search size={15} className="shrink-0" />
          <input
            ref={search}
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
              const first = matches?.entries().next().value
              if (first) select(first[1]?.key ?? first[0])
            }}
            placeholder={t('tree.find')}
            aria-label={t('tree.find')}
            aria-keyshortcuts="/"
            className="min-w-0 flex-1 text-[13px] text-[var(--ink)] outline-none! placeholder:text-[var(--ink-3)]"
          />
          {!query && <kbd className="rounded-[5px] border border-[var(--line)] px-[5px] font-mono text-[11px]">/</kbd>}
        </label>

        <AgentFilterBar value={props.agentFilter} onChange={props.onAgentFilter} />

        <nav
          ref={list}
          className="quiet-scroll min-h-0 min-w-0 flex-1 space-y-[14px] overflow-x-hidden overflow-y-auto px-[11px] pb-5"
          aria-label={t('session.list')}
        >
          {(!props.projects.length || matches?.size === 0) && (
            <p className="px-3 py-5 text-[12px] text-[var(--ink-3)]">
              {!props.loaded || (!props.projects.length && props.isPending && !q)
                ? t('app.loading')
                : q || props.agentFilter !== 'all'
                  ? t('tree.noMatch')
                  : t('tree.empty')}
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
      </div>

      {showIndexing && !compact && props.historyProgress && (
        <div className="flex shrink-0 items-center gap-2 border-t border-[var(--line)] px-3.5 py-2 text-[11.5px] text-[var(--ink-3)]">
          <span className="led size-[5px]!" aria-hidden="true" />
          <span className="min-w-0 truncate" role="status" aria-live="polite">
            {props.historyProgress.total > 0
              ? t('tree.indexingCount', {
                  done: props.historyProgress.done.toLocaleString(),
                  total: props.historyProgress.total.toLocaleString(),
                })
              : t('tree.indexing')}
          </span>
        </div>
      )}

      <nav className="flex shrink-0 flex-col gap-0.5 border-t border-[var(--line)] px-[11px] py-3">
        {(['usage', 'quotas', 'settings'] as const).map((tab) => {
          const Icon = tab === 'settings' ? Settings2 : tab === 'usage' ? BarChart3 : Gauge
          const label = tab === 'settings' ? t('nav.settings') : tab === 'usage' ? t('nav.usage') : t('nav.quotas')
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
            </button>
          )
        })}
      </nav>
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
