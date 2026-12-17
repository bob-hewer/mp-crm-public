import { Menu } from '@base-ui/react/menu'
import { IconCheck, IconPalette } from '@tabler/icons-react'
import { ActionSubmenu } from './ActionMenu'
import { itemClasses } from './ChoiceControls'
import { colorIconLabels } from './ColorIconField'
import type { InterfaceLocale } from './InterfaceSettings'
import { catalogColors, colorAccent } from './catalog-colors'
import { defaultAppearance } from './control-appearance'

type Props = {
  dark: boolean
  locale: InterfaceLocale
  value?: string
  select: (color: string) => void
}

export function CatalogColorMenu({ label, ...props }: Props & { label: string }) {
  return <ActionSubmenu dark={props.dark} label={label} icon={<IconPalette aria-hidden className="size-icon-sm" />}
    items={[{ id: 'colors', content: <ColorOptions {...props} /> }]} />
}

function ColorOptions({ dark, locale, value, select }: Props) {
  const colors = colorIconLabels(locale)
  const row = itemClasses({ ...defaultAppearance, dark, size: 'sm', fontSize: 'sm' }) + ' outline-none'
  return <Menu.RadioGroup data-field-view="" data-field-enter="" value={value ?? 'neutral'} onValueChange={select}
    className="max-h-80 overflow-y-auto">
    {catalogColors.map(key => <Menu.RadioItem key={key} value={key} closeOnClick className={row}>
      <span className="size-3 rounded-sm border border-divider" style={{ backgroundColor: colorAccent(key) }} />
      <span className="flex-1">{colors(key)}</span>
      <Menu.RadioItemIndicator><IconCheck aria-hidden className="size-icon-sm" /></Menu.RadioItemIndicator>
    </Menu.RadioItem>)}
  </Menu.RadioGroup>
}
