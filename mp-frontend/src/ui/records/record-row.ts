import { useRef, type MouseEvent, type PointerEvent } from 'react'

// React also bubbles clicks from menus and editors rendered in a portal.
function isRowSurface({ currentTarget, target, defaultPrevented }: MouseEvent<HTMLElement>) {
  if (defaultPrevented || !(target instanceof Element) || !currentTarget.contains(target)) return false
  const control = target.closest(`a, button, input, textarea, select, label, summary,
    [role=button], [role=link], [role=checkbox], [role=switch], [role=combobox], [contenteditable=true]`)
  return !control || !currentTarget.contains(control)
}

export function useRowClick() {
  const controlRow = useRef<HTMLElement | null>(null)
  // When the pointer leaves a button before release, the browser sends the
  // click to a common ancestor. Keep that gesture with the original control.
  function onPointerDownCapture(event: PointerEvent<HTMLElement>) {
    controlRow.current = isRowSurface(event) ? null : event.currentTarget
  }
  return (open?: () => void) => open && {
    onPointerDownCapture,
    onClick(event: MouseEvent<HTMLElement>) {
      const row = event.currentTarget
      if (event.detail > 0 && controlRow.current === row) return
      if (!isRowSurface(event)) return
      const selection = row.ownerDocument.getSelection()
      if (!selection || selection.isCollapsed || !row.contains(selection.anchorNode)) open()
    },
  }
}
