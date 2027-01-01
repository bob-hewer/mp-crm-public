import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { RecordRequestError, request, requestRaw } from '../records'
import { useDraftGuard } from '../unsaved'
import { ButtonControl } from '../ui/ActionControls'
import { AttachmentControl, downloadFile } from '../ui/AttachmentControl'
import { CrmField } from '../ui/CrmField'
import { SettingsDialog } from '../ui/SettingsDialog'
import type { RelationRecord } from '../ui/RelationControl'
import { Alert } from '../ui/feedback/Feedback'
import { describeIssue, feedbackLabels } from '../ui/feedback/messages'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { Backup } from './Backup'
import { Choice, Toggle, useBuilderLabels } from './BuilderFields'
import { BuilderMatches, type Resolutions } from './BuilderMatches'
import { SystemTransfer } from './SystemTransfer'
import { TransferDifferences, TransferLosses } from './TransferDifferences'
import { validRoleKey } from './RoleCopyDialog'
import { ExportRoles, ImportRoles, Selection, missingScope, selectedRoles, type RoleSelection } from './TransferRoles'
import { RecordPicker } from './RecordPicker'
import { caption, setting } from './builder-model'
import { useBuilderCatalog } from './builder-publication'
import {
  envelope, InvalidPackage, InvalidSystem, SystemLimit, systemPackage, packageLimit, parsePackage, review, selectionLimit, TransferLimit, type Package, type Review, type RolePlan, type Choices,
} from './builder-transfer'
import { quiet } from './runtime'

type Props = {
  onRestored?: () => void
  dark: boolean
  admin: boolean
  canManage: boolean
  importing: boolean
  csrfToken: string
  onPublished: (key: string) => void
}

const path = 'admin/configuration/'
const noChoices = { decisions: {}, replacements: {} }
class UnsupportedFile extends Error {}

async function readPackage(entries: File[]): Promise<{ archive?: File; pack?: Package; system?: File }> {
  if (entries.length !== 1) throw new UnsupportedFile()
  const file = entries[0]
  // Names and MIME types can be missing or disagree with the content.
  // Inspect a bounded prefix before deciding which size limit to enforce.
  const header = await file.slice(0, 512).text()
  if (await systemPackage(file, header)) return { system: file }
  if (header.startsWith('PK\x03\x04')) return { archive: file }
  if (!header.trimStart().startsWith('{')) {
    if (/\.zip$/i.test(file.name) || ['application/zip', 'application/x-zip-compressed'].includes(file.type)) {
      return { archive: file }
    }
    if (!/\.json$/i.test(file.name) && file.type !== 'application/json') throw new UnsupportedFile()
  }
  if (file.size > packageLimit) throw new TransferLimit()
  try {
    return { pack: parsePackage(await file.text()) }
  } catch {
    throw new InvalidPackage()
  }
}

function TransferError({ dark, error }: { dark: boolean; error: Error }) {
  const { b, i18n, problem } = useBuilderLabels(dark)
  let title = problem(error)
  if (error instanceof InvalidSystem) title = b('systemInvalid')
  if (error instanceof SystemLimit) title = b('systemSize')
  if (error instanceof UnsupportedFile) title = b('unsupportedFile')
  if (error instanceof InvalidPackage) title = b('invalidPackage')
  if (error instanceof TransferLimit) title = b('packageLimit')
  if (error instanceof RecordRequestError) {
    if (error.status === 413) title = b('packageLimit')
    if (error.status === 409) title = b('stalePackage')
    if (error.code === 'invalid_import') title = b('invalidImport')
    if (error.code === 'missing_import_dependency') title = b('missingImport')
    if (error.issues.length) {
      const labels = feedbackLabels(i18n.locale === 'ru' ? 'ru' : 'en')
      return <>{error.issues.map((issue, index) =>
        <Alert key={index} dark={dark} tone="error" dismiss={false} title={describeIssue(issue, labels)}
          description={[issue.object, issue.id, issue.path || issue.field].filter(Boolean).join(' · ')} />)}</>
    }
  }
  return <Alert dark={dark} tone="error" title={title} />
}

