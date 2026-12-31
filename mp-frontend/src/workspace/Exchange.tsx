import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { IconArrowDown, IconArrowsExchange, IconArrowUp } from '@tabler/icons-react'
import { useEffect, useRef, useState } from 'react'
import { diagnosticEvent, reportDiagnostic } from '../diagnostics'
import { DiagnosticReport } from './DiagnosticReport'
import { rowFailure } from './jobs-model'
import { z } from 'zod'
import { issue, RecordRequestError, request } from '../records'
import { ButtonControl, dialogSecondary, InputControl } from '../ui/ActionControls'
import { AttachmentControl, downloadFile } from '../ui/AttachmentControl'
import { SelectControl } from '../ui/ChoiceControls'
import { CrmField } from '../ui/CrmField'
import { FieldSet } from '../ui/field-presentation'
import { Alert } from '../ui/feedback/Feedback'
import { describeIssue, feedbackLabels } from '../ui/feedback/messages'
import { Modal } from '../ui/Modal'
import { MultiChoiceControl } from '../ui/MultiChoiceControl'
import { CheckboxControl } from '../ui/ValueControls'
import { RecordList } from '../ui/records/RecordList'
import { RecordTable } from '../ui/records/RecordTable'
import { Choice, TextEntry } from './BuilderFields'
import { reservedFieldKey } from './builder-model'
import { label } from './schema'
import { projectionKeys } from './display-path'
import { quiet, type Screen, useLabels } from './runtime'

const preview = z.object({
  diagnostic: diagnosticEvent.optional().catch(undefined),
  headers: z.string().array(), sample: z.string().array().array(), rows: z.int(), invalidRows: z.int(),
  columns: z.array(z.object({ column: z.int(), suggestedType: z.string() })),
  errors: issue.extend({ row: z.int() }).array(), digest: z.string().min(1).optional(),
  matches: z.object({ matched: z.int(), missing: z.int(), ambiguous: z.int() }),
})
const run = z.object({
  id: z.guid(), state: z.enum(['queued', 'running', 'succeeded', 'failed', 'canceled']),
  processed: z.int().nonnegative(), diagnostic: diagnosticEvent.optional().catch(undefined), rowFailure: rowFailure.optional(),
}).transform(job => {
  // Only worksheet imports reach this dialog. Older jobs lost the source
  // format on completion, but here we know there was a header.
  if (!job.rowFailure || job.rowFailure.sourceRow) return job
  const sourceRow = job.rowFailure.row + 1
  return { ...job, rowFailure: { ...job.rowFailure, sourceRow },
    diagnostic: job.diagnostic && { ...job.diagnostic, reasons: job.diagnostic.reasons.map(reason => ({ ...reason, row: sourceRow })) } }
})
type Job = z.infer<typeof run>
type Preview = z.infer<typeof preview>
type Column = { column: number; field: string; target?: string; newField?: { type: string; label: string } }
const newTypes = ['short_text', 'long_text', 'integer', 'duration', 'decimal', 'boolean', 'date', 'datetime', 'url', 'phone', 'email', 'string_array']
type Criteria = { filter?: object; search?: string }
type Props = Screen & {
  criteria?: Criteria; fields?: string[]; canImport: boolean; admin?: boolean; selected?: Map<string, number>; hasExclusions?: boolean
}

function running(job?: Job) {
  return job?.state === 'queued' || job?.state === 'running'
}

// Use the session of the request even if the dialog closes before it returns.
function readJob(csrfToken: string, payload: unknown) {
  const job = run.parse(payload)
  if (job.state === 'failed' && job.diagnostic) reportDiagnostic(csrfToken, job.diagnostic)
  return job
}

