import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { IconArrowsExchange } from '@tabler/icons-react'
import { useEffect, useRef, useState } from 'react'
import { z } from 'zod'
import { issue, RecordRequestError, request } from '../records'
import { ButtonControl, InputControl } from '../ui/ActionControls'
import { AttachmentControl, downloadFile } from '../ui/AttachmentControl'
import { SelectControl } from '../ui/ChoiceControls'
import { CrmField } from '../ui/CrmField'
import { FieldSet } from '../ui/field-presentation'
import { Alert } from '../ui/feedback/Feedback'
import { describeIssue, feedbackLabels } from '../ui/feedback/messages'
import { Modal } from '../ui/Modal'
import { MultiChoiceControl } from '../ui/MultiChoiceControl'
import { CheckboxControl } from '../ui/ValueControls'
import { label } from './schema'
import { quiet, type Screen, useLabels } from './runtime'

const preview = z.object({
  headers: z.string().array(), sample: z.string().array().array(), rows: z.int(), invalidRows: z.int(),
  errors: issue.extend({ row: z.int() }).array(), digest: z.string().min(1).optional(),
  matches: z.object({ matched: z.int(), missing: z.int(), ambiguous: z.int() }),
})
const run = z.object({
  id: z.guid(), state: z.enum(['queued', 'running', 'succeeded', 'failed', 'canceled']),
  processed: z.int().nonnegative(), rowFailure: z.object({ row: z.int(), issues: issue.array().optional() }).optional(),
})
type Job = z.infer<typeof run>
type Preview = z.infer<typeof preview>
type Column = { column: number; field: string; target?: string }
type Criteria = { filter?: object; search?: string }
type Props = Screen & { criteria?: Criteria; fields?: string[] }

function running(job?: Job) {
  return job?.state === 'queued' || job?.state === 'running'
}

