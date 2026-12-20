import { IconArrowsExchange } from '@tabler/icons-react'
import { useIsMutating, useMutation, useQueryClient } from '@tanstack/react-query'
import { useId, useState } from 'react'
import { RecordRequestError, request, requestRaw } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { AttachmentControl, downloadFile } from '../ui/AttachmentControl'
import { CrmField } from '../ui/CrmField'
import { SettingsDialog } from '../ui/SettingsDialog'
import { MultiChoiceControl } from '../ui/MultiChoiceControl'
import type { RelationRecord } from '../ui/RelationControl'
import { Alert, MessageDialog } from '../ui/feedback/Feedback'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { Backup } from './Backup'
import { useBuilderLabels } from './BuilderFields'
import { BuilderMatches, type Resolutions } from './BuilderMatches'
import { RecordPicker } from './RecordPicker'
import { caption, setting, type Manager } from './builder-model'
import {
  envelope, InvalidPackage, packageLimit, parsePackage, review, selectionLimit, TransferLimit, type Package, type Review,
} from './builder-transfer'
import { quiet } from './runtime'

type Props = {
  onRestored?: () => void
  dark: boolean; data: Manager; csrfToken: string; onPublished: (key: string) => void
}

const path = 'admin/configuration/'
const noChoices = { decisions: {}, replacements: {} }
class UnsupportedFile extends Error {}

async function readPackage(entries: File[]): Promise<{ archive: File; pack?: never } | { archive?: never; pack: Package }> {
  if (entries.length !== 1) throw new UnsupportedFile()
  const file = entries[0]
  if (/\.zip$/i.test(file.name) || ['application/zip', 'application/x-zip-compressed'].includes(file.type)) {
    return { archive: file }
  }
  // Downloads can have opaque names or no MIME type. Inspect only a short
  // prefix before applying the JSON size limit or decoding the whole file.
  if (!/\.json$/i.test(file.name) && file.type !== 'application/json') {
    const header = await file.slice(0, 64).text()
    if (header.startsWith('PK\x03\x04')) return { archive: file }
    if (!header.trimStart().startsWith('{')) throw new UnsupportedFile()
  }
  if (file.size > packageLimit) throw new TransferLimit()
  try {
    return { pack: parsePackage(await file.text()) }
  } catch {
    throw new InvalidPackage()
  }
}

function TransferError({ dark, error }: { dark: boolean; error: Error }) {
  const { b, problem } = useBuilderLabels(dark)
  let title = problem(error)
  if (error instanceof UnsupportedFile) title = b('unsupportedFile')
  if (error instanceof InvalidPackage) title = b('invalidPackage')
  if (error instanceof TransferLimit) title = b('packageLimit')
  if (error instanceof RecordRequestError) {
    if (error.status === 413) title = b('packageLimit')
    if (error.status === 409) title = b('stalePackage')
    if (error.code === 'invalid_import') title = b('invalidImport')
    if (error.code === 'missing_import_dependency') title = b('missingImport')
    if (error.issues.length) title += ' · ' + error.issues.map(issue =>
      [issue.object, issue.id, issue.field, issue.path, issue.code].filter(Boolean).join(' · ')).join(', ')
  }
  return <Alert dark={dark} tone="error" title={title} />
}

function Selection({ dark, disabled, label, items, labels, value, change }: {
  dark: boolean; disabled: boolean; label: string; items: string[]; labels: Record<string, string>
  value: string[]; change: (next: string[]) => void
}) {
  const { b } = useBuilderLabels(dark)
  if (!items.length) return null
  return <CrmField dark={dark} disabled={disabled} standalone widthUnits="full" fieldType="multi_enum" label={label}>
    {control => <MultiChoiceControl {...control} items={items} itemLabels={labels} emptyLabel={label}
      removeLabel={b('removeTarget')} value={value} onValueChange={change} />}
  </CrmField>
}

function Summary({ dark, result, catalogs }: { dark: boolean; result: Review; catalogs: Package['catalogs'] }) {
  const { b } = useBuilderLabels(dark)
  return <>
    {!!result.objects.length && <p className="wrap-anywhere">{b('modified')} · {result.objects.join(', ')}</p>}
    {!!result.catalogs?.length && <p className="wrap-anywhere">{b('optionCatalogs')} · {result.catalogs.map(id => catalogs[id] ?? id).join(', ')}</p>}
    {Object.entries(result.dependencies).map(([key, dependencies]) =>
      <p key={key} className="wrap-anywhere">{b('depends')} · {key} → {dependencies.join(', ')}</p>)}
    {result.records > 0 && <p>{b('importCount')} · {result.records}</p>}
    {result.conflicts.map(({ object, code, path }, index) =>
      <Alert key={index} dark={dark} tone="error" title={[object, path, b('conflict.' + code)].filter(Boolean).join(' · ')} />)}
    {!result.conflicts.length && !result.objects.length && !result.catalogs?.length && !result.records &&
      <Alert dark={dark} tone="info" title={b('unchanged')} />}
  </>
}