function useExchangeJob(csrfToken: string) {
  const [job, setJob] = useState<Job>()
  const key = useRef<string | undefined>(undefined)
  const status = useQuery({
    ...quiet, queryKey: ['crm', 'jobs', job?.id], enabled: running(job),
    queryFn: async ({ signal }) => readJob(csrfToken, await request('jobs/' + job!.id, { method: 'GET' }, signal)),
    refetchInterval: query => running(query.state.data) ? 1500 : false,
  })
  return { job, setJob, key, status, current: status.data ?? job }
}

export function useExchange({ schema, csrfToken, dark, criteria, fields, canImport, admin, selected, hasExclusions }: Props) {
  const { i18n, action, primary, t, problem } = useLabels(dark)
  const text = (name: string, values?: Record<string, number>) => i18n._('exchange.' + name, values)
  const messages = feedbackLabels(i18n.locale === 'ru' ? 'ru' : 'en')
  const client = useQueryClient()
  const [open, show] = useState(false)
  const [importSelected, setImporting] = useState(false)
  const [format, setFormat] = useState('xlsx')
  const [columns, setColumns] = useState<string[]>([])
  const [scope, setScope] = useState('currentSelection')
  const [ordering, setOrdering] = useState(false)
  const [aliases, setAliases] = useState<Record<string, string>>({})
  const [files, setFiles] = useState<File[]>([])
  const [delimiter, setDelimiter] = useState(';')
  const [legacy, setLegacy] = useState(false)
  const [encoding, setEncoding] = useState('auto')
  const [skip, setSkip] = useState(false)
  const [zone, setZone] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone)
  const [report, setReport] = useState<Preview>()
  const [mapping, setMapping] = useState<Column[]>([])
  // Both jobs keep polling when the dialog is closed or showing the other mode.
  const importJob = useExchangeJob(csrfToken)
  const exportJob = useExchangeJob(csrfToken)
  const available = Object.keys(schema.fields).filter(key => !schema.fields[key].componentOnly)
  const writable = Object.keys(schema.fields).filter(name => schema.fields[name].create)
  const allowImport = canImport && (writable.length > 0 || !!admin)
  const importing = importSelected && (allowImport || !!importJob.job)
  const { current, job, setJob, key, status } = importing ? importJob : exportJob
  const labels = Object.fromEntries(Object.keys(schema.fields).map(name => [name, label(name, schema.fields[name])]))
  const fieldLabel = (field?: string) => field && (labels[field] ?? field)
  const headers: Record<string, string> = { ...labels, id: 'ID' }
  const heading = (field: string) => aliases[field]?.trim() || headers[field]
  // Exports keep the underlying typed values and separate headers so
  // dates, booleans and durations remain usable on a subsequent import.
  const longHeaders = new Set<string>()
  const exportColumns = columns.flatMap(key => projectionKeys([key], schema).map(field => {
    const header = key === field || !aliases[key]?.trim() ? heading(field) : heading(key) + ' · ' + heading(field)
    if (Array.from(header).length > 255) longHeaders.add(key)
    return { field, header }
  }))
  const file = files[0]
  const extension = file?.name.split('.').pop()?.toLowerCase()
  const legacyCSV = extension === 'csv' && legacy
  const invalidFile = files.length > 1 || (file && (file.size > 100 * 1024 * 1024 || !['xlsx', 'csv'].includes(extension!)))
  const imported = importJob.current
  useEffect(() => {
    if (imported && !running(imported)) void client.invalidateQueries({ queryKey: ['crm', 'records', schema.object] })
  }, [imported, client, schema.object])

  function submit(path: string, body: object, write: boolean) {
    // Retries of unchanged input must resume the original job after a lost response.
    if (write) key.current ??= crypto.randomUUID()
    return request('jobs/' + path, { method: 'POST', csrfToken, body, idempotencyKey: write ? key.current : undefined })
  }
  const actions = {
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
        const result = readJob(csrfToken, await request('jobs/' + job!.id, { method: 'DELETE', csrfToken }))
        client.setQueryData(['crm', 'jobs', result.id], result)
        setJob(result)
        return
      }
      if (step === 'export') {
        const result = await submit('exports/file', {
          object: schema.object, format,
          query: scope === 'currentSelection' ? criteria : undefined,
          ids: scope === 'selected' && selected ? [...selected.keys()] : undefined,
          columns: exportColumns,
        }, true)
        setJob(readJob(csrfToken, result))
        return
      }
      const apply = step === 'apply'
      const body = new FormData()
      body.append('options', JSON.stringify({
        object: schema.object, format: extension, legacy: legacy || undefined, timeZone: zone || undefined,
        delimiter: extension === 'csv' ? delimiter : undefined,
        encoding: legacyCSV && encoding !== 'auto' ? encoding : undefined,
        skipAutomations: admin && skip || undefined,
        mapping: step === 'read' ? undefined : mapping, digest: apply ? report?.digest : undefined,
      }))
      body.append('file', file)
      const result = await submit(apply ? 'imports/apply' : 'imports/preview', body, apply)
      if (apply) return setJob(readJob(csrfToken, result))
      const inspected = preview.parse(result)
      if (inspected.diagnostic) reportDiagnostic(csrfToken, inspected.diagnostic)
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
    onError: (reason: Error) => {
      if (reason instanceof RecordRequestError && reason.status === 409) {
        if (job) void status.refetch()
        else invalidate()
      }
    },
  }
  const importOperation = useMutation(actions)
  const exportOperation = useMutation(actions)
  const operation = importing ? importOperation : exportOperation

  function invalidate(clear = false) {
    key.current = undefined
    if (importing) setReport(previous => clear || !previous ? undefined : { ...previous, invalidRows: 0, errors: [], digest: undefined, diagnostic: undefined })
  }
  function change(clear = false) {
    operation.reset()
    invalidate(clear)
  }
  function prepareExport() {
    setScope(selected?.size || hasExclusions ? 'selected' : 'currentSelection')
    setOrdering(false)
    setAliases({})
    setColumns((fields ?? available).filter(field => Object.hasOwn(headers, field)))
  }
  function launch(asImport: boolean) {
    if (busy) return
    if (!asImport && !exportJob.job && !exportOperation.isError) prepareExport()
    setImporting(asImport)
    show(true)
  }
  function reset() {
    change(true)
    setJob(undefined)
    if (importing) {
      setFiles([])
      setSkip(false)
      setMapping([])
      if (!allowImport) launch(false)
    } else prepareExport()
  }
  function describe(error: unknown) {
    if (error instanceof RecordRequestError) {
      if (error.status === 409) return text('conflict')
      if (error.status === 413) return text('tooLarge')
      if ([400, 415].includes(error.status)) return text('badInput')
    }
    return problem(error)
  }
  if (schema.object === 'User') return
  const busy = operation.isPending
  const field = { dark, standalone: true, widthUnits: 'full', disabled: busy } as const
  const main = { ...primary, size: 'md' } as const
  const controls = { ...action, size: 'md' } as const
  const diagnostics = current?.rowFailure
  const error = operation.error ?? status.error
  const nameLimit = describeIssue({ code: 'max_length', params: { maxLength: 255 } }, messages)
  function nameIssue(value: string) {
    if (!value.trim()) return describeIssue({ code: 'required' }, messages)
    if (Array.from(value).length > 255) return nameLimit
  }
  const invalidMapping = mapping.some(item => item.newField
    ? !admin || reservedFieldKey(item.field) || !/^[a-z][A-Za-z0-9]{0,127}$/.test(item.field) || Object.hasOwn(schema.fields, item.field) ||
      !!nameIssue(item.newField.label) || mapping.some(other => other !== item && other.field === item.field)
    : !writable.includes(item.field) || (schema.fields[item.field].targets?.length ?? 0) > 1 && !item.target)
  const invalidScope = scope === 'selected' && (!selected?.size || selected.size > 200)
  const invalidColumns = !columns.length || exportColumns.length > 512 || longHeaders.size > 0
  function move(index: number, destination: number) {
    if (busy || index === destination || destination < 0 || destination >= columns.length) return
    change()
    const next = [...columns]
    next.splice(destination, 0, ...next.splice(index, 1))
    setColumns(next)
  }
  const command = {
    id: 'exchange', label: text(allowImport ? 'title' : 'export'), icon: <IconArrowsExchange />,
    onClick: () => launch(importing),
  }
  const dialog = <Modal open={open} title={command.label} onClose={() => { if (!busy) show(false) }}>
      <FieldSet usage="admin">
        <div className="grid w-[34rem] max-w-full min-w-0 grid-cols-1 gap-4 p-4">
          <h2 className="font-semibold">{command.label} · {schema.object}</h2>
          {current ? <>
            <Alert tone={current.state === 'failed' ? 'error' : current.state === 'succeeded' ? 'success' : 'info'}
              dark={dark} title={text(current.state)} description={text('processed', { count: current.processed })} />
            <DiagnosticReport dark={dark} event={current.diagnostic} explained={!!diagnostics?.issues?.length} />
            {diagnostics && <Alert inline tone="error" dark={dark} title={text('row', { row: diagnostics.sourceRow ?? diagnostics.row })}
              description={diagnostics.issues?.map(item => [fieldLabel(item.field), describeIssue(item, messages)].filter(Boolean).join(' · ')).join(' ')} />}
            {running(current) ? <ButtonControl label={text('cancel')} appearance={dialogSecondary(dark)} disabled={busy}
              onClick={() => operation.mutate('cancel')} /> : <>
              {!importing && current.state === 'succeeded' && <ButtonControl label={text('download')} appearance={main}
                disabled={busy} onClick={() => operation.mutate('download')} />}
              <ButtonControl label={text('again')} appearance={dialogSecondary(dark)} disabled={busy} onClick={reset} />
            </>}
            {status.isError && <ButtonControl label={t('retry')} appearance={dialogSecondary(dark)} onClick={() => void status.refetch()} />}
          </> : <>
            {allowImport && <div className="flex gap-2">
              {[false, true].map(mode => <ButtonControl key={String(mode)} label={text(mode ? 'import' : 'export')}
                disabled={busy} appearance={mode === importing ? main : controls}
                onClick={() => { if (mode !== importing) launch(mode) }} />)}
            </div>}
            {importing ? <>
              <p className="text-sm text-muted">{text('hint')}</p>
              <CrmField {...field} fieldType="files" label={text('file')} issue={invalidFile ? text('wrongFile') : undefined}>
                {control => <AttachmentControl {...control} multiple={false} value={files} removeLabel={text('remove')}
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
                {legacyCSV && <Choice dark={dark} label={t('encoding')} disabled={busy}
                  items={['auto', 'utf-8', 'windows-1251']} value={encoding} display={key => key === 'auto' ? t('auto') : key}
                  change={value => { change(true); setEncoding(value) }} />}
                {admin && <CheckboxControl appearance={controls} label={t('skipAutomations')} checked={skip} disabled={busy}
                  onCheckedChange={value => { change(); setSkip(value) }} />}
                <CrmField {...field} fieldType="short_text" label={text('zone')}>
                  {control => <InputControl {...control} value={zone} onValueChange={value => { change(); setZone(value) }} />}
                </CrmField>
                {report && <>
                  <RecordTable<{ values: string[]; index: number }> label={text('file')} emptyLabel={t('empty')}
                    data={report.sample.map((values, index) => ({ values, index }))} rowId={row => String(row.index)}
                    columns={report.headers.map((header, index) => ({
                      id: String(index), header, enableSorting: false,
                      cell: ({ row }) => <div className="max-w-60 truncate">{row.original.values[index]}</div>,
                    }))} />
                  <RecordList readOnly label={text('file')} emptyLabel={t('empty')}
                    data={report.headers.map((header, column) => ({ header, column }))} rowId={row => String(row.column)}>
                    {({ header, column }) => {
                    const item = mapping.find(entry => entry.column === column)
                    const targets = item && !item.newField && schema.fields[item.field]?.targets
                    const added = admin && item?.newField
                    function update(field: string, target?: string, newField?: Column['newField']) {
                      change()
                      const others = mapping.filter(entry => entry.column !== column)
                      setMapping(field || newField ? [...others, { column, field, target, newField }] : others)
                    }
                    function choose(value: string) {
                      if (value !== '$new') return update(value)
                      const type = report?.columns.find(item => item.column === column)?.suggestedType
                      update(/^[a-z][A-Za-z0-9]{0,127}$/.test(header) ? header : '', undefined,
                        { type: type && newTypes.includes(type) ? type : 'short_text', label: header })
                    }
                    return <div className="flex min-w-0 flex-1 flex-wrap gap-2 whitespace-normal">
                      <CrmField {...field} fieldType="enum" label={header}>
                        {control => <SelectControl {...control} value={added ? '$new' : item?.field ?? ''} emptyLabel={t('empty')}
                          items={['', ...admin ? ['$new'] : [], ...writable.filter(key => key === item?.field || !mapping.some(entry => entry.field === key))]}
                          itemLabels={{ ...labels, '': text('skip'), $new: t('newField') }} onValueChange={value => choose(value ?? '')} />}
                      </CrmField>
                      {item && added && <>
                        <TextEntry dark={dark} disabled={busy} label={i18n._('builder.fieldKey')} value={item.field}
                          issue={reservedFieldKey(item.field) ? i18n._('builder.reservedField') :
                            !/^[a-z][A-Za-z0-9]{0,127}$/.test(item.field) ? i18n._('builder.invalidField') :
                            Object.hasOwn(schema.fields, item.field) || mapping.some(other => other !== item && other.field === item.field)
                              ? i18n._('builder.duplicate') : undefined}
                          change={value => update(value, undefined, added)} />
                        <TextEntry dark={dark} disabled={busy} label={i18n._('builder.fieldName')} value={added.label}
                          issue={nameIssue(added.label)}
                          change={label => update(item.field, undefined, { ...added, label })} />
                        <Choice dark={dark} disabled={busy} label={i18n._('builder.type')} items={newTypes} value={added.type}
                          display={key => i18n._('builder.' + key)} change={type => update(item.field, undefined, { ...added, type })} />
                      </>}
                      {item && targets && targets.length > 1 && <CrmField {...field} fieldType="enum" label={text('target')}
                        required issue={!item.target ? describeIssue({ code: 'required' }, messages) : undefined}>
                        {control => <SelectControl {...control} items={targets} value={item.target ?? null} emptyLabel={t('empty')}
                          onValueChange={value => update(item.field, value ?? undefined)} />}
                      </CrmField>}
                    </div>
                    }}
                  </RecordList>
                  {!report.errors.length && <p>{text('count', { rows: report.rows, invalid: report.invalidRows })}</p>}
                  {mapping.some(item => item.newField) && <Alert tone="warning" dark={dark} title={t('confirmFields')}
                    description={mapping.flatMap(item => item.newField ? [item.newField.label] : []).join(', ')} />}
                  {Object.values(report.matches).some(Boolean) && <p>{text('matches', report.matches)}</p>}
                  <DiagnosticReport dark={dark} event={report.diagnostic} explained={!!report.errors.length} />
                  {!!report.errors.length && <Alert inline tone="error" dark={dark}
                    title={text('count', { rows: report.rows, invalid: report.invalidRows })}
                    description={<>{report.errors.map((item, index) => <span key={index} className="block">
                      <strong>{[text('row', { row: item.row }), fieldLabel(item.field)].filter(Boolean).join(' · ')}</strong>
                      {' · '}{describeIssue(item, messages)}
                    </span>)}</>} />}
                </>}
                <ButtonControl appearance={main} disabled={busy || !!report && (!mapping.length || invalidMapping)}
                  label={text(!report ? 'read' : report.digest ? 'startImport' : 'validate')}
                  onClick={() => operation.mutate(!report ? 'read' : report.digest ? 'apply' : 'validate')} />
              </>}
            </> : <>
              <Choice dark={dark} label={t('exportArea')} items={['all', 'currentSelection', ...selected?.size || hasExclusions ? ['selected'] : []]}
                value={scope} display={key => key === 'selected' && selected ? t(key) + ' · ' + selected.size : t(key)} disabled={busy}
                change={value => { change(); setScope(value) }} />
              {invalidScope && <Alert tone="warning" dark={dark} title={t(hasExclusions ? 'exportExclusions' : 'selectionLimit')} />}
              <CrmField {...field} fieldType="enum" label={text('format')}>
                {control => <SelectControl {...control} items={['xlsx', 'csv']} value={format} emptyLabel={t('empty')}
                  itemLabels={{ xlsx: 'XLSX', csv: 'CSV' }} onValueChange={value => { change(); setFormat(value ?? 'xlsx') }} />}
              </CrmField>
              <CrmField {...field} fieldType="multi_enum" label={text('columns')}
                issue={columns.length < 1 || exportColumns.length > 512 ? text('largeSelection') : undefined}>
                {control => <MultiChoiceControl {...control} items={['id', ...available]} itemLabels={headers}
                  value={columns} onValueChange={value => { change(); setColumns(value) }}
                  emptyLabel={t('empty')} removeLabel={text('remove')} />}
              </CrmField>
              <ButtonControl appearance={dialogSecondary(dark)} label={t('exportHeaders')} disabled={busy || !columns.length} aria-expanded={ordering}
                onClick={() => setOrdering(!ordering)} />
              {!ordering && longHeaders.size > 0 && <Alert inline tone="error" dark={dark}
                title={[t('exportHeaders'), ...Array.from(longHeaders, key => headers[key])].join(' · ')} description={nameLimit} />}
              {ordering && <div className="grid max-h-[35dvh] grid-cols-1 gap-2 overflow-auto">
                <RecordList label={text('columns')} emptyLabel={t('empty')} data={columns.map((key, index) => ({ key, index }))}
                  rowId={row => row.key} moveLabel={row => t('move') + ' · ' + headers[row.key]} canMove={() => !busy}
                  onReorder={(row, _, to) => move(row.index, to)}>
                  {({ key, index }) => <div className="flex min-w-0 flex-1 items-end gap-1 whitespace-normal">
                  <div className="min-w-0 flex-1">
                    <TextEntry dark={dark} disabled={busy} label={headers[key]} value={aliases[key] ?? headers[key]} required={false}
                      issue={longHeaders.has(key) ? nameLimit : undefined}
                      change={value => { change(); setAliases({ ...aliases, [key]: value }) }} />
                  </div>
                  <ButtonControl iconOnly appearance={controls} label={t('up') + ' · ' + headers[key]} leading={<IconArrowUp />}
                    disabled={busy || !index} onClick={() => move(index, index - 1)} />
                  <ButtonControl iconOnly appearance={controls} label={t('down') + ' · ' + headers[key]} leading={<IconArrowDown />}
                    disabled={busy || index === columns.length - 1} onClick={() => move(index, index + 1)} />
                  </div>}
                </RecordList>
              </div>}
              <ButtonControl appearance={main} label={text('startExport')} disabled={busy || invalidScope || invalidColumns}
                onClick={() => operation.mutate('export')} />
            </>}
          </>}
          {error && <Alert tone="error" dark={dark} title={describe(error)} />}
          <ButtonControl label={t('close')} appearance={dialogSecondary(dark)} disabled={busy} onClick={() => show(false)} />
        </div>
      </FieldSet>
    </Modal>
  return { command, dialog, onImport: allowImport ? () => launch(true) : undefined, onExport: () => launch(false) }
}
