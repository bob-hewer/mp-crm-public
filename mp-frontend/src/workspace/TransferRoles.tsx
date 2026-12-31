import { z } from 'zod'
import { ButtonControl } from '../ui/ActionControls'
import { CrmField } from '../ui/CrmField'
import { MultiChoiceControl } from '../ui/MultiChoiceControl'
import { Alert } from '../ui/feedback/Feedback'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { Choice, TextEntry, Toggle, useBuilderLabels } from './BuilderFields'
import { useRoleOptions } from './builder-access'
import { validRoleKey } from './RoleCopyDialog'
import type { Package, RolePlan, RoleScope } from './builder-transfer'

export function Selection({ dark, disabled, label, items, labels, value, change }: {
  dark: boolean; disabled: boolean; label: string; items: string[]; labels: Record<string, string>
  value: string[]; change: (next: string[]) => void
}) {
  const { b } = useBuilderLabels(dark)
  if (!items.length) return null
  return <CrmField dark={dark} disabled={disabled} standalone widthUnits="full" fieldType="multi_enum" label={label}>
    {control => <MultiChoiceControl {...control} items={items} itemLabels={labels} emptyLabel={label}
      removeLabel={b('removeSelection')} value={value} onValueChange={change} />}
  </CrmField>
}

type Common = { dark: boolean; disabled: boolean; csrfToken: string }
export type RoleSelection = { roles: string[]; includeResources?: boolean }

function useLocalRoles({ dark, disabled, csrfToken }: Common, enabled: boolean) {
  const { roles, names } = useRoleOptions(csrfToken, enabled)
  const { b, t, action } = useBuilderLabels(dark)
  // Names are not unique. Display the actual identity at selection time.
  const labels = Object.fromEntries(Object.entries(names).map(([id, name]) => [id, name + ' · ' + id]))
  const status = roles.isLoading ? <ShellLoading>{t('loading')}</ShellLoading> :
    roles.error ? <>
      <Alert dark={dark} tone="error" title={b('roleLoadFailed')} />
      <ButtonControl label={t('retry')} appearance={action} disabled={disabled}
        onClick={() => void (roles.isFetchNextPageError ? roles.fetchNextPage() : roles.refetch())} />
    </> : roles.hasNextPage ? <ButtonControl label={t('more')} appearance={action} disabled={disabled || roles.isFetchingNextPage}
      onClick={() => void roles.fetchNextPage()} /> : !Object.keys(names).length && <p>{b('noLocalRoles')}</p>
  return { labels, status }
}

export function ExportRoles({ value, change, csrfToken, ...props }: Common & {
  value?: RoleSelection; change: (next?: RoleSelection) => void
}) {
  const { b } = useBuilderLabels(props.dark)
  const { labels, status } = useLocalRoles({ ...props, csrfToken }, !!value)
  return <>
    <Toggle {...props} label={b('includeRoles')} checked={!!value} change={enabled => change(enabled ? { roles: [] } : undefined)} />
    {value && <>
      <Selection {...props} label={b('transferRoles')} items={Object.keys(labels)} labels={labels} value={value.roles}
        change={roles => change({ ...value, roles })} />
      {status}
      <Toggle {...props} label={b('includeResources')} checked={!!value.includeResources}
        change={includeResources => change({ ...value, includeResources })} />
    </>}
  </>
}

