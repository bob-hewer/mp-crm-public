import { IconPlus, IconTrash } from '@tabler/icons-react'
import { useQuery } from '@tanstack/react-query'
import { useState, type ReactNode } from 'react'
import { z } from 'zod'
import { request, RecordRequestError } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { CrmField } from '../ui/CrmField'
import { NumberControl } from '../ui/ValueControls'
import { Alert } from '../ui/feedback/Feedback'
import { Choice } from './BuilderFields'
import { quiet, useSubject } from './runtime'
import { TypedBinding } from './WorkflowComparison'
import { BindingField, Bindings, Entry, Multiple, TemplateField, Toggle, useObjectFields, useWorkflowLabels } from './WorkflowFields'
import { WorkflowIntegration } from './WorkflowIntegration'
import { label } from './schema'
import { httpMethods, httpPeriods, maxHTTPBatchSize, maxHTTPRequests, splitTrigger, type Definition, type Step } from './workflow-model'

type Props = {
  dark: boolean; node: Step; edit: (patch: Partial<Step>) => void
  definition: Pick<Definition, 'object' | 'scope' | 'placements' | 'trigger' | 'actionKey'>
  kinds: ReadonlyMap<string, string>
}
type Options = NonNullable<Step['http']>
type Entries = NonNullable<Options['bodyEntries']>
const policy = z.strictObject({ origins: z.string().array() })

const requestHeaders = ['Accept-Language', 'Content-Language', 'X-Correlation-ID', 'X-Request-ID']

function RequestDelivery({ dark, node, edit, definition }: Props) {
  const { w } = useWorkflowLabels(dark)
  const batch = node.http?.batchSize
  const automatic = automaticBody(node.http?.bodyMode)
  const resize = (batchSize?: number) => edit({ http: { ...node.http, batchSize } })
  const rate = node.http?.rateLimit
  const update = (rateLimit: Options['rateLimit']) => edit({ http: { ...node.http, rateLimit } })
  return <section className="col-span-full! grid min-w-0 gap-2" aria-label={w('httpDelivery')}>
    <h3 className="font-semibold">{w('httpDelivery')}</h3>
    <Toggle dark={dark} label={w('httpBatch')} value={!!batch} disabled={!automatic}
      change={active => resize(active ? 10 : undefined)} />
    {!automatic && <p className="text-sm text-muted">{w('httpBatchRequiresRecord')}</p>}
    {batch && <>
      <CrmField standalone dark={dark} fieldType="integer" widthUnits="full" label={w('httpBatchSize')}>
        {control => <NumberControl {...control} min={1} max={maxHTTPBatchSize} step={1} value={batch}
          decrease={w('decrease')} increase={w('increase')}
          onValueChange={value => resize(value ?? 1)} />}
      </CrmField>
      <p className="text-sm text-muted">{w('httpBatchHelp')}</p>
    </>}
    {automatic && definition.scope === 'selection' && node.http?.method &&
      <p className="text-sm text-muted">{w('httpSelectionResult')}</p>}
    <Toggle dark={dark} label={w('httpRateLimit')} value={!!rate}
      change={active => update(active ? { requests: 1, period: 'second' } : undefined)} />
    {rate && <>
      <div className="grid min-w-0 gap-2 @min-[360px]/inspector:grid-cols-2">
        <CrmField standalone dark={dark} fieldType="integer" widthUnits="full" label={w('httpRequests')}>
          {control => <NumberControl {...control} min={1} max={maxHTTPRequests} step={1} value={rate.requests}
            decrease={w('decrease')} increase={w('increase')}
            onValueChange={requests => update({ ...rate, requests: requests ?? 1 })} />}
        </CrmField>
        <Choice dark={dark} label={w('httpPeriod')} items={httpPeriods.options} value={rate.period}
          display={key => w('httpPeriod.' + key)} change={key => update({ ...rate, period: httpPeriods.parse(key) })} />
      </div>
      <p className="text-sm text-muted">{w('httpRateHelp')}</p>
    </>}
  </section>
}

