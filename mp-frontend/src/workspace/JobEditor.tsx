import { useMutation } from '@tanstack/react-query'
import { useRef, useState } from 'react'
import { z } from 'zod'
import { getRecord, request, type RecordProjection, type RecordValues } from '../records'
import { SettingsDialog, useDialogChanges } from '../ui/SettingsDialog'
import { ButtonControl } from '../ui/ActionControls'
import { Alert } from '../ui/feedback/Feedback'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { Choice, TextEntry, Toggle } from './BuilderFields'
import { useJobObjects, useRefreshJobs } from './jobs-model'
import { useOperations, type OperationsProps } from './Operations'
import { RecordInput } from './RecordInput'
import { quiet } from './runtime'
import { recordSchema, translateSchema } from './schema'
import { WorkflowTargets } from './WorkflowTargets'

const receipt = z.object({ jobId: z.guid() })
const empty: RecordProjection = { id: '', object: 'Job', values: {} }
const validId = z.guid().lowercase().refine(value => value !== '00000000-0000-0000-0000-000000000000')

export function JobEditor({ dark, csrfToken, close }: OperationsProps & { close: () => void }) {
  const { op, primary, t, problem, timeZone, i18n } = useOperations(dark)
  const refresh = useRefreshJobs()
  const catalog = useJobObjects('update')
  const [picked, select] = useState('')
  const [id, setId] = useState('')
  const [byId, setById] = useState(false)
  const [values, patch] = useState<RecordValues>({})
  const [issues, report] = useState<Record<string, string | undefined>>({})
  const [runAt, defer] = useState<string>()
  const [dateIssue, warn] = useState<string>()
  const last = useRef<{ command: string; key: string } | null>(null)
  const object = picked || catalog.data?.[0]?.object || ''
  const valid = validId.safeParse(id).success
  const load = useMutation({
    ...quiet,
    mutationFn: async (target: string) => {
      const [row, schema] = await Promise.all([getRecord(object, target),
        request('records/' + object + '/schema', { method: 'GET' }).then(raw => recordSchema.extend({ object: z.literal(object) }).parse(raw))])
      const fields = Object.entries(translateSchema(schema, i18n.locale).fields).filter(([name, field]) =>
        field.update && !field.componentOnly && !['attachments', 'image'].includes(field.component ?? field.type) &&
        row.ruleStates?.[name]?.visible !== false && row.ruleStates?.[name]?.editable !== false)
      return { row, fields }
    },
  })
  const save = useMutation({
    ...quiet,
    mutationFn: async () => {
      const { row } = load.data!
      const body = { mode: 'chunked', action: 'update', items: [{ id: row.id, version: row.version }], values, runAt }
      const command = JSON.stringify([row.object, body])
      if (last.current?.command !== command) last.current = { command, key: crypto.randomUUID() }
      return receipt.parse(await request('records/' + row.object + '/bulk', {
        method: 'POST', csrfToken, body, idempotencyKey: last.current.key,
      }))
    },
    onSuccess: refresh,
  })
  function reset() {
    load.reset()
    save.reset()
    patch({})
    report({})
    defer(undefined)
    warn(undefined)
  }
  function change(key: string) {
    if (key !== id) { setId(key); reset() }
  }
  const row = load.data?.row
  function update(partial: RecordValues) {
    // Keep compound fields together, including an unchanged currency or relation type.
    const changed = Object.entries(partial).some(([key, value]) => JSON.stringify(row?.values[key] ?? null) !== JSON.stringify(value))
    patch(previous => {
      const next = { ...previous }
      for (const [key, value] of Object.entries(partial)) {
        if (changed) next[key] = value
        else delete next[key]
      }
      return next
    })
  }
  const disabled = save.isPending || !!dateIssue || !Object.keys(values).length || Object.values(issues).some(Boolean)
  const fields = load.data?.fields ?? []
  const dirty = useDialogChanges(picked, id, byId, values, runAt, dateIssue, issues)
  return <SettingsDialog dark={dark} title={op('newJob')} busy={save.isPending} dirty={!save.data && dirty}
    onClose={close} footerClose actions={!save.data && row && fields.length > 0 &&
      <ButtonControl label={op('queueChanges')} appearance={primary} disabled={disabled} onClick={() => save.mutate()} />}>
    {save.data ? <Alert dark={dark} tone="success" title={op('scheduled')} description={save.data.jobId} /> :
      catalog.isError ? <Alert dark={dark} tone="error" title={problem(catalog.error)} /> :
      catalog.isPending ? <ShellLoading>{t('loading')}</ShellLoading> : !catalog.data.length ? <p>{t('denied')}</p> :
      <div className="grid min-w-0 gap-3" inert={save.isPending}>
        <p className="text-sm text-muted">{op('jobHelp')}</p>
        <Choice dark={dark} label={op('object')} items={catalog.data.map(item => item.object)} value={object}
          display={key => catalog.data.find(item => item.object === key)?.label || key}
          change={key => { if (key !== object) { select(key); setId(''); reset() } }} />
        <Toggle dark={dark} label={op('chooseRecord')} checked={byId} change={checked => { setById(checked); change('') }} />
        {!byId ? <WorkflowTargets key={object} dark={dark} csrfToken={csrfToken} object={object} multiple={false}
          disabled={load.isPending} change={ids => {
            change(ids[0] ?? '')
            if (ids[0]) load.mutate(ids[0])
          }} /> :
          <TextEntry dark={dark} label={op('recordId')} value={id} change={value => change(value.trim())}
            issue={id && !valid ? op('invalidId') : undefined} disabled={load.isPending} />}
        {load.isPending && <ShellLoading>{t('loading')}</ShellLoading>}
        {!row && (byId || load.isError) && <ButtonControl label={op('load')} appearance={primary}
          disabled={load.isPending || !object || !valid} onClick={() => load.mutate(id)} />}
        {load.isError && <Alert dark={dark} tone="error" title={problem(load.error)} />}
        {row && (!fields.length ? <p>{t('noFields')}</p> : <>
          <p className="text-sm text-muted">{op('version')} {row.version} · {op('updateHelp')}</p>
          {fields.map(([name, field]) => <RecordInput key={name} mode="admin" dark={dark} csrfToken={csrfToken}
            row={row} name={name} field={field} onChange={update} issue={issues[name]}
            onInvalid={(key, issue) => report(previous => ({ ...previous, [key]: issue }))} />)}
          <RecordInput mode="admin" dark={dark} csrfToken={csrfToken} name="runAt" row={empty} issue={dateIssue}
            field={{ type: 'datetime', multiple: false, create: true, update: true,
              settings: { label: op('runAt') + ' (' + timeZone + ')' },
              attributes: [{ key: 'runAt', role: 'value', kind: 'datetime', sortable: false }] }}
            onChange={value => defer(typeof value.runAt === 'string' ? value.runAt : undefined)}
            onInvalid={(_, issue) => warn(issue)} />
          <p className="text-sm text-muted">{op('dateHelp')}</p>
          {save.isError && <Alert dark={dark} tone="error" title={problem(save.error)} />}
        </>)}
      </div>}
  </SettingsDialog>
}
