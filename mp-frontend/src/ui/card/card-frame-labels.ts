import type fields from '../../../resources/i18n/en/fields.json'
import type en from '../../../resources/i18n/en/card-frame.json'
import { componentI18n } from '../../i18n'
import type { InterfaceLocale } from '../InterfaceSettings'

const tabs = {
  back: 'crm.back', tabName: 'crm.tabName', tabOptions: 'crm.tabOptions', renameTab: 'crm.renameView',
  addTab: 'crm.addTab', newTab: 'crm.newTab', removeTab: 'crm.removeTab',
  startTab: 'crm.startTab', layoutSettings: 'crm.layoutSettings',
} as const

export function frameKey(key: string) {
  return Object.hasOwn(tabs, key) ? tabs[key as keyof typeof tabs] : key
}

export const frameSources = ['fields', 'card-frame', 'workspace'] as const
function labels(locale: InterfaceLocale) {
  const i18n = componentI18n(locale, ...frameSources)
  return (key: keyof typeof fields | keyof typeof en | keyof typeof tabs) => i18n._(frameKey(key))
}

export const frameLabels = { en: labels('en'), ru: labels('ru') }
export type FrameLabels = ReturnType<typeof labels>
