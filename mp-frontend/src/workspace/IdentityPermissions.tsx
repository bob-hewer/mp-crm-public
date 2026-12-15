import { Tabs } from '@base-ui/react/tabs'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { z } from 'zod'
import { RecordRequestError, request } from '../records'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { Modal } from '../ui/Modal'
import { CheckboxControl } from '../ui/ValueControls'
import { ViewTab, ViewTabList } from '../ui/ViewTabs'
import { Alert, MessageDialog } from '../ui/feedback/Feedback'
import { FieldSet } from '../ui/field-presentation'
import { Permissions, roleActions } from './BuilderAccess'
import { Choice, TextEntry, useBuilderLabels } from './BuilderFields'
import { caption, manager, policy, type ObjectSummary } from './builder-model'
import { quiet } from './runtime'

const resource = z.record(z.string(), z.record(z.string(), z.boolean()))
const roleView = z.object({
  revision: z.string().min(1),
  definition: z.strictObject({
    objects: z.strictObject({ ownerField: z.string(), actions: z.record(z.string(), z.enum(['none', 'own', 'all'])) }),
    admin: resource, files: resource,
  }),
}).refine(view => roleActions.every(name => name in view.definition.objects.actions))
const editing = { ...quiet, staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false }
const sections = ['defaults', 'overrides']
type Props = {
  id: string; title: string; roleKey: string; dark: boolean; csrfToken: string; close: () => void
}
type Editor = Props & {
  onDirty: (next: boolean) => void; onSaving: (next: boolean) => void; onPublished: () => void; reload: () => void
}

