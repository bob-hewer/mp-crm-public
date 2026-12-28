import { setupI18n } from '@lingui/core'
import { compileCatalog } from './i18n-catalog'
import en from '../resources/i18n/en/app.json'
import ru from '../resources/i18n/ru/app.json'

import enWorkspace from '../resources/i18n/en/workspace.json'
import ruWorkspace from '../resources/i18n/ru/workspace.json'
import enBuilder from '../resources/i18n/en/builder.json'
import ruBuilder from '../resources/i18n/ru/builder.json'

import enExchange from '../resources/i18n/en/exchange.json'
import ruExchange from '../resources/i18n/ru/exchange.json'

import enTasks from '../resources/i18n/en/tasks.json'
import ruTasks from '../resources/i18n/ru/tasks.json'

import enNavigation from '../resources/i18n/en/navigation.json'
import enIdentity from '../resources/i18n/en/identity.json'
import enIntegrations from '../resources/i18n/en/integrations.json'
import enStorage from '../resources/i18n/en/storage.json'
import enOperations from '../resources/i18n/en/operations.json'
import enBackup from '../resources/i18n/en/backup.json'
import enSettings from '../resources/i18n/en/settings.json'
import ruNavigation from '../resources/i18n/ru/navigation.json'
import ruIdentity from '../resources/i18n/ru/identity.json'
import ruIntegrations from '../resources/i18n/ru/integrations.json'
import ruStorage from '../resources/i18n/ru/storage.json'
import ruOperations from '../resources/i18n/ru/operations.json'
import ruBackup from '../resources/i18n/ru/backup.json'
import ruSettings from '../resources/i18n/ru/settings.json'

import enWorkflows from '../resources/i18n/en/workflows.json'
import ruWorkflows from '../resources/i18n/ru/workflows.json'

import enBoards from '../resources/i18n/en/boards.json'
import enDashboard from '../resources/i18n/en/dashboard.json'
import ruBoards from '../resources/i18n/ru/boards.json'
import ruDashboard from '../resources/i18n/ru/dashboard.json'

const english = { ...en, ...enWorkspace, ...enDashboard, ...enBoards, ...enBuilder, ...enExchange, ...enTasks, ...enWorkflows, ...enSettings, ...enStorage, ...enOperations, ...enBackup, ...enIntegrations, ...enIdentity, ...enNavigation }
const russian = { ...ru, ...ruWorkspace, ...ruDashboard, ...ruBoards, ...ruBuilder, ...ruExchange, ...ruTasks, ...ruWorkflows, ...ruSettings, ...ruStorage, ...ruOperations, ...ruBackup, ...ruIntegrations, ...ruIdentity, ...ruNavigation } satisfies typeof english
export const interfaceMessages = { en: english, ru: russian }
const catalogs = { en: compileCatalog(english), ru: compileCatalog(russian) }

export function createI18n(languages: readonly string[]) {
  const locale = languages.map(tag => tag.toLowerCase().split('-')[0])
    .find(language => Object.hasOwn(catalogs, language)) ?? 'en'
  return setupI18n({ locale, messages: { ...catalogs } })
}
