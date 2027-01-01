import { Menu } from '@base-ui/react/menu'
import { IconChevronRight, IconListSearch } from '@tabler/icons-react'
import { useContext, useRef } from 'react'
import { ButtonControl, segmentButtonAppearance } from './ActionControls'
import { menuItemClasses, popup } from './ChoiceControls'
import { Hint } from './Hint'
import { useControlDisabled } from './ControlGroup'
import type { ControlAppearance } from './control-appearance'
import { ControlPortalContext } from './control-portal'
import type { ExpressionItem, ExpressionLeaf } from './expression'

type MenuItems = {
  appearance: ControlAppearance
  items: readonly ExpressionItem[]
  onPick: (item: ExpressionLeaf) => void
}

export function expressionAction(appearance: ControlAppearance) {
  return { ...segmentButtonAppearance(appearance), size: appearance.size, variant: 'ghost', tone: 'content' } as const
}

export function ExpressionPopup({ appearance, items, onPick, finalFocus, side, emptyLabel }: MenuItems & {
  finalFocus?: Menu.Popup.Props['finalFocus']
  side?: 'right'
  emptyLabel?: string
}) {
  const portal = useContext(ControlPortalContext)
  const row = `${menuItemClasses(appearance.size)} outline-none`
  return (
    <Menu.Portal container={portal}>
      <Menu.Positioner side={side} align="start" sideOffset={4} className="z-20">
        <Menu.Popup finalFocus={finalFocus} className={`${popup} outline-none`}>
          {!items.length && emptyLabel && <div role="status" className={row}>{emptyLabel}</div>}
          {items.map(item => item.kind === 'group' ? (
            <Menu.SubmenuRoot key={item.key} onOpenChange={open => { if (open) item.onOpen?.() }}>
              <Menu.SubmenuTrigger className={`${row} justify-between data-popup-open:bg-elevated/50`}>
                <span className="truncate">{item.label}</span>
                <IconChevronRight aria-hidden className="shrink-0" />
              </Menu.SubmenuTrigger>
              <ExpressionPopup appearance={appearance} items={item.items} emptyLabel={item.emptyLabel} onPick={onPick} />
            </Menu.SubmenuRoot>
          ) : (
            <Hint key={item.key} content={item.kind === 'function' ? item.description : undefined} hoverable={false}
              placement={{ side: 'right' }} trigger={<Menu.Item className={`${row} justify-between gap-3`} onClick={() => onPick(item)}>
              <span className="truncate">{item.label}</span>
              {item.kind === 'function' && item.signature && <span className="shrink-0 text-xs text-muted">{item.signature}</span>}
            </Menu.Item>} />
          ))}
        </Menu.Popup>
      </Menu.Positioner>
    </Menu.Portal>
  )
}

export function ExpressionMenu({ appearance, disabled, label, items, onPick }: MenuItems & {
  disabled?: boolean
  label: string
}) {
  const unavailable = useControlDisabled(disabled || !items.length)
  // A successful insertion returns focus to Monaco. Escape still returns to the trigger.
  const picked = useRef<ExpressionLeaf | null>(null)
  return (
    <Menu.Root modal={false} disabled={unavailable}
      onOpenChange={open => { if (open) picked.current = null }}
      onOpenChangeComplete={open => { if (!open && picked.current) onPick(picked.current) }}>
      <Menu.Trigger render={
        <ButtonControl label={label} appearance={expressionAction(appearance)}
          iconOnly leading={<IconListSearch />} />
      } />
      <ExpressionPopup appearance={appearance} items={items} finalFocus={() => !picked.current}
        onPick={item => { picked.current = item }} />
    </Menu.Root>
  )
}
