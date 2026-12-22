import { Menu } from '@base-ui/react/menu'
import { IconCheck } from '@tabler/icons-react'
import { menuItemClasses } from '../ui/ChoiceControls'
import { useLabels } from './runtime'
import type { ViewKind } from './record-view-settings'

export function ViewScope({ dark, kind, shared, disabled, change }: {
  dark: boolean
  kind: ViewKind | 'taskBoard'
  shared: boolean
  disabled: boolean
  change: (shared: boolean) => void
}) {
  const { t } = useLabels(dark)
  return <Menu.CheckboxItem className={menuItemClasses() + ' outline-none data-disabled:opacity-50'}
    checked={shared} disabled={disabled} onCheckedChange={change} closeOnClick>
    <span className="grid size-4 shrink-0 place-items-center">
      <Menu.CheckboxItemIndicator><IconCheck aria-hidden size={16} /></Menu.CheckboxItemIndicator>
    </span>
    {t(['table', 'gallery', 'taskBoard'].includes(kind) ? 'sharedTable' : 'sharedList')}
  </Menu.CheckboxItem>
}
