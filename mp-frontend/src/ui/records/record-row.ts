import type { MouseEvent } from 'react'

// React also bubbles clicks from menus and editors rendered in a portal.
export function isRowClick({ currentTarget, target, defaultPrevented }: MouseEvent<HTMLElement>) {
  if (defaultPrevented || !(target instanceof Element) || !currentTarget.contains(target)) return false
  const control = target.closest(`a, button, input, textarea, select, label, summary,
    [role=button], [role=link], [role=checkbox], [role=switch], [role=combobox], [contenteditable=true]`)
  if (control && currentTarget.contains(control)) return false
  const selection = target.ownerDocument.getSelection()
  return !selection || selection.isCollapsed || !currentTarget.contains(selection.anchorNode)
}
