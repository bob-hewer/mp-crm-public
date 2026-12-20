import { useMutation, useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { z } from 'zod'
import { RecordRequestError, request } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { Alert } from '../ui/feedback/Feedback'
import { SettingsDialog, useDialogChanges } from '../ui/SettingsDialog'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { useIntegrationCatalog, useIntegrationLabels } from './Memberships'
import { BindingSources, Entry, inspectorGrid, Toggle, useWorkflowLabels } from './WorkflowFields'
import { DirectRequestFields } from './WorkflowRequest'
import { WorkflowTriggerSettings } from './WorkflowTriggerSettings'
import { referenceLabels, workflowIssueLabel } from './workflow-labels'
import { availableReferences, outgoingSettings, triggerKind, type Definition } from './workflow-model'
import { quiet, type Screen, useSubject } from './runtime'
import type { CatalogItem } from './schema'

export const outgoingPath = 'admin/outgoing'
const stored = outgoingSettings.extend({ id: z.guid(), revision: z.int().positive() })
type Settings = z.infer<typeof outgoingSettings>
type Props = Pick<Screen, 'dark' | 'csrfToken'> & {
  id?: string; origins: string[]; close: () => void; saved: () => void
}

export function OutgoingEditor(props: Props) {
  const { id, dark, close } = props
  const { t, text, problem } = useIntegrationLabels(dark)
  const catalog = useIntegrationCatalog()
  const subject = useSubject()
  const result = useQuery({
    ...quiet, enabled: !!id, queryKey: ['crm', outgoingPath, subject, id],
    queryFn: async ({ signal }) => stored.parse(await request(outgoingPath + '/' + id, { method: 'GET' }, signal)),
  })
  const title = text(id ? 'editRule' : 'newRule')
  const objects = catalog.data?.items.filter(item => item.object !== 'User' && item.actions.includes('read')) ?? []
  const error = catalog.error ?? result.error
  if (error || catalog.isPending || id && result.isPending || !objects.length) {
    return <SettingsDialog title={title} dark={dark} onClose={close}>
      {error ? <Alert tone="error" dark={dark} title={problem(error)} /> :
        catalog.isPending || id && result.isPending ? <ShellLoading>{t('loading')}</ShellLoading> :
          <Alert tone="warning" dark={dark} title={t('denied')} />}
    </SettingsDialog>
  }
  return <RuleForm {...props} objects={objects.map(item => ({ ...item, label: item.label || item.object }))} title={title} savedRule={result.data} />
}

function RuleForm({ id, title, origins, dark, csrfToken, objects, close, saved, savedRule }: Props & {
  title: string; objects: CatalogItem[]; savedRule?: z.infer<typeof stored>
}) {
  const { text, action, primary, t, problem } = useIntegrationLabels(dark)
  const { w } = useWorkflowLabels(dark)
  const [revision] = useState(savedRule?.revision)
  const [rule, set] = useState<Settings>(() => {
    if (savedRule) {
      const { id: _, revision: __, ...settings } = savedRule
      return settings
    }
    return {
      label: '', object: objects[0].object, active: true, scope: 'record', trigger: { events: ['create'] },
      http: { method: 'POST', origin: origins[0], url: { literal: '' }, bodyMode: 'none' },
    }
  })
  const dirty = useDialogChanges(rule)
  const patch = (change: Partial<Settings>) => set(current => ({ ...current, ...change }))
  const { http, label, object, trigger, scope } = rule
  const definition: Definition = { label, object, trigger, scope, start: '', nodes: {} }
  const [source, select] = useState(triggerKind(definition))
  const kinds = new Map([['context.actor', 'uuid'], ['context.id', 'uuid'], ['context.version', 'integer'],
    ['context.from', 'text'], ['context.to', 'text']])
  const keys = availableReferences(definition, '')
  const labels = referenceLabels(definition, '', keys, w)
  const save = useMutation({
    ...quiet, mutationFn: async () => {
      const body = z.encode(outgoingSettings, { ...rule, label: label.trim() })
      await request(outgoingPath + (id ? '/' + id : ''), { method: id ? 'PUT' : 'POST', csrfToken, body: { ...body, revision } })
    },
    onSuccess: saved,
  })
  const url = http.url && 'literal' in http.url ? http.url.literal : ''
  const valid = label.trim() && objects.some(item => item.object === object) && http.origin && origins.includes(http.origin) &&
    (rule.keepURL || !!url && !/[?#\s\\]/.test(url) && (/^\/(?!\/)/.test(url) || url === http.origin || url.startsWith(http.origin + '/'))) &&
    (http.bodyMode !== 'fields' || !!http.bodyFields?.length) && (http.bodyMode !== 'raw' || !!http.rawBody)
  function replace(property: 'keepURL' | 'keepBody' | 'keepHeaders', caption: string) {
    if (!rule[property]) return
    return <div className="col-span-full! flex flex-wrap items-center gap-2">
      <ButtonControl appearance={action} label={text(caption)} onClick={() => patch(property === 'keepURL'
        ? { keepURL: undefined, keepHeaders: undefined, keepBody: undefined, http: { ...http, url: { literal: '' } } }
        : { [property]: undefined })} />
      <span className="text-sm text-muted">{text(property === 'keepURL' && (rule.keepBody || rule.keepHeaders) ? 'replacePrivate' : 'hiddenValue')}</span>
    </div>
  }
  const issue = save.error instanceof RecordRequestError ? save.error.workflowIssue : undefined
  return <SettingsDialog title={title} dark={dark} wide busy={save.isPending} dirty={dirty} onClose={close}
    cancelLabel={t('cancel')} onSubmit={() => { if (valid) save.mutate() }}
    actions={<ButtonControl type="submit" label={w('save')} disabled={!valid} appearance={primary} />}>
    <div className="@container/inspector grid gap-2">
      <Toggle dark={dark} label={text('active')} value={rule.active} change={active => patch({ active })} />
      <h3 className="font-semibold">{w('triggerSettings')}</h3>
      <WorkflowTriggerSettings outgoing dark={dark} csrfToken={csrfToken} items={objects} current="" value={definition}
        canRead={false} editAction={false} source={source} selectSource={select} change={d => patch({
          label: d.label, object: d.object, scope: d.scope, trigger: d.trigger ?? {},
          ...d.object !== object && http.bodyFields ? { http: { ...http, bodyFields: [] } } : {},
        })} />
      <h3 className="font-semibold">{w('http')}</h3>
      <BindingSources value={{ keys, labels, kinds }}>
        <div className={inspectorGrid}>
          <DirectRequestFields dark={dark} definition={definition} node={{ kind: 'http', http }} kinds={kinds} allowed={origins}
            edit={change => { if (change.http) patch({ http: change.http }) }} fixed={{
              savedURL: rule.keepURL,
              url: replace('keepURL', 'replaceURL') ?? <Entry dark={dark} label={w('httpURL')} required value={url} maxLength={2048}
                change={literal => patch({ http: { ...http, url: { literal } } })} />,
              body: replace('keepBody', 'replaceBody'), headers: replace('keepHeaders', 'replaceHeaders'),
            }} />
        </div>
      </BindingSources>
    </div>
    {save.isError && <Alert tone="error" dark={dark} title={issue?.input ? workflowIssueLabel(issue.input, w)
      : save.error instanceof RecordRequestError && save.error.status === 400 ? text('invalid') : problem(save.error)} />}
  </SettingsDialog>
}
