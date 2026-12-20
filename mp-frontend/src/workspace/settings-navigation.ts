import {
  IconAdjustments, IconBell, IconBolt, IconBook2, IconDatabaseExport, IconKey, IconLanguage,
  IconPalette, IconServer, IconSettings, IconUser, IconUsers, type Icon,
} from '@tabler/icons-react'
import { z } from 'zod'
import type { WorkspaceSnapshot } from './preferences'
import type { CatalogItem } from './schema'

type Grant = (resource: keyof NonNullable<WorkspaceSnapshot['adminActions']>, action: 'read' | 'create' | 'update') => boolean
type Access = { admin: boolean; allowed: Grant; items: CatalogItem[] }
export type SettingsTab = { id: string; label: string; path: string }
export type SettingsItem = { id: string; label: string; icon: Icon; tabs: SettingsTab[] }

export const workflowTab = z.enum(['history', 'pending'])
export const identityObjects = new Set(['User', 'Group', 'Role'])

export const nestedSettings = ['catalogs', 'transfer', 'export', 'transfer-history', 'localization']

export function settingId(object: string, section?: string) {
  if (object === 'settings' && section && nestedSettings.includes(section)) return section
  return object
}

function tab(id: string, label: string, path = '/' + id): SettingsTab {
  return { id, label, path }
}

export function automationNavigation(design: boolean, configureActions: boolean, admin: boolean, text: (key: string) => string): SettingsItem {
  const tabs: SettingsTab[] = []
  if (design) tabs.push(tab('workflows', text('workflows.title')))
  if (configureActions) tabs.push(tab('workflow-actions', text('settings.actions')))
  // Every browser account can inspect its own runs. The server scopes history independently of editing grants.
  for (const id of workflowTab.options) {
    if (id === 'pending' && !admin) continue
    tabs.push(tab(id, text('workflows.' + id), '/workflows?tab=' + id))
  }
  return { id: 'automation', label: text('settings.automation'), icon: IconBolt, tabs }
}

export function settingsNavigation({ admin, allowed, items }: Access, text: (key: string) => string) {
  const label = (key: string) => text('settings.' + key)
  const directory = (name: string) => items.some(item => item.object === name && !item.serviceOnly)
  const design = allowed('automations', 'read') || allowed('automations', 'create')
  const configureActions = allowed('actions', 'read') || allowed('actions', 'create')
  const storage = allowed('storage', 'read') || allowed('storage', 'update')
  const grants: Record<string, boolean> = {
    profile: true, preferences: true, notifications: true,
    general: admin, settings: allowed('metadata', 'read'), catalogs: allowed('metadata', 'read'),
    localization: allowed('metadata', 'read'),
    // A personal run requires a readable source object, including task objects.
    workflows: design || configureActions || items.some(item => item.actions.includes('read')),
    'workflow-actions': configureActions,
    User: directory('User') && allowed('users', 'read'),
    Group: directory('Group') && allowed('roles', 'read'),
    Role: directory('Role') && allowed('roles', 'read'),
    integrations: allowed('apiKeys', 'read') || allowed('apiKeys', 'create'),
    // Outgoing subscriptions follow API key management. webhooks.update is for workflow triggers.
    webhooks: allowed('apiKeys', 'update'),
    backup: admin, transfer: admin, export: admin, 'transfer-history': admin,
    storage, 'storage-connections': storage,
    environment: admin,
    audit: allowed('audit', 'read'),
    jobs: allowed('jobs', 'read') || allowed('jobs', 'create') || allowed('jobs', 'update'),
  }
  const canVisit = (id: string) => grants[id] === true
  const automation = automationNavigation(design, configureActions, admin, text)
  function entry(id: string, icon: Icon, title = label(id), tabs = [tab(id, title)]): SettingsItem {
    return { id, label: title, icon, tabs: tabs.filter(item => canVisit(item.id)) }
  }
  function group(id: string, entries: SettingsItem[]) {
    // Administrators can still invite the first user on an empty installation.
    return { id, label: label(id), items: entries.filter(item => item.tabs.length || item.id === 'access' && admin) }
  }
  const groups = [
    group('personal', [
      entry('profile', IconUser, text('crm.profile')),
      entry('preferences', IconPalette),
      entry('notifications', IconBell),
    ]),
    group('crm', [
      entry('general', IconSettings),
      entry('settings', IconAdjustments, text('crm.objects')),
      entry('catalogs', IconBook2, label('catalogs'), [tab('catalogs', label('catalogs'), '/settings/catalogs')]),
      ...(grants.workflows ? [automation] : []),
      entry('localization', IconLanguage, label('localization'), [tab('localization', label('localization'), '/settings/localization')]),
    ]),
    group('administration', [
      entry('access', IconUsers, label('access'), [
        tab('User', label('users')), tab('Group', label('groups')), tab('Role', label('roles')),
      ]),
      entry('integrations', IconKey, text('integrations.title'), [
        tab('integrations', text('integrations.api')), tab('webhooks', text('integrations.webhooks')),
        tab('storage-connections', text('storage.title')),
      ]),
      entry('dataTransfer', IconDatabaseExport, label('dataTransfer'), [
        tab('transfer', label('import'), '/settings/transfer'), tab('export', label('export'), '/settings/export'),
        tab('transfer-history', label('transferHistory'), '/settings/transfer-history'),
      ]),
      entry('system', IconServer, label('systemSection'), [
        tab('storage', label('storage')), tab('audit', label('audit')), tab('jobs', label('jobs')),
        tab('environment', label('environment')),
      ]),
    ]),
  ].filter(group => group.items.length)
  const isSetting = (object: string) => Object.hasOwn(grants, object) && !nestedSettings.includes(object)
  return { groups, automation, isSetting, canVisit }
}
