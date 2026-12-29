// Safe Markdown rendering; wide tables scroll inside their own container, and code blocks can be copied.
import { Copy } from 'lucide-react'
import { isValidElement, memo, type ReactNode, useMemo } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { t } from '../i18n'
import { IconButton } from './kit'

export type OnCopy = (text: string, done: string) => void

const PLUGINS = [remarkGfm]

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

// Memoized because the live clock re-renders its parents every second.
export const Markdown = memo(function Markdown({
  text,
  onCopy,
  className = '',
}: {
  text: string
  onCopy: OnCopy
  className?: string
}) {
  const components = useMemo<Components>(
    () => ({
      a: ({ node: _, ...props }) => <a {...props} target="_blank" rel="noopener noreferrer" />,
      table: ({ node: _, ...props }) => (
        <div className="table-scroll quiet-scroll">
          <table {...props} />
        </div>
      ),
      pre: ({ children }) => <CodeBlock onCopy={onCopy}>{children}</CodeBlock>,
    }),
    [onCopy],
  )
  return (
    <div className={`md-prose min-w-0 ${className}`}>
      <ReactMarkdown remarkPlugins={PLUGINS} components={components}>
        {text}
      </ReactMarkdown>
    </div>
  )
})