function Summary({ dark, result, catalogs }: { dark: boolean; result: Review; catalogs: Package['catalogs'] }) {
  const { b } = useBuilderLabels(dark)
  return <>
    {!!result.objects.length && <p className="wrap-anywhere">{b('modified')} · {result.objects.join(', ')}</p>}
    {!!result.catalogs?.length && <p className="wrap-anywhere">{b('optionCatalogs')} · {result.catalogs.map(id => catalogs[id] ?? id).join(', ')}</p>}
    {Object.entries(result.dependencies).map(([key, dependencies]) =>
      <p key={key} className="wrap-anywhere">{b('depends')} · {key} → {dependencies.join(', ')}</p>)}
    {result.creationChanges?.map(({ object, field, targets }) =>
      <Alert key={object + '.' + field} dark={dark} tone="warning" dismiss={false}
        title={[b('creationChanges'), object + '.' + field, targets.join(', ')].join(' · ')} />)}
    {!!result.settings?.length && <p className="wrap-anywhere">{b('changedSettings')} · {result.settings.join(', ')}</p>}
    {result.records > 0 && <p>{b('importCount')} · {result.records}</p>}
    {result.conflicts.map(({ object, code, path }, index) =>
      <Alert key={index} dark={dark} tone="error" dismiss={false} title={[object, path, b('conflict.' + code)].filter(Boolean).join(' · ')} />)}
    {!result.conflicts.length && !result.objects.length && !result.catalogs?.length && !result.settings?.length && !result.records &&
      <Alert dark={dark} tone="info" title={b('unchanged')} />}
  </>
}

