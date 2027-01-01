import { DropdownMenuCheckboxItem } from '../components/ui/dropdown-menu'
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
  return <DropdownMenuCheckboxItem
    checked={shared} disabled={disabled} onCheckedChange={change} closeOnClick>
    {t(['table', 'gallery', 'taskBoard'].includes(kind) ? 'sharedTable' : 'sharedList')}
  </DropdownMenuCheckboxItem>
}
