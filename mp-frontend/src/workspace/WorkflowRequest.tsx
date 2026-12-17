import { IconPlus, IconTrash } from '@tabler/icons-react'
import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { z } from 'zod'
import { request, RecordRequestError } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { Alert } from '../ui/feedback/Feedback'
import { Choice } from './BuilderFields'
import { quiet, useSubject } from './runtime'
import { TypedBinding } from './WorkflowComparison'
import { BindingField, Bindings, Entry, useWorkflowLabels } from './WorkflowFields'
import { WorkflowIntegration } from './WorkflowIntegration'
import { httpMethods, type Binding, type Step } from './workflow-model'

type Props = { dark: boolean; node: Step; edit: (patch: Partial<Step>) => void }
type Options = NonNullable<Step['http']>
type Entries = NonNullable<Options['bodyEntries']>
const policy = z.strictObject({ origins: z.string().array() })

const requestHeaders = ['Accept-Language', 'Content-Language', 'X-Correlation-ID', 'X-Request-ID']

function SignedRequest({ dark, node, edit }: Props) {
  const { w, action } = useWorkflowLabels(dark)
  const { http = {} } = node
  const headers = http.headers ?? {}
  const available = requestHeaders.filter(key => !Object.hasOwn(headers, key))
  const [previousBody, saveBody] = useState<Binding>()
  const [properties, saveProperties] = useState<Step['with']>()
  function update(patch: Step['http'], values = node.with) {
    const options = { ...http, ...patch }
    edit({ http: options.timeoutSeconds || options.headers || options.body ? options : undefined, with: options.body ? undefined : values })
  }
  return <>
    <WorkflowIntegration dark={dark} outgoing value={node.destination} change={destination => edit({ destination })} />
    <Entry dark={dark} label={w('httpTimeout')} value={http.timeoutSeconds?.toString() ?? ''} placeholder="8"
      change={text => { if (/^[1-8]?$/.test(text)) update({ timeoutSeconds: text ? Number(text) : undefined }) }} />
    <Choice dark={dark} label={w('httpBodyMode')} items={['httpProperties', 'httpJson']} value={http.body ? 'httpJson' : 'httpProperties'}
      display={w} change={mode => {
        if (mode === 'httpJson') {
          saveProperties(node.with)
          update({ body: previousBody ?? { json: '{}' } })
        } else {
          saveBody(http.body)
          update({ body: undefined }, properties)
        }
      }} />
    <div className="col-span-full!">
      {http.body ? <BindingField dark={dark} kind="json" label={w('httpBody')} value={http.body}
        change={body => update({ body })} /> :
        <Bindings dark={dark} value={node.with ?? {}} change={bindings => edit({ with: bindings })} />}
    </div>
    {Object.entries(headers).map(([name, value]) => <div key={name} className="flex items-start gap-1">
      <div className="min-w-0 flex-1">
        <BindingField dark={dark} label={name} value={value}
          change={entry => update({ headers: { ...headers, [name]: entry } })} />
      </div>
      <ButtonControl label={w('remove') + ' ' + name} appearance={action} iconOnly leading={<IconTrash />}
        onClick={() => {
          const next = { ...headers }
          delete next[name]
          update({ headers: Object.keys(next).length ? next : undefined })
        }} />
    </div>)}
    {!!available.length && <Choice dark={dark} label={w('addHttpHeader')} items={available} value=""
      change={key => update({ headers: { ...headers, [key]: { literal: '' } } })} />}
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
      <ButtonControl label={w('remove') + ' ' + keyLabel + ' ' + (i + 1)} appearance={action}
        leading={<IconTrash />} iconOnly onClick={() => change(entries.filter((_, n) => n !== i))} />
    </div>)}
    {entries.length < (headers ? 20 : 100) &&
      <div><ButtonControl label={w(headers ? 'addHttpHeader' : 'addHttpProperty')} appearance={action} leading={<IconPlus />}
        onClick={() => change([...entries, { key: { literal: headers ? 'X-Workflow-' : '' }, value: { literal: '' } }])} /></div>}
  </div>
}

function DirectRequest({ dark, node, edit }: Props) {
  const { w, problem } = useWorkflowLabels(dark)
  const subject = useSubject()
  const origins = useQuery({
    ...quiet, queryKey: ['crm', 'workflow-http-origins', subject],
    queryFn: async ({ signal }) => policy.parse(await request('admin/workflows/http-origins', { method: 'GET' }, signal)),
  })
  const http = node.http!
  const [whole, keepBody] = useState<Binding>()
  const [properties, keepProperties] = useState<Entries>()
  const mode = http.body ? 'httpJson' : http.bodyEntries ? 'httpProperties' : 'httpNoBody'
  const update = (patch: Options) => edit({ http: { ...http, ...patch } })
  const allowed = origins.data?.origins ?? []
  const denied = origins.error instanceof RecordRequestError && origins.error.status === 403
  const issue = denied ? w('httpAdminOnly') : origins.error ? problem(origins.error)
    : origins.isPending ? '' : !allowed.length ? w('httpNoOrigins')
      : http.origin && !allowed.includes(http.origin) ? w('httpOriginUnavailable') : ''
  return <>
    {issue && <div className="col-span-full!"><Alert dark={dark} tone="error" title={issue} /></div>}
    <Choice dark={dark} label={w('httpMethod')} items={httpMethods} value={http.method ?? 'GET'}
      change={key => update({ method: httpMethods.find(m => key === m) })} />
    <Choice dark={dark} label={w('httpOrigin')} items={allowed} disabled={!allowed.length} value={http.origin ?? ''}
      change={origin => update({ origin })} />
    <div className="col-span-full!">
      <BindingField dark={dark} label={w('httpURL')} kind="text" value={http.url} change={url => update({ url })} />
    </div>
    <Entry dark={dark} label={w('httpDirectTimeout')} value={http.timeoutSeconds?.toString() ?? ''} placeholder="10"
      change={text => { if (/^(?:[1-9]|10)?$/.test(text)) update({ timeoutSeconds: text ? Number(text) : undefined }) }} />
    <Choice dark={dark} label={w('httpBodyMode')} items={['httpNoBody', 'httpProperties', 'httpJson']} value={mode}
      display={w} change={next => {
        if (next === mode) return
        if (http.body) keepBody(http.body)
        if (http.bodyEntries) keepProperties(http.bodyEntries)
        update({
          body: next === 'httpJson' ? whole ?? { json: '{}' } : undefined,
          bodyEntries: next === 'httpProperties' ? properties ?? [{ key: { literal: '' }, value: { literal: '' } }] : undefined,
        })
      }} />
    {http.body && <div className="col-span-full!">
      <BindingField dark={dark} kind="json" label={w('httpBody')} value={http.body} change={body => update({ body })} />
    </div>}
    {http.bodyEntries && <RequestEntries dark={dark} entries={http.bodyEntries}
      change={rows => update({ bodyEntries: rows.length ? rows : undefined })} />}
    <div className="col-span-full! text-sm text-muted">{w('httpHeaderPolicy')}</div>
    <RequestEntries dark={dark} headers entries={http.headerEntries ?? []}
      change={rows => update({ headerEntries: rows.length ? rows : undefined })} />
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
