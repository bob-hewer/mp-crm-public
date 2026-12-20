import { IconChevronDown, IconChevronRight, IconSearch } from '@tabler/icons-react'
import { Fragment, useState, type ReactNode } from 'react'
import { ButtonControl, InputControl } from '../ui/ActionControls'
import { SelectControl } from '../ui/ChoiceControls'
import { useBuilderLabels } from './BuilderFields'
import {
  canAssign, changeField, changeOperation, effectiveScope, fieldOperation, operation, roleActions,
  type AccessDraft, type GrantPolicy,
} from './access-levels'
import { accessLevel, caption, setting, type FieldSummary, type Grant, type ObjectSummary } from './builder-model'
import { factoryFieldCaption } from './schema'
import { identityObjects } from './settings-navigation'

export const columnHeading = 'sticky top-0 border-b border-divider bg-elevated px-3 py-2 text-start font-semibold'
export const rowHeading = 'sticky left-0 z-1 min-w-32 border-r border-b border-divider bg-surface px-3 py-2 text-start wrap-anywhere group-hover:bg-elevated'

export type AccessRow = {
  key: string; name: string; role: string; object: string; item?: ObjectSummary
  policy: GrantPolicy; baseline: Grant[]
  change?: (draft: AccessDraft) => void
}

function AccessLevel({ row, action, dark, field }: { row: AccessRow; action: string; dark: boolean; field?: FieldSummary }) {
  const { i18n } = useBuilderLabels(dark)
  const level = field ? fieldOperation(row.policy, row.role, action, field) : operation(row.policy, row.role, action)
  if (!level || action === 'assign' && !canAssign(row.policy, row.item)) {
    return <span className="block text-center text-muted">—</span>
  }
  const label = [i18n._('identity.matrix.' + action), row.name, ...(field ? [caption(field)] : [])].join(' · ')
  return <AccessChoice dark={dark} label={label} {...level} field={!!field}
    change={row.change && level.enabled ? next => {
      const { policy, role, baseline, item } = row
      if (field) {
        const value = next === 'inherit' ? next : accessLevel.parse(next)
        row.change?.(changeField({ grants: policy.grants, baseline }, role, action, field, value))
      } else {
        row.change?.({ grants: changeOperation(policy, baseline, role, action, accessLevel.parse(next), item), baseline })
      }
    } : undefined} />
}

export function AccessChoice({ dark, label, value, binary, options, inherited, section, field, change }: {
  dark: boolean; label: string; value: string; binary: boolean; options: string[]; inherited?: string; section?: boolean; field?: boolean
  change?: (next: string) => void
}) {
  const { i18n, input } = useBuilderLabels(dark)
  const text = (key: string) => i18n._('identity.matrix.' + (binary && key === 'all' ? 'yes' : section && key === 'inherit' ? 'inheritSection' : key))
  function display(key: string) {
    const effective = key === 'inherit' ? inherited : key
    const color = effective === 'none' ? 'text-danger' : effective === 'all'
      ? dark ? 'text-emerald-300' : 'text-emerald-700' : 'text-content'
    return <span className={color}>{text(key)}</span>
  }
  if (!change) return <div className="px-2.5">{display(value === 'inherit' && inherited ? inherited : value)}</div>
  return <SelectControl label={label} appearance={{ ...input, size: 'sm', fontSize: 'sm' }}
    width="full" items={options} value={value} emptyLabel={label} renderItem={display}
    triggerClassName={field ? 'min-w-40!' : undefined}
    valueHint={value === 'inherit' && inherited ? text(inherited) : undefined}
    itemLabels={Object.fromEntries(options.map(key => [key, text(key)]))} onValueChange={next => {
      if (next && next !== value) change(next)
    }} />
}

// Readers of a role have no access to the metadata manager. Keep the
// selected role's field and attribute exceptions visible in its projection.
function Exceptions({ row, dark }: { row: AccessRow; dark: boolean }) {
  const { b, i18n } = useBuilderLabels(dark)
  const fieldLabel = (field: string) => factoryFieldCaption(row.object, field, i18n.locale) || field
  const lines = row.policy.grants.filter(grant => grant.roleId === row.role &&
    (grant.fields || grant.fieldAccess || grant.attributeAccess)).map(grant => {
    const labels = [i18n._('identity.matrix.' + grant.action), b(effectiveScope(row.policy, grant.scope))]
    if (grant.fields) labels.push(b('fieldAccess') + ' · ' + (grant.fields.map(fieldLabel).join(', ') || b('none')))
    for (const kind of ['fieldAccess', 'attributeAccess'] as const) {
      for (const [field, level] of Object.entries(grant[kind] ?? {})) {
        labels.push(b(kind) + ' · ' + (kind === 'fieldAccess' ? fieldLabel(field) : field) + ' · ' + b(effectiveScope(row.policy, level)))
      }
    }
    return labels.join(' / ')
  })
  return lines.length ? <details className="text-xs font-normal text-muted">
    <summary className="cursor-pointer">{b('rules')}</summary>
    <span>{lines.join(' + ')}</span>
  </details> : null
}

type ManagementRow = { key: string; name: string; enabled: boolean; details?: ReactNode; change?: (next: boolean) => void }

