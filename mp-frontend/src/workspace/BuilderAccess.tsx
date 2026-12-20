import { IconSettings } from '@tabler/icons-react'
import { useMutation } from '@tanstack/react-query'
import { useState } from 'react'
import { request } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { CrmValue } from '../ui/CrmField'
import { SettingsDialog, SettingsDialogActions } from '../ui/SettingsDialog'
import { Alert } from '../ui/feedback/Feedback'
import { Choice, Toggle, useBuilderLabels } from './BuilderFields'
import { useRoleOptions } from './builder-access'
import { caption, roleScope, type Grant, type ObjectSummary, type Policy } from './builder-model'
import { quiet } from './runtime'

type Props = {
  dark: boolean; csrfToken: string; item: ObjectSummary; base: Policy
  reload: () => void; onPublished: (key: string) => void; onDirty?: (dirty: boolean) => void
  onSaving?: (pending: boolean) => void
}

export const roleActions = ['create', 'read', 'update', 'delete', 'archive', 'restore', 'relate', 'assign',
  'read_feed', 'comment', 'attach', 'protected_fields']
const ownership = ['ownerField', 'groupField'] as const

export function Permissions({ dark, csrfToken, item, onPublished, base, reload, onDirty, onSaving }: Props) {
  const { t, b, primary, action, problem } = useBuilderLabels(dark)
  const { roles, names } = useRoleOptions(csrfToken)
  const [role, choose] = useState(base.defaultRoleId)
  const [changes, setDraft] = useState<Policy>()
  const draft = changes ?? base
  const choices = new Set([base.defaultRoleId, ...Object.keys(names), ...base.grants.map(g => g.roleId)])
  const labels = Object.fromEntries((item.fields ?? []).map(f => [f.key, caption(f)]))
  const dirty = JSON.stringify(draft) !== JSON.stringify(base)
  function change(next: Policy) {
    setDraft(next)
    onDirty?.(JSON.stringify(next) !== JSON.stringify(base))
  }
  const save = useMutation({
    ...quiet,
    onMutate: () => onSaving?.(true),
    mutationFn: () => request('admin/acl/' + item.key, { method: 'PUT', csrfToken, body: draft }),
    onSuccess: async () => {
      await onPublished(item.key)
      setDraft(undefined)
    },
    onSettled: () => onSaving?.(false),
  })
  const groups = item.fields?.filter(f => f.scopeTarget === 'Group') ?? []
  const needsGroup = groups.length > 1 && !draft.groupField && draft.grants.some(grant =>
    grant.scope === 'group' || [grant.fieldAccess, grant.attributeAccess].some(map => Object.values(map ?? {}).includes('group')))
  return <section className="grid gap-4">
    <fieldset className="grid min-w-0 gap-4" disabled={save.isPending}>
      <div className="grid gap-3 sm:grid-cols-2">
        {ownership.map(key => {
          const candidates = item.fields?.filter(field => field.scopeTarget === (key === 'ownerField' ? 'User' : 'Group')) ?? []
          if (!candidates.length && !draft[key]) return null
          const current = draft[key]
          const options = new Set(['$none', ...candidates.map(f => f.key)])
          if (current) options.add(current)
          return <Choice dark={dark} key={key} label={b(key)} items={[...options]} value={current ?? '$none'}
            display={name => name === '$none' || name === 'createdBy' ? b(key === 'ownerField' ? 'creator' : 'autoGroup') : labels[name] ?? name}
            change={next => {
              const policy = { ...draft }
              if (next === '$none') delete policy[key]
              else policy[key] = next
              change(policy)
            }} />
        })}
      </div>
      {needsGroup && <Alert dark={dark} tone="warning" title={b('chooseGroup')} />}
      <div className="flex flex-wrap items-end gap-2">
        <div className="min-w-48 flex-1"><Choice dark={dark} label={b('pickRole')} items={[...choices]} value={role}
          display={id => names[id] ?? (id === base.defaultRoleId ? b('role') : id)} change={choose} /></div>
        {roles.hasNextPage && <ButtonControl label={b('moreRoles')} appearance={action} disabled={roles.isFetching}
          onClick={() => void roles.fetchNextPage()} />}
      </div>
      {roles.isError && <div className="flex items-center gap-2">
        <Alert dark={dark} tone="warning" title={b('roleLoadFailed')} />
        <ButtonControl appearance={action} label={t('retry')} onClick={() => void roles.refetch()} />
      </div>}
      <RoleGrantFields dark={dark} item={item} role={role} draft={draft} change={grants => change({ ...draft, grants })} />
    </fieldset>
    {save.isError && <div className="grid gap-2">
      <Alert dark={dark} tone="error" title={problem(save.error)} />
      <div><ButtonControl appearance={action} label={t('reload')} onClick={reload} /></div>
    </div>}
    <SettingsDialogActions>
      <ButtonControl appearance={primary} label={b('savePermissions')} onClick={() => save.mutate()}
        disabled={!dirty || needsGroup || save.isPending} />
    </SettingsDialogActions>
  </section>
}

