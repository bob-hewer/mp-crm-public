import { setupI18n } from '@lingui/core'
import fieldsEn from '../../../resources/i18n/en/fields.json'
import fieldsRu from '../../../resources/i18n/ru/fields.json'
import workspaceEn from '../../../resources/i18n/en/workspace.json'
import workspaceRu from '../../../resources/i18n/ru/workspace.json'
import en from '../../../resources/i18n/en/card-frame.json'
import ru from '../../../resources/i18n/ru/card-frame.json'
import type { InterfaceLocale } from '../InterfaceSettings'

function tabLabels(messages: typeof workspaceEn) {
  return {
    back: messages['crm.back'],
    tabName: messages['crm.tabName'], tabOptions: messages['crm.tabOptions'], renameTab: messages['crm.renameView'],
    addTab: messages['crm.addTab'], newTab: messages['crm.newTab'], removeTab: messages['crm.removeTab'],
    startTab: messages['crm.startTab'], layoutSettings: messages['crm.layoutSettings'],
  }
}

export const frameMessages = {
  en: { ...fieldsEn, ...en, ...tabLabels(workspaceEn) },
  ru: { ...fieldsRu satisfies typeof fieldsEn, ...ru satisfies typeof en, ...tabLabels(workspaceRu) },
}
function labels(locale: InterfaceLocale) {
  const i18n = setupI18n({ locale, messages: frameMessages })
  return (key: keyof typeof frameMessages.en) => i18n._(key)
}

export const frameLabels = { en: labels('en'), ru: labels('ru') }
export type FrameLabels = ReturnType<typeof labels>
