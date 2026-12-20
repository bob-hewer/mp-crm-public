import { IconSettings } from '@tabler/icons-react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { RecordRequestError, request } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { CrmValue } from '../ui/CrmField'
import { SettingsDialog, SettingsDialogActions } from '../ui/SettingsDialog'
import { Alert, MessageDialog } from '../ui/feedback/Feedback'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { Choice, Toggle, useBuilderLabels } from './BuilderFields'
import { AccessMatrix } from './AccessMatrix'
import { useRoleOptions } from './builder-access'
import { caption, policy, roleScope, type FieldSummary, type Grant, type ObjectSummary, type Policy } from './builder-model'
import { canAssign, effectiveScope, operation, roleActions, type AccessDraft, type GrantPolicy } from './access-levels'
import { quiet, useSubject } from './runtime'

export type AccessSource = {
  item: ObjectSummary; revision: string; onPublished: (key: string) => void | Promise<void>
}
type Props = AccessSource & {
  dark: boolean; csrfToken: string; field?: FieldSummary
  onDirty: (dirty: boolean) => void; onSaving: (pending: boolean) => void
}

export function Permissions({ dark, csrfToken, item, revision, field, onPublished, onDirty, onSaving }: Props) {
  const { t, b, primary, action, problem } = useBuilderLabels(dark)
  const subject = useSubject()
  const client = useQueryClient()
  const path = 'admin/acl/' + item.key
  const acl = useQuery({
    ...quiet, staleTime: Infinity, queryKey: ['crm', 'builder', 'acl', subject, item.key, revision],
    queryFn: async ({ signal }) => policy.parse(await request(path, { method: 'GET' }, signal)),
  })
  const { roles, names } = useRoleOptions(csrfToken)
  // Keep both the grants and their field metadata pinned to the original
  // revision during a refresh. A full replacement cannot be rebased silently.
  const [changes, setDraft] = useState<{ base: Policy; item: ObjectSummary; field?: FieldSummary; draft: AccessDraft }>()
  const [discard, prompt] = useState(false)
  const base = changes?.base ?? acl.data
  const draft = changes ? { ...changes.base, grants: changes.draft.grants } : base
  const save = useMutation({
    ...quiet,
    onMutate: () => onSaving(true),
    mutationFn: (body: Policy) => request(path, { method: 'PUT', csrfToken, body }),
    onSuccess: async () => {
      await onPublished(item.key)
      setDraft(undefined)
      onDirty(false)
    },
    onSettled: () => onSaving(false),
  })
  const changed = base && (base.revision !== revision || acl.data && base.revision !== acl.data.revision)
  const conflict = changed || save.error instanceof RecordRequestError && save.error.status === 409
  function change(next: AccessDraft) {
    if (!base || save.isPending) return
    const dirty = JSON.stringify(next.grants) !== JSON.stringify(base.grants)
    setDraft(dirty ? { base, item: changes?.item ?? item, field: changes?.field ?? field, draft: next } : undefined)
    onDirty(dirty)
  }
  function reload() {
    prompt(false)
    setDraft(undefined)
    onDirty(false)
    save.reset()
    void client.invalidateQueries({ queryKey: ['crm', 'builder'] })
    void roles.refetch()
  }
  const error = !save.isPending && (conflict || save.isError || acl.isError) && <div className="grid gap-2">
    <Alert dark={dark} tone="error" title={conflict ? t('conflict') : problem(save.error ?? acl.error)} />
    <div><ButtonControl appearance={action} label={t('reload')} onClick={() => changes ? prompt(true) : reload()} /></div>
  </div>
  if (!base || !draft || !changes && changed) return error || <ShellLoading>{t('loading')}</ShellLoading>
  const choices = new Set([base.defaultRoleId, ...Object.keys(names)])
  return <section className="grid min-w-0 gap-4">
    <fieldset className="grid min-w-0 gap-4" disabled={save.isPending}>
      <AccessMatrix dark={dark} heading={b('pickRole')} emptyLabel={b('noRoles')} field={changes?.field ?? field} rows={[...choices].map(role => ({
        key: role, role, object: item.key, item: changes?.item ?? item, policy: draft, baseline: changes?.draft.baseline ?? base.grants,
        name: names[role] ?? b('role'), change: role === base.defaultRoleId ? undefined : change,
      }))} />
      {roles.hasNextPage && <div><ButtonControl label={b('moreRoles')} appearance={action} disabled={roles.isFetching}
        onClick={() => void roles.fetchNextPage()} /></div>}
      {roles.isError && <div className="flex items-center gap-2">
        <Alert dark={dark} tone="warning" title={b('roleLoadFailed')} />
        <ButtonControl appearance={action} label={t('retry')} onClick={() => void roles.refetch()} />
      </div>}
    </fieldset>
    {error}
    {discard && <MessageDialog open dark={dark} tone="warning" title={b('discardTitle')}
      cancelLabel={t('cancel')} onClose={() => prompt(false)}
      confirm={{ label: b('discard'), onClick: reload }} />}
    <SettingsDialogActions>
      <div className="flex flex-wrap justify-end gap-2">
        {!field && <ButtonControl appearance={action} label={t('cancel')} onClick={() => prompt(true)}
          disabled={!changes || save.isPending} />}
        <ButtonControl appearance={primary} label={b('save')} onClick={() => save.mutate(draft)}
          disabled={!changes || save.isPending || !!conflict} />
      </div>
    </SettingsDialogActions>
  </section>
}

