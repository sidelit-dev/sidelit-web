// Settings page: sidelit's own config, this app's preferences, Doctor diagnostics, and cleanup of old sessions.
import {
  AGENTS,
  type Agent,
  type AgentModelsReport,
  type CleanReport,
  type DoctorCheck,
  type ModelOption,
  type SkillTargetStatus,
  type WslTarget,
} from '@shared/contract.ts'
import { Check, ChevronDown, Copy, Plus, RefreshCw, X } from 'lucide-react'
import { type ChangeEvent, type ReactNode, useEffect, useId, useRef, useState } from 'react'
import { type MessageKey, t } from '../i18n'
import { type CoreForm, rowId } from '../store/coreConfig'
import { agentDisplayName, errorText, formatRelativeTime } from '../store/format'
import type { AppStore } from '../store/useAppStore'
import { useCoreConfig } from '../store/useCoreConfig'
import { type Editor, useSave } from '../store/useSave'
import { EffortGauge, isKnownEffort } from './EffortGauge'
import { useOutsideDismiss } from './hooks'
import { AgentMark } from './icons'
import { Button, IconButton, Page, Segmented, StatusMark } from './kit'

type SettingsViewProps = AppStore['preferences']

interface SectionProps {
  title: string
  subtitle?: string
  path?: string
  action?: ReactNode
  children: ReactNode
  editor?: Editor
  disabled?: boolean
  reload?: () => void
}

function Section({ title, subtitle, path, action, children, editor, disabled, reload }: SectionProps) {
  return (
    <section className="card">
      <header className="flex min-h-[56px] items-center gap-4 border-b border-[var(--line)] px-5 py-2.5">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline gap-2.5">
            <h2 className="text-[13px] font-semibold">{title}</h2>
            {subtitle && <span className="text-[11.5px] text-[var(--ink-3)]">{subtitle}</span>}
          </div>
          {path && (
            <p className="truncate font-mono text-[11px] text-[var(--ink-3)]" title={path}>
              {path}
            </p>
          )}
        </div>
        {action}
      </header>
      <div className="divide-y divide-[var(--line)]">{children}</div>
      {editor && (
        <footer className="flex flex-wrap items-center justify-end gap-3 rounded-b-[12px] border-t border-[var(--line)] bg-[var(--inset)] px-5 py-3">
          {editor.error && (
            <div className="note flex min-w-0 flex-1 items-center justify-between gap-3" data-tone="bad">
              <span className="min-w-0">{editor.error.text}</span>
              {editor.error.conflict && reload && (
                <Button onClick={reload} className="btn-small">
                  {t('core.reload')}
                </Button>
              )}
            </div>
          )}
          <Button disabled={editor.saving || disabled} onClick={editor.save} className="btn-primary">
            {editor.saving ? t('settings.saving') : t('settings.save')}
          </Button>
        </footer>
      )}
    </section>
  )
}

function Row({ label, htmlFor, children }: { label: string; htmlFor?: string; children: ReactNode }) {
  const Label = htmlFor ? 'label' : 'span'
  return (
    <div className="grid gap-x-6 gap-y-2 px-5 py-3.5 sm:grid-cols-[150px_minmax(0,1fr)]">
      <Label htmlFor={htmlFor} className="text-[12px] font-medium text-[var(--ink-2)] sm:leading-[32px]">
        {label}
      </Label>
      <div className="grid min-w-0 content-center gap-2">{children}</div>
    </div>
  )
}

type FieldProps = { value: string; onChange: (value: string) => void; placeholder: string; id?: string; label?: string }

function TextField({ label, onChange, ...input }: FieldProps) {
  const change = (event: ChangeEvent<HTMLInputElement>) => onChange(event.target.value)
  return <input {...input} aria-label={label} spellCheck={false} className="field font-mono" onChange={change} />
}

interface RowListProps<T extends { id: string }> {
  rows: T[]
  onChange: (rows: T[]) => void
  add: string
  create: () => T
  className: string
  children: (row: T, update: (patch: Partial<T>) => void) => ReactNode
}

