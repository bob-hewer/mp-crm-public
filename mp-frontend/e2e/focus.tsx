import { createRoot } from 'react-dom/client'
import '../src/styles.css'
import { ButtonControl, InputControl } from '../src/ui/ActionControls'
import { ComboboxControl, SelectControl } from '../src/ui/ChoiceControls'
import { ControlGroup } from '../src/ui/ControlGroup'
import { defaultAppearance } from '../src/ui/control-appearance'
import { MonacoInput } from '../src/ui/MonacoInput'
import { initialThemes, themeVariables } from '../src/ui/order-theme'

const params = new URLSearchParams(location.search)
const dark = params.has('dark')
const appearance = { ...defaultAppearance, dark }
const choice = { appearance, items: ['First', 'Second'], emptyLabel: 'Empty' }
document.documentElement.toggleAttribute('data-enhanced-focus', params.has('enhanced'))

createRoot(document.querySelector('main')!).render(
  <div className="grid gap-2 bg-surface p-3 text-content" style={themeVariables(initialThemes[dark ? 'dark' : 'light'], dark)}>
    <ControlGroup appearance={appearance}>
      <ButtonControl appearance={appearance} label="Button" />
      <InputControl appearance={appearance} label="Text" />
      <SelectControl {...choice} label="Select" />
      <ComboboxControl {...choice} label="Combo" />
    </ControlGroup>
    <MonacoInput appearance={appearance} label="Code" singleLine />
  </div>,
)
