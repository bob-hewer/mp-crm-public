import { Disclosure } from './Disclosure'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../components/ui/table'
import { IconChevronDown, IconChevronRight, IconSearch } from '@tabler/icons-react'
import { Fragment, useRef, useState, type ReactNode } from 'react'
import { ButtonControl, InputControl } from '../ui/ActionControls'
import { SelectControl } from '../ui/ChoiceControls'
import { useBuilderLabels } from './BuilderFields'
import {
  assigneeField, canAssign, changeField, changeOperation, effectiveScope, fieldOperation, operation, roleActions,
  type AccessDraft, type GrantPolicy,
} from './access-levels'
import { accessLevel, caption, setting, type FieldSummary, type Grant, type ObjectSummary } from './builder-model'
import { factoryFieldCaption } from './schema'
import { identityObjects } from './settings-navigation'

const columnHeading = 'sticky top-0 border-b bg-surface wrap-anywhere'
export const rowHeading = 'sticky left-0 z-1 border-r border-b bg-surface wrap-anywhere'

// Size every matrix against the full set of record permissions. Shorter
// matrices use its leading columns, even when a row expands inside them.
const nameWidth = 'min(14rem, 48cqi)'
const choiceWidth = `clamp(8.5rem, (100cqi - ${nameWidth} - 2px) / ${roleActions.length}, 11rem)`
const matrixWidth = (count: number) => `calc(${nameWidth} + ${count} * ${choiceWidth})`
const fieldActions = ['read', 'update', 'read_feed']

function showsFieldAction(field: FieldSummary, action: string) {
  return fieldActions.includes(action) && field.grantActions?.includes(action)
}

export function AccessTable({ label, heading, columns, children }: {
  label: string; heading: string; columns: string[]; children: ReactNode
}) {
  return <div className="max-h-[max(10rem,calc(100dvh-18rem))] w-fit max-w-full min-w-0 overflow-auto rounded-md border border-divider">
    <Table aria-label={label} className="table-fixed border-separate border-spacing-0"
      style={{ width: matrixWidth(columns.length) }}>
      <TableHeader><TableRow>
        <TableHead scope="col" style={{ width: nameWidth }} className={columnHeading + ' left-0 z-10 border-r'}>{heading}</TableHead>
        {columns.map(title => <TableHead key={title} scope="col" className={columnHeading + ' z-1'}>{title}</TableHead>)}
      </TableRow></TableHeader>
      <TableBody>{children}</TableBody>
    </Table>
  </div>
}

export function AccessHeading({ name, dark, open, toggle, children }: {
  name: string; dark: boolean; open: boolean; toggle?: () => void; children?: ReactNode
}) {
  const { action } = useBuilderLabels(dark)
  const trigger = useRef<HTMLButtonElement>(null)
  return <TableHead scope="row" className={rowHeading} onClick={event => {
    // Forward clicks in the cell padding without covering the adjacent rule disclosure.
    if (event.target === event.currentTarget) {
      trigger.current?.focus({ preventScroll: true })
      trigger.current?.click()
    }
  }}>
    {toggle ? <ButtonControl ref={trigger} appearance={{ ...action, variant: 'ghost', size: 'sm', fontSize: 'sm' }}
      className="h-auto min-h-control-sm w-full justify-start text-start whitespace-normal"
      leading={open ? <IconChevronDown /> : <IconChevronRight />} label={name} aria-expanded={open}
      onClick={toggle} /> : name}
    {children}
  </TableHead>
}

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
  return <AccessChoice dark={dark} label={label} {...level}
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

