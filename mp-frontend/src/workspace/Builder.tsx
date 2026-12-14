import { Tabs } from '@base-ui/react/tabs'
import { IconCheck, IconPlus } from '@tabler/icons-react'
import { useMutation, useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { RecordRequestError, request } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { CrmValue } from '../ui/CrmField'
import { Alert } from '../ui/feedback/Feedback'
import { FieldSet } from '../ui/field-presentation'
import { Choice, FieldEditor, TextEntry, useBuilderLabels } from './BuilderFields'
import {
  compileFields, conditionChoices, fieldKinds, fieldProblem, manager, newField, policy, receipt, review, roleScope,
  sourceFor, updatePolicy, type Definition, type DraftField, type Manager, type ObjectSummary,
  type Policy, type Publication,
} from './builder-model'
import { quiet } from './runtime'
import { objectKey } from './schema'

type Props = {
  dark: boolean
  csrfToken: string
  object?: string
  onPublished: (object: string) => void
}

const path = 'admin/metadata'
const editing = { ...quiet, staleTime: Infinity }
const reserved = ['id', 'name', 'createdAt', 'updatedAt', 'createdBy', 'updatedBy']

function Failure({ dark, error, reload }: { dark: boolean; error: unknown; reload: () => void }) {
  const { action, b, t, problem } = useBuilderLabels(dark)
  const issue = error instanceof RecordRequestError && error.issues[0]
  return <div className="grid gap-2">
    <Alert dark={dark} tone="error" title={issue ? b('invalidChange') : problem(error)}
      description={issue ? [issue.path || issue.field, issue.code].filter(Boolean).join(' · ') : undefined} />
    <div><ButtonControl appearance={action} label={t('reload')} onClick={reload} /></div>
  </div>
}

function objectLabel(item: ObjectSummary) {
  const label = item.properties?.find(field => field.path === '/settings/label')?.value
  return typeof label === 'string' && label ? label : item.key
}

export function Builder(props: Props) {
  const { dark, object } = props
  const { t, i18n, b } = useBuilderLabels(dark)
  const [selected, select] = useState(object ?? '$new')
  const [generation, reset] = useState(0)
  const reload = () => reset(value => value + 1)
  const result = useQuery({
    ...editing, queryKey: ['crm', 'builder', generation],
    queryFn: async ({ signal }) => manager.parse(await request(path, { method: 'GET' }, signal)),
  })
  const data = result.data
  const objects = new Map(data?.objects.map(item => [item.key, item]))
  const current = objects.get(selected)
  return <FieldSet usage="admin" locale={i18n.locale}>
    <section className="min-h-0 flex-1 overflow-auto p-3 sm:p-5">
      <div className="mx-auto grid max-w-4xl gap-4">
        <h1 className="text-xl font-semibold">{t('builder')}</h1>
        {result.isError ? <Failure error={result.error} dark={dark} reload={reload} /> :
          !data ? <p role="status">{t('loading')}</p> : <>
            <Choice dark={dark} label={b('object')} value={selected} change={select}
              items={['$new', ...objects.keys()]} display={key => key === '$new' ? b('newObject') : objectLabel(objects.get(key)!)} />
            {selected === '$new' ?
              <Editor {...props} key={generation} data={data} source={{}} reload={reload} /> :
              !current ? <Alert dark={dark} tone="error" title={t('denied')} /> :
                <Existing {...props} key={selected + ':' + generation} data={data} item={current} reload={reload} />}
          </>}
      </div>
    </section>
  </FieldSet>
}

type EditorProps = Props & { data: Manager; reload: () => void }

function Existing(props: EditorProps & { item: ObjectSummary }) {
  const { dark, item, data, csrfToken, reload } = props
  const { b, t } = useBuilderLabels(dark)
  const [access, showAccess] = useState(false)
  const source = useQuery({
    ...editing, enabled: item.open, queryKey: ['crm', 'builder', 'source', item.key, data.revision],
    queryFn: ({ signal }) => sourceFor(item.key, csrfToken, signal),
  })
  const acl = useQuery({
    ...editing, enabled: access, queryKey: ['crm', 'builder', 'acl', item.key, data.revision],
    queryFn: async ({ signal }) => policy.parse(await request('admin/acl/' + item.key, { method: 'GET' }, signal)),
  })
  const unavailable = !item.open || source.error instanceof RecordRequestError && source.error.status === 403
  return <Tabs.Root defaultValue="fields" onValueChange={tab => showAccess(tab === 'permissions')}>
    <Tabs.List aria-label={t('builder')} className="mb-4 flex flex-wrap gap-2 border-b border-divider pb-2">
      {['fields', 'permissions'].map(key =>
        <Tabs.Tab key={key} value={key}
          className="min-h-control-md cursor-pointer rounded-md px-3 font-medium hover:bg-elevated data-active:bg-elevated data-active:font-semibold">
          {b(key)}
        </Tabs.Tab>)}
    </Tabs.List>
    <Tabs.Panel value="fields" keepMounted>
      {unavailable ? <Alert dark={dark} tone="info" title={b('unavailable')} /> :
        source.isError ? <Failure error={source.error} dark={dark} reload={reload} /> :
        !source.data ? <p role="status">{t('loading')}</p> :
          <Editor {...props} source={source.data} />}
    </Tabs.Panel>
    <Tabs.Panel value="permissions" keepMounted>
      {acl.isError ? <Failure error={acl.error} dark={dark} reload={reload} /> :
        acl.data ? <Permissions {...props} object={item.key} base={acl.data} /> :
          access && <p role="status">{t('loading')}</p>}
    </Tabs.Panel>
  </Tabs.Root>
}

function Permissions({ dark, csrfToken, object, onPublished, base, reload }: Props & {
  object: string; base: Policy; reload: () => void
}) {
  const { b, primary } = useBuilderLabels(dark)
  const [edits, set] = useState<Record<string, string>>({})
  const save = useMutation({
    ...quiet,
    mutationFn: () => request('admin/acl/' + object, { method: 'PUT', csrfToken, body: updatePolicy(base, edits) }),
    onSuccess: () => onPublished(object),
  })
  return <form className="grid gap-4" onSubmit={event => {
    event.preventDefault()
    if (!save.isPending && Object.keys(edits).length) save.mutate()
  }}>
    <h2 className="font-semibold">{b('role')}</h2>
    <p className="text-sm text-muted">{b('roleHint')}</p>
    <div className="grid gap-3 sm:grid-cols-2">
      {['create', 'read', 'update', 'delete'].map(name => {
        const scope = roleScope(base, name)
        return scope === 'custom' ?
          <CrmValue key={name} fieldType="enum" widthUnits="full" label={b(name)} value={b('custom')} framed /> :
          <Choice key={name} dark={dark} label={b(name)} display={b} disabled={save.isPending}
            items={['none', ...base.availableScopes]} value={edits[name] ?? scope}
            change={next => {
              const changes = { ...edits, [name]: next }
              if (next === scope) delete changes[name]
              set(changes)
            }} />
      })}
    </div>
    {save.isError && <Failure error={save.error} dark={dark} reload={reload} />}
    <div><ButtonControl type="submit" appearance={primary} label={b('savePermissions')}
      disabled={!Object.keys(edits).length || save.isPending} /></div>
  </form>
}

function Editor({ data, source, item, dark, csrfToken, onPublished, reload }: EditorProps & {
  source: Definition; item?: ObjectSummary
}) {
  const { t, b, action, primary } = useBuilderLabels(dark)
  const [key, setKey] = useState(item?.key ?? '')
  const [name, setName] = useState(item ? objectLabel(item) : '')
  const [fields, setFields] = useState<DraftField[]>([])
  const [checked, check] = useState(false)
  const existing = new Set([...reserved, ...Object.keys(source.fields ?? {}), ...item?.fields?.map(f => f.key) ?? []])
  const allowed = new Set(data.fieldTypes.filter(type => type.instanceOpen).map(type => type.key))
  const types = fieldKinds.filter(type => allowed.has(type) && (!type.startsWith('relation') || !item || item.addRelations))
  const targets = !item && objectKey.safeParse(key).success ? [...data.relationTargets, key] : data.relationTargets
  const conditions = conditionChoices(source, fields)
  const keyIssue = !objectKey.safeParse(key).success ? 'invalidObject' :
    !item && data.objects.some(obj => obj.key === key) ? 'duplicate' : undefined
  const problems = fields.map(field => fieldProblem(field, fields, existing, conditions))
  const preview = useMutation({
    ...quiet,
    mutationFn: async (body: Publication) => {
      const result = review.parse(await request(path + '/preview', { method: 'POST', csrfToken, body }))
      const proposed = result.objects.find(obj => obj.key === key)
      if (!proposed || result.revision !== body.revision) throw new RecordRequestError(409)
      return { body, proposed }
    },
  })
  const publish = useMutation({
    ...quiet,
    mutationFn: async (body: Publication) => receipt.parse(await request(path, { method: 'POST', csrfToken, body })),
    onSuccess: () => onPublished(key),
  })
  const candidate = preview.data
  if (candidate) return <div className="grid gap-4 rounded-lg border border-divider bg-surface p-4">
    <h2 className="font-semibold">{b('review')}</h2>
    <div className="grid gap-2 sm:grid-cols-2">
      <CrmValue fieldType="text" widthUnits="full" label={b('name')} value={name.trim()} />
      <CrmValue fieldType="text" widthUnits="full" label={b('key')} value={key} />
    </div>
    <ul className="divide-y divide-divider">
      {candidate.proposed.fields?.map(field => {
        const added = fields.find(f => f.key === field.key)
        return <li key={field.key} className="flex flex-wrap justify-between gap-2 py-2">
          <span className="wrap-anywhere">{added ? added.label.trim() + ' · ' + field.key : field.key}</span>
          {added && <span className="text-muted">{b(added.type)}</span>}
        </li>
      })}
    </ul>
    {publish.isError && <Failure error={publish.error} dark={dark} reload={reload} />}
    <div className="flex flex-wrap justify-end gap-2">
      <ButtonControl label={t('back')} appearance={action} disabled={publish.isPending}
        onClick={() => { preview.reset(); publish.reset() }} />
      <ButtonControl label={b('publish')} leading={<IconCheck />} appearance={primary} disabled={publish.isPending}
        onClick={() => publish.mutate(candidate.body)} />
    </div>
  </div>

  return <form noValidate onSubmit={event => {
    event.preventDefault()
    check(true)
    if (preview.isPending || keyIssue || !name.trim() || problems.some(Boolean)) return
    const doc = compileFields(source, name, fields)
    preview.mutate({ revision: data.revision, objects: { [key]: doc } })
  }}>
    <fieldset disabled={preview.isPending} className="grid min-w-0 gap-4">
      <div className="grid gap-3 sm:grid-cols-2">
        <TextEntry dark={dark} label={b('name')} value={name} change={setName}
          disabled={item && !item.properties?.some(p => p.path === '/settings/label' && p.editable)}
          issue={checked && !name.trim() ? b('missingName') : undefined} />
        {item ? <CrmValue fieldType="text" widthUnits="full" label={b('key')} value={key} framed /> :
          <TextEntry dark={dark} label={b('key')} value={key} change={setKey} description={b('invalidObject')}
            issue={checked && keyIssue ? b(keyIssue) : undefined} />}
      </div>
      {!item && <p className="text-sm text-muted">{b('defaultFields')}</p>}
      {item?.fields?.length ? <div className="flex flex-wrap gap-2">
        {item.fields.map(field => <span className="rounded-md bg-elevated px-2 py-1 text-sm wrap-anywhere" key={field.key}>
          {field.key}
        </span>)}
      </div> : null}
      {fields.map((field, index) => <FieldEditor key={index} dark={dark} field={field} types={types}
        targets={targets} problem={checked ? problems[index] : undefined}
        conditions={new Map([...conditions].filter(([key]) => key !== field.key))}
        allowPipeline={!item && !fields.some(f => f !== field && f.pipeline)}
        update={patch => setFields(fields.map(f => f === field ? { ...f, ...patch } : f))}
        remove={() => setFields(fields.filter(f => f !== field))} />)}
      {preview.isError && <Failure error={preview.error} dark={dark} reload={reload} />}
      <div className="flex flex-wrap items-center justify-between gap-2">
        {(!item || item.addFields) && types.length > 0 && <ButtonControl appearance={action} leading={<IconPlus />}
          label={b('add')} onClick={() => setFields([...fields, { ...newField(), type: types[0] }])} />}
        <ButtonControl type="submit" className="ms-auto" appearance={primary} label={b('preview')} />
      </div>
    </fieldset>
  </form>
}
