// A side pane whose width the reader sets by dragging its edge, remembered in this browser.
import { type KeyboardEvent, type PointerEvent, type ReactNode, useEffect, useRef, useState } from 'react'

const KEY_STEP = 16

interface ResizableProps {
  /** The edge that is dragged. */
  edge: 'left' | 'right'
  label: string
  storageKey: string
  initial: number
  min: number
  max: number
  /** What the pane always leaves to its neighbor, however wide it was set. */
  reserve?: number
  /** Overrides the width, and takes the handle away. */
  fixed?: number
  className?: string
  children: ReactNode
}

export function Resizable(props: ResizableProps) {
  const { edge, label, storageKey, initial, min, max, reserve = 0, fixed, className = '', children } = props
  const root = useRef<HTMLDivElement>(null)
  const grip = useRef<{ x: number; width: number } | null>(null)
  const [dragging, setDragging] = useState(false)
  const [width, setWidth] = useState(() => {
    try {
      const saved = Number(localStorage.getItem(storageKey))
      return saved >= min && saved <= max ? saved : initial
    } catch {
      return initial
    }
  })
  useEffect(() => {
    try {
      localStorage.setItem(storageKey, String(width))
    } catch {
      // Storage may be unavailable in restricted browser contexts.
    }
  }, [storageKey, width])

  /** The stored width may exceed what the window leaves room for, so changes start from what is on screen. */
  const measure = () => root.current?.offsetWidth ?? width
  const resize = (next: number) => {
    const room = (root.current?.parentElement?.clientWidth ?? Infinity) - reserve
    setWidth(Math.round(Math.max(min, Math.min(max, room, next))))
  }
  const outward = edge === 'right' ? 1 : -1

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    event.currentTarget.setPointerCapture(event.pointerId)
    grip.current = { x: event.clientX, width: measure() }
    setDragging(true)
  }
  const onPointerMove = (event: PointerEvent) => {
    if (grip.current) resize(grip.current.width + (event.clientX - grip.current.x) * outward)
  }
  const onKeyDown = (event: KeyboardEvent) => {
    const step = { ArrowLeft: -KEY_STEP, ArrowRight: KEY_STEP }[event.key]
    if (!step) return
    event.preventDefault()
    resize(measure() + step * outward)
  }

  return (
    <div
      ref={root}
      style={{ width: fixed ?? `min(${width}px, 100% - ${reserve}px)` }}
      className={`relative min-h-0 shrink-0 ${dragging ? '' : 'transition-[width] duration-200 ease-[var(--ease)]'} ${className}`}
    >
      {children}
      {fixed === undefined && (
        // biome-ignore lint/a11y/useSemanticElements: a focusable separator is a widget, which <hr> is not
        <div
          role="separator"
          tabIndex={0}
          aria-orientation="vertical"
          aria-label={label}
          aria-valuemin={min}
          aria-valuemax={max}
          aria-valuenow={width}
          data-dragging={dragging || undefined}
          className={`resize-handle ${edge === 'right' ? '-right-[3px]' : '-left-[3px]'}`}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onLostPointerCapture={() => {
            grip.current = null
            setDragging(false)
          }}
          onDoubleClick={() => setWidth(initial)}
          onKeyDown={onKeyDown}
        />
      )}
    </div>
  )
}
