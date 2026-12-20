import { Tabs } from '@base-ui/react/tabs'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useLayoutEffect, useState } from 'react'
import { z } from 'zod'
import { RecordRequestError, request } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { SettingsDialog } from '../ui/SettingsDialog'
import { ViewTab, ViewTabList } from '../ui/ViewTabs'
import { Alert, MessageDialog } from '../ui/feedback/Feedback'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { useShellLabels } from '../ui/shell/shell-labels'
import { useSettingsDraft } from './AutosaveNavigation'
import { SettingsMatrix, settingsAccess } from './SettingsMatrix'
import { AccessMatrix } from './AccessMatrix'
import { roleActions, type AccessDraft } from './access-levels'
import { Toggle, useBuilderLabels } from './BuilderFields'
import { caption, manager, managerCaptions, policy, type ObjectSummary } from './builder-model'
import { quiet, useSubject } from './runtime'
import { identityObjects } from './settings-navigation'
import { BookingExceptions } from './BookingExceptions'
import { bookingDependencies, taskManagement } from './task-management'
import { taskModuleObjects } from './task-model'
import { factoryCaptions, objectKey } from './schema'

const modules = ['crm', 'tasks']
const sections = ['settings', 'crm', 'tasks'] as const
const resource = z.record(z.string(), z.record(z.string(), z.boolean()))
const roleView = z.object({
  revision: z.string().min(1),
  definition: z.strictObject({
    objects: z.strictObject({ ownerField: z.string(), actions: z.record(z.string(), z.enum(['none', 'own', 'all'])) }),
    settings: settingsAccess, admin: resource, files: resource, deniedBookingResources: z.guid().array().optional(),
  }),
}).refine(view => roleActions.every(name => name in view.definition.objects.actions) &&
  modules.every(name => typeof view.definition.admin[name]?.read === 'boolean'))
const inspection = roleView.safeExtend({
  roleId: z.guid(),
  policies: z.record(objectKey, policy.pick({ ownerField: true, groupField: true, grants: true, availableScopes: true })),
}).refine(view => Object.values(view.policies).every(item => item.grants.every(grant => grant.roleId === view.roleId)))
type Inspection = z.infer<typeof inspection>
type Props = {
  id: string; title: string; roleKey: string; dark: boolean; csrfToken: string; close: () => void; readOnly: boolean
}

export function RolePermissions(props: Props) {
  const { id, dark, roleKey, close } = props
  const { t, i18n } = useBuilderLabels(dark)
  const subject = useSubject()
  const path = 'admin/acl/roles/' + roleKey
  const title = i18n._('identity.permissions') + ' · ' + props.title
  const [generation, reset] = useState(0)
  const reload = () => reset(value => value + 1)
  const result = useQuery({
    ...quiet, queryKey: ['crm', 'role-inspection', subject, id, roleKey, generation],
    staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false,
    queryFn: async ({ signal }) => {
      const current = inspection.parse(await request(path, { method: 'GET' }, signal))
      if (current.roleId !== id) throw new RecordRequestError(409)
      return current
    },
  })
  if (!result.data || result.error instanceof RecordRequestError && [403, 404].includes(result.error.status)) return <SettingsDialog dark={dark} fullScreen title={title} onClose={close}>
    {result.isError ? <Failure dark={dark} error={result.error} reload={reload} /> : <ShellLoading>{t('loading')}</ShellLoading>}
  </SettingsDialog>
  return <RoleEditor {...props} key={generation} title={title} initial={result.data} path={path} reload={reload} />
}

