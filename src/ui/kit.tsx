// Shared building blocks for every page: page frame, controls, states, and amounts.
import type { Session } from '@shared/contract.ts'
import { Check, CircleAlert, CircleStop, Copy, Minus } from 'lucide-react'
import { motion } from 'motion/react'
import { type ButtonHTMLAttributes, type ReactNode, useCallback, useId, useState, useSyncExternalStore } from 'react'
import { t } from '../i18n'
import { distroOf, formatUsd, type Status } from '../store/format'

export function Page({
  title,
  action,
  maxWidth = 'max-w-[1160px]',
  children,
}: {
  title: string
  action?: ReactNode
  maxWidth?: string
  children: ReactNode
}) {
  return (
    <div className="stage min-h-0 min-w-0 flex-1 bg-[var(--canvas)]">
      <div className="stage-body">
        <header className="shrink-0 px-[calc(var(--gutter)+3px)]">
          <div className={`mx-auto flex h-[96px] w-full ${maxWidth} items-center gap-3`}>
            <h1 className="page-title min-w-0 flex-1">{title}</h1>
            {action}
          </div>
        </header>
        <div className="quiet-scroll min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-[var(--gutter)] pt-px pb-16">
          <div className={`mx-auto w-full ${maxWidth}`}>{children}</div>
        </div>
      </div>
    </div>
  )
}

export function Segmented<T extends string>({
  value,
  options,
  label,
  onChange,
}: {
  value: T
  options: Record<T, ReactNode>
  label: string
  onChange: (value: T) => void
}) {
  const id = useId()
  return (
    <fieldset
      aria-label={label}
      className="inline-flex h-[36px] w-fit shrink-0 gap-0.5 rounded-[10px] border border-[var(--line)] bg-[var(--inset)] p-[3px]"
    >
      {(Object.keys(options) as T[]).map((key) => {
        if (!options[key]) return null
        const active = key === value
        return (
          <button
            key={key}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(key)}
            className={`relative isolate inline-flex cursor-pointer items-center gap-1.5 rounded-[7px] px-3 text-[13px] font-medium whitespace-nowrap transition-colors ${active ? 'text-[var(--ink)]' : 'text-[var(--ink-3)] hover:text-[var(--ink)]'}`}
          >
            {active && (
              <Selection
                id={id}
                className="rounded-[7px] bg-[var(--raised)] shadow-[inset_0_0_0_1px_var(--line),var(--lift)]"
              />
            )}
            {options[key]}
          </button>
        )
      })}
    </fieldset>
  )
}

function Selection({ id, className }: { id: string; className: string }) {
  return (
    <motion.span
      layoutId={id}
      transition={{ type: 'spring', stiffness: 480, damping: 38 }}
      className={`absolute inset-0 -z-10 ${className}`}
    />
  )
}

const SYMBOLS = { idle: Minus, good: Check, warn: CircleStop, bad: CircleAlert }

/** Only a live run and an exception are seen. Success is left to screen readers unless `verbose`. */
export function StatusMark({ status: { tone, label }, verbose }: { status: Status; verbose?: boolean }) {
  if (tone === 'good' && !verbose) return <span className="sr-only">{label}</span>
  const Icon = tone === 'live' ? null : SYMBOLS[tone]
  return (
    <span
      data-tone={tone}
      title={label}
      className="inline-flex min-w-0 items-center gap-[6px] text-[12px] font-medium whitespace-nowrap text-[var(--tone,var(--ink))]"
    >
      {Icon ? <Icon size={13} className="shrink-0" aria-hidden="true" /> : <i className="led" />}
      <span className="truncate">{label}</span>
    </span>
  )
}

/** An amount to the cent, with its symbol and its cents held back. */
export function Usd({ value }: { value: number }) {
  const [, prefix, dollars, cents] = formatUsd(value).match(/^(\D+)([\d,]+)(\.\d+)$/) ?? []
  if (!dollars) return <span className="text-[var(--ink-4)]">–</span>
  const quiet = 'text-[0.9em] font-medium text-[color-mix(in_srgb,currentColor_68%,var(--ink-3))]'
  return (
    <span className="tracking-[-0.02em] whitespace-nowrap">
      <span className={`mr-[0.06em] ${quiet}`}>{prefix}</span>
      {dollars}
      <span className={quiet}>{cents}</span>
    </span>
  )
}

/** Marks a session that ran inside a WSL distro. */
export function EnvTag({ session }: { session: Session }) {
  const distro = distroOf(session)
  return (
    distro && (
      <span className="tag tag-micro" title={`WSL ${distro}`}>
        WSL
      </span>
    )
  )
}

export const Dot = () => (
  <span aria-hidden="true" className="text-[var(--ink-4)] opacity-75">
    ·
  </span>
)

export function useMedia(query: string): boolean {
  const subscribe = useCallback(
    (onChange: () => void) => {
      const media = window.matchMedia(query)
      media.addEventListener('change', onChange)
      return () => media.removeEventListener('change', onChange)
    },
    [query],
  )
  return useSyncExternalStore(subscribe, () => window.matchMedia(query).matches)
}

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement>

export function Button({ className = '', ...props }: ButtonProps) {
  return <button type="button" className={`btn ${className}`} {...props} />
}

export function IconButton({ title, className = '', ...props }: ButtonProps & { title: string }) {
  return <button type="button" title={title} aria-label={title} className={`nav-icon ${className}`} {...props} />
}

export function CopyReply({
  text,
  onCopy,
  className = 'mt-1 -ml-1.5',
}: {
  text: string
  onCopy: (text: string, done: string) => void
  className?: string
}) {
  const [copied, setCopied] = useState(false)
  const copy = () => {
    onCopy(text, t('session.replyCopied'))
    setCopied(true)
    setTimeout(() => setCopied(false), 1400)
  }
  return (
    <IconButton title={t(copied ? 'session.replyCopied' : 'session.copyReply')} onClick={copy} className={className}>
      {copied ? <Check size={14} /> : <Copy size={14} />}
    </IconButton>
  )
}
