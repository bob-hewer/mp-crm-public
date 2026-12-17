import { ContextMenu } from '@base-ui/react/context-menu'
import { IconCheck } from '@tabler/icons-react'
import { useContext, type ReactNode } from 'react'
import { ActionSubmenu } from '../ActionMenu'
import { itemClasses, popup } from '../ChoiceControls'
import { defaultAppearance } from '../control-appearance'
import { ControlPortalContext } from '../control-portal'
import type { FrameLabels } from './card-frame-labels'
import { CardColumnsContext, CardSizingContext } from './card-columns'

export function CardSizeMenu({ children, t, dark, disabled }: {
  children: ReactNode; t: FrameLabels; dark: boolean; disabled?: boolean
}) {
  const portal = useContext(ControlPortalContext)
  const expanded = useContext(CardColumnsContext) > 1
  const { toggle, defaultSize } = useContext(CardSizingContext) ?? {}
  const row = itemClasses({ ...defaultAppearance, dark, size: 'sm', fontSize: 'sm' }) +
    ' outline-none data-disabled:cursor-default data-disabled:opacity-50'

  function modes(wide: boolean, change?: (wide: boolean) => void) {
    return <ContextMenu.RadioGroup value={wide} onValueChange={value => { if (value !== wide) change?.(value) }}>
      {[false, true].map(value => <ContextMenu.RadioItem key={String(value)} value={value} closeOnClick
        disabled={!change && value !== wide} className={row}>
        <span className="size-icon-sm shrink-0">
          <ContextMenu.RadioItemIndicator><IconCheck className="size-icon-sm" /></ContextMenu.RadioItemIndicator>
        </span>
        {t(value ? 'expandedCardMode' : 'standardCardMode')}
      </ContextMenu.RadioItem>)}
    </ContextMenu.RadioGroup>
  }

  return <ContextMenu.Root>
    <ContextMenu.Trigger className="flex">{children}</ContextMenu.Trigger>
    <ContextMenu.Portal container={portal}>
      <ContextMenu.Positioner className="z-30" collisionPadding={8}>
        <ContextMenu.Popup className={popup + ' outline-none'}>
          {modes(expanded, disabled ? undefined : toggle)}
          {defaultSize && <>
            <ContextMenu.Separator className="my-1 h-px bg-divider" />
            <ActionSubmenu dark={dark} label={t('defaultCardMode')} disabled={!defaultSize.change}
              items={[{ id: 'modes', content: modes(defaultSize.expanded, defaultSize.change) }]} />
          </>}
        </ContextMenu.Popup>
      </ContextMenu.Positioner>
    </ContextMenu.Portal>
  </ContextMenu.Root>
}