export function ImportRoles({ roles, objects, value, change, csrfToken, ...props }: Common & {
  objects: string[]; roles: Package['roles']; value: RolePlan; change: (next: RolePlan) => void
}) {
  const { b, i18n } = useBuilderLabels(props.dark)
  const merging = Object.values(value).some(plan => plan.action === 'merge')
  const { labels, status } = useLocalRoles({ ...props, csrfToken }, merging)
  return <>
    <h3 className="font-semibold">{b('transferRoles')}</h3>
    <p className="text-sm text-muted">{b('roleImportHint')}</p>
    {Object.entries(roles).map(([id, role]) => {
      const plan = value[id]
      const name = role.name + ' · ' + role.key
      function update(next: RolePlan[string]) { change({ ...value, [id]: next }) }
      return <section className="grid min-w-0 gap-2" key={id}>
        <Choice {...props} label={b('incomingRole') + ' · ' + name} items={['create', 'merge', 'skip']}
          display={action => b('importRole.' + action)} value={plan.action}
          change={action => update(action === 'create' ? { action, name: role.name, key: role.key } :
            action === 'merge' ? { action, target: '' } : { action: 'skip' })} />
        {plan.action === 'create' && <TextEntry {...props} label={b('newRoleName') + ' · ' + name}
          value={plan.name} change={name => update({ ...plan, name })} />}
        {plan.action === 'create' && <TextEntry {...props} label={b('newRoleKey') + ' · ' + name}
          value={plan.key} change={key => update({ ...plan, key })}
          issue={validRoleKey(plan.key) ? undefined : i18n._('identity.roleKeyHint')} />}
        {plan.action === 'merge' && <Choice {...props} label={b('localRole') + ' · ' + name}
          items={Object.keys(labels)} display={key => labels[key] ?? key} value={plan.target}
          change={target => update({ ...plan, target })} />}
        {plan.action !== 'skip' && <RolePermissions {...props} name={name} objects={objects} role={role} value={plan}
          change={({ permissions, fields }) => update({ ...plan, permissions, fields })} />}
      </section>
    })}
    {merging && status}
  </>
}

const grant = z.object({ fields: z.string().array() })

function included(path: string, objects: string[]) {
  return !path.startsWith('/objects/') || objects.includes(path.split('/')[2])
}

export function missingScope({ permissions, fields }: RoleScope) {
  return !permissions?.length && !!permissions || Object.values(fields ?? {}).some(keys => !keys.length)
}

// Keep the draft scope across object selection changes, but never submit a
// grant (or a field restriction) outside the reviewed selection.
export function selectedRoles(roles: RolePlan, objects: string[]): RolePlan {
  return Object.fromEntries(Object.entries(roles).map(([id, plan]) => {
    if (plan.action === 'skip' || !plan.permissions) return [id, plan]
    const permissions = plan.permissions.filter(path => included(path, objects))
    const fields = Object.fromEntries(Object.entries(plan.fields ?? {}).filter(([path]) => permissions.includes(path)))
    return [id, { ...plan, permissions, fields: Object.keys(fields).length ? fields : undefined }]
  }))
}

function RolePermissions({ dark, disabled, objects, name, role, value, change }: {
  dark: boolean; disabled: boolean; objects: string[]; name: string; role: Package['roles'][string]
  value: RoleScope; change: (scope: RoleScope) => void
}) {
  const { b, i18n } = useBuilderLabels(dark)
  const keys = Object.keys(role.permissions).filter(path => included(path, objects))
  const selected = value.permissions?.filter(key => keys.includes(key))
  function title(path: string) {
    const [, area, resource, action] = path.split('/')
    const label = (key: string, fallback: string) => Object.hasOwn(i18n.messages, key) ? i18n._(key) : fallback
    return [area === 'objects' ? '' : area === 'settings' ? b('settings') : label('identity.' + area, area),
      area === 'objects' ? resource : label('identity.' + resource, resource),
      action && label('identity.matrix.' + action, action)].filter(Boolean).join(' · ')
  }
  return <>
    <Toggle dark={dark} disabled={disabled} label={b('specificPermissions') + ' · ' + name}
      checked={!!selected} change={checked => change(checked ? { permissions: [] } : {})} />
    {selected && <Selection dark={dark} disabled={disabled} label={b('permissionSet') + ' · ' + name}
      items={keys} labels={Object.fromEntries(keys.map(path => [path, title(path)]))} value={selected}
      change={permissions => change({ ...value, permissions })} />}
    {selected?.map(path => {
      const fields = grant.safeParse(role.permissions[path]).data?.fields
      return fields?.length ? <Selection key={path} dark={dark} disabled={disabled}
        label={[b('fields'), title(path), name].join(' · ')} items={fields} labels={{}} value={value.fields?.[path] ?? fields}
        change={keys => change({ ...value, fields: { ...value.fields, [path]: keys } })} /> : null
    })}
  </>
}
