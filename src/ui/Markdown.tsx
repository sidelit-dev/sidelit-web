// Safe Markdown rendering; wide tables scroll inside their own container, code blocks copy, and internal links route cleanly.
import type { Session } from '@shared/contract.ts'
import { ArrowUpRight, Copy, LayoutGrid } from 'lucide-react'
import { isValidElement, memo, type ReactNode, useMemo, useRef } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { t } from '../i18n'
import { IconButton } from './kit'

export type OnCopy = (text: string, done: string) => void
export type OnOpenLink = (href: string) => boolean

const PLUGINS = [remarkGfm]
const ALLOWED_PROTOCOLS = new Set(['http:', 'https:', 'mailto:', 'sidecar:', 'conversation:'])
const INLINE_CODE_SPAN_RE = /`+([^`\n]+)`+/g

function safeUrlTransform(url: string): string {
  const trimmed = url.trim()
  if (!trimmed) return ''
  if (trimmed.startsWith('#')) return trimmed
  try {
    const parsed = new URL(trimmed)
    return ALLOWED_PROTOCOLS.has(parsed.protocol.toLowerCase()) ? trimmed : ''
  } catch {
    return ''
  }
}

function DiffLine({ line }: { line: string }) {
  if (line.startsWith('+')) return <ins>{line}</ins>
  if (line.startsWith('-')) return <del>{line}</del>
  return `${line}\n`
}

/** `children` is the one `<code>` element that Markdown puts inside every `<pre>`. */
function CodeBlock({ children, onCopy }: { children: ReactNode; onCopy: OnCopy }) {
  const { className = '', children: content } = isValidElement<{ className?: string; children?: ReactNode }>(children)
    ? children.props
    : { children }
  const code = String(content ?? '').replace(/\n$/, '')
  const language = className.match(/language-(\S+)/)?.[1] ?? ''
  return (
    <div className="code-block">
      <header>
        {language}
        <IconButton
          title={t('chat.copyCode')}
          onClick={() => onCopy(code, t('chat.codeCopied'))}
          className="ml-auto size-[24px]!"
        >
          <Copy size={13} />
        </IconButton>
      </header>
      <pre className="quiet-scroll">
        <code>
          {language === 'diff'
            ? code.split('\n').map((line, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: lines have no other identity
                <DiffLine key={i} line={line} />
              ))
            : code}
        </code>
      </pre>
    </div>
  )
}

interface MarkdownProps {
  text: string
  onCopy: OnCopy
  onOpenLink?: OnOpenLink
  subSessions?: ReadonlyMap<string, Session>
  className?: string
}

/** Captures the status signature of inline sub-session code spans so unrelated polls skip Markdown re-renders. */
function inlineSessionSig(text: string, subSessions?: ReadonlyMap<string, Session>): string {
  if (!subSessions || subSessions.size === 0 || !text.includes('`')) return ''
  const parts: string[] = []
  for (const match of text.matchAll(INLINE_CODE_SPAN_RE)) {
    const raw = match[1].trim()
    if (!raw) continue
    const matched = subSessions.get(raw.toLowerCase())
    if (matched) parts.push(`${matched.id}:${matched.status}`)
  }
  return parts.length > 0 ? parts.join(',') : ''
}

function areMarkdownPropsEqual(prev: MarkdownProps, next: MarkdownProps): boolean {
  if (
    prev.text !== next.text ||
    (prev.className ?? '') !== (next.className ?? '') ||
    prev.onCopy !== next.onCopy ||
    prev.onOpenLink !== next.onOpenLink
  ) {
    return false
  }
  return inlineSessionSig(prev.text, prev.subSessions) === inlineSessionSig(next.text, next.subSessions)
}

// Memoized because the live clock ticks every second and session polls recreate Maps every 3 seconds.
export const Markdown = memo(function Markdown({
  text,
  onCopy,
  onOpenLink,
  subSessions,
  className = '',
}: MarkdownProps) {
  const latestRef = useRef({ onCopy, onOpenLink, subSessions })
  latestRef.current = { onCopy, onOpenLink, subSessions }

  const components = useMemo<Components>(() => {
    const handleCopy: OnCopy = (content, done) => latestRef.current.onCopy(content, done)
    return {
      a: ({ node: _, href, children, ...props }) => {
        if (!href) return <span>{children}</span>
        const openLink = latestRef.current.onOpenLink
        if (href.startsWith('sidecar://swarm') && openLink) {
          return (
            <button type="button" onClick={() => latestRef.current.onOpenLink?.(href)} className="swarm-open-chip">
              <LayoutGrid size={13} className="shrink-0 text-[var(--ink-3)]" aria-hidden="true" />
              <span>{children}</span>
              <ArrowUpRight size={12} className="shrink-0 text-[var(--ink-4)]" aria-hidden="true" />
            </button>
          )
        }
        if (href.startsWith('conversation://') && openLink) {
          return (
            <a
              {...props}
              href={href}
              onClick={(event) => {
                event.preventDefault()
                latestRef.current.onOpenLink?.(href)
              }}
            >
              {children}
            </a>
          )
        }
        return (
          <a {...props} href={href} target="_blank" rel="noopener noreferrer">
            {children}
          </a>
        )
      },
      code: ({ node: _, className: codeClass, children, ...props }) => {
        const { subSessions: currentSubs, onOpenLink: openLink } = latestRef.current
        if (!codeClass && currentSubs && openLink && typeof children === 'string' && !children.includes('\n')) {
          const raw = children.trim()
          const matched = raw ? currentSubs.get(raw.toLowerCase()) : undefined
          if (matched) {
            return (
              <button
                type="button"
                onClick={() => latestRef.current.onOpenLink?.(`conversation://${matched.selfKey ?? matched.id}`)}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-[5px] border border-[var(--line-strong)] bg-[var(--surface)] px-1.5 py-[0.5px] align-baseline font-mono text-[0.86em] text-[var(--ink)] transition-colors hover:border-[var(--select)] hover:bg-[var(--raised)]"
              >
                {matched.status !== 'idle' && <i className="led size-[5px]!" />}
                <span>{raw}</span>
              </button>
            )
          }
        }
        return (
          <code {...props} className={codeClass}>
            {children}
          </code>
        )
      },
      table: ({ node: _, ...props }) => (
        <div className="table-scroll quiet-scroll">
          <table {...props} />
        </div>
      ),
      pre: ({ children }) => <CodeBlock onCopy={handleCopy}>{children}</CodeBlock>,
    }
  }, [])
  return (
    <div className={`md-prose min-w-0 ${className}`}>
      <ReactMarkdown remarkPlugins={PLUGINS} urlTransform={safeUrlTransform} components={components}>
        {text}
      </ReactMarkdown>
    </div>
  )
}, areMarkdownPropsEqual)
