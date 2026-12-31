import type en from '../../resources/i18n/en/shell-settings.json'
import type primitives from '../../resources/i18n/en/primitives.json'
import type scale from '../../resources/i18n/en/type-scale.json'
import { useComponentLabels } from '../ui/component-labels'
import type { InterfaceLocale } from '../ui/InterfaceSettings'

export function useAppearanceLabels(locale: InterfaceLocale) {
  return useComponentLabels<keyof typeof en | keyof typeof primitives | keyof typeof scale>(
    locale, 'type-scale', 'primitives', 'shell-settings')
}
