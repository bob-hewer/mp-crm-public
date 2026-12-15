import { IconPlus, IconTrash } from '@tabler/icons-react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router'
import { z } from 'zod'
import { RecordRequestError, request } from '../records'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { AttachmentControl } from '../ui/AttachmentControl'
import { CardSection } from '../ui/card/CardSection'
import { CrmField } from '../ui/CrmField'
import { CheckboxControl } from '../ui/ValueControls'
import { Alert } from '../ui/feedback/Feedback'
import { describeIssue, feedbackLabels } from '../ui/feedback/messages'
import { FieldSet } from '../ui/field-presentation'
import { RecordList } from '../ui/records/RecordList'
import { RecordTable } from '../ui/records/RecordTable'
import { textClasses } from '../ui/typography'
import { BackupWarnings, mergeWarnings, warningReport } from './BackupWarnings'
import { TextEntry } from './BuilderFields'
import { quiet, useLabels, type Screen } from './runtime'
import { objectKey } from './schema'

const endpoint = 'admin/imports/legacy/'
const maxBytes = 128 * 1024 * 1024
const inventory = z.object({
  selected: z.string().array(), unsupported: z.string().array(), restoreAvailable: z.boolean().optional(),
})
const catalog = z.object({ revision: z.string().min(1) })
const review = inventory.extend({
  ...catalog.shape, digest: z.string().regex(/^[0-9a-f]{64}$/), objects: objectKey.array(), records: z.int().nonnegative(),
  ...warningReport.shape,
})
const uuid = z.guid().lowercase().refine(value => value !== '00000000-0000-0000-0000-000000000000')
const fieldKey = /^[a-z][A-Za-z0-9]{0,127}$/
type Replacement = { source: string; target: string }

// AttachmentControl appends to the existing selection, but an import has one
// source. A second pick must also invalidate a preview of a same-named file.
export function selectedPackage(files: File[], next: File[]) {
  return next.length > files.length && files.every((file, i) => file === next[i]) ? next.slice(files.length) : next
}

function covers(selected: string[], expected: string[]) {
  const keys = new Set(selected)
  return keys.size === selected.length && selected.length === expected.length && expected.every(key => keys.has(key))
}

function matchesReview(result: z.infer<typeof review>, selected: string[], complete: boolean) {
  const excluded = new Set(result.unsupported)
  return covers(result.selected, selected) && (!complete || excluded.size === 0) && !selected.some(key => excluded.has(key))
}

type Props = Pick<Screen, 'dark' | 'csrfToken'> & {
  onRestored?: () => void
  embedded?: {
    dialog: boolean
    file: File
    mutationKey: readonly string[]
    onReset: () => void
    onBack: () => void
  }
}

function importProblem(error: unknown, applying: boolean, complete: boolean) {
  if (error instanceof RecordRequestError) {
    if (error.status === 403) return 'denied'
    if (error.status === 409) {
      if (!complete) return 'conflict'
      switch (error.code) {
        case 'restore_task_trash': return 'restoreTaskTrash'
        case 'restore_not_empty': return 'restoreNotEmpty'
        case 'restore_already_applied': return 'restoreAlreadyApplied'
        case 'restore_preview_stale': return 'restorePreviewStale'
        default: return 'restoreConflict'
      }
    }
    if (error.status === 413) return 'invalidFile'
    if (error.status === 415 || error.code === 'invalid_archive') return 'invalidArchive'
    if (error.code === 'missing_import_dependency') return 'missing'
    if (error.code === 'invalid_import') return 'invalidImport'
    if (error.code === 'metadata_unavailable') return 'unavailable'
    if (error.code === 'preview_mismatch') return 'mismatch'
    if (error.status < 500 && error.status !== 408) return
  }
  if (applying) return 'uncertain'
}

