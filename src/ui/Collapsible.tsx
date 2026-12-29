// Two ways to hold text back: cut to a readable height behind a fade, or folded away under a summary line.
import { ChevronDown } from 'lucide-react'
import { type ReactNode, useId, useLayoutEffect, useRef, useState } from 'react'

/** Hiding less than this would cost a click to reveal a line or two. */
const SLACK = 42

export function Collapsible({
  limit,
  more,
  less,
  children,
}: {
  limit: number
  more: string
  less: string
  children: ReactNode
}) {
  const [open, setOpen] = useState(false)
  const [tall, setTall] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const id = useId()
  const clipped = tall && !open

  useLayoutEffect(() => {
    const element = content.current
    if (!element) return
    const measure = () => setTall(element.offsetHeight > limit + SLACK)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [limit])

  const toggle = () => {
    // Folding a long text from its end would leave the reader somewhere below it.
    const top = root.current?.getBoundingClientRect().top ?? 0
    const view = root.current?.closest('.quiet-scroll')?.getBoundingClientRect().top ?? 0
    if (open && top < view) root.current?.scrollIntoView({ block: 'start' })
    setOpen(!open)
  }

  return (
    <div ref={root} className="min-w-0 scroll-mt-8">
      {/* biome-ignore lint/a11y/noStaticElementInteractions: only watches focus moving through the text inside */}
      <div
        id={id}
        style={{ maxHeight: clipped ? limit : 'max-content' }}
        className={`collapsible ${clipped ? 'collapsible-clipped' : ''} ${tall ? 'overflow-clip' : ''}`}
        onFocus={(event) => {
          // Tabbing to a link below the cut brings it into the open.
          const cut = event.currentTarget.getBoundingClientRect().bottom
          if (clipped && event.target.getBoundingClientRect().bottom > cut) setOpen(true)
        }}
      >
        <div ref={content} className="flow-root">
          {children}
        </div>
      </div>
      {tall && (
        <button type="button" aria-expanded={open} aria-controls={id} onClick={toggle} className="reveal">
          {open ? less : more}
          <ChevronDown size={12} className={`transition-transform ${open ? 'rotate-180' : ''}`} />
        </button>
      )}
    </div>
  )
}

interface DisclosureProps {
  open: boolean
  onToggle: (open: boolean) => void
  summary: ReactNode
  className?: string
  children: ReactNode
}

/** Its content is built when first opened, and stays from then on so that closing can glide too. */
export function Disclosure({ open, onToggle, summary, className = '', children }: DisclosureProps) {
  const [built, setBuilt] = useState(open)
  if (open && !built) setBuilt(true)
  return (
    <details open={open} className={`disclosure ${className}`}>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: a summary is a button, which the rule does not know */}
      <summary
        onClick={(event) => {
          event.preventDefault()
          onToggle(!open)
        }}
      >
        {summary}
      </summary>
      {built && children}
    </details>
  )
}