type GrantPolicy = Pick<Policy, 'grants' | 'availableScopes'>

export function RoleGrantFields({ dark, item, role, draft, change }: {
  dark: boolean; item: ObjectSummary; role: string; draft: GrantPolicy; change: (grants: Grant[]) => void
}) {
  const { b, action } = useBuilderLabels(dark)
  const [editing, edit] = useState<string>()
  return <>
    <p className="text-sm text-muted">{b('roleHint')}</p>
    <div className="grid gap-3 sm:grid-cols-2">
      {roleActions.map(name => {
        const scope = roleScope(draft, name, role)
        const scopes = name === 'protected_fields' ? ['all'] : draft.availableScopes
        return <div key={name} className="flex min-w-0 items-end gap-1">
          <div className="min-w-0 flex-1">{scope === 'custom' ?
            <CrmValue fieldType="enum" widthUnits="full" label={b(name)} value={b('custom')} framed /> :
            <Choice dark={dark} label={b(name)} display={b} items={['none', ...scopes]} value={scope}
              change={next => {
                if (next === scope) return
                const grants = draft.grants.filter(g => g.roleId !== role || g.action !== name)
                if (next !== 'none') grants.push({ roleId: role, action: name, scope: next })
                change(grants)
              }} />}</div>
          {name !== 'protected_fields' && <ButtonControl appearance={action} label={b('rules') + ' · ' + b(name)}
            iconOnly leading={<IconSettings />} onClick={() => edit(name)} />}
        </div>
      })}
    </div>
    {editing && <GrantRules dark={dark} item={item} role={role} name={editing} policy={draft} close={() => edit(undefined)}
      save={grants => { change(grants); edit(undefined) }} />}
  </>
}

function GrantRules({ dark, item, role, name, policy, close, save }: {
  dark: boolean; item: ObjectSummary; role: string; name: string; policy: GrantPolicy; close: () => void; save: (grants: Grant[]) => void
}) {
  const { b, t, primary } = useBuilderLabels(dark)
  const [grants, set] = useState(policy.grants)
  const [scope, choose] = useState(() => grants.find(g => g.roleId === role && g.action === name)?.scope ?? 'all')
  const grant = grants.find(g => g.roleId === role && g.action === name && g.scope === scope)
  const fields = item.fields?.filter(f => f.open) ?? []
  const [key, select] = useState(fields[0]?.key ?? '')
  const field = fields.find(f => f.key === key)
  const levels = ['inherit', 'none', ...policy.availableScopes]
  function update(next: Grant) {
    set(grants.map(g => g === grant ? next : g))
  }
  function changeLevel(group: 'fieldAccess' | 'attributeAccess', key: string, value: string) {
    if (!grant) return
    const next = { ...grant }
    const settings = { ...grant[group] }
    if (value === 'inherit') delete settings[key]
    else if (value === 'none' || value === 'all' || value === 'own' || value === 'group') settings[key] = value
    if (Object.keys(settings).length) next[group] = settings
    else delete next[group]
    update(next)
  }
  return <SettingsDialog dark={dark} title={b('rules') + ' · ' + b(name)} onClose={close}
    dirty={grants !== policy.grants} cancelLabel={t('cancel')}
    actions={<ButtonControl appearance={primary} label={b('applyField')} onClick={() => save(grants)} />}>
    <p className="text-sm text-muted">{b('scopeHint')}</p>
    <Choice label={b('scope')} dark={dark} items={policy.availableScopes} value={scope} display={b} change={choose} />
    <Toggle dark={dark} label={b('grantEnabled')} checked={!!grant} change={enabled => {
      if (enabled) set([...grants, { roleId: role, action: name, scope }])
      else set(grants.filter(g => g !== grant))
    }} />
    {grant && field && name !== 'delete' && <>
      <Toggle dark={dark} label={b('allFields')} checked={!grant.fields} change={all => {
        const next = { ...grant }
        if (all) delete next.fields
        else next.fields = fields.map(f => f.key)
        update(next)
      }} />
      <Choice dark={dark} label={b('fieldName')} items={fields.map(f => f.key)} value={key} change={select}
        display={id => { const entry = fields.find(f => f.key === id); return entry ? caption(entry) + ' · ' + id : id }} />
      {grant.fields && <Toggle dark={dark} label={b('includeField')} checked={grant.fields.includes(key)}
        change={include => update({ ...grant, fields: include ? [...grant.fields!, key] : grant.fields!.filter(f => f !== key) })} />}
      <Choice dark={dark} label={b('fieldAccess')} items={levels} display={b} value={grant.fieldAccess?.[key] ?? 'inherit'}
        change={next => changeLevel('fieldAccess', key, next)} />
      {field.attributes?.filter(attr => attr.open).map(attr =>
        <Choice key={attr.key} dark={dark} label={b('attributeAccess') + ' · ' + attr.key} items={levels} display={b}
          value={grant.attributeAccess?.[attr.key] ?? 'inherit'} change={next => changeLevel('attributeAccess', attr.key, next)} />)}
    </>}
  </SettingsDialog>
}