export function Backup({ dark, csrfToken, embedded, onRestored }: Props) {
  const { i18n, t, action, primary, problem } = useLabels(dark)
  const b = (key: string) => i18n._('backup.' + key)
  const secondary = embedded?.dialog ? dialogSecondary(dark) : { ...action, size: 'md' } as const
  const submit = { ...primary, size: 'md' } as const
  const messages = feedbackLabels(i18n.locale === 'ru' ? 'ru' : 'en')
  const client = useQueryClient()
  const [localFiles, choose] = useState<File[]>([])
  const files = embedded ? [embedded.file] : localFiles
  const operation = { ...quiet, mutationKey: embedded?.mutationKey }
  const [selection, select] = useState<string[]>([])
  const [restore, setRestore] = useState(false)
  const [search, setSearch] = useState('')
  const [mappings, replace] = useState<Replacement[]>([])
  const invalidFile = files.length > 1 || files.length === 1 && (!files[0].size || files[0].size > maxBytes)
  const send = { method: 'POST', contentType: 'application/zip', csrfToken, body: files[0] } as const
  const inspect = useMutation({
    ...operation,
    mutationFn: async () => {
      const info = inventory.parse(await request(endpoint + 'sections', send))
      const keys = [...info.selected, ...info.unsupported]
      if (keys.some(key => !key) || new Set(keys).size !== keys.length) throw new RecordRequestError(400, 'invalid_archive')
      return info
    },
    onSuccess: info => {
      setRestore(info.restoreAvailable === true)
      select(info.unsupported.length ? [] : info.selected)
    },
  })
  const available = inspect.data?.selected ?? []
  const unsupported = inspect.data?.unsupported ?? []
  const complete = restore && inspect.data?.restoreAvailable === true
  const selected = complete ? [...available, ...unsupported] : selection
  const sectionName = (key: string) => {
    const [kind, name, part, ...rest] = key.split(':')
    const title = kind === 'entity' ? b('entity') : kind === 'records' ? b('recordsOf') :
      Object.hasOwn(i18n.messages, 'backup.section.' + kind) ? b('section.' + kind) : kind
    let variant = part
    if (kind === 'layout' && part) {
      const layout = part.replace(/^mobile_/, '')
      if (Object.hasOwn(i18n.messages, 'backup.layout.' + layout)) {
        variant = (part.startsWith('mobile_') ? b('mobile') + ' · ' : '') + b('layout.' + layout)
      }
    }
    return [title, name, variant, ...rest].filter(Boolean).join(' · ')
  }
  const byObject = new Map<string, string[]>()
  for (const key of available) {
    const object = key.slice(key.indexOf(':') + 1)
    const group = byObject.get(object) ?? []
    group.push(key)
    byObject.set(object, group)
  }
  const invalidSource = (source: string, index: number) => !uuid.safeParse(source).success ? 'invalidId' :
    mappings.findIndex(pair => pair.source === source) !== index ? 'duplicate' : undefined
  const invalidMapping = mappings.some(({ source, target }, index) => invalidSource(source, index) || !uuid.safeParse(target).success)
  const preview = useMutation({
    ...operation,
    mutationFn: async () => {
      // An omitted selection means all sections on the server. Never send an empty selection.
      if (!selected.length || !complete && invalidMapping) throw new RecordRequestError(400, 'invalid_import')
      const params = new URLSearchParams()
      if (complete) params.set('restore', 'true')
      else {
        for (const key of [...selection].sort()) params.append('section', key)
        for (const { source, target } of mappings) params.append('replace', source + ':' + target)
      }
      const result = review.parse(await request(endpoint + 'preview?' + params, send))
      if (!matchesReview(result, selected, complete)) {
        throw new RecordRequestError(400, 'preview_mismatch')
      }
      params.set('digest', result.digest)
      return { result, query: params.toString() }
    },
  })
  const verify = useMutation({
    ...operation,
    mutationFn: async () => catalog.parse(await request('admin/metadata', { method: 'GET' })),
    // Refetching the parent builder during an outage would replace the receipt
    // and its retry action with the builder's loading error.
    onSettled: (_, error) => client.invalidateQueries({ queryKey: ['crm'], refetchType: error ? 'none' : 'active' }),
  })
  const apply = useMutation({
    ...operation,
    mutationFn: async () => {
      const confirmed = preview.data
      if (!confirmed) throw new RecordRequestError(400, 'invalid_import')
      const result = review.parse(await request(endpoint + 'apply?' + confirmed.query, send))
      if (result.digest !== confirmed.result.digest || !matchesReview(result, confirmed.result.selected, complete)) {
        throw new Error('Unconfirmed import')
      }
      return result
    },
    onSuccess: () => {
      setSearch('')
      if (complete) onRestored?.()
      verify.mutate()
    },
    onError: () => {
      preview.reset()
      void client.invalidateQueries({ queryKey: ['crm'] })
    },
  })
  const busy = inspect.isPending || preview.isPending || apply.isPending || verify.isPending
  const error = inspect.error ?? preview.error ?? apply.error
  // Diagnostics can refer to an archive value. Only use validated addresses
  // and codes with a known translation. Never echo paths or arbitrary params.
  const issues = (error instanceof RecordRequestError ? error.issues : []).map((issue, index) => {
    const legacy = issue.code.startsWith('legacy_') && Object.hasOwn(i18n.messages, 'backup.' + issue.code)
    const task = issue.code.startsWith('task_') && Object.hasOwn(i18n.messages, 'tasks.' + issue.code)
    const reason = legacy ? b(issue.code) : task ? i18n._('tasks.' + issue.code) : describeIssue({ code: issue.code }, messages)
    const code = legacy || reason !== messages('invalid_value') ? issue.code : 'invalid_value'
    const object = objectKey.safeParse(issue.object).data
    const keys = [issue.field, issue.attribute].filter(key => key && fieldKey.test(key))
    const where = [object, ...keys].filter(Boolean).join('.')
    return { index, code, target: [where, uuid.safeParse(issue.id).data].filter(Boolean).join(' · '), reason }
  })
  const diagnostic = issues.some(issue => issue.code.startsWith('legacy_') || complete && issue.code.startsWith('task_'))
    ? complete ? 'restoreIssues' : 'invalidDefinitions' : importProblem(error, apply.isError, complete)
  const receipt = apply.data
  const result = receipt ?? preview.data?.result
  const summary = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (result) summary.current?.scrollIntoView?.({ block: 'nearest' })
  }, [result])
  const { warnings, automatic } = mergeWarnings(preview.data?.result, receipt)
  const incomplete = warnings.length > 0
  const summaryTitle = receipt ? incomplete ? 'incomplete' : 'accepted' : incomplete ? 'incompletePreview' : 'summary'
  const sectionKeys = complete ? result?.selected ?? selected : unsupported
  const sectionTitle = b(complete ? receipt ? 'processed' : 'included' : 'unsupported')
  const needle = search.trim().toLocaleLowerCase(i18n.locale)
  const sectionRows = sectionKeys.map(key => ({ key, name: sectionName(key) })).filter(row =>
    !needle || (row.name + ' ' + row.key).toLocaleLowerCase(i18n.locale).includes(needle))
  function reset() {
    preview.reset()
    apply.reset()
    verify.reset()
  }
  function changeFiles(next: File[]) {
    reset()
    inspect.reset()
    choose(selectedPackage(localFiles, next))
    select([])
    replace([])
    setRestore(false)
    setSearch('')
  }
  function editMapping(index: number, patch: Partial<Replacement>) {
    reset()
    replace(mappings.map((row, i) => i === index ? { ...row, ...patch } : row))
  }
  return <FieldSet usage="admin" locale={i18n.locale}>
    <section className={embedded ? 'min-w-0' : 'min-h-0 flex-1 overflow-auto p-(--shell-gutter)'} aria-label={b('title')}>
      <div className="mx-auto grid max-w-3xl min-w-0 grid-cols-1 gap-4">
        {!embedded && <h1 className="text-xl font-semibold">{b('title')}</h1>}
        {!receipt && <header className="grid gap-2">
          <p>{b('scope')}</p>
          {!embedded && <Link className={textClasses('link')} to="/crm/settings/transfer">{b('transfer')}</Link>}
        </header>}
        {embedded && invalidFile && <Alert dark={dark} tone="error" title={b('invalidFile')} />}
        {!embedded && !receipt && <CrmField fieldType="files" standalone dark={dark} widthUnits="full" disabled={busy}
          label={b('file')} issue={invalidFile ? b('invalidFile') : undefined}>
          {control => <AttachmentControl {...control} value={files} onValueChange={changeFiles} removeLabel={t('remove')} />}
        </CrmField>}
        {!receipt && inspect.data?.restoreAvailable && <CheckboxControl appearance={secondary} label={b('restore')}
          checked={complete} disabled={busy} onCheckedChange={checked => {
            reset()
            setSearch('')
            setRestore(checked)
          }} />}
        {inspect.data && <>
          {!receipt && <p className="text-sm text-muted">{b(complete ? 'restoreHint' : 'exclusions')}</p>}
          {!receipt && inspect.data.restoreAvailable === false && !!unsupported.length &&
            <Alert tone="info" dark={dark} title={b('partialOnly')} />}
          {!!sectionKeys.length && <CardSection dark={dark} key={receipt ? 'receipt' : complete ? 'all' : 'excluded'}
            expanded={!receipt && (complete || sectionKeys.length <= 3)} title={sectionTitle + ' · ' + sectionKeys.length}>
            {sectionKeys.length > 10 && <TextEntry label={b('findSection')} dark={dark} required={false} value={search} change={setSearch} />}
            <RecordTable data={sectionRows} rowId={row => row.key} label={sectionTitle} emptyLabel={b('noMatches')}
              virtual={sectionRows.length > 10 ? { height: 320, criteria: search } : undefined}
              columns={[
                { id: 'name', header: b('section'), cell: ({ row }) => <span className="whitespace-normal wrap-anywhere">{row.original.name}</span> },
                { id: 'key', header: b('sectionKey'), cell: ({ row }) => <span className="whitespace-normal wrap-anywhere">{row.original.key}</span> },
              ]} />
          </CardSection>}
        </>}
        {!receipt && inspect.data && !complete && <>
          {!available.length ? <Alert dark={dark} tone="info" title={b('none')} /> : <>
            <section className="grid gap-2">
              <header className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="font-semibold">{b('selection')}</h2>
                <ButtonControl label={selection.length === available.length ? t('clear') : t('selectAll')}
                  disabled={busy} appearance={secondary}
                  onClick={() => { reset(); select(selection.length === available.length ? [] : available) }} />
              </header>
              <div className="max-h-80 overflow-auto">
                <RecordList readOnly label={b('selection')} emptyLabel={b('none')} data={Array.from(byObject)}
                  rowId={([object]) => object}>
                  {([, keys]) => <div className="grid min-w-0 flex-1 gap-x-3 whitespace-normal sm:grid-cols-2">
                    {keys.map(key => <CheckboxControl key={key} appearance={secondary} label={sectionName(key)} disabled={busy}
                      checked={selection.includes(key)} onCheckedChange={checked => {
                        reset()
                        select(checked ? [...selection, key] : selection.filter(item => item !== key))
                      }} />)}
                  </div>}
                </RecordList>
              </div>
            </section>
            <section className="grid gap-2">
              <h2 className="font-semibold">{b('mapping')}</h2>
              <p className="text-sm text-muted">{b('mappingHint')}</p>
              {!!mappings.length && <RecordList readOnly label={b('mapping')} emptyLabel={t('empty')}
                data={mappings.map((pair, index) => ({ ...pair, index }))} rowId={row => String(row.index)}>
                {({ source, target, index }) => {
                  const issue = invalidSource(source, index)
                  return <div className="grid min-w-0 flex-1 items-start gap-2 whitespace-normal sm:grid-cols-[1fr_1fr_auto]">
                    <TextEntry dark={dark} label={b('source')} disabled={busy} value={source}
                      issue={source && issue ? b(issue) : undefined} change={value => editMapping(index, { source: value.trim().toLowerCase() })} />
                    <TextEntry dark={dark} label={b('target')} disabled={busy} value={target}
                      issue={target && !uuid.safeParse(target).success ? b('invalidId') : undefined}
                      change={value => editMapping(index, { target: value.trim().toLowerCase() })} />
                    <ButtonControl label={t('remove')} appearance={secondary} iconOnly leading={<IconTrash />} disabled={busy}
                      onClick={() => { reset(); replace(mappings.filter((_, i) => i !== index)) }} />
                  </div>
                }}
              </RecordList>}
              <div><ButtonControl label={b('map')} appearance={secondary} leading={<IconPlus />} disabled={busy}
                onClick={() => { reset(); replace([...mappings, { source: '', target: '' }]) }} /></div>
            </section>
          </>}
        </>}
        {result && <div ref={summary}>
          <Alert dark={dark} tone={incomplete ? 'warning' : receipt ? 'success' : 'info'} title={b(summaryTitle)}
            description={<span className="grid gap-1">
              {!receipt && <span>{b('previewHint')}</span>}
              {!complete && <span>{result.selected.map(sectionName).join(', ')}</span>}
              <span>{b('changedObjects')} · {result.objects.length}</span>
              <span>{b(receipt ? 'imported' : 'records')} · {result.records}</span>
              <span>{b('revision')} · {result.revision}</span>
            </span>} />
        </div>}
        {receipt && <div className="grid gap-2">
          {verify.isError ? <Alert tone="error" dark={dark} title={b('verifyFailed')} /> :
            verify.isSuccess && verify.data.revision !== receipt.revision ?
              <Alert tone="error" dark={dark} title={b('verifyMismatch')} /> :
              <p role="status">{b(verify.isSuccess ? 'revisionVerified' : 'checkingRevision')}</p>}
          <p className="text-sm text-muted">{b('revisionScope')}</p>
          <ButtonControl label={b('retry')} appearance={secondary} disabled={busy} className="justify-self-start"
            onClick={() => verify.mutate()} />
        </div>}
        {incomplete && <BackupWarnings dark={dark} warnings={warnings} />}
        {!!automatic.length && <BackupWarnings automatic dark={dark} warnings={automatic} />}
        {result && !!result.objects.length && <CardSection dark={dark} key={receipt ? 'imported' : 'preview'}
          title={b('objectList')} expanded={!receipt}>
          <p className="text-sm wrap-anywhere">{result.objects.join(', ')}</p>
        </CardSection>}
        {error && <Alert tone="error" dark={dark} title={diagnostic ? b(diagnostic) : problem(error)} />}
        {diagnostic === 'restoreTaskTrash' && <Link className={textClasses('link')} to="/crm/trash/Task"
          target="_blank" rel="noopener noreferrer">{b('openTaskTrash')}</Link>}
        {!!issues.length && <RecordTable data={issues} rowId={row => String(row.index)}
          label={b('issues')} emptyLabel={t('empty')} virtual={issues.length > 10 ? { height: 320 } : undefined}
          columns={[
            { id: 'target', header: b('item'), cell: ({ row }) =>
              <span className="block min-w-28 whitespace-normal wrap-anywhere">{row.original.target || '—'}</span> },
            { id: 'reason', header: b('reason'), cell: ({ row }) =>
              <span className="block min-w-36 whitespace-normal wrap-anywhere">{row.original.reason}</span> },
            { id: 'code', header: b('code'), cell: ({ row }) => row.original.code },
          ]} />}
        <footer className="flex flex-wrap items-center justify-end gap-2">
          {busy && !receipt && <span role="status">{apply.isPending ? b('applying') : preview.isPending ? b('previewing') : t('loading')}</span>}
          {embedded && <ButtonControl label={t('back')} appearance={secondary} disabled={busy} onClick={embedded.onBack} />}
          {receipt ? <ButtonControl label={b('next')} appearance={secondary} disabled={busy} onClick={embedded?.onReset ?? (() => changeFiles([]))} />
            : !inspect.data ? <ButtonControl label={b('inspect')} appearance={submit} disabled={busy || !files.length || invalidFile}
            onClick={() => inspect.mutate()} /> :
            preview.data ? <ButtonControl label={b(incomplete ? 'applyIncomplete' : complete ? 'applyRestore' : 'apply')}
              appearance={submit} disabled={busy} onClick={() => apply.mutate()} /> :
              (complete || !!available.length) && <ButtonControl label={b('preview')} appearance={submit}
                disabled={busy || !selected.length || !complete && invalidMapping} onClick={() => { apply.reset(); preview.mutate() }} />}
        </footer>
      </div>
    </section>
  </FieldSet>
}