export function Exchange({ schema, csrfToken, dark, criteria, fields }: Props) {
  const { i18n, input, action, primary, t, problem } = useLabels(dark)
  const text = (name: string, values?: Record<string, number>) => i18n._('exchange.' + name, values)
  const messages = feedbackLabels(i18n.locale === 'ru' ? 'ru' : 'en')
  const client = useQueryClient()
  const [open, show] = useState(false)
  const [importing, setImporting] = useState(false)
  const [format, setFormat] = useState('xlsx')
  const [columns, setColumns] = useState<string[]>([])
  const [files, setFiles] = useState<File[]>([])
  const [delimiter, setDelimiter] = useState(';')
  const [legacy, setLegacy] = useState(false)
  const [zone, setZone] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone)
  const [report, setReport] = useState<Preview>()
  const [mapping, setMapping] = useState<Column[]>([])
  const [job, setJob] = useState<Job>()
  const key = useRef<string | undefined>(undefined)
  const available = Object.keys(schema.fields)
  const writable = available.filter(name => schema.fields[name].create)
  const labels = Object.fromEntries(available.map(name => [name, label(name, schema.fields[name])]))
  const headers: Record<string, string> = { ...labels, id: 'ID' }
  const file = files[0]
  const extension = file?.name.split('.').pop()?.toLowerCase()
  const invalidFile = files.length > 1 || (file && (file.size > 100 * 1024 * 1024 || !['xlsx', 'csv'].includes(extension!)))
  const status = useQuery({
    ...quiet, queryKey: ['crm', 'jobs', job?.id], enabled: running(job),
    queryFn: async ({ signal }) => run.parse(await request('jobs/' + job!.id, { method: 'GET' }, signal)),
    refetchInterval: query => running(query.state.data) ? 1500 : false,
  })
  const current = status.data ?? job
  useEffect(() => {
    if (importing && current && !running(current)) void client.invalidateQueries({ queryKey: ['crm', 'records', schema.object] })
  }, [current, importing, client, schema.object])

  function submit(path: string, body: object, write: boolean) {
    // Retries of unchanged input must resume the original job after a lost response.
    if (write) key.current ??= crypto.randomUUID()
    return request('jobs/' + path, { method: 'POST', csrfToken, body, idempotencyKey: write ? key.current : undefined })
  }
  const operation = useMutation({
    ...quiet,
    mutationFn: async (step: 'export' | 'read' | 'validate' | 'apply' | 'cancel' | 'download') => {
      if (step === 'download') {
        const response = await fetch('/api/web/jobs/' + job!.id + '/file', {
          credentials: 'same-origin', cache: 'no-store', redirect: 'error',
        })
        if (!response.ok) throw new RecordRequestError(response.status)
        const blob = await response.blob()
        downloadFile(new File([blob], schema.object + '.' + format, { type: blob.type }))
        return
      }
      if (step === 'cancel') {
        const result = run.parse(await request('jobs/' + job!.id, { method: 'DELETE', csrfToken }))
        client.setQueryData(['crm', 'jobs', result.id], result)
        setJob(result)
        return
      }
      if (step === 'export') {
        const result = await submit('exports/file', {
          object: schema.object, format, query: criteria,
          columns: columns.map(field => ({ field, header: headers[field] })),
        }, true)
        setJob(run.parse(result))
        return
      }
      const apply = step === 'apply'
      const body = new FormData()
      body.append('options', JSON.stringify({
        object: schema.object, format: extension, legacy: legacy || undefined, timeZone: zone || undefined,
        delimiter: extension === 'csv' ? delimiter : undefined,
        mapping: step === 'read' ? undefined : mapping, digest: apply ? report?.digest : undefined,
      }))
      body.append('file', file)
      const result = await submit(apply ? 'imports/apply' : 'imports/preview', body, apply)
      if (apply) return setJob(run.parse(result))
      const inspected = preview.parse(result)
      setReport(inspected)
      if (step === 'read') {
        const used = new Set<string>()
        setMapping(inspected.headers.flatMap((header, column) => {
          const candidates = writable.filter(name => name === header || labels[name] === header)
          const field = candidates[0]
          if (candidates.length !== 1 || used.has(field)) return []
          used.add(field)
          return [{ column, field }]
        }))
      }
    },
    onError: reason => {
      if (reason instanceof RecordRequestError && reason.status === 409) {
        if (job) void status.refetch()
        else invalidate()
      }
    },
  })

  function invalidate(clear = false) {
    key.current = undefined
    setReport(previous => clear || !previous ? undefined : { ...previous, invalidRows: 0, errors: [], digest: undefined })
  }
  function change(clear = false) {
    operation.reset()
    invalidate(clear)
  }
  function reset() {
    change(true)
    setFiles([])
    setJob(undefined)
    setColumns((fields ?? available).filter(field => Object.hasOwn(headers, field)))
  }
  function describe(error: unknown) {
    if (error instanceof RecordRequestError) {
      if (error.status === 409) return text('conflict')
      if (error.status === 413) return text('tooLarge')
      if ([400, 415].includes(error.status)) return text('badInput')
    }
    return problem(error)
  }
  if (schema.object === 'User') return null
  const busy = operation.isPending
  const field = { dark, standalone: true, widthUnits: 'full', disabled: busy } as const
  const main = { ...primary, size: 'md' } as const
  const controls = { ...action, size: 'md' } as const
  const diagnostics = current?.rowFailure
  const error = operation.error ?? status.error
  return <>
    <ButtonControl label={text('title')} appearance={action} leading={<IconArrowsExchange />}
      onClick={() => { if (!job && !report && !operation.isError) reset(); show(true) }} />
    <Modal open={open} title={text('title')} onClose={() => { if (!busy) show(false) }}>
      <FieldSet usage="admin">
        <div className="grid w-[34rem] max-w-full min-w-0 grid-cols-1 gap-4 p-4">
          <h2 className="font-semibold">{text('title')} · {schema.object}</h2>
          {current ? <>
            <Alert tone={current.state === 'failed' ? 'error' : current.state === 'succeeded' ? 'success' : 'info'}
              dark={dark} title={text(current.state)} description={text('processed', { count: current.processed })} />
            {diagnostics && <Alert tone="error" dark={dark} title={text('row', { row: diagnostics.row + 1 })}
              description={diagnostics.issues?.map(item => describeIssue(item, messages)).join(' ')} />}
            {running(current) ? <ButtonControl label={text('cancel')} appearance={input} disabled={busy}
              onClick={() => operation.mutate('cancel')} /> : <>
              {!importing && current.state === 'succeeded' && <ButtonControl label={text('download')} appearance={main}
                disabled={busy} onClick={() => operation.mutate('download')} />}
              <ButtonControl label={text('again')} appearance={input} disabled={busy} onClick={reset} />
            </>}
            {status.isError && <ButtonControl label={t('retry')} appearance={input} onClick={() => void status.refetch()} />}
          </> : <>
            <div className="flex gap-2">
              {[false, true].map(mode => <ButtonControl key={String(mode)} label={text(mode ? 'import' : 'export')}
                disabled={busy} appearance={mode === importing ? main : controls}
                onClick={() => { if (mode !== importing) { reset(); setImporting(mode) } }} />)}
            </div>
            {importing ? <>
              <p className="text-sm text-muted">{text('hint')}</p>
              <CrmField {...field} fieldType="files" label={text('file')} issue={invalidFile ? text('wrongFile') : undefined}>
                {control => <AttachmentControl {...control} value={files} removeLabel={text('remove')}
                  onValueChange={files => { change(true); setFiles(files) }} />}
              </CrmField>
              {file && !invalidFile && <>
                {extension === 'csv' && <CrmField {...field} fieldType="enum" label={text('delimiter')}>
                  {control => <SelectControl {...control} value={delimiter} items={[';', ',', '\t']} emptyLabel={t('empty')}
                    itemLabels={{ ';': text('semicolon'), ',': text('comma'), '\t': text('tab') }}
                    onValueChange={value => { change(true); setDelimiter(value ?? ';') }} />}
                </CrmField>}
                <CheckboxControl appearance={controls} label={text('legacy')} checked={legacy} disabled={busy}
                  onCheckedChange={value => { change(true); setLegacy(value) }} />
                <CrmField {...field} fieldType="short_text" label={text('zone')}>
                  {control => <InputControl {...control} value={zone} onValueChange={value => { change(); setZone(value) }} />}
                </CrmField>
                {report && <>
                  <div className="overflow-auto">
                    <table className="w-full text-start text-sm">
                      <thead><tr>{report.headers.map((value, index) => <th className="px-2 text-start" key={index}>{value}</th>)}</tr></thead>
                      <tbody>{report.sample.map((row, index) => <tr key={index}>{row.map((value, index) =>
                        <td key={index} className="max-w-60 truncate px-2">{value}</td>)}</tr>)}</tbody>
                    </table>
                  </div>
                  {report.headers.map((header, column) => {
                    const item = mapping.find(entry => entry.column === column)
                    const targets = item && schema.fields[item.field]?.targets
                    function update(field: string, target?: string) {
                      change()
                      const others = mapping.filter(entry => entry.column !== column)
                      setMapping(field ? [...others, { column, field, target }] : others)
                    }
                    return <div key={column} className="flex flex-wrap gap-2">
                      <CrmField {...field} fieldType="enum" label={header}>
                        {control => <SelectControl {...control} value={item?.field ?? ''} emptyLabel={t('empty')}
                          items={['', ...writable.filter(key => key === item?.field || !mapping.some(entry => entry.field === key))]}
                          itemLabels={{ ...labels, '': text('skip') }} onValueChange={value => update(value ?? '')} />}
                      </CrmField>
                      {item && targets && targets.length > 1 && <CrmField {...field} fieldType="enum" label={text('target')}>
                        {control => <SelectControl {...control} items={targets} value={item.target ?? null} emptyLabel={t('empty')}
                          onValueChange={value => update(item.field, value ?? undefined)} />}
                      </CrmField>}
                    </div>
                  })}
                  <p>{text('count', { rows: report.rows, invalid: report.invalidRows })}</p>
                  {Object.values(report.matches).some(Boolean) && <p>{text('matches', report.matches)}</p>}
                  {report.errors.map((item, index) => <Alert key={index} tone="error" dark={dark}
                    title={[text('row', { row: item.row }), item.field].filter(Boolean).join(' · ')}
                    description={describeIssue(item, messages)} />)}
                </>}
                <ButtonControl appearance={main} disabled={busy || !!report && !mapping.length}
                  label={text(!report ? 'read' : report.digest ? 'startImport' : 'validate')}
                  onClick={() => operation.mutate(!report ? 'read' : report.digest ? 'apply' : 'validate')} />
              </>}
            </> : <>
              <p className="text-sm text-muted">{text(criteria?.filter || criteria?.search ? 'filtered' : 'all')}</p>
              <CrmField {...field} fieldType="enum" label={text('format')}>
                {control => <SelectControl {...control} items={['xlsx', 'csv']} value={format} emptyLabel={t('empty')}
                  itemLabels={{ xlsx: 'XLSX', csv: 'CSV' }} onValueChange={value => { change(); setFormat(value ?? 'xlsx') }} />}
              </CrmField>
              <CrmField {...field} fieldType="multi_enum" label={text('columns')}
                issue={columns.length < 1 || columns.length > 512 ? text('largeSelection') : undefined}>
                {control => <MultiChoiceControl {...control} items={['id', ...available]} itemLabels={headers}
                  value={columns} onValueChange={value => { change(); setColumns(value) }}
                  emptyLabel={t('empty')} removeLabel={text('remove')} />}
              </CrmField>
              <ButtonControl appearance={main} label={text('startExport')} disabled={busy || !columns.length || columns.length > 512}
                onClick={() => operation.mutate('export')} />
            </>}
          </>}
          {error && <Alert tone="error" dark={dark} title={describe(error)} />}
          <ButtonControl label={t('close')} appearance={input} disabled={busy} onClick={() => show(false)} />
        </div>
      </FieldSet>
    </Modal>
  </>
}
