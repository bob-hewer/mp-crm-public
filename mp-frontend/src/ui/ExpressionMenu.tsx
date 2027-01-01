import type { Menu } from '@base-ui/react/menu'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSub, DropdownMenuSubTrigger, DropdownMenuTrigger, menuRow,
} from '../components/ui/dropdown-menu'
import { IconListSearch } from '@tabler/icons-react'
import { useContext, useRef } from 'react'
import { ButtonControl, segmentButtonAppearance } from './ActionControls'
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
  return (
    <DropdownMenuContent container={portal} side={side} finalFocus={finalFocus}>
      {!items.length && emptyLabel && <div role="status" className={menuRow}>{emptyLabel}</div>}
      {items.map(item => item.kind === 'group' ? (
        <DropdownMenuSub key={item.key} onOpenChange={open => { if (open) item.onOpen?.() }}>
          <DropdownMenuSubTrigger>
            <span className="truncate">{item.label}</span>
          </DropdownMenuSubTrigger>
          <ExpressionPopup appearance={appearance} items={item.items} emptyLabel={item.emptyLabel} onPick={onPick} />
        </DropdownMenuSub>
      ) : (
        <Hint key={item.key} content={item.kind === 'function' ? item.description : undefined} hoverable={false}
          placement={{ side: 'right' }} trigger={<DropdownMenuItem className="justify-between" onClick={() => onPick(item)}>
          <span className="truncate">{item.label}</span>
          {item.kind === 'function' && item.signature && <span className="shrink-0 text-xs text-muted">{item.signature}</span>}
        </DropdownMenuItem>} />
      ))}
    </DropdownMenuContent>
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
    <DropdownMenu modal={false} disabled={unavailable}
      onOpenChange={open => { if (open) picked.current = null }}
      onOpenChangeComplete={open => { if (!open && picked.current) onPick(picked.current) }}>
      <DropdownMenuTrigger render={
        <ButtonControl label={label} appearance={expressionAction(appearance)}
          iconOnly leading={<IconListSearch />} />
      } />
      <ExpressionPopup appearance={appearance} items={items} finalFocus={() => !picked.current}
        onPick={item => { picked.current = item }} />
    </DropdownMenu>
  )
}