export function AccessMatrix({ rows, dark, heading, field, emptyLabel, management = [] }: {
  rows: AccessRow[]; dark: boolean; heading: string; field?: FieldSummary; emptyLabel?: string; management?: ManagementRow[]
}) {
  const { action, b, input, i18n } = useBuilderLabels(dark)
  const [query, search] = useState('')
  const [expanded, expand] = useState<Record<string, boolean>>({})
  const pattern = query.trim().toLocaleLowerCase(i18n.locale)
  const includes = (name: string, key: string) => [name, key].some(text => text.toLocaleLowerCase(i18n.locale).includes(pattern))
  const manage = i18n._('identity.matrix.manage')
  const services = management.filter(row => includes(row.name, row.key))
  const matches = rows.flatMap(row => {
    const fields = field ? [] : (row.item?.fields ?? []).filter(field => field.grantActions?.includes('read'))
    const found = pattern ? fields.filter(field => includes(caption(field), field.key)) : []
    if (!includes(row.name, row.key) && !found.length) return []
    const open = expanded[row.key] ?? (found.length > 0)
    return [{ row, fields, open, visible: !open ? [] : found.length ? found : fields }]
  }).sort((a, b) => a.row.name.localeCompare(b.row.name, i18n.locale, { numeric: true }))
  const columns = rows.every(row => identityObjects.has(row.object)) ? ['read', 'protected_fields'] : roleActions
  function cells(row: AccessRow, field?: FieldSummary) {
    return columns.map(action => <td key={action} className="border-b border-divider p-1 group-hover:bg-elevated">
      <AccessLevel dark={dark} row={row} field={field} action={action} />
    </td>)
  }
  const find = i18n._('identity.search')
  return <section className="grid min-w-0 gap-2">
    <div className="max-w-sm">
      <InputControl appearance={input} label={find} leading={<IconSearch />} placeholder={find} value={query}
        onValueChange={value => { search(value); expand({}) }} />
    </div>
    {matches.length ? <div className="max-h-[max(10rem,calc(100dvh-18rem))] min-w-0 overflow-auto rounded-md border border-divider">
      <table aria-label={i18n._('identity.permissions')} className="w-full border-separate border-spacing-0 text-start text-sm">
        <thead>
          <tr>{[heading, ...columns.map(action => i18n._('identity.matrix.' + action))].map((name, index) =>
            <th key={name} scope="col" className={`${columnHeading}
              ${index === 0 ? 'left-0 z-10 w-48 border-r' : 'z-1 min-w-28 whitespace-nowrap'}`}>{name}</th>)}</tr>
        </thead>
        <tbody>{matches.map(({ row, fields, open, visible }) => <Fragment key={row.key}>
          <tr className="group">
            <th scope="row" className={`${rowHeading} font-medium`}>
              <div className="flex items-center gap-1">
                {!!fields.length && <ButtonControl iconOnly appearance={{ ...action, variant: 'ghost', size: 'sm' }}
                  leading={open ? <IconChevronDown /> : <IconChevronRight />} label={row.name} aria-expanded={open}
                  onClick={() => expand({ ...expanded, [row.key]: !open })} />}
                {row.name}
              </div>
              {!field && !row.change && <Exceptions row={row} dark={dark} />}
            </th>
            {cells(row, field)}
          </tr>
          {visible.map(field => <tr key={field.key} className="group">
            <th scope="row" className={`${rowHeading} pl-10 font-normal`}>
              {caption(field)}
              {setting(field, 'protected')?.value === true && <span className="block text-xs text-muted">{b('protected')}</span>}
            </th>
            {cells(row, field)}
          </tr>)}
        </Fragment>)}</tbody>
      </table>
    </div> : !services.length && <p className="text-muted">{emptyLabel ?? i18n._('identity.empty')}</p>}
    {!!services.length && <div className="max-h-[max(10rem,calc(100dvh-18rem))] max-w-xl overflow-auto rounded-md border border-divider">
      <table aria-label={manage} className="w-full border-separate border-spacing-0 text-start text-sm">
        <thead><tr>
          <th scope="col" className={`${columnHeading} left-0 z-10 border-r`}>{heading}</th>
          <th scope="col" className={`${columnHeading} z-1 w-40 min-w-28`}>{manage}</th>
        </tr></thead>
        <tbody>{services.map(row => <Fragment key={row.key}><tr className="group">
          <th scope="row" className={`${rowHeading} font-medium`}>
            <div className="flex items-center gap-1">
              {row.details && <ButtonControl iconOnly appearance={{ ...action, variant: 'ghost', size: 'sm' }}
                leading={expanded[row.key] ? <IconChevronDown /> : <IconChevronRight />} label={row.name}
                aria-expanded={!!expanded[row.key]} onClick={() => expand({ ...expanded, [row.key]: !expanded[row.key] })} />}
              {row.name}
            </div>
          </th>
          <td className="border-b border-divider p-1 group-hover:bg-elevated">
            <AccessChoice dark={dark} binary label={manage + ' · ' + row.name} options={['none', 'all']}
              value={row.enabled ? 'all' : 'none'} change={row.change && (next => row.change?.(next === 'all'))} />
          </td>
        </tr>{expanded[row.key] && row.details}</Fragment>)}</tbody>
      </table>
    </div>}
  </section>
}
