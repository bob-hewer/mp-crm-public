import type { SettingMatch } from '../ui/shell/ShellSearch'
import { normalizeSearch } from '../ui/shell/search-data'
import { groupsByTab } from '../ui/shell/shell-theme'
import type { useAppearanceLabels } from './appearance-labels'
import type { usePersonalLabels } from './Personal'
import { categories } from './personal-data'
import { settingHash } from './setting-target'
import type { settingsNavigation } from './settings-navigation'

export type Settings = {
  groups: ReturnType<typeof settingsNavigation>['groups']
  defaults: boolean
  email: boolean
  theme?: 'personal' | 'shared'
  open: (path?: string) => void
}

export type SettingResults = { label: string; matches: SettingMatch[]; select: (match: SettingMatch) => void }

export function settingMatches({ groups, defaults, email, theme }: Settings, label: (key: string) => string,
  ui: ReturnType<typeof useAppearanceLabels>, personal: ReturnType<typeof usePersonalLabels>['t']) {
  const text = (key: string) => label('settings.' + key)
  const navigation: SettingMatch[] = []
  const fields: SettingMatch[] = []
  for (const group of groups) {
    for (const item of group.items) {
      navigation.push({ id: item.id, title: item.label, detail: group.label, path: item.tabs[0]?.path })
      for (const tab of item.tabs) {
        const detail = group.label + ' › ' + item.label
        if (tab.label !== item.label) navigation.push({ id: item.id + '.' + tab.id, title: tab.label, detail, path: tab.path })
        function parameter(key: string, title: string, context = detail) {
          const path = tab.path + settingHash(key)
          fields.push({ id: path, title, detail: context, path })
        }
        if (tab.id === 'settings') {
          for (const key of ['active', 'archived']) parameter(key, label('builder.' + key))
        }
        if (tab.id === 'catalogs') parameter('tags', label('builder.tagCatalog'))
        if (tab.id === 'profile') {
          for (const key of ['avatar', 'security', 'change', 'revoke']) parameter(key, text(key))
          for (const key of ['name', 'login']) parameter(key, label('auth.' + key))
          if (email) parameter('email', label('auth.email'))
        }
        if (tab.id === 'notifications') {
          parameter('badge', personal('badge'))
          for (const category of categories) {
            for (const channel of ['popup', 'push'] as const) {
              parameter(category + '.' + channel, personal(channel) + ' · ' + personal(category))
            }
          }
        }
        if (tab.id === 'preferences' || tab.id === 'general' && theme === 'shared') {
          for (const key of ['appearance', 'languageRegion']) parameter(key, text(key))
          parameter('mode', ui('themeChoice'))
          parameter('locale', ui('languageChoice'))
          if (theme) {
            parameter('customize', text('customize'))
            appearanceFields(ui, detail, parameter)
          }
        }
        if (tab.id === 'preferences') {
          for (const key of ['accentColor', 'enhancedFocus', 'dateFormat', 'work']) parameter(key, text(key))
          parameter('timeZone', text('zone'))
          parameter('firstDayOfWeek', text('firstDayOfWeek'))
          parameter('kanbanColumnWidth', text('kanbanWidth'))
          parameter('taskDayStart', text('taskStart'))
        }
        if (tab.id === 'general' && defaults) {
          for (const key of ['crmZone', 'firstDayOfWeek', 'resizeStep', 'defaultDuration', 'currencies', 'availableCurrencies', 'availableCountries', 'defaultCurrency', 'region', 'phones', 'displayFormat']) parameter(key, text(key))
        }
      }
    }
  }
  return [...navigation, ...fields]
}

function appearanceFields(ui: ReturnType<typeof useAppearanceLabels>, detail: string,
  parameter: (key: string, title: string, context?: string) => void) {
  for (const section of ['sizes', 'colors'] as const) {
    parameter(section, ui(section))
    for (const group of groupsByTab[section]) {
      const name = ui(`group.${group.label}`)
      const key = section + '.' + group.label
      const context = detail + ' › ' + ui(section)
      parameter(key, name, context)
      const tokens = section === 'sizes' ? group.sizes.map(token => [token, ui(`size.${token}`)]) :
        group.colors.map(token => [token, ui(`color.${token}`)])
      for (const [token, title] of tokens) parameter(key + '.' + token, title, context + ' › ' + name)
    }
  }
}

export function filterSettings(settings: SettingResults | undefined, term?: string) {
  if (!settings || !term) return
  const normalized = normalizeSearch(term)
  const words = normalized.split(/\s+/)
  const matches = settings.matches.filter(item => {
    const title = normalizeSearch(item.title)
    return words.every(word => title.includes(word))
  })
  const rank = (item: SettingMatch) => normalizeSearch(item.title) === normalized ? 0 : 1
  matches.sort((a, b) => rank(a) - rank(b))
  if (matches.length) return { ...settings, matches }
}