function SignedRequest(props: Props) {
  const { dark, node, edit } = props
  const { w, action } = useWorkflowLabels(dark)
  const { http = {} } = node
  const headers = http.headers ?? {}
  const available = requestHeaders.filter(key => !Object.hasOwn(headers, key))
  const update = (patch: Options) => edit({ http: { ...http, ...patch } })
  return <>
    <WorkflowIntegration dark={dark} outgoing value={node.destination} change={destination => edit({ destination })} />
    <Entry dark={dark} label={w('httpTimeout')} value={http.timeoutSeconds?.toString() ?? ''} placeholder="8"
      change={text => { if (/^[1-8]?$/.test(text)) update({ timeoutSeconds: text ? Number(text) : undefined }) }} />
    <RequestBody {...props} />
    {Object.entries(headers).map(([name, value]) => <div key={name} className="flex items-start gap-1">
      <div className="min-w-0 flex-1">
        <BindingField dark={dark} label={name} value={value}
          change={entry => update({ headers: { ...headers, [name]: entry } })} />
      </div>
      <ButtonControl label={w('remove') + ' ' + name} appearance={{ ...action, tone: 'danger' }} iconOnly leading={<IconTrash />}
        onClick={() => {
          const next = { ...headers }
          delete next[name]
          update({ headers: Object.keys(next).length ? next : undefined })
        }} />
    </div>)}
    {!!available.length && <Choice dark={dark} label={w('addHttpHeader')} items={available} value=""
      change={key => update({ headers: { ...headers, [key]: { literal: '' } } })} />}
    <RequestDelivery {...props} />
  </>
}

function RequestEntries({ dark, entries, headers, change }: {
  dark: boolean; entries: Entries; headers?: boolean; change: (next: Entries) => void
}) {
  const { w, action } = useWorkflowLabels(dark)
  const keyLabel = w(headers ? 'httpHeaderName' : 'httpPropertyName')
  const valueLabel = w(headers ? 'httpHeaderValue' : 'httpPropertyValue')
  const update = (index: number, patch: Partial<Entries[number]>) =>
    change(entries.map((entry, i) => index === i ? { ...entry, ...patch } : entry))
  return <div className="col-span-full! grid gap-2">
    {entries.map(({ key, value }, i) => <div key={i} className="flex items-start gap-1">
      <div className="grid min-w-0 flex-1 grid-cols-[repeat(auto-fit,minmax(min(100%,14rem),1fr))] gap-1">
        <BindingField dark={dark} label={keyLabel} value={key} change={key => update(i, { key })} kind="text" />
        {headers
          ? <BindingField dark={dark} label={valueLabel} value={value} change={value => update(i, { value })} kind="text" />
          : <TypedBinding dark={dark} label={valueLabel} value={value} change={value => update(i, { value })} />}
      </div>
      <ButtonControl label={w('remove') + ' ' + keyLabel + ' ' + (i + 1)} appearance={{ ...action, tone: 'danger' }}
        leading={<IconTrash />} iconOnly onClick={() => change(entries.filter((_, n) => n !== i))} />
    </div>)}
    {entries.length < (headers ? 20 : 100) &&
      <div><ButtonControl label={w(headers ? 'addHttpHeader' : 'addHttpProperty')} appearance={action} leading={<IconPlus />}
        onClick={() => change([...entries, { key: { literal: headers ? 'X-Workflow-' : '' }, value: { literal: '' } }])} /></div>}
  </div>
}

type BodyMode = NonNullable<Options['bodyMode']>
const bodyLabels = {
  none: 'httpNoBody', raw: 'httpCustom', record: 'httpRecord', fields: 'httpSelected', changes: 'httpChanges',
}

function automaticBody(mode: Options['bodyMode']) {
  return mode === 'record' || mode === 'fields' || mode === 'changes'
}

