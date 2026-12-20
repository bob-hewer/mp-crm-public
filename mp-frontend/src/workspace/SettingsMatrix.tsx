import { IconChevronDown, IconChevronRight } from '@tabler/icons-react'
import { Fragment, useState } from 'react'
import { z } from 'zod'
import { ButtonControl } from '../ui/ActionControls'
import { AccessChoice, columnHeading, rowHeading } from './AccessMatrix'
import { useBuilderLabels } from './BuilderFields'

const section = z.strictObject({
  read: z.boolean(), update: z.boolean(), denyRead: z.string().array().optional(), denyUpdate: z.string().array().optional(),
})
export const settingsAccess = z.strictObject({
  schema: section, automation: section, access: section, integrations: section, system: section,
})
type Settings = z.infer<typeof settingsAccess>
type Resources = Record<string, Record<string, boolean>>
type Definition = { settings: Settings; admin: Resources; files: Resources }
type Column = 'read' | 'update'

const sections = [
  { id: 'schema', label: 'settings.crm', children: { metadata: 'crm.objects', catalogs: 'settings.catalogs', localization: 'settings.localization' } },
  { id: 'automation', label: 'settings.automation', children: { automations: 'workflows.title', actions: 'settings.actions' } },
  { id: 'access', label: 'settings.access', children: { users: 'settings.users', groups: 'settings.groups', roles: 'settings.roles' } },
  { id: 'integrations', label: 'integrations.title', children: { apiKeys: 'integrations.api', outgoing: 'integrations.webhooks' } },
  { id: 'system', label: 'settings.systemSection', children: { storage: 'settings.storage', audit: 'settings.audit', jobs: 'settings.jobs' } },
] as const

export function SettingsMatrix({ dark, definition, change }: {
  dark: boolean; definition: Definition; change?: (next: Partial<Definition>) => void
}) {
  const { action, i18n } = useBuilderLabels(dark)
  const [expanded, expand] = useState<Record<string, boolean>>({})
  const { settings } = definition
  const columns = { read: i18n._('identity.matrix.view'), update: i18n._('identity.matrix.edit') }
  const download = i18n._('identity.matrix.download')
  const upload = i18n._('identity.matrix.upload')
  const transfers = i18n._('identity.matrix.transfers')
  const unavailable = <span className="block text-center text-muted">—</span>
  const cell = 'border-b border-divider p-1 group-hover:bg-elevated'
  function choice(name: string, column: Column, enabled: boolean, set?: (next: boolean) => void, inherit = false) {
    const yes = inherit ? 'inherit' : 'all'
    return <AccessChoice dark={dark} binary section={inherit} label={columns[column] + ' · ' + name}
      value={enabled ? yes : 'none'} options={inherit ? ['inherit', 'none'] : ['none', 'all']}
      inherited={inherit ? 'all' : undefined}
      change={change && set ? next => set(next === yes) : undefined} />
  }
  function permission(id: keyof Settings, column: Column, label: string, child?: string) {
    const row = settings[id]
    if (column === 'update' && (id === 'access' || child === 'audit')) return unavailable
    function edit(next: Partial<typeof row>) {
      change?.({ settings: { ...settings, [id]: { ...row, ...next } } })
    }
    if (column === 'update' && (!row.read || child && row.denyRead?.includes(child))) {
      return choice(label, column, false)
    }
    if (!child) return choice(label, column, row[column], enabled =>
      edit(column === 'read' ? { read: enabled, update: enabled && row.update } : { update: enabled }))
    if (!row[column]) return choice(label, column, false)
    const key = column === 'read' ? 'denyRead' : 'denyUpdate'
    const denied = row[key] ?? []
    return choice(label, column, !denied.includes(child), inherit => {
      const next = inherit ? denied.filter(key => key !== child) : [...denied, child]
      edit({ [key]: next.length ? next : undefined })
    }, true)
  }
  const filters = definition.admin.sharedFilters
  return <section className="grid min-w-0 gap-2">
    <div className="max-h-[max(10rem,calc(100dvh-18rem))] min-w-0 overflow-auto rounded-md border border-divider">
      <table aria-label={i18n._('builder.settings')} className="w-full border-separate border-spacing-0 text-start text-sm">
        <thead><tr>
          <th scope="col" className={columnHeading + ' left-0 z-10 border-r'}>{i18n._('identity.matrix.section')}</th>
          {Object.values(columns).map(label => <th key={label} scope="col" className={columnHeading + ' z-1 w-1/4 min-w-48'}>{label}</th>)}
        </tr></thead>
        <tbody>
          {sections.map(({ id, label, children }) => {
            const title = i18n._(label)
            const open = !!expanded[id]
            return <Fragment key={id}>
              <tr className="group">
                <th scope="row" className={rowHeading + ' font-medium'}>
                  <div className="flex items-center gap-1">
                    <ButtonControl iconOnly appearance={{ ...action, variant: 'ghost', size: 'sm' }}
                      leading={open ? <IconChevronDown /> : <IconChevronRight />} label={title} aria-expanded={open}
                      onClick={() => expand({ ...expanded, [id]: !open })} />
                    {title}
                  </div>
                </th>
                <td className={cell}>{permission(id, 'read', title)}</td>
                <td className={cell}>{permission(id, 'update', title)}</td>
              </tr>
              {open && Object.entries(children).map(([key, text]) => {
                const name = i18n._(text)
                return <tr className="group" key={key}>
                  <th scope="row" className={rowHeading + ' pl-10 font-normal'}>{name}</th>
                  <td className={cell}>{permission(id, 'read', name, key)}</td>
                  <td className={cell}>{permission(id, 'update', name, key)}</td>
                </tr>
              })}
            </Fragment>
          })}
          {filters && <tr className="group">
            <th scope="row" className={rowHeading + ' font-medium'}>{i18n._('identity.sharedFilters')}</th>
            <td className={cell}>{unavailable}</td>
            <td className={cell}>{choice(i18n._('identity.sharedFilters'), 'update', filters.update, update =>
              change?.({ admin: { ...definition.admin, sharedFilters: { ...filters, update } } }))}</td>
          </tr>}
        </tbody>
      </table>
    </div>
    {expanded.access && <p className="text-sm text-muted">{i18n._('identity.matrix.directoryHint')}</p>}
    <div className="overflow-auto rounded-md border border-divider">
      <table aria-label={transfers} className="w-full border-separate border-spacing-0 text-start text-sm">
        <thead><tr>
          <th scope="col" className={columnHeading + ' left-0 z-10 border-r'}>{transfers}</th>
          {[download, upload].map(label => <th key={label} scope="col" className={columnHeading + ' z-1 w-1/4 min-w-28'}>{label}</th>)}
        </tr></thead>
        <tbody>
          {['files', 'logs', 'backups'].map(key => {
            const resource = definition.files[key]
            if (!resource) return null
            const name = i18n._('identity.' + key)
            function transfer(label: string, action: 'read' | 'create') {
              return <AccessChoice dark={dark} binary label={label + ' · ' + name} options={['none', 'all']}
                value={resource[action] ? 'all' : 'none'} change={change && (next => change({
                  files: { ...definition.files, [key]: { ...resource, [action]: next === 'all' } },
                }))} />
            }
            return <tr className="group" key={key}>
              <th scope="row" className={rowHeading + ' font-medium'}>{name}</th>
              <td className={cell}>{transfer(download, 'read')}</td>
              <td className={cell}>{transfer(upload, 'create')}</td>
            </tr>
          })}
        </tbody>
      </table>
    </div>
    <p className="text-sm text-muted">{i18n._('identity.matrix.transfersHint')}</p>
  </section>
}
