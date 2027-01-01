import {
  ContextMenuContent, ContextMenuRadioGroup, ContextMenuRadioItem, ContextMenuSeparator,
} from '../../components/ui/context-menu'
import { ContextMenu } from '@base-ui/react/context-menu'
import { useContext, type ReactNode } from 'react'
import { ActionSubmenu } from '../ActionMenu'
import { ControlPortalContext } from '../control-portal'
import type { FrameLabels } from './card-frame-labels'
import { CardColumnsContext, CardSizingContext } from './card-columns'

export function CardSizeMenu({ children, t, dark, disabled }: {
  children: ReactNode; t: FrameLabels; dark: boolean; disabled?: boolean
}) {
  const portal = useContext(ControlPortalContext)
  const expanded = useContext(CardColumnsContext) > 1
  const { toggle, defaultSize } = useContext(CardSizingContext) ?? {}
  function modes(wide: boolean, change?: (wide: boolean) => void) {
    return <ContextMenuRadioGroup value={wide} onValueChange={value => { if (value !== wide) change?.(value) }}>
      {[false, true].map(value => <ContextMenuRadioItem key={String(value)} value={value} closeOnClick
        disabled={!change && value !== wide}>
        {t(value ? 'expandedCardMode' : 'standardCardMode')}
      </ContextMenuRadioItem>)}
    </ContextMenuRadioGroup>
  }

  return <ContextMenu.Root>
    <ContextMenu.Trigger className="flex">{children}</ContextMenu.Trigger>
    <ContextMenu.Portal container={portal}>
      <ContextMenu.Positioner className="z-30" collisionPadding={8}>
        <ContextMenuContent>
          {modes(expanded, disabled ? undefined : toggle)}
          {defaultSize && <>
            <ContextMenuSeparator />
            <ActionSubmenu dark={dark} label={t('defaultCardMode')} disabled={!defaultSize.change}
              items={[{ id: 'modes', content: modes(defaultSize.expanded, defaultSize.change) }]} />
          </>}
        </ContextMenuContent>
      </ContextMenu.Positioner>
    </ContextMenu.Portal>
  </ContextMenu.Root>
}