function availableBodies({ scope, trigger, placements, actionKey }: Props['definition']) {
  const modes: BodyMode[] = ['none', 'raw']
  const events = trigger ? splitTrigger(trigger).rows.flatMap(condition => condition.events ?? []) : []
  if ((scope === 'record' || scope === 'selection') && !events.includes('purge')) {
    modes.push('record', 'fields')
    if (scope === 'record' && trigger && events.length && !events.includes('read') && !placements?.length && !actionKey &&
      !trigger.dateField && !trigger.pipeline && !trigger.webhookKey) modes.push('changes')
  }
  return modes
}

// The existing JSON binding editors are formats of a custom body. Preserve
// their wire shape on old steps and serialize only the active editor.
function RequestBody({ dark, node, edit, definition, kinds }: Props) {
  const { w, problem } = useWorkflowLabels(dark)
  const { http = {} } = node
  const direct = !!http.method
  const mode = http.bodyMode ?? (http.body || http.bodyEntries || !direct ? 'raw' : 'none')
  const format = http.bodyMode === 'raw' ? 'httpText' : http.body ? 'httpJson' : 'httpProperties'
  const modes = availableBodies(definition)
  const compatible = modes.includes(mode)
  const schema = useObjectFields(compatible && mode === 'fields' ? definition.object : '')
  const fields = schema.data?.fields ?? {}
  const [buffers, keep] = useState<Options & { properties?: Step['with']; format?: string }>({})
  const update = (patch: Options) => edit({ http: { ...http, ...patch } })
  function select(next: BodyMode, kind = buffers.format ?? 'httpText') {
    keep({
      ...buffers,
      ...mode === 'fields' && { bodyFields: http.bodyFields },
      ...mode === 'raw' && { format },
      ...http.bodyMode === 'raw' && { rawBody: http.rawBody },
      ...http.body && { body: http.body },
      ...http.bodyEntries && { bodyEntries: http.bodyEntries },
      ...node.with && { properties: node.with },
    })
    const properties = next === 'raw' && kind === 'httpProperties'
    const legacy = next === 'raw' && kind !== 'httpText'
    edit({
      with: properties && !direct ? buffers.properties : undefined,
      http: {
        ...http, bodyMode: legacy ? undefined : next, batchSize: automaticBody(next) ? http.batchSize : undefined,
        rawBody: next === 'raw' && !legacy ? buffers.rawBody ?? '' : undefined,
        bodyFields: next === 'fields' ? buffers.bodyFields ?? [] : undefined,
        body: next === 'raw' && kind === 'httpJson' ? buffers.body ?? { json: '{}' } : undefined,
        bodyEntries: properties && direct ? buffers.bodyEntries ?? [{ key: { literal: '' }, value: { literal: '' } }] : undefined,
      },
    })
  }
  return <>
    <Choice dark={dark} label={w('httpBodyMode')} items={modes} value={mode}
      display={key => w(bodyLabels[key as BodyMode])} change={key => {
        const next = modes.find(m => m === key)
        if (next && next !== mode) select(next)
      }} />
    {!compatible && <Alert dark={dark} tone="error" title={w('httpIncompatible')} />}
    {compatible && mode === 'fields' && <>
      {schema.error && <Alert dark={dark} tone="error" title={problem(schema.error)} />}
      <Multiple dark={dark} label={w('httpFields')} items={Object.keys(fields)} value={http.bodyFields ?? []}
        display={key => fields[key] ? label(key, fields[key]) : w('unavailableField')}
        change={bodyFields => update({ bodyFields })} />
    </>}
    {mode === 'raw' && <>
      <Choice dark={dark} label={w('httpFormat')} items={['httpText', 'httpProperties', 'httpJson']}
        value={format} display={w} change={key => { if (key !== format) select('raw', key) }} />
      <div className="col-span-full!">
        {format === 'httpText' && <TemplateField dark={dark} label={w('httpRawBody')} value={http.rawBody ?? ''}
          insertLabel={w('insertIntoBody')} kinds={kinds} change={rawBody => update({ rawBody })} />}
        {http.body && <BindingField dark={dark} kind="json" label={w('httpBody')} value={http.body} change={body => update({ body })} />}
        {http.bodyEntries && <RequestEntries dark={dark} entries={http.bodyEntries}
          change={rows => update({ bodyEntries: rows.length ? rows : undefined })} />}
        {!direct && format === 'httpProperties' && <Bindings dark={dark} value={node.with ?? {}} change={bindings => edit({ with: bindings })} />}
      </div>
    </>}
  </>
}

