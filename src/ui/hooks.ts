// Shared UI lifecycle hooks for docked/modal dialogs and outside-click dismissal.
import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef } from 'react'

const LEAVE: KeyframeAnimationOptions = { duration: 140, easing: 'ease-in', fill: 'forwards' }

/** Manages a single `<dialog>` that switches between docked panel and modal overlay with animated exit. */
export function useModalDialog<H extends HTMLElement = HTMLElement>({
  modal,
  dockable,
  onModal,
  onClose,
  still,
}: {
  modal: boolean
  dockable: boolean
  onModal: (modal: boolean) => void
  onClose: () => void
  still: boolean | null
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const frame = useRef<HTMLDivElement>(null)
  const scrim = useRef<HTMLDivElement>(null)
  const heading = useRef<H>(null)
  const leaving = useRef(false)

  // One element serves both places. As a modal it traps focus and makes the page behind inert; docked, it is
  // opened by its attribute, because show() would pull the focus out of the stream.
  useLayoutEffect(() => {
    const element = dialog.current
    if (!element) return
    if (!modal) {
      element.open = true
      return () => {
        element.open = false
      }
    }
    element.showModal()
    heading.current?.focus()
    return () => element.close()
  }, [modal])

  const leave = useCallback(
    async (act: () => void) => {
      if (leaving.current) return
      leaving.current = true
      try {
        if (modal) {
          const exits = still
            ? []
            : [
                frame.current?.animate({ opacity: 0, transform: 'scale(0.985)' }, LEAVE),
                scrim.current?.animate({ opacity: 0 }, LEAVE),
              ]
          await Promise.allSettled(exits.map((exit) => exit?.finished))
          dialog.current?.close()
          for (const exit of exits) exit?.cancel()
        }
        act()
      } finally {
        leaving.current = false
      }
    },
    [modal, still],
  )

  const lower = useCallback(() => leave(dockable ? () => onModal(false) : onClose), [leave, dockable, onModal, onClose])

  return { dialog, frame, scrim, heading, leave, lower }
}

/** Dismisses a floating popover or dropdown on outside pointer-down or Escape key. */
export function useOutsideDismiss(open: boolean, ref: RefObject<HTMLElement | null>, onClose: () => void) {
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent) => {
      if (!ref.current?.contains(event.target as Node)) onCloseRef.current()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onCloseRef.current()
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open, ref])
}
