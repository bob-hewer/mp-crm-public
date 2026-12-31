import { useSyncExternalStore } from 'react'
import { I18n, type MessageDescriptor, type MessageId, type MessageOptions, type Values } from '@lingui/core'
import { renderMessage, type LocaleContext, type MessageRef } from './message-ref'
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

type Messages = Record<string, string>
type Overrides = Record<string, Messages>
const files = import.meta.glob<Messages>('../resources/i18n/{en,ru}/*.json', { eager: true, import: 'default' })

// Resolve references against exactly the same keys that the editor offers.
function allMessages(locale: keyof typeof interfaceMessages) {
  const ui = interfaceMessages[locale]
  const factory: Messages = { ...ui }
  for (const [path, entries] of Object.entries(files)) {
    if (!path.includes('/' + locale + '/') || Object.keys(entries).every(key => Object.hasOwn(ui, key))) continue
    const prefix = path.split('/').at(-1)!.slice(0, -5) + '.'
    for (const [key, text] of Object.entries(entries)) factory[prefix + key] = text
  }
  return factory
}

export const factoryMessages = { en: allMessages('en'), ru: allMessages('ru') }
// Lingui React supplies a fresh proxy on every change notification.
// Store the catalog on its underlying instance so subsequent proxies share it.
const installation = Symbol('installation')
type Localized = I18n & { [installation]?: Overrides }
let installed: Overrides | undefined

function published(locale: string, overrides: Overrides | undefined, key: string, values?: Values) {
  const messages = overrides?.[locale]
  if (!messages || !Object.hasOwn(messages, key)) return
  const factory = factoryMessages[locale === 'ru' ? 'ru' : 'en']
  // Retired keys survive upgrades but are no longer active.
  if (!Object.hasOwn(factory, key)) return
  // renderMessage checks each argument at runtime, including nested messages.
  return renderMessage({ key, params: values as MessageRef['params'] }, { locale, factory, overrides: messages })
}

// Installation templates use CRM's portable syntax. Recompiling them as
// ICU would turn number forms and cross-catalog references into literals.
class InterfaceI18n extends I18n {
  override _(message: MessageId | MessageDescriptor, values?: Values, options?: MessageOptions) {
    const descriptor = typeof message !== 'string'
    const result = published(this.locale, (this as Localized)[installation], descriptor ? message.id : message,
      descriptor ? message.values : values)
    return result ?? (descriptor ? super._(message) : super._(message, values, options))
  }
}

export function createI18n(languages: readonly string[]) {
  const locale = languages.map(tag => tag.toLowerCase().split('-')[0])
    .find(language => Object.hasOwn(catalogs, language)) ?? 'en'
  return new InterfaceI18n({ locale, messages: { en: { ...catalogs.en }, ru: { ...catalogs.ru } } })
}

// Schema selectors use the active browser installation, outside React.
export function installationMessage(locale: 'en' | 'ru', ref: MessageRef, label?: LocaleContext['label']) {
  return renderMessage(ref, { locale, factory: factoryMessages[locale], overrides: installed?.[locale], label })
}

export function translatedOverride(locale: string, key: string, values?: Values) {
  return published(locale, installed, key, values)
}

export function applyTranslations(i18n: Localized, overrides?: Overrides) {
  const previous = i18n[installation]
  if (previous === overrides || JSON.stringify(previous) === JSON.stringify(overrides)) return
  installed = overrides
  revision++
  if (overrides) i18n[installation] = overrides
  else delete i18n[installation]
  // Notify subscribers once after the entire installation catalog changes.
  i18n.load(i18n.locale, {})
  for (const notify of listeners) notify()
}

let revision = 0
const listeners = new Set<() => void>()
function subscribe(notify: () => void) {
  listeners.add(notify)
  return () => { listeners.delete(notify) }
}
const currentRevision = () => revision

export function useTranslationRevision() {
  return useSyncExternalStore(subscribe, currentRevision, currentRevision)
}

// Local keys may occur in more than one layer. The last source wins for
// both factory text and overrides, exactly as in the merged dictionary.
class ComponentI18n extends I18n {
  private readonly ids: Map<string, string>

  constructor(locale: 'ru' | 'en', sources: string[]) {
    const ids = new Map<string, string>()
    const defaults: Messages = {}
    for (const source of sources) {
      const entries = files['../resources/i18n/' + locale + '/' + source + '.json']
      if (!entries) throw new Error('Missing component catalog ' + source)
      const shared = Object.keys(entries).every(key => Object.hasOwn(interfaceMessages[locale], key))
      for (const [key, value] of Object.entries(entries)) {
        ids.set(key, shared ? key : source + '.' + key)
        defaults[key] = value
      }
    }
    super({ locale, messages: { [locale]: compileCatalog(defaults) } })
    this.ids = ids
  }

  override _(message: MessageId | MessageDescriptor, values?: Values, options?: MessageOptions) {
    const descriptor = typeof message !== 'string'
    const key = this.ids.get(descriptor ? message.id : message)
    const result = key ? translatedOverride(this.locale, key, descriptor ? message.values : values) : undefined
    return result ?? (descriptor ? super._(message) : super._(message, values, options))
  }
}

const components = new Map<string, I18n>()
export function componentI18n(locale: string, ...sources: string[]): I18n {
  const language = locale === 'ru' ? 'ru' : 'en'
  const key = [language, ...sources].join('/')
  let current = components.get(key)
  if (!current) {
    current = new ComponentI18n(language, sources)
    components.set(key, current)
  }
  return current
}