function RowList<T extends { id: string }>({ rows, onChange, add, create, className, children }: RowListProps<T>) {
  const update = (row: T, patch: Partial<T>) =>
    onChange(rows.map((item) => (item === row ? { ...row, ...patch } : item)))
  return (
    <>
      {rows.map((row) => (
        <div key={row.id} className={className}>
          {children(row, (patch) => update(row, patch))}
          <IconButton title={t('settings.remove')} onClick={() => onChange(rows.filter((item) => item !== row))}>
            <X size={15} />
          </IconButton>
        </div>
      ))}
      <Button onClick={() => onChange([...rows, create()])} className="w-fit px-2.5">
        <Plus size={13} />
        {add}
      </Button>
    </>
  )
}

interface ComboOption {
  value: string
  label: string
  sub?: string
  badge?: string
  mark?: ReactNode
}

function ComboField({
  label,
  value,
  placeholder,
  options,
  mark,
  onChange,
  onPick,
}: {
  label: string
  value: string
  placeholder: string
  options: ComboOption[]
  /** Sits inside the field, ahead of its value. */
  mark?: ReactNode
  onChange: (value: string) => void
  onPick?: (value: string) => void
}) {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const listId = useId()

  useOutsideDismiss(open, root, () => setOpen(false))

  const choose = (next: string) => {
    setOpen(false)
    if (onPick) onPick(next)
    else onChange(next)
  }

  return (
    <div ref={root} className="relative min-w-0">
      <div className="relative flex items-center">
        {mark && <span className="absolute left-2.5 flex">{mark}</span>}
        <input
          role="combobox"
          aria-autocomplete="list"
          aria-controls={listId}
          value={value}
          placeholder={placeholder}
          aria-label={label}
          aria-expanded={open}
          spellCheck={false}
          onFocus={() => setOpen(true)}
          onChange={(e) => onChange(e.target.value)}
          className={`field pr-7 font-mono ${mark ? 'pl-8' : ''}`}
        />
        <button
          type="button"
          tabIndex={-1}
          aria-label={label}
          onClick={() => setOpen((v) => !v)}
          className="absolute right-1 grid size-6 cursor-pointer place-items-center rounded text-[var(--ink-3)] hover:bg-[var(--hover)] hover:text-[var(--ink)]"
        >
          <ChevronDown size={13} className={`transition-transform ${open ? 'rotate-180' : ''}`} />
        </button>
      </div>
      {open && (
        <div
          id={listId}
          role="listbox"
          aria-label={label}
          className="floating quiet-scroll absolute top-[calc(100%+4px)] left-0 z-30 max-h-[240px] w-full min-w-[200px] overflow-x-hidden overflow-y-auto p-1"
        >
          {options.map((opt) => {
            const selected = opt.value === value
            return (
              <button
                key={opt.value || '__default__'}
                type="button"
                role="option"
                aria-selected={selected}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => choose(opt.value)}
                className={`flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] transition-colors hover:bg-[var(--hover)] ${selected ? 'bg-[var(--hover)] font-medium text-[var(--ink)]' : 'text-[var(--ink-2)]'}`}
              >
                <span className="grid size-3.5 shrink-0 place-items-center text-[var(--ink)]">
                  {selected && <Check size={13} />}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5">
                    <span className="truncate text-[var(--ink)]">{opt.label}</span>
                    {opt.badge && <span className="tag h-4! text-[10px]!">{opt.badge}</span>}
                  </span>
                  {opt.sub && (
                    <span className="block truncate font-mono text-[10px] text-[var(--ink-3)]">{opt.sub}</span>
                  )}
                </span>
                {opt.mark}
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}

function resolveModelInfo(
  rawModel: string,
  aliases: CoreForm['aliases'],
  catalog: ModelOption[] | undefined,
): ModelOption | undefined {
  if (!catalog?.length) return undefined
  const trimmed = rawModel.trim()
  if (!trimmed) return catalog.find((m) => m.default)
  const lowered = trimmed.toLowerCase()
  const aliasTarget = aliases.find((a) => a.key.trim().toLowerCase() === lowered)?.value.trim()
  const canonical = aliasTarget || trimmed
  return catalog.find((m) => m.id === canonical || m.id.toLowerCase() === canonical.toLowerCase())
}

const AGENT_COLUMNS =
  'grid grid-cols-[24px_minmax(0,1.6fr)_minmax(0,1fr)] items-center gap-2 sm:grid-cols-[120px_minmax(0,1.6fr)_minmax(0,1fr)]'

function CoreFields({
  form,
  modelsCache,
  syncingModels,
  onSyncModels,
  onChange,
}: {
  form: CoreForm
  modelsCache: Record<string, AgentModelsReport>
  syncingModels: boolean
  onSyncModels: () => void
  onChange: (form: CoreForm) => void
}) {
  const patch = (change: Partial<CoreForm>) => onChange({ ...form, ...change })
  const { defaults } = form
  const lastSynced = AGENTS.map((agent) => modelsCache[agent]?.syncedAt)
    .filter((ts): ts is string => Boolean(ts))
    .sort()
    .at(-1)

  const updateAgent = (agent: Agent, next: Partial<{ model: string; effort: string }>) =>
    patch({ defaults: { ...defaults, [agent]: { ...defaults[agent], ...next } } })

  return (
    <>
      <Row label={t('core.permission')} htmlFor="core-permission">
        <select
          id="core-permission"
          value={form.permission}
          onChange={(e) => patch({ permission: e.target.value })}
          className="field max-w-[240px]"
        >
          <option value="">{t('core.permissionDefault')}</option>
          <option value="write">write</option>
          <option value="readonly">readonly</option>
        </select>
        <p className="text-xs text-[var(--ink-3)]">{t('core.permissionBoundary')}</p>
      </Row>
      <Row label={t('core.agentDefaults')}>
        <div className="flex flex-wrap items-center justify-between gap-2 pb-1">
          <div className="flex items-center gap-2 text-[11px] text-[var(--ink-3)]">
            {lastSynced && <span>{formatRelativeTime(lastSynced)}</span>}
          </div>
          <Button disabled={syncingModels} onClick={onSyncModels} className="btn-small">
            <RefreshCw size={12} className={syncingModels ? 'animate-spin' : ''} />
            {syncingModels ? t('core.syncingModels') : t('core.syncModels')}
          </Button>
        </div>
        <div className={`${AGENT_COLUMNS} text-[11px] text-[var(--ink-3)]`}>
          <span className="col-start-2">{t('core.model')}</span>
          <span>{t('core.effort')}</span>
        </div>
        {AGENTS.map((agent) => {
          const catalog = modelsCache[agent]?.models
          const currentModel = defaults[agent].model
          const currentEffort = defaults[agent].effort
          const matched = resolveModelInfo(currentModel, form.aliases, catalog)
          const modelOptions: ComboOption[] = [
            { value: '', label: t('core.cliDefault') },
            ...(catalog ?? []).map((m) => ({
              value: m.id,
              label: m.name || m.id,
              sub: m.name && m.name !== m.id ? m.id : undefined,
              badge: m.default ? t('core.defaultBadge') : undefined,
            })),
          ]
          const effortOptions: ComboOption[] = [
            { value: '', label: t('core.cliDefault') },
            ...(matched?.efforts ?? []).map((effort) => ({
              value: effort,
              label: effort,
              mark: <EffortGauge effort={effort} named={false} />,
              badge: matched?.defaultEffort === effort ? t('core.defaultBadge') : undefined,
            })),
          ]

          return (
            <div key={agent} className={AGENT_COLUMNS}>
              <span className="flex items-center gap-2 text-[12px] font-medium">
                <AgentMark agent={agent} />
                <span className="hidden truncate sm:block">{agentDisplayName(agent)}</span>
              </span>
              <ComboField
                label={`${agentDisplayName(agent)} · ${t('core.model')}`}
                value={currentModel}
                placeholder={t('core.cliDefault')}
                options={modelOptions}
                onChange={(model) => updateAgent(agent, { model })}
                onPick={(model) => {
                  const nextInfo = resolveModelInfo(model, form.aliases, catalog)
                  const supported = nextInfo ? (nextInfo.efforts ?? []) : null
                  const dropEffort =
                    currentEffort && supported !== null && !supported.includes(currentEffort.trim().toLowerCase())
                  updateAgent(agent, dropEffort ? { model, effort: '' } : { model })
                }}
              />
              <ComboField
                label={`${agentDisplayName(agent)} · ${t('core.effort')}`}
                value={currentEffort}
                placeholder={t('core.cliDefault')}
                options={effortOptions}
                mark={isKnownEffort(currentEffort) && <EffortGauge effort={currentEffort} named={false} />}
                onChange={(effort) => updateAgent(agent, { effort })}
              />
            </div>
          )
        })}
      </Row>
      <Row label={t('core.aliases')}>
        <RowList
          rows={form.aliases}
          onChange={(aliases) => patch({ aliases })}
          add={t('core.addAlias')}
          create={() => ({ id: rowId(), key: '', value: '' })}
          className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.6fr)_auto] items-center gap-2"
        >
          {(row, update) => (
            <>
              <TextField
                label={t('core.alias')}
                value={row.key}
                placeholder={t('core.aliasExample')}
                onChange={(key) => update({ key })}
              />
              <TextField
                label={t('core.model')}
                value={row.value}
                placeholder={t('core.fullModel')}
                onChange={(value) => update({ value })}
              />
            </>
          )}
        </RowList>
      </Row>
    </>
  )
}

function CoreSection({ modelsCache, syncingModels, onSyncModels, onNotify }: SettingsViewProps) {
  const core = useCoreConfig(onNotify)
  return (
    <Section
      title={t('core.title')}
      path={core.file?.configPath || '~/.sidelit/config.json'}
      action={
        <Segmented
          label={t('core.title')}
          value={core.form ? 'form' : 'raw'}
          onChange={core.setView}
          options={{ form: t('core.form'), raw: 'JSON' }}
        />
      }
      editor={core.editor}
      disabled={!core.file?.hash}
      reload={core.load}
    >
      {core.form ? (
        <CoreFields
          form={core.form}
          modelsCache={modelsCache}
          syncingModels={syncingModels}
          onSyncModels={onSyncModels}
          onChange={core.setForm}
        />
      ) : (
        <div className="p-5">
          <textarea
            aria-label={t('core.json')}
            spellCheck={false}
            value={core.raw}
            onChange={(e) => core.setRaw(e.target.value)}
            className="field quiet-scroll block h-[280px] resize-y py-2.5 font-mono leading-relaxed"
          />
        </div>
      )}
    </Section>
  )
}

function ToggleSwitch({
  id,
  checked,
  disabled,
  label,
  help,
  onChange,
}: {
  id: string
  checked: boolean
  disabled?: boolean
  label: string
  help: string
  onChange: (checked: boolean) => void
}) {
  return (
    <div className="grid gap-1">
      <label
        htmlFor={id}
        className={`inline-flex w-fit items-center gap-2.5 text-[12.5px] font-medium ${disabled ? 'cursor-not-allowed opacity-55' : 'cursor-pointer'}`}
      >
        <span className="relative inline-flex h-[18px] w-[32px] shrink-0 items-center">
          <input
            id={id}
            type="checkbox"
            role="switch"
            aria-checked={checked}
            checked={checked}
            disabled={disabled}
            onChange={(event) => onChange(event.target.checked)}
            className="peer sr-only"
          />
          <span className="h-full w-full rounded-full border border-[var(--line-strong)] bg-[var(--inset)] transition-colors peer-checked:border-[var(--ink)] peer-checked:bg-[var(--ink)] peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-[var(--ink-2)]" />
          <span className="pointer-events-none absolute left-[2px] size-[14px] rounded-full bg-[var(--ink-3)] transition-transform peer-checked:translate-x-[14px] peer-checked:bg-[var(--canvas)]" />
        </span>
        <span className="text-[var(--ink)]">{label}</span>
      </label>
      <p className="text-xs text-[var(--ink-3)]">{help}</p>
    </div>
  )
}

function skillStatusBadge(target: SkillTargetStatus): { label: string; tone?: 'warn' | 'bad' } {
  switch (target.state) {
    case 'absent':
      return { label: t('skill.absent') }
    case 'installed':
      return {
        label: target.installedVersion
          ? t('skill.installed', { version: target.installedVersion })
          : t('skill.installedPlain'),
      }
    case 'outdated':
      return {
        label: target.installedVersion
          ? t('skill.outdated', { version: target.installedVersion })
          : t('skill.outdatedPlain'),
        tone: 'warn',
      }
    case 'newer':
      return {
        label: t('skill.newer', { version: target.installedVersion ?? '' }),
      }
    case 'linked':
      return { label: t('skill.linked') }
    case 'blocked':
      return { label: t('skill.blocked'), tone: 'bad' }
  }
}

function SkillSection({
  skillStatus,
  skillLoading,
  skillError,
  skillBusyTarget,
  engineVersion,
  onLoadSkill,
  onSkillAction,
}: Pick<
  SettingsViewProps,
  'skillStatus' | 'skillLoading' | 'skillError' | 'skillBusyTarget' | 'engineVersion' | 'onLoadSkill' | 'onSkillAction'
>) {
  const version = skillStatus?.bundledVersion || engineVersion
  return (
    <Section
      title={t('skill.title')}
      action={
        <div className="flex items-center gap-2">
          {version && <span className="tag font-mono">v{version}</span>}
          <IconButton disabled={skillLoading} title={t('usage.refresh')} onClick={onLoadSkill}>
            <RefreshCw size={13} className={skillLoading ? 'animate-spin' : ''} />
          </IconButton>
        </div>
      }
    >
      {skillError && (
        <div className="px-5 py-3.5">
          <p className="note" data-tone="bad">
            {t('skill.loadFailed', { error: skillError })}
          </p>
        </div>
      )}
      {!skillStatus && skillLoading && (
        <div className="grid gap-2.5 px-5 py-4">
          <div className="skeleton w-[42%]" />
          <div className="skeleton w-[68%]" />
        </div>
      )}
      {skillStatus?.targets.map((target) => {
        const label = t(target.id === 'claude' ? 'skill.claude' : 'skill.agents')
        const badge = skillStatusBadge(target)
        const busy = skillBusyTarget === target.id
        const disabled = skillBusyTarget !== null || skillLoading
        return (
          <div key={target.id} className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                {target.id === 'claude' ? (
                  <AgentMark agent="claude" size={15} />
                ) : (
                  <span className="inline-flex items-center gap-1">
                    <AgentMark agent="codex" size={14} />
                    <AgentMark agent="agy" size={14} />
                  </span>
                )}
                <span className="text-[12.5px] font-medium text-[var(--ink)]">{label}</span>
                <span className="tag" data-tone={badge.tone}>
                  {badge.label}
                </span>
              </div>
              <p className="mt-1 truncate font-mono text-[11px] text-[var(--ink-3)]" title={target.path}>
                {target.path}
              </p>
              {target.state === 'blocked' && target.reason && (
                <p className="mt-1 text-[11.5px] text-[var(--bad)]">{target.reason}</p>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-2">
              {target.state === 'absent' && (
                <Button
                  disabled={disabled}
                  onClick={() => onSkillAction(target.id, 'install', target.stamp)}
                  className="btn-primary btn-small"
                >
                  {busy ? t('skill.working') : t('skill.install')}
                </Button>
              )}
              {target.state === 'outdated' && (
                <Button
                  disabled={disabled}
                  onClick={() => onSkillAction(target.id, 'update', target.stamp)}
                  className="btn-primary btn-small"
                >
                  {busy ? t('skill.working') : t('skill.update')}
                </Button>
              )}
              {(target.state === 'installed' || target.state === 'outdated' || target.state === 'newer') && (
                <Button
                  disabled={disabled}
                  onClick={() => onSkillAction(target.id, 'uninstall', target.stamp)}
                  className="btn-small btn-danger"
                >
                  {busy ? t('skill.working') : t('skill.uninstall')}
                </Button>
              )}
            </div>
          </div>
        )
      })}
    </Section>
  )
}

function PreferencesSection(props: SettingsViewProps) {
  const { settings, settingsPath, platform, onSave, onNotify, capabilities } = props
  const localLogsLocked = capabilities.localLogs === 'locked'
  const [theme, setTheme] = useState(settings.theme)
  const [localLogs, setLocalLogs] = useState(Boolean(settings.localLogs))
  const [distros, setDistros] = useState<Array<WslTarget & { id: string }>>(() =>
    settings.wslDistros.map((target) => ({ ...target, id: rowId() })),
  )
  // The sidebar can change the theme too, and saving normalizes WSL targets on the server.
  useEffect(() => setTheme(settings.theme), [settings.theme])
  useEffect(() => setLocalLogs(Boolean(settings.localLogs)), [settings.localLogs])
  useEffect(() => setDistros(settings.wslDistros.map((target) => ({ ...target, id: rowId() }))), [settings.wslDistros])

  const editor = useSave(async () => {
    const next: SettingsViewProps['settings'] = {
      ...settings,
      theme,
      localLogs,
      wslDistros: distros
        .filter((row) => row.distro.trim() && row.agents.length > 0)
        .map(({ distro, agents }) => ({ distro, agents })),
    }
    await onSave(next)
    onNotify(t('settings.saved'))
  })

  return (
    <Section title={t('preferences.title')} path={settingsPath} editor={editor}>
      <Row label={t('preferences.theme')}>
        <Segmented
          label={t('preferences.theme')}
          value={theme}
          onChange={(next) => {
            setTheme(next)
            void onSave({ ...settings, theme: next }).catch((err) =>
              onNotify(t('app.saveFailed', { error: errorText(err) })),
            )
          }}
          options={{ system: t('preferences.system'), light: t('preferences.light'), dark: t('preferences.dark') }}
        />
      </Row>
      <Row label={t('preferences.localLogs')}>
        <ToggleSwitch
          id="pref-local-logs"
          checked={localLogsLocked ? false : localLogs}
          disabled={localLogsLocked}
          label={t('preferences.localLogs')}
          help={localLogsLocked ? t('preferences.localLogsLocked') : t('preferences.localLogsHelp')}
          onChange={setLocalLogs}
        />
      </Row>
      {platform === 'win32' && (
        <Row label={t('preferences.wsl')}>
          <p className="text-xs text-[var(--ink-3)]">{t('preferences.wslHelp')}</p>
          <RowList
            rows={distros}
            onChange={setDistros}
            add={t('preferences.addDistro')}
            create={() => ({ id: rowId(), distro: 'Ubuntu-24.04', agents: ['agy' as const] })}
            className="flex flex-wrap items-center gap-2"
          >
            {(row, update) => (
              <>
                <div className="min-w-[140px] flex-1 max-sm:basis-full">
                  <TextField
                    label={t('preferences.distro')}
                    value={row.distro}
                    placeholder="Ubuntu-24.04"
                    onChange={(distro) => update({ distro })}
                  />
                </div>
                {AGENTS.map((agent) => (
                  <label
                    key={agent}
                    className="btn px-2.5 font-normal text-[var(--ink-3)] has-checked:border-[var(--line-strong)] has-checked:text-[var(--ink)] has-focus-visible:outline-2"
                  >
                    <input
                      type="checkbox"
                      className="size-3 accent-[var(--ink)]"
                      checked={row.agents.includes(agent)}
                      onChange={(e) =>
                        update({
                          agents: AGENTS.filter((a) => (a === agent ? e.target.checked : row.agents.includes(a))),
                        })
                      }
                    />
                    {agent}
                  </label>
                ))}
              </>
            )}
          </RowList>
        </Row>
      )}
    </Section>
  )
}

function cleanupSummary({ dryRun, days, removed, skipped }: CleanReport): string {
  const sessions = t('cleanup.sessions', { n: removed.length })
  const outcome = !dryRun
    ? t('cleanup.deleted', { sessions })
    : removed.length > 0
      ? t('cleanup.canDelete', { sessions, days })
      : t('cleanup.nothing', { days })
  return skipped.length > 0 ? `${outcome} ${t('cleanup.skipped', { n: skipped.length })}` : outcome
}

const MAX_CLEAN_DAYS = 3650

function CleanupSection({ onClean, onNotify }: Pick<SettingsViewProps, 'onClean' | 'onNotify'>) {
  const [daysInput, setDaysInput] = useState('30')
  const [report, setReport] = useState<CleanReport | null>(null)
  const [busy, setBusy] = useState(false)
  const parsedDays = /^\d+$/.test(daysInput.trim()) ? Number(daysInput.trim()) : NaN
  const days = Number.isInteger(parsedDays) && parsedDays >= 1 && parsedDays <= MAX_CLEAN_DAYS ? parsedDays : null
  const deletable = report?.dryRun ? report.removed.length : 0
  const deletableText = t('cleanup.sessions', { n: deletable })

  const run = async (age: number, dryRun: boolean) => {
    if (!dryRun && !window.confirm(t('cleanup.confirm', { sessions: deletableText, days: age }))) return
    setBusy(true)
    try {
      setReport(await onClean(age, dryRun))
    } catch (err) {
      onNotify(t(dryRun ? 'cleanup.checkFailed' : 'cleanup.deleteFailed', { error: errorText(err) }))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Section title={t('cleanup.title')}>
      <Row label={t('cleanup.idleFor')} htmlFor="clean-days">
        <div className="flex flex-wrap items-center gap-2.5 text-[12px]">
          <input
            id="clean-days"
            type="number"
            min={1}
            max={MAX_CLEAN_DAYS}
            value={daysInput}
            onChange={(e) => {
              setDaysInput(e.target.value)
              setReport(null)
            }}
            className="field w-[76px] font-mono"
          />
          <span className="text-[var(--ink-3)]">{t('cleanup.days')}</span>
          <Button disabled={busy || days === null} onClick={() => days !== null && run(days, true)}>
            {busy ? t('quota.checking') : t('cleanup.preview')}
          </Button>
        </div>
        {report && (
          <div className="flex flex-wrap items-center gap-3 text-[12px] text-[var(--ink-2)]">
            <span role="status">{cleanupSummary(report)}</span>
            {deletable > 0 && (
              // Deletes by the age that was previewed, even if the field has moved on since.
              <Button disabled={busy} onClick={() => run(report.days, false)} className="btn-small btn-danger">
                {t('cleanup.delete', { sessions: deletableText })}
              </Button>
            )}
          </div>
        )}
      </Row>
    </Section>
  )
}

const DOCTOR_CHECK_NAMES: Record<string, MessageKey> = {
  config: 'doctor.config',
  signin: 'doctor.signIn',
  sandbox: 'doctor.sandbox',
  network: 'doctor.network',
  sessions: 'doctor.sessions',
  leftover: 'doctor.leftovers',
}
const DOCTOR_PROPER_NAMES: Record<string, string> = { node: 'Node.js', cli: 'CLI' }
const doctorEnvName = (distro: string) => (distro ? `WSL ${distro}` : t('environment.local'))

type RankedCheck = { check: DoctorCheck; optional: boolean; rank: number }

function DoctorCheckRow({ check, optional, onCopy }: RankedCheck & Pick<SettingsViewProps, 'onCopy'>) {
  const tone = check.ok ? (check.warning ? 'warn' : 'good') : optional ? 'idle' : 'bad'
  const label = t(check.ok ? 'doctor.ok' : optional ? 'app.notInstalled' : 'doctor.issue')
  const { fix } = check
  const name = DOCTOR_CHECK_NAMES[check.check]
  const facts = [check.version, check.status, check.probe, check.path || check.file || check.dir]
    .filter(Boolean)
    .join('  ')
  const badges = check.writeBoundary && (
    <span className="tag tag-micro" data-tone={check.writeBoundary === 'unrestricted' ? 'warn' : undefined}>
      {check.writeBoundary}
    </span>
  )
  return (
    <li className="grid items-start gap-x-4 gap-y-1.5 border-t border-[var(--line)] px-5 py-2.5 text-[12px] sm:grid-cols-[96px_170px_minmax(0,1fr)]">
      <StatusMark status={{ tone, label }} verbose />
      <strong className="font-medium">
        {name ? t(name) : (DOCTOR_PROPER_NAMES[check.check] ?? check.check)}
        {check.agent && <span className="font-normal text-[var(--ink-3)]"> · {agentDisplayName(check.agent)}</span>}
      </strong>
      {check.ok ? (
        <div className="grid min-w-0 gap-1">
          <span className="flex flex-wrap items-center gap-2">
            {facts && <span className="raw-text text-[11px]! text-[var(--ink-3)]">{facts}</span>}
            {badges}
          </span>
          {check.warning && <p className="text-[11.5px] text-[var(--warn)]">{check.warning}</p>}
        </div>
      ) : (
        <div className="flex min-w-0 flex-wrap items-start justify-between gap-2 [overflow-wrap:anywhere]">
          <div className="min-w-0 flex-1">
            <p className="flex flex-wrap items-center gap-2">
              <span>{check.problem || facts}</span>
              {badges}
            </p>
            {check.warning && <p className="mt-1 text-[11.5px] text-[var(--warn)]">{check.warning}</p>}
            {fix && <p className="raw-text mt-1 text-[11px]! text-[var(--ink-3)]">{fix}</p>}
          </div>
          {fix && (
            <Button onClick={() => onCopy(fix, t('doctor.fixCopied'))} className="btn-small">
              <Copy size={11} />
              {t('doctor.copyFix')}
            </Button>
          )}
        </div>
      )}
    </li>
  )
}

function DoctorSection({
  doctorEnvs,
  doctorResults,
  doctorLoading,
  onRunDoctor,
  onCopy,
}: Pick<SettingsViewProps, 'doctorEnvs' | 'doctorResults' | 'doctorLoading' | 'onRunDoctor' | 'onCopy'>) {
  return (
    <Section title="Doctor" subtitle={t('doctor.help')}>
      {doctorEnvs.map(({ env, distro }) => {
        const result = doctorResults[env]
        const busy = doctorLoading.has(env)
        // A CLI that is simply absent from a WSL distro is not a fault. Faults come first, then absences.
        const checks: RankedCheck[] = (result?.checks ?? [])
          .map((check) => {
            const optional = Boolean(distro) && check.check === 'cli' && !check.ok && !check.path
            return { check, optional, rank: check.ok ? 2 : optional ? 1 : 0 }
          })
          .sort((a, b) => a.rank - b.rank)
        const issues = checks.filter((c) => c.rank === 0).length
        const label = issues ? t('doctor.issues', { n: issues }) : t('doctor.noIssues')

        return (
          <div key={env}>
            <div className="flex min-h-[52px] flex-wrap items-center gap-x-3 gap-y-2 px-5 py-2.5">
              <h3 className="text-[12.5px] font-medium text-[var(--ink)]">{doctorEnvName(distro)}</h3>
              {checks.length > 0 && (
                <>
                  <StatusMark status={{ tone: issues ? 'bad' : 'good', label }} verbose />
                  {result?.checkedAt && (
                    <span className="text-[11px] text-[var(--ink-3)]">{formatRelativeTime(result.checkedAt)}</span>
                  )}
                </>
              )}
              <Button disabled={busy} onClick={() => onRunDoctor(env)} className="ml-auto">
                {busy ? t('doctor.running') : checks.length > 0 ? t('doctor.runAgain') : t('doctor.run')}
              </Button>
            </div>
            {result?.error && (
              <p className="note mx-5 mb-4" data-tone="bad">
                {result.error}
              </p>
            )}
            {checks.length > 0 && (
              <ul>
                {checks.map((row) => (
                  <DoctorCheckRow key={`${row.check.check}:${row.check.agent ?? ''}`} {...row} onCopy={onCopy} />
                ))}
              </ul>
            )}
          </div>
        )
      })}
    </Section>
  )
}

export function SettingsView(props: SettingsViewProps) {
  return (
    <Page title={t('nav.settings')} maxWidth="max-w-[860px]">
      <div className="grid grid-cols-[minmax(0,1fr)] gap-[14px]">
        <SkillSection {...props} />
        <CoreSection {...props} />
        <PreferencesSection {...props} />
        <DoctorSection {...props} />
        <CleanupSection {...props} />
      </div>
    </Page>
  )
}