export function BuilderTransfer({ dark, csrfToken, onPublished, onRestored, importing, admin, canManage }: Props) {
  const { action, primary, b, t, i18n } = useBuilderLabels(dark)
  const client = useQueryClient()
  const [full, entire] = useState(false)
  const [objects, select] = useState<string[]>([])
  const [sources, chooseSources] = useState<Record<string, RelationRecord[]>>({})
  const [{ files, generation }, choose] = useState({ files: [] as File[], generation: 0 })
  const [records, chooseRecords] = useState<string[]>([])
  const [includeMessages, withMessages] = useState(false)
  const [roleSelection, selectRoles] = useState<RoleSelection>()
  const [roles, planRoles] = useState<RolePlan>({})
  const [choices, setChoices] = useState<Choices>({})
  const [resolutions, resolve] = useState<Resolutions>(noChoices)
  const [report, setReport] = useState<Review>()
  const [receipt, setReceipt] = useState<Review>()
  const [confirm, ask] = useState(false)

  const load = useMutation({
    ...quiet,
    mutationFn: readPackage,
    onSuccess: ({ pack }) => {
      if (pack) {
        select(pack.objects)
        withMessages(pack.hasMessages)
        chooseRecords(pack.records)
        planRoles(Object.fromEntries(Object.keys(pack.roles).map(id => [id, { action: 'skip' }])))
      }
    },
  })
  const { pack, archive, system } = load.data ?? {}
  // Reading a ZIP must work independently of the native configuration catalog.
  const catalog = useBuilderCatalog({ locale: i18n.locale, admin, canManage, enabled: !importing && !full || !!pack })
  const data = catalog.data
  const available = data?.objects ?? []
  const definitions = available.filter(item => item.open).map(item => item.key)
  const active = available.filter(item => item.instance && !setting(item, 'archived')?.value).map(item => item.key)
  const labels = Object.fromEntries(available.map(item => [item.key, caption(item) + ' · ' + item.key]))
  const selected = Object.values(sources).flatMap(rows => rows.map(row => row.id))
  const count = importing ? records.length : selected.length
  const overLimit = objects.length > selectionLimit || count > selectionLimit
  const send = { method: 'POST', csrfToken } as const
  const download = useMutation({
    ...quiet,
    mutationFn: async () => {
      const byObject = Object.fromEntries(Object.entries(sources).filter(([, rows]) => rows.length)
        .map(([object, rows]) => [object, rows.map(row => row.id)]))
      const result = await requestRaw(path + 'export', { ...send, body: { mode: 'selective', objects, records: byObject, ...roleSelection,
        ...includeMessages && { includeMessages } } })
      const blob = await result.blob()
      downloadFile(new File([blob], 'mpcrm.configuration.json', { type: 'application/json' }))
    },
  })
  function refresh(error: Error) {
    if (error instanceof RecordRequestError && error.status === 409) {
      void client.invalidateQueries({ queryKey: ['crm', 'builder'] })
    }
  }
  const check = useMutation({
    ...quiet,
    mutationFn: async ({ choices, stale }: { choices: Choices; stale?: boolean }) => {
      if (!pack) throw new InvalidPackage()
      const replacements = Object.fromEntries(Object.entries(resolutions.replacements).map(([key, row]) => [key, row.id]))
      const selection = { objects, records, choices, decisions: resolutions.decisions, replacements,
        ...pack.hasMessages && { includeMessages },
        ...Object.keys(roles).length && { roles: selectedRoles(roles, objects) } }
      const rawJSON = envelope(pack.source, selection)
      const result = review.parse(await request(path + 'preview', { ...send, rawJSON }))
      const revision = stale ? (await catalog.refetch()).data?.revision : data?.revision
      if (result.revision !== revision) throw new RecordRequestError(409)
      return { result, selection, source: pack.source, stale }
    },
    onSuccess: ({ result, stale }) => {
      setReport(result)
      ask(!!stale && !!records.length)
    },
    onError: refresh,
  })
  const preview = check.data
  const result = preview && preview.result.revision === data?.revision ? preview.result : undefined
  const ready = !!result?.digest && !result.conflicts.length && result.objects.length + result.records + (result.catalogs?.length ?? 0) + (result.settings?.length ?? 0) > 0
  const apply = useMutation({
    ...quiet,
    mutationFn: async () => {
      if (!preview || !ready || !result?.digest) throw new InvalidPackage()
      const rawJSON = envelope(preview.source, preview.selection, result.digest)
      return review.parse(await request(path + 'apply', { ...send, rawJSON }))
    },
    onSuccess: imported => { changeFiles([]); setReceipt(imported); onPublished('') },
    onError: error => {
      check.reset()
      if (error instanceof RecordRequestError && error.status === 409) check.mutate({ choices, stale: true })
    },
  })
  const busy = download.isPending || load.isPending || check.isPending || apply.isPending
  const error = load.error ?? download.error ?? check.error ?? (!preview && !check.isPending ? apply.error : null)
  function invalidate(next?: Resolutions) {
    check.reset()
    apply.reset()
    download.reset()
    ask(false)
    resolve(next ?? noChoices)
    setReceipt(undefined)
    if (!next) { setReport(undefined); setChoices({}) }
  }
  function changeFiles(next: File[]) {
    invalidate()
    choose(previous => ({ files: next, generation: previous.generation + 1 }))
    select([])
    planRoles({})
    withMessages(false)
    chooseRecords([])
    chooseSources({})
    load.reset()
    if (next.length) load.mutate(next)
  }
  useDraftGuard(busy || !archive && !system && !!files.length)
  const field = { dark, disabled: busy }
  const scopeError = Object.values(selectedRoles(roles, objects)).some(plan => plan.action !== 'skip' && missingScope(plan))
  const missingRole = importing ? Object.values(roles).some(plan =>
    plan.action === 'merge' && !plan.target || plan.action === 'create' && (!plan.name.trim() || !validRoleKey(plan.key))) :
    !!roleSelection && !roleSelection.roles.length
  const hasResources = importing ? Object.values(roles).some(plan => plan.action !== 'skip') : roleSelection?.includeResources
  const empty = !objects.length && !count && !hasResources && !includeMessages
  const blocked = !data || busy || overLimit || missingRole || scopeError || empty
  const actions = !archive && (!importing ?
    <ButtonControl label={b('download')} appearance={primary} onClick={() => download.mutate()} disabled={blocked} /> :
    ready ? <ButtonControl label={b('applyConfig')} appearance={primary} disabled={busy}
      onClick={() => records.length ? ask(true) : apply.mutate()} /> :
      data && pack && <ButtonControl label={b('preview')} appearance={primary} disabled={blocked}
        onClick={() => { apply.reset(); check.mutate({ choices }) }} />)
  const picker = (disabled: boolean, description?: string) => <CrmField dark={dark} disabled={disabled} standalone widthUnits="full"
    fieldType="files" label={b('packageFile')} description={description}>
    {control => <AttachmentControl {...control} multiple={false} value={files} onValueChange={changeFiles} removeLabel={b('removeFile')} />}
  </CrmField>
  const mode = (disabled: boolean) => <Choice dark={dark} disabled={disabled} label={b('transferMode')}
    items={['selective', 'full']} display={mode => b('transferMode.' + mode)} value={full ? 'full' : 'selective'}
    change={mode => { invalidate(); entire(mode === 'full') }} />
  if (full || system) return <SystemTransfer key={generation} dark={dark} csrfToken={csrfToken}
    file={system} selector={system ? picker : mode} />
  return <section aria-label={b(importing ? 'importDefinitions' : 'exportDefinitions')}
    className="shell-page">
    <div className="grid max-w-3xl min-w-0 grid-cols-1 gap-3">
      {!importing && mode(busy)}
      {!archive && <p className="text-sm text-muted">{b(importing ? 'importHint' : 'transferHint')}</p>}
      {importing && !archive && picker(busy)}
      {(load.isPending || catalog.isLoading) && <ShellLoading>{t('loading')}</ShellLoading>}
      {(!importing || pack) && catalog.error && <>
        <TransferError dark={dark} error={catalog.error} />
        <ButtonControl label={t('retry')} appearance={action} onClick={() => void catalog.refetch()} />
      </>}
      {archive && <Backup key={generation} dark={dark} csrfToken={csrfToken} onRestored={onRestored}
        file={archive} picker={picker} onReset={() => changeFiles([])} />}
      {(!importing || pack) && <Selection {...field} label={b('transferObjects')} items={pack?.objects ?? definitions}
        labels={labels} value={objects} change={values => { invalidate(); select(values) }} />}
      {(!importing || pack?.hasMessages) && <Toggle {...field} label={b('interfaceTranslations')} checked={includeMessages}
        change={next => { invalidate(); withMessages(next) }} />}
      {!importing && <>
        <ExportRoles {...field} csrfToken={csrfToken} value={roleSelection} change={next => { invalidate(); selectRoles(next) }} />
        <Selection {...field} label={b('recordSources')} items={active} labels={labels} value={Object.keys(sources)}
          change={keys => { invalidate(); chooseSources(Object.fromEntries(keys.map(key => [key, sources[key] ?? []]))) }} />
        {Object.entries(sources).map(([key, rows]) => <RecordPicker key={key} {...field} csrfToken={csrfToken} object={key}
          label={b('transferRecords') + ' · ' + labels[key]} showId multiple value={rows} excluded={new Set(selected)}
          change={next => { invalidate(); chooseSources({ ...sources, [key]: next }) }} />)}
      </>}
      {pack && <>
        {!!Object.keys(pack.roles).length && <ImportRoles {...field} objects={objects} csrfToken={csrfToken} roles={pack.roles}
          value={roles} change={next => { invalidate(); planRoles(next) }} />}
        <Selection {...field} label={b('transferRecords')} items={pack.records} labels={pack.labels}
          value={records} change={values => { invalidate(); chooseRecords(values) }} />
        {pack.records.length > 1 && <div>
          <ButtonControl label={b(records.length ? 'clearRecords' : 'selectRecords')} disabled={busy} appearance={action}
            onClick={() => { invalidate(); chooseRecords(records.length ? [] : pack.records) }} />
        </div>}
      </>}
      {count > 0 && <p className="text-sm text-muted">{b('selectedRecords')} · {count} / {selectionLimit}</p>}
      {(!importing || pack) && empty && <p className="text-sm text-muted">{b('emptySelection')}</p>}
      {scopeError && <p className="text-sm text-muted">{b('permissionHint')}</p>}
      {missingRole && <p className="text-sm text-muted">{b('selectRoleHint')}</p>}
      {overLimit && <Alert dark={dark} tone="error" title={b('selectionLimit')} />}
      {pack && result && <Summary dark={dark} result={result} catalogs={pack.catalogs} />}
      {pack && report && <>
        {!result && !busy && !error && <Alert dark={dark} tone="info" title={b('reviewAgain')} />}
        <BuilderMatches {...field} csrfToken={csrfToken} report={report} pack={pack} records={records} value={resolutions} change={invalidate} />
      </>}
      {receipt && <Alert inline dark={dark} tone="success" title={i18n._('backup.accepted')}
        description={b('modified') + ' · ' + receipt.objects.length + '. ' + i18n._('backup.imported') + ' · ' + receipt.records} />}
      {error && <TransferError dark={dark} error={error} />}
      <footer className="flex flex-wrap justify-end gap-2 empty:hidden">
        {pack && !!report?.differences?.length && <TransferDifferences {...field} nodes={report.differences} choices={choices}
          change={next => { apply.reset(); setChoices(next); check.mutate({ choices: next }) }} />}
        {actions}
      </footer>
      {confirm && ready && result && <SettingsDialog dark={dark} title={b('confirmImportTitle')} explicit
        cancelLabel={t('cancel')} onClose={() => ask(false)}
        actions={<ButtonControl label={b('confirmImport')} appearance={primary} onClick={() => { ask(false); apply.mutate() }} />}>
        {preview?.stale && <Alert inline dark={dark} tone="warning" title={b('systemChanged')} />}
        {result.losses && <TransferLosses dark={dark} losses={result.losses} />}
        <p>{b('modified')} · {result.objects.length}. {b('importCount')} · {result.records}</p>
      </SettingsDialog>}
    </div>
  </section>
}