function RoleEditor({ dark, title, close, initial, readOnly: delegated, roleKey, csrfToken, path, reload }: Props & {
  initial: Inspection; path: string; reload: () => void
}) {
  const { t, i18n, b, primary } = useBuilderLabels(dark)
  const readOnly = delegated || roleKey === 'general'
  const label = useShellLabels(i18n.locale === 'ru' ? 'ru' : 'en')
  const client = useQueryClient()
  const subject = useSubject()
  const [section, select] = useState('settings')
  // A background refresh must never attach a new revision to an older draft.
  const [snapshot, setSnapshot] = useState(initial)
  // Delegated readers only need their authorized projection. Fields for the
  // administrator's rule editor must belong to the same catalog revision.
  const objects = useQuery({
    ...quiet, enabled: !delegated && !!Object.keys(snapshot.policies).length, staleTime: Infinity,
    queryKey: ['crm', 'role-objects', subject, snapshot.revision],
    queryFn: async ({ signal }) => {
      const result = manager.parse(await request('admin/metadata', { method: 'GET' }, signal))
      if (result.revision !== snapshot.revision) throw new RecordRequestError(409)
      return result
    },
    select: data => managerCaptions(data, i18n.locale).objects,
  })
  const [definition, set] = useState(snapshot.definition)
  const [discard, prompt] = useState(false)
  const [drafts, setDrafts] = useState<Record<string, AccessDraft>>({})
  const policies = Object.fromEntries(Object.entries(drafts)
    .filter(([key, draft]) => JSON.stringify(draft.grants) !== JSON.stringify(snapshot.policies[key].grants))
    .map(([key, draft]) => [key, draft.grants]))
  bookingDependencies(snapshot.roleId, snapshot.policies, policies)
  const edited = Object.keys(policies).length > 0
  const dirty = edited || JSON.stringify(definition) !== JSON.stringify(snapshot.definition)
  function change(object: string, draft: AccessDraft) {
    setDrafts(current => ({ ...current, [object]: draft }))
  }
  const save = useMutation({
    ...quiet,
    mutationFn: () => request(path, { method: 'PUT', csrfToken, body: { revision: snapshot.revision, definition, ...edited && { policies } } }),
    onSuccess: () => {
      close()
      void client.invalidateQueries({ queryKey: ['crm'] })
    },
  })
  const changed = snapshot.revision !== initial.revision && !save.isPending
  useLayoutEffect(() => {
    if (!changed || dirty) return
    setSnapshot(initial)
    set(initial.definition)
    setDrafts({})
  }, [changed, dirty, initial])
  const locked = readOnly || save.isPending
  const conflict = changed || save.error instanceof RecordRequestError && save.error.status === 409
  // Browser history goes through the workspace's dirty-form confirmation.
  // The editor's own arrow and Escape use the standard dialog confirmation.
  useSettingsDraft(dirty, save.isPending)
  return <SettingsDialog dark={dark} title={title} onClose={close} busy={save.isPending} dirty={dirty} fullScreen
    actions={!readOnly && <ButtonControl appearance={primary} label={b('save')} onClick={() => save.mutate()}
      disabled={!dirty || locked || conflict} />}>
    <Tabs.Root value={section} className="@container grid min-w-0 grid-cols-1 gap-3" onValueChange={select}>
      <ViewTabList label={title} variant="pill" dark={dark}>
        {sections.map(name => <ViewTab key={name} value={name} name={label(name)} active={section === name} />)}
      </ViewTabList>
      {sections.map(name => <Tabs.Panel key={name} value={name} className="grid min-w-0 gap-4">
        {name === 'settings' ?
          <SettingsMatrix dark={dark} definition={definition} change={locked ? undefined :
            next => set({ ...definition, ...next })} /> :
          <Toggle dark={dark} label={i18n._('identity.' + name)} disabled={locked}
            checked={definition.admin[name].read}
            change={read => set({ ...definition, admin: { ...definition.admin, [name]: { ...definition.admin[name], read } } })} />}
        {name === section && (objects.isError &&
          !(objects.data && objects.error instanceof RecordRequestError && objects.error.status === 409) ?
          <Failure dark={dark} error={objects.error} reload={() => dirty ? prompt(true) : reload()} /> :
          objects.isLoading ? <ShellLoading>{t('loading')}</ShellLoading> :
          <RoleObjects dark={dark} section={name} snapshot={snapshot} drafts={drafts} objects={objects.data}
            csrfToken={csrfToken} denied={definition.deniedBookingResources ?? []}
            changeDenied={locked ? undefined : ids => set({ ...definition, deniedBookingResources: ids.length ? ids : undefined })}
            change={locked ? undefined : change} />)}
      </Tabs.Panel>)}
    </Tabs.Root>
    {(save.isError || changed) && <Failure dark={dark} error={changed ? new RecordRequestError(409) : save.error} reload={() => prompt(true)} />}
    {discard && <MessageDialog open dark={dark} tone="warning" size="md" title={b('discardTitle')}
      cancelLabel={t('cancel')} onClose={() => prompt(false)}
      confirm={{ label: b('discard'), onClick: reload }} />}
  </SettingsDialog>
}

function Failure({ dark, error, reload }: { dark: boolean; reload: () => void; error: unknown }) {
  const { t, i18n, action, problem } = useBuilderLabels(dark)
  return <div className="grid gap-2">
    <Alert dark={dark} tone="error" title={error instanceof RecordRequestError && error.status === 400
      ? i18n._('identity.invalid') : problem(error)} />
    <div><ButtonControl label={t('reload')} appearance={action} onClick={reload} /></div>
  </div>
}

function RoleObjects({ dark, section, snapshot, drafts, change, objects, csrfToken, denied, changeDenied }: {
  csrfToken: string; denied: string[]; changeDenied?: (ids: string[]) => void
  dark: boolean; section: typeof sections[number]; snapshot: Inspection; drafts: Record<string, AccessDraft>
  change?: (object: string, draft: AccessDraft) => void; objects?: ObjectSummary[]
}) {
  const { b, i18n } = useBuilderLabels(dark)
  const keys = Object.keys(snapshot.policies).filter(key =>
    (identityObjects.has(key) ? 'settings' : taskModuleObjects.has(key) ? 'tasks' : 'crm') === section).sort()
  if (!keys.length) return section === 'settings' ? null : <p>{i18n._('identity.empty')}</p>
  const items = new Map(objects?.map(item => [item.key, item]))
  const management = section === 'tasks' ? taskManagement(snapshot.roleId, snapshot.policies, drafts, name =>
    name === 'TaskList' || name === 'TaskFolder' || name === 'Booking' ? i18n._('identity.matrix.' + name) :
      factoryCaptions(name, i18n.locale)?.pluralLabel || name, change).map(row => ({
    ...row, details: row.key === 'Booking' && <BookingExceptions dark={dark} csrfToken={csrfToken} enabled={row.enabled}
      denied={denied} change={changeDenied} />,
  })) : undefined
  const records = section === 'tasks' ? keys.filter(key => key === 'Task') : keys
  return <AccessMatrix dark={dark} heading={b('object')} management={management} rows={records.map(object => {
    const item = items.get(object)
    const policy = snapshot.policies[object]
    return {
      key: object, role: snapshot.roleId, object, item, baseline: drafts[object]?.baseline ?? policy.grants,
      name: item ? caption(item) : factoryCaptions(object, i18n.locale)?.label || object,
      policy: { ...policy, grants: drafts[object]?.grants ?? policy.grants },
      change: change && (next => change(object, next)),
    }
  })} />
}
