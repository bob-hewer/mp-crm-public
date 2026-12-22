import { Menu } from '@base-ui/react/menu'
import { IconArrowFork, IconCheck } from '@tabler/icons-react'
import { ActionSubmenu } from '../ui/ActionMenu'
import { menuItemClasses } from '../ui/ChoiceControls'
import { useLabels } from './runtime'

export type Destination = { key: string; label: string; allowed: boolean }

export function ColumnTransitions({ dark, destinations, change }: {
  dark: boolean; destinations: Destination[]; change: (key: string, allowed: boolean) => void
}) {
  const { i18n } = useLabels(dark)
  const items = destinations.map(({ key, label, allowed }) => ({
    id: key, content: <Menu.CheckboxItem className={menuItemClasses() + ' outline-none'} checked={allowed}
      onCheckedChange={checked => change(key, checked)} closeOnClick>
      <span className="grid size-4 shrink-0 place-items-center">
        <Menu.CheckboxItemIndicator><IconCheck aria-hidden size={16} /></Menu.CheckboxItemIndicator>
      </span>
      <span className="truncate">{label}</span>
    </Menu.CheckboxItem>,
  }))
  return items.length ? <ActionSubmenu dark={dark} label={i18n._('builder.editMoves')}
    icon={<IconArrowFork size={16} />} items={items} /> : null
}
