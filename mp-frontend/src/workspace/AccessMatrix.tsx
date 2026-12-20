import { IconSearch } from '@tabler/icons-react'
import { useState } from 'react'
import { InputControl } from '../ui/ActionControls'
import { SelectControl } from '../ui/ChoiceControls'
import { useBuilderLabels } from './BuilderFields'
import { canAssign, changeOperation, effectiveScope, operation, roleActions, type GrantPolicy } from './access-levels'
import { type Grant, type ObjectSummary } from './builder-model'
import { factoryFieldCaption } from './schema'

export type AccessRow = {
  key: string; name: string; role: string; object: string; item?: ObjectSummary
  policy: GrantPolicy; original: Grant[]
  change?: (grants: Grant[]) => void
}

function AccessLevel({ row, action, dark }: { row: AccessRow; action: string; dark: boolean }) {
  const { i18n, input } = useBuilderLabels(dark)
  if (action === 'assign' && !canAssign(row.policy, row.item)) {
    return <span className="block text-center text-muted">—</span>
  }
  const { options, value, binary, enabled } = operation(row.policy, row.role, action)
  const label = i18n._('identity.matrix.' + action) + ' · ' + row.name
  const text = (level: string) => i18n._('identity.matrix.' + (binary && level === 'all' ? 'yes' : level))
  function display(level: string) {
    const color = level === 'none' ? 'text-danger' : level === 'all'
      ? dark ? 'text-emerald-300' : 'text-emerald-700' : 'text-content'
    return <span className={color}>{text(level)}</span>
  }
  if (!row.change || !enabled) return <div className="px-2.5">{display(value)}</div>
  return <SelectControl label={label} appearance={{ ...input, size: 'sm', fontSize: 'sm' }}
    width="full" items={options} value={value} emptyLabel={label} renderItem={display}
    itemLabels={Object.fromEntries(options.map(key => [key, text(key)]))} onValueChange={next => {
      if (next && next !== value) row.change?.(changeOperation(row.policy, row.original, row.role, action, next, row.item))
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

export function AccessMatrix({ rows, dark, heading }: { rows: AccessRow[]; dark: boolean; heading: string }) {
  const { input, i18n } = useBuilderLabels(dark)
  const [query, search] = useState('')
  const pattern = query.trim().toLocaleLowerCase(i18n.locale)
  const matches = rows.filter(row => [row.name, row.key].some(text => text.toLocaleLowerCase(i18n.locale).includes(pattern)))
    .sort((a, b) => a.name.localeCompare(b.name, i18n.locale, { numeric: true }))
  const find = i18n._('identity.search')
  return <section className="grid min-w-0 gap-2">
    <div className="max-w-sm">
      <InputControl appearance={input} label={find} leading={<IconSearch />} placeholder={find} value={query} onValueChange={search} />
    </div>
    {matches.length ? <div className="max-h-[max(10rem,calc(100dvh-18rem))] min-w-0 overflow-auto rounded-md border border-divider">
      <table aria-label={i18n._('identity.permissions')} className="w-full border-separate border-spacing-0 text-start text-sm">
        <thead>
          <tr>{[heading, ...roleActions.map(action => i18n._('identity.matrix.' + action))].map((name, index) =>
            <th key={name} scope="col" className={`sticky top-0 border-b border-divider bg-elevated px-3 py-2 text-start font-semibold
              ${index === 0 ? 'left-0 z-10 w-48 border-r' : 'z-1 min-w-28 whitespace-nowrap'}`}>{name}</th>)}</tr>
        </thead>
        <tbody>{matches.map(row => <tr key={row.key} className="group">
          <th scope="row" className="sticky left-0 z-1 min-w-32 border-r border-b border-divider bg-surface px-3 py-2 text-start font-medium wrap-anywhere group-hover:bg-elevated">
            {row.name}
            {!row.change && <Exceptions row={row} dark={dark} />}
          </th>
          {roleActions.map(action => <td key={action} className="border-b border-divider p-1 group-hover:bg-elevated">
            <AccessLevel dark={dark} row={row} action={action} />
          </td>)}
        </tr>)}</tbody>
      </table>
    </div> : <p className="text-muted">{i18n._('identity.empty')}</p>}
  </section>
}