export function AccessChoice({ dark, label, value, binary, options, inherited, section, change }: {
  dark: boolean; label: string; value: string; binary: boolean; options: string[]; inherited?: string; section?: boolean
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
  return lines.length ? <Disclosure className="relative text-xs font-normal text-muted" title={b('rules')}>
    <span>{lines.join(' + ')}</span>
  </Disclosure> : null
}

type ManagementRow = { key: string; name: string; enabled: boolean; details?: ReactNode; change?: (next: boolean) => void }

export function AccessMatrix({ rows, dark, heading, field, emptyLabel, management = [] }: {
  rows: AccessRow[]; dark: boolean; heading: string; field?: FieldSummary; emptyLabel?: string; management?: ManagementRow[]
}) {
  const { b, input, i18n } = useBuilderLabels(dark)
  const [query, search] = useState('')
  const [expanded, expand] = useState<Record<string, boolean>>({})
  const pattern = query.trim().toLocaleLowerCase(i18n.locale)
  const includes = (name: string, key: string) => [name, key].some(text => text.toLocaleLowerCase(i18n.locale).includes(pattern))
  const manage = i18n._('identity.matrix.manage')
  const services = management.filter(row => includes(row.name, row.key))
  const matches = rows.flatMap(row => {
    const assignee = assigneeField(row.policy)
    const fields = field ? [] : (row.item?.fields ?? []).filter(item => item.key !== assignee && item.grantActions?.includes('read'))
    const found = pattern ? fields.filter(field => includes(caption(field), field.key)) : []
    if (!includes(row.name, row.key) && !found.length) return []
    const open = expanded[row.key] ?? (found.length > 0)
    return [{ row, fields, open, visible: !open ? [] : found.length ? found : fields }]
  }).sort((a, b) => a.row.name.localeCompare(b.row.name, i18n.locale, { numeric: true }))
  const columns = field ? fieldActions.filter(action => showsFieldAction(field, action)) :
    rows.every(row => identityObjects.has(row.object)) ? ['read', 'protected_fields'] : roleActions
  function cells(row: AccessRow, field?: FieldSummary) {
    return columns.map(action => <TableCell key={action} className="border-b">
      {(!field || showsFieldAction(field, action)) && <AccessLevel dark={dark} row={row} field={field} action={action} />}
    </TableCell>)
  }
  const find = i18n._('identity.search')
  return <section className="@container grid min-w-0 grid-cols-1 gap-2">
    <div className="max-w-full" style={{ width: `calc(${matrixWidth(1)} + 2px)` }}>
      <InputControl appearance={input} label={find} leading={<IconSearch />} placeholder={find} value={query}
        onValueChange={value => { search(value); expand({}) }} />
    </div>
    {matches.length ? <AccessTable label={i18n._('identity.permissions')} heading={heading}
      columns={columns.map(action => i18n._('identity.matrix.' + action))}>
      {matches.map(({ row, fields, open, visible }) => <Fragment key={row.key}>
        <TableRow>
          <AccessHeading name={row.name} dark={dark} open={open}
            toggle={fields.length ? () => expand({ ...expanded, [row.key]: !open }) : undefined}>
            {!field && !row.change && <Exceptions row={row} dark={dark} />}
          </AccessHeading>
          {cells(row, field)}
        </TableRow>
        {visible.map(field => <TableRow key={field.key}>
          <TableHead scope="row" className={`${rowHeading} pl-10 font-normal`}>
            {caption(field)}
            {setting(field, 'protected')?.value === true && <span className="block text-xs text-muted">{b('protected')}</span>}
          </TableHead>
          {cells(row, field)}
        </TableRow>)}
      </Fragment>)}
    </AccessTable> : !services.length && <p className="text-muted">{emptyLabel ?? i18n._('identity.empty')}</p>}
    {!!services.length && <AccessTable label={manage} heading={heading} columns={[manage]}>
      {services.map(row => <Fragment key={row.key}><TableRow>
        <AccessHeading name={row.name} dark={dark} open={!!expanded[row.key]}
          toggle={row.details ? () => expand({ ...expanded, [row.key]: !expanded[row.key] }) : undefined} />
        <TableCell className="border-b">
          <AccessChoice dark={dark} binary label={manage + ' · ' + row.name} options={['none', 'all']}
            value={row.enabled ? 'all' : 'none'} change={row.change && (next => row.change?.(next === 'all'))} />
        </TableCell>
      </TableRow>{expanded[row.key] && row.details}</Fragment>)}
    </AccessTable>}
  </section>
}
