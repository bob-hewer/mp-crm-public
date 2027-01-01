import type { Menu } from '@base-ui/react/menu'

export type Ellipsis = 'horizontal' | 'vertical'

// Center the initial circle on the glyph even when the inline button is
// narrower than its height. Only the portal changes size and position.
// Maia rounded-2xl at the default radius is 18px.
const radius = 18
export const expansionOffsets: Pick<Menu.Positioner.Props, 'sideOffset' | 'alignOffset'> = {
  sideOffset: ({ anchor }) => -anchor.height / 2 - radius,
  alignOffset: ({ anchor }) => anchor.width / 2 - radius,
}

// Read the mounted order once, including custom entries, groups and submenu
// triggers. Portalled submenus own a separate surface and timing.
function sequence(dots: HTMLSpanElement | null) {
  const popup = dots?.parentElement
  if (!popup) return
  const entries = popup.querySelectorAll<HTMLElement>('[role^=menuitem]')
  entries.forEach((item, index) => {
    const progress = index / Math.max(1, entries.length - 1)
    item.style.setProperty('--item-progress', String(progress))
    item.style.setProperty('--reverse-progress', String(entries.length === 1 ? 0 : 1 - progress))
  })
}

export function MenuDots() {
  return <span ref={sequence} aria-hidden className="menu-dots"><span /></span>
}