function DirectRequest(props: Props) {
  const { dark } = props
  const { w, problem } = useWorkflowLabels(dark)
  const subject = useSubject()
  const origins = useQuery({
    ...quiet, queryKey: ['crm', 'workflow-http-origins', subject],
    queryFn: async ({ signal }) => policy.parse(await request('admin/workflows/http-origins', { method: 'GET' }, signal)),
  })
  const denied = origins.error instanceof RecordRequestError && origins.error.status === 403
  const issue = denied ? w('httpAdminOnly') : origins.error ? problem(origins.error)
    : origins.isPending ? '' : undefined
  return <DirectRequestFields {...props} allowed={origins.data?.origins ?? []} issue={issue} />
}

export function DirectRequestFields({ allowed, issue, fixed, ...props }: Props & {
  allowed: string[]; issue?: string; fixed?: { addresses: ReactNode; headers?: ReactNode; body?: ReactNode }
}) {
  const { dark, node, edit } = props
  const { w } = useWorkflowLabels(dark)
  const http = node.http!
  const update = (patch: Options) => edit({ http: { ...http, ...patch } })
  const warning = issue ?? (!allowed.length ? w('httpNoOrigins')
      : http.origin && !allowed.includes(http.origin) ? w('httpOriginUnavailable') : '')
  return <>
    {warning && <div className="col-span-full!"><Alert dark={dark} tone="error" title={warning} /></div>}
    <Choice dark={dark} label={w('httpMethod')} items={httpMethods} value={http.method ?? 'GET'}
      change={key => update({ method: httpMethods.find(m => key === m) })} />
    {fixed?.addresses ?? <>
      <Choice dark={dark} label={w('httpOrigin')} items={allowed} disabled={!allowed.length} value={http.origin ?? ''}
        change={origin => update({ origin })} />
      <div className="col-span-full!">
        <BindingField dark={dark} label={w('httpURL')} kind="text" value={http.url} change={url => update({ url })} />
      </div>
    </>}
    <Entry dark={dark} label={w('httpDirectTimeout')} value={http.timeoutSeconds?.toString() ?? ''} placeholder="10"
      change={text => { if (/^(?:[1-9]|10)?$/.test(text)) update({ timeoutSeconds: text ? Number(text) : undefined }) }} />
    {fixed?.body ?? <RequestBody {...props} />}
    <div className="col-span-full! text-sm text-muted">{w('httpHeaderPolicy')}</div>
    {fixed?.headers ?? <RequestEntries dark={dark} headers entries={http.headerEntries ?? []}
      change={rows => update({ headerEntries: rows.length ? rows : undefined })} />}
    <RequestDelivery {...props} />
  </>
}

export function WorkflowRequest(props: Props) {
  const { dark, node, edit } = props
  const { w } = useWorkflowLabels(dark)
  const direct = !!node.http?.method
  const mode = direct ? 'httpDirect' : 'httpSigned'
  const [fallback, keep] = useState<Partial<Step>>()
  return <>
    <Choice dark={dark} label={w('httpMode')} items={['httpSigned', 'httpDirect']} display={w} value={mode}
      change={next => {
        if (next === mode) return
        keep({ destination: node.destination, with: node.with, http: node.http })
        edit(fallback ?? { destination: undefined, with: undefined, http: direct ? undefined : { method: 'GET', url: { literal: '/' } } })
      }} />
    {direct ? <DirectRequest {...props} /> : <SignedRequest {...props} />}
  </>
}