export function BuilderTransfer(props: Props) {
  const { action, b } = useBuilderLabels(props.dark)
  const [open, show] = useState(false)
  return <>
    <ButtonControl label={b('transfer')} appearance={action} leading={<IconArrowsExchange />} onClick={() => show(true)} />
    {open && <TransferDialog {...props} close={() => show(false)} />}
  </>
}

export function TransferDialog({ dark, data, csrfToken, onPublished, onRestored, close, standalone }: Props & { close: () => void; standalone?: boolean }) {
  const { action, primary, b, t } = useBuilderLabels(dark)
  const client = useQueryClient()
  const [importing, mode] = useState(false)
  const [objects, select] = useState<string[]>([])
  const [sources, chooseSources] = useState<Record<string, RelationRecord[]>>({})
  const [{ files, generation }, choose] = useState({ files: [] as File[], generation: 0 })
  const archiveKey = ['legacy-import', useId()]
  const archiveBusy = useIsMutating({ mutationKey: archiveKey }) > 0
  const [records, chooseRecords] = useState<string[]>([])
  const [keep, preserve] = useState<string[]>([])
  const [resolutions, resolve] = useState<Resolutions>(noChoices)
  const [report, setReport] = useState<Review>()
  const [confirm, ask] = useState(false)

  const custom = data.objects.filter(item => item.instance)
  const definitions = custom.filter(item => item.open).map(item => item.key)
  const active = custom.filter(item => !setting(item, 'archived')?.value).map(item => item.key)
  const labels = Object.fromEntries(custom.map(item => [item.key, caption(item) + ' · ' + item.key]))
  const selected = Object.values(sources).flatMap(rows => rows.map(row => row.id))
  const count = importing ? records.length : selected.length
  const overLimit = objects.length > selectionLimit || count > selectionLimit
  const send = { method: 'POST', csrfToken } as const
  const download = useMutation({
    ...quiet,
    mutationFn: async () => {
      const byObject = Object.fromEntries(Object.entries(sources).filter(([, rows]) => rows.length)
        .map(([object, rows]) => [object, rows.map(row => row.id)]))
      const result = await requestRaw(path + 'export', { ...send, body: { objects, records: byObject } })
      const blob = await result.blob()
      downloadFile(new File([blob], 'mpcrm.configuration.json', { type: 'application/json' }))
    },
  })
  const load = useMutation({
    ...quiet,
    mutationFn: readPackage,
    onSuccess: ({ pack }) => {
      if (pack) { select(pack.objects); chooseRecords(pack.records) }
    },
  })
  const { pack, archive } = load.data ?? {}
  function refresh(error: Error) {
    if (error instanceof RecordRequestError && error.status === 409) {
      void client.invalidateQueries({ queryKey: ['crm', 'builder'] })
    }
  }
  const check = useMutation({
    ...quiet,
    mutationFn: async () => {
      if (!pack) throw new InvalidPackage()
      const replacements = Object.fromEntries(Object.entries(resolutions.replacements).map(([key, row]) => [key, row.id]))
      const selection = { objects, records, keepExisting: keep, decisions: resolutions.decisions, replacements }
      const rawJSON = envelope(pack.source, selection)
      const result = review.parse(await request(path + 'preview', { ...send, rawJSON }))
      if (result.revision !== data.revision) throw new RecordRequestError(409)
      return { result, selection, source: pack.source }
    },
    onSuccess: ({ result }) => setReport(result),
    onError: refresh,
  })
  const preview = check.data
  const result = preview?.result.revision === data.revision ? preview.result : undefined
  const ready = !!result?.digest && !result.conflicts.length && result.objects.length + result.records + (result.catalogs?.length ?? 0) > 0
  const apply = useMutation({
    ...quiet,
    mutationFn: async () => {
      if (!preview || !ready || !result?.digest) throw new InvalidPackage()
      const rawJSON = envelope(preview.source, preview.selection, result.digest)
      review.parse(await request(path + 'apply', { ...send, rawJSON }))
    },
    onSuccess: () => { close(); onPublished('') },
    onError: error => { check.reset(); refresh(error) },
  })
  const busy = archiveBusy || download.isPending || load.isPending || check.isPending || apply.isPending
  const error = load.error ?? download.error ?? check.error ?? apply.error
  function invalidate(next?: Resolutions) {
    check.reset()
    apply.reset()
    download.reset()
    ask(false)
    resolve(next ?? noChoices)
    if (!next) setReport(undefined)
  }
  function changeFiles(next: File[]) {
    invalidate()
    choose(previous => ({ files: next, generation: previous.generation + 1 }))
    select([])
    preserve([])
    chooseRecords([])
    chooseSources({})
    load.reset()
    if (next.length) load.mutate(next)
  }
  const field = { dark, disabled: busy }
  const blocked = busy || overLimit || !objects.length && !count
  const actions = !archive && (!importing ?
    <ButtonControl label={b('download')} appearance={primary} onClick={() => download.mutate()} disabled={blocked} /> :
    ready ? <ButtonControl label={b('applyConfig')} appearance={primary} disabled={busy}
      onClick={() => records.length ? ask(true) : apply.mutate()} /> :
      pack && <ButtonControl label={b('preview')} appearance={primary} disabled={blocked}
        onClick={() => { apply.reset(); check.mutate() }} />)
  const content = <>
    {!archive && <p className="text-sm text-muted">{b(importing ? 'importHint' : 'transferHint')}</p>}
    <div className="flex flex-wrap gap-2">
      {[false, true].map(value => <ButtonControl key={String(value)} label={b(value ? 'importDefinitions' : 'exportDefinitions')}
        appearance={value === importing ? primary : action} disabled={busy}
        onClick={() => { if (value !== importing) { changeFiles([]); mode(value) } }} />)}
    </div>
    {importing && <CrmField {...field} standalone widthUnits="full" fieldType="files" label={b('packageFile')}>
      {control => <AttachmentControl {...control} multiple={false} value={files} onValueChange={changeFiles} removeLabel={b('removeFile')} />}
    </CrmField>}
    {load.isPending && <ShellLoading>{t('loading')}</ShellLoading>}
    {archive && <Backup key={generation} dark={dark} csrfToken={csrfToken} onRestored={onRestored}
      embedded={{ file: archive, dialog: !standalone, mutationKey: archiveKey, onReset: () => changeFiles([]), onBack: close }} />}
    {(!importing || pack) && <Selection {...field} label={b('transferObjects')} items={pack?.objects ?? definitions}
      labels={labels} value={objects} change={values => { invalidate(); select(values); preserve(keep.filter(key => values.includes(key))) }} />}
    {!importing && <>
      <Selection {...field} label={b('recordSources')} items={active} labels={labels} value={Object.keys(sources)}
        change={keys => { invalidate(); chooseSources(Object.fromEntries(keys.map(key => [key, sources[key] ?? []]))) }} />
      {Object.entries(sources).map(([key, rows]) => <RecordPicker key={key} {...field} csrfToken={csrfToken} object={key}
        label={b('transferRecords') + ' · ' + labels[key]} showId multiple value={rows} excluded={new Set(selected)}
        change={next => { invalidate(); chooseSources({ ...sources, [key]: next }) }} />)}
    </>}
    {pack && <>
      <Selection {...field} label={b('keep')} items={objects.filter(key => labels[key])}
        labels={labels} value={keep} change={values => { invalidate(); preserve(values) }} />
      <Selection {...field} label={b('transferRecords')} items={pack.records} labels={pack.labels}
        value={records} change={values => { invalidate(); chooseRecords(values) }} />
      {pack.records.length > 1 && <div>
        <ButtonControl label={b(records.length ? 'clearRecords' : 'selectRecords')} disabled={busy} appearance={action}
          onClick={() => { invalidate(); chooseRecords(records.length ? [] : pack.records) }} />
      </div>}
    </>}
    {count > 0 && <p className="text-sm text-muted">{b('selectedRecords')} · {count} / {selectionLimit}</p>}
    {overLimit && <Alert dark={dark} tone="error" title={b('selectionLimit')} />}
    {pack && result && <Summary dark={dark} result={result} catalogs={pack.catalogs} />}
    {pack && report && <>
      {!result && !busy && !error && <Alert dark={dark} tone="info" title={b('reviewAgain')} />}
      <BuilderMatches {...field} csrfToken={csrfToken} report={report} pack={pack} records={records} value={resolutions} change={invalidate} />
    </>}
    {error && <TransferError dark={dark} error={error} />}
    {confirm && ready && result && <MessageDialog open dark={dark} tone="warning" size="md" title={b('confirmImportTitle')}
      description={b('modified') + ' · ' + result.objects.length + '. ' + b('importCount') + ' · ' + result.records}
      cancelLabel={t('cancel')} onClose={() => ask(false)}
      confirm={{ label: b('confirmImport'), onClick: () => { ask(false); apply.mutate() } }} />}
  </>
  if (standalone) return <section className="grid max-h-[85dvh] w-2xl max-w-full grid-cols-1 gap-3 overflow-auto p-4">
    {content}
    {!archive && <footer className="flex flex-wrap justify-end gap-2">
      <ButtonControl label={t('back')} appearance={action} disabled={busy} onClick={close} />
      {actions}
    </footer>}
  </section>
  return <SettingsDialog dark={dark} title={b('transfer')} busy={busy} onClose={close} cancelLabel={t('back')}
    dirty={!!files.length || !!objects.length || !!Object.keys(sources).length} actions={actions}>
    {content}
  </SettingsDialog>
}