export function RoleGrantFields({ dark, item, role, draft, change }: {
  dark: boolean; item: ObjectSummary; role: string; draft: GrantPolicy; change?: (grants: Grant[]) => void
}) {
  const { b, action } = useBuilderLabels(dark)
  const [editing, edit] = useState<string>()
  return <>
    {change && <p className="text-sm text-muted">{b('roleHint')}</p>}
    <div className="grid gap-3 sm:grid-cols-2">
      {roleActions.map(name => {
        if (name === 'assign' && !canAssign(draft, item)) {
          return <CrmValue key={name} fieldType="enum" widthUnits="full" label={b(name)} value="—" framed />
        }
        const { enabled, value } = operation(draft, role, name)
        if (!enabled || !change) {
          return <CrmValue key={name} fieldType="enum" widthUnits="full" label={b(name)} value={b(value)} framed />
        }
        const scope = roleScope(draft, name, role)
        const scopes = name === 'protected_fields' ? ['all'] : draft.availableScopes
        return <div key={name} className="flex min-w-0 items-end gap-1">
          <div className="min-w-0 flex-1">{scope === 'custom' ?
            <CrmValue fieldType="enum" widthUnits="full" label={b(name)} value={b('custom')} framed /> :
            <Choice dark={dark} label={b(name)} display={key => b(effectiveScope(draft, key))} items={['none', ...scopes]} value={scope}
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
    {editing && change && <GrantRules dark={dark} item={item} role={role} name={editing} policy={draft} close={() => edit(undefined)}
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
  const display = (key: string) => b(effectiveScope(policy, key))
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
    <Choice label={b('scope')} dark={dark} items={policy.availableScopes} value={scope} display={display} change={choose} />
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
      <Choice dark={dark} label={b('fieldAccess')} items={levels} display={display} value={grant.fieldAccess?.[key] ?? 'inherit'}
        change={next => changeLevel('fieldAccess', key, next)} />
      {field.attributes?.filter(attr => attr.open).map(attr =>
        <Choice key={attr.key} dark={dark} label={b('attributeAccess') + ' · ' + attr.key} items={levels} display={display}
          value={grant.attributeAccess?.[attr.key] ?? 'inherit'} change={next => changeLevel('attributeAccess', attr.key, next)} />)}
    </>}
  </SettingsDialog>
}