export function RolePermissions(props: Props) {
  const { dark, close, title } = props
  const { i18n, b, t } = useBuilderLabels(dark)
  const text = (key: string) => i18n._('identity.' + key)
  const client = useQueryClient()
  const [section, select] = useState('defaults')
  const [object, choose] = useState('')
  const [generation, reset] = useState(0)
  const [dirty, changed] = useState(false)
  const [saving, busy] = useState(false)
  const [pending, prompt] = useState<() => void>()
  function leave(next: () => void) {
    if (saving) return
    if (dirty) prompt(() => next)
    else next()
  }
  useEffect(() => {
    if (!dirty && !saving) return
    const warn = (event: BeforeUnloadEvent) => event.preventDefault()
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [dirty, saving])
  const editor = {
    ...props, onDirty: changed, onSaving: busy, reload: () => leave(() => reset(value => value + 1)),
    onPublished: () => {
      changed(false)
      close()
      void client.invalidateQueries({ queryKey: ['crm'] })
    },
  }
  return <Modal title={text('permissions')} open onClose={() => leave(close)}>
    <FieldSet usage="admin" locale={i18n.locale}>
      <section className="grid max-h-[90dvh] w-3xl max-w-full grid-cols-1 gap-3 overflow-auto p-4">
        <h2 className="font-semibold wrap-anywhere">{text('permissions')} · {title}</h2>
        <Tabs.Root value={section} className="@container grid min-w-0 grid-cols-1 gap-3"
          onValueChange={value => { if (section !== value) leave(() => select(value)) }}>
          <ViewTabList label={text('permissions')} variant="pill" dark={dark}>
            {sections.map(name => <ViewTab key={name} value={name} name={text(name)} active={section === name} />)}
          </ViewTabList>
          <Tabs.Panel value="defaults">
            {section === 'defaults' && <RoleDefaults {...editor} key={generation} generation={generation} />}
          </Tabs.Panel>
          <Tabs.Panel value="overrides">
            {section === 'overrides' && <RoleObjects {...editor} key={generation} generation={generation}
              object={object} saving={saving} choose={key => leave(() => choose(key))} />}
          </Tabs.Panel>
        </Tabs.Root>
        <footer className="flex justify-end">
          <ButtonControl label={t('close')} disabled={saving} appearance={dialogSecondary(dark)} onClick={() => leave(close)} />
        </footer>
        {pending && <MessageDialog open dark={dark} tone="warning" size="md" title={b('discardTitle')}
          cancelLabel={t('cancel')} onClose={() => prompt(undefined)}
          confirm={{ label: b('discard'), onClick: () => { changed(false); prompt(undefined); pending() } }} />}
      </section>
    </FieldSet>
  </Modal>
}

function Failure({ dark, error, reload }: Pick<Editor, 'dark' | 'reload'> & { error: unknown }) {
  const { t, i18n, action, problem } = useBuilderLabels(dark)
  return <div className="grid gap-2">
    <Alert dark={dark} tone="error" title={error instanceof RecordRequestError && error.status === 400
      ? i18n._('identity.invalid') : problem(error)} />
    <div><ButtonControl label={t('reload')} appearance={action} onClick={reload} /></div>
  </div>
}

function RoleDefaults(props: Editor & { generation: number }) {
  const { t } = useBuilderLabels(props.dark)
  const path = 'admin/acl/roles/' + props.roleKey
  const result = useQuery({
    ...editing, queryKey: ['crm', 'role-definition', props.roleKey, props.generation],
    queryFn: async ({ signal }) => roleView.parse(await request(path, { method: 'GET' }, signal)),
  })
  if (result.isError) return <Failure {...props} error={result.error} />
  if (!result.data) return <p role="status">{t('loading')}</p>
  return <TemplateForm {...props} base={result.data} path={path} />
}

function TemplateForm({ base, path, dark, csrfToken, onDirty, onSaving, onPublished, reload }: Editor & {
  base: z.infer<typeof roleView>; path: string
}) {
  const { i18n, b, primary, action } = useBuilderLabels(dark)
  const text = (key: string) => i18n._('identity.' + key)
  // A background catalog refresh must never attach a new revision to an older draft.
  const [snapshot] = useState(base)
  const [definition, set] = useState(snapshot.definition)
  const { objects } = definition
  const invalid = !/^[a-z][A-Za-z0-9]{0,127}$/.test(objects.ownerField)
  const baseline = JSON.stringify(snapshot.definition)
  const change = (next: typeof definition) => {
    set(next)
    onDirty(JSON.stringify(next) !== baseline)
  }
  const save = useMutation({
    ...quiet,
    mutationFn: () => request(path, { method: 'PUT', csrfToken, body: { revision: snapshot.revision, definition } }),
    onMutate: () => onSaving(true),
    onSuccess: onPublished,
    onSettled: () => onSaving(false),
  })
  // The installed role can contain additional named resources. Keep its
  // complete maps, including disabled operations, when changing one flag.
  const resourceKeys = ['crm', 'tasks', 'actions', 'apiKeys', 'jobs', 'metadata', 'storage', 'backups', 'files', 'logs',
    'audit', 'automations', 'triggers', 'webhooks']
  return <div className="grid gap-3">
    <p className="text-sm text-muted">{text('hint')}</p>
    <fieldset className="grid min-w-0 gap-4" disabled={save.isPending}>
      <section className="grid gap-2">
        <h3 className="font-semibold">{text('objects')}</h3>
        <TextEntry dark={dark} label={b('ownerField')} value={objects.ownerField} issue={invalid ? b('invalidField') : undefined}
          change={ownerField => change({ ...definition, objects: { ...objects, ownerField } })} />
        <div className="grid gap-2 sm:grid-cols-2">
          {roleActions.map(name => <Choice dark={dark} key={name} label={b(name)} display={b}
            items={name === 'protected_fields' ? ['none', 'all'] : ['none', 'own', 'all']} value={objects.actions[name]}
            change={next => {
              if (next !== 'none' && next !== 'own' && next !== 'all') return
              change({ ...definition, objects: { ...objects, actions: { ...objects.actions, [name]: next } } })
            }} />)}
        </div>
      </section>
      {(['admin', 'files'] as const).map(space => <section key={space} className="grid gap-2">
        <h3 className="font-semibold">{text(space === 'files' ? 'storage' : 'admin')}</h3>
        {Object.entries(definition[space]).map(([key, operations]) =>
          <div className="grid gap-2 sm:grid-cols-2" key={key}>
            {Object.entries(operations).map(([name, checked]) => <CheckboxControl key={name} appearance={action}
              label={(roleActions.includes(name) ? b(name) : name) + ' · ' + (resourceKeys.includes(key) ? text(key) : key)}
              checked={checked} disabled={save.isPending}
              onCheckedChange={enabled => change({ ...definition, [space]: {
                ...definition[space], [key]: { ...operations, [name]: enabled },
              } })} />)}
          </div>)}
      </section>)}
    </fieldset>
    {save.isError && <Failure dark={dark} error={save.error} reload={reload} />}
    <div><ButtonControl label={b('savePermissions')} appearance={primary} onClick={() => save.mutate()}
      disabled={save.isPending || invalid || JSON.stringify(definition) === baseline ||
        save.error instanceof RecordRequestError && save.error.status === 409} /></div>
  </div>
}

function RoleObjects(props: Editor & { generation: number; object: string; choose: (key: string) => void; saving: boolean }) {
  const { dark, object, generation, choose, saving } = props
  const { i18n, b, t } = useBuilderLabels(dark)
  const result = useQuery({
    ...editing, queryKey: ['crm', 'role-objects', generation],
    queryFn: async ({ signal }) => manager.parse(await request('admin/metadata', { method: 'GET' }, signal)),
  })
  if (result.isError) return <Failure {...props} error={result.error} />
  if (!result.data) return <p role="status">{t('loading')}</p>
  const { objects, revision } = result.data
  const item = objects.find(item => item.key === object) ?? objects[0]
  if (!item) return <p>{i18n._('identity.empty')}</p>
  const labels = Object.fromEntries(objects.map(entry => [entry.key, caption(entry)]))
  return <div className="grid gap-3">
    <Choice dark={dark} label={b('object')} items={Object.keys(labels)} display={key => labels[key]} value={item.key}
      disabled={saving} change={choose} />
    <p className="text-sm text-muted">{i18n._('identity.objectHint')}</p>
    <ObjectPolicy {...props} key={props.id + ':' + item.key} item={item} revision={revision} />
  </div>
}

function ObjectPolicy(props: Editor & { item: ObjectSummary; revision: string }) {
  const { t } = useBuilderLabels(props.dark)
  const { item, revision } = props
  const result = useQuery({
    ...editing, queryKey: ['crm', 'role-policy', item.key, revision],
    queryFn: async ({ signal }) => {
      const current = policy.parse(await request('admin/acl/' + item.key, { method: 'GET' }, signal))
      if (current.revision !== revision) throw new RecordRequestError(409)
      return current
    },
  })
  if (result.isError) return <Failure {...props} error={result.error} />
  if (!result.data) return <p role="status">{t('loading')}</p>
  return <Permissions {...props} fixedRole={props.id} base={result.data} />
}
