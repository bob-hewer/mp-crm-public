import { IconPlus, IconTrash } from '@tabler/icons-react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { Link } from 'react-router'
import { z } from 'zod'
import { RecordRequestError, request } from '../records'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { AttachmentControl } from '../ui/AttachmentControl'
import { CrmField } from '../ui/CrmField'
import { CheckboxControl } from '../ui/ValueControls'
import { Alert } from '../ui/feedback/Feedback'
import { describeIssue, feedbackLabels } from '../ui/feedback/messages'
import { FieldSet } from '../ui/field-presentation'
import { TextEntry } from './BuilderFields'
import { quiet, useLabels, type Screen } from './runtime'
import { objectKey } from './schema'

const endpoint = 'admin/imports/legacy/'
const maxBytes = 128 * 1024 * 1024
const inventory = z.object({ selected: z.string().array(), unsupported: z.string().array() })
const catalog = z.object({ revision: z.string().min(1) })
const review = inventory.extend({
  ...catalog.shape, digest: z.string().regex(/^[0-9a-f]{64}$/), objects: objectKey.array(), records: z.int().nonnegative(),
})
const uuid = z.guid().lowercase().refine(value => value !== '00000000-0000-0000-0000-000000000000')
type Replacement = { source: string; target: string }
type Props = Pick<Screen, 'dark' | 'csrfToken'> & {
  embedded?: {
    dialog: boolean
    file: File
    mutationKey: readonly string[]
    onReset: () => void
    onBack: () => void
  }
}

function importProblem(error: unknown, applying: boolean) {
  if (error instanceof RecordRequestError) {
    if (error.status === 403) return 'denied'
    if (error.status === 409) return 'conflict'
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

export function Backup({ dark, csrfToken, embedded }: Props) {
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
  const [mappings, replace] = useState<Replacement[]>([])
  const invalidFile = files.length > 1 || files.length === 1 && (!files[0].size || files[0].size > maxBytes)
  const send = { method: 'POST', contentType: 'application/zip', csrfToken, body: files[0] } as const
  const inspect = useMutation({
    ...operation,
    mutationFn: async () => inventory.parse(await request(endpoint + 'sections', send)),
    onSuccess: info => select(info.unsupported.length ? [] : info.selected),
  })
  const available = inspect.data?.selected ?? []
  const unsupported = inspect.data?.unsupported ?? []
  const sectionName = (key: string) => {
    const [kind, name] = key.split(':')
    if (kind === 'entity' || kind === 'records') return b(kind === 'entity' ? 'entity' : 'recordsOf') + ' · ' + name
    return key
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
      if (!selection.length || invalidMapping) throw new RecordRequestError(400, 'invalid_import')
      const params = new URLSearchParams()
      const keys = [...selection].sort()
      for (const key of keys) params.append('section', key)
      for (const { source, target } of mappings) params.append('replace', source + ':' + target)
      const result = review.parse(await request(endpoint + 'preview?' + params, send))
      if (result.selected.length !== keys.length || keys.some((key, index) => key !== result.selected[index])) {
        throw new RecordRequestError(400, 'preview_mismatch')
      }
      params.set('digest', result.digest)
      return { result, query: params.toString() }
    },
  })
  const verify = useMutation({
    ...operation,
    mutationFn: async (revision: string) => {
      const current = catalog.parse(await request('admin/metadata', { method: 'GET' }))
      if (current.revision !== revision) throw new RecordRequestError(409)
    },
    onSettled: () => client.invalidateQueries({ queryKey: ['crm'] }),
  })
  const apply = useMutation({
    ...operation,
    mutationFn: async () => {
      const confirmed = preview.data
      if (!confirmed) throw new RecordRequestError(400, 'invalid_import')
      const result = review.parse(await request(endpoint + 'apply?' + confirmed.query, send))
      if (result.digest !== confirmed.result.digest) throw new Error('Unconfirmed import')
      return result
    },
    onSuccess: result => verify.mutate(result.revision),
    onError: () => {
      preview.reset()
      void client.invalidateQueries({ queryKey: ['crm'] })
    },
  })
  const busy = inspect.isPending || preview.isPending || apply.isPending || verify.isPending
  const error = inspect.error ?? preview.error ?? apply.error
  const issues = error instanceof RecordRequestError ? error.issues : []
  const reasons = new Map<string, Set<string>>()
  for (const issue of issues) {
    const reason = issue.code.startsWith('legacy_') && Object.hasOwn(i18n.messages, 'backup.' + issue.code)
      ? b(issue.code) : describeIssue(issue, messages)
    const where = [issue.object, issue.path ?? issue.field].filter(Boolean).join('.')
    const targets = reasons.get(reason) ?? new Set<string>()
    if (where) targets.add(where)
    reasons.set(reason, targets)
  }
  const diagnostic = issues.some(issue => issue.code.startsWith('legacy_')) ? 'invalidDefinitions' : importProblem(error, apply.isError)
  const receipt = apply.data
  const result = receipt ?? preview.data?.result
  function reset() {
    preview.reset()
    apply.reset()
    verify.reset()
  }
  function changeFiles(next: File[]) {
    reset()
    inspect.reset()
    choose(next)
    select([])
    replace([])
  }
  function editMapping(index: number, patch: Partial<Replacement>) {
    reset()
    replace(mappings.map((row, i) => i === index ? { ...row, ...patch } : row))
  }
  return <FieldSet usage="admin" locale={i18n.locale}>
    <section className={embedded ? 'min-w-0' : 'min-h-0 flex-1 overflow-auto p-(--shell-gutter)'} aria-label={b('title')}>
      <div className="mx-auto grid max-w-3xl min-w-0 grid-cols-1 gap-4">
        <header className="grid gap-2">
          {!embedded && <h1 className="text-xl font-semibold">{b('title')}</h1>}
          <p>{b('scope')}</p>
          <p className="text-sm text-muted">{b('exclusions')}</p>
          {!embedded && <Link className="w-fit max-w-full font-semibold text-content hover:underline" to="/crm/settings/transfer">{b('transfer')}</Link>}
        </header>
        {embedded && invalidFile && <Alert dark={dark} tone="error" title={b('invalidFile')} />}
        {!embedded && !receipt && <CrmField fieldType="files" standalone dark={dark} widthUnits="full" disabled={busy}
          label={b('file')} issue={invalidFile ? b('invalidFile') : undefined}>
          {control => <AttachmentControl {...control} value={files} onValueChange={changeFiles} removeLabel={t('remove')} />}
        </CrmField>}
        {!receipt && inspect.data && <>
          {!!unsupported.length && <details open={unsupported.length <= 3} className="text-sm">
            <summary className="cursor-pointer font-semibold">{b('unsupported')} · {unsupported.length}</summary>
            <p className="mt-1 max-h-36 overflow-auto text-muted wrap-anywhere">{unsupported.map(sectionName).join(', ')}</p>
          </details>}
          {!available.length ? <Alert dark={dark} tone="info" title={b('none')} /> : <>
            <section className="grid gap-2">
              <header className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="font-semibold">{b('selection')}</h2>
                <ButtonControl label={selection.length === available.length ? t('clear') : t('selectAll')}
                  disabled={busy} appearance={secondary}
                  onClick={() => { reset(); select(selection.length === available.length ? [] : available) }} />
              </header>
              <div className="max-h-80 divide-y divide-divider overflow-auto p-1">
                {Array.from(byObject, ([object, keys]) => <div key={object} className="grid gap-x-3 py-1 sm:grid-cols-2">
                  {keys.map(key => <CheckboxControl key={key} appearance={secondary} label={sectionName(key)} disabled={busy}
                    checked={selection.includes(key)} onCheckedChange={checked => {
                      reset()
                      select(checked ? [...selection, key] : selection.filter(item => item !== key))
                    }} />)}
                </div>)}
              </div>
            </section>
            <section className="grid gap-2">
              <h2 className="font-semibold">{b('mapping')}</h2>
              <p className="text-sm text-muted">{b('mappingHint')}</p>
              {mappings.map(({ source, target }, index) => {
                const issue = invalidSource(source, index)
                return <div key={index} className="grid min-w-0 items-start gap-2 sm:grid-cols-[1fr_1fr_auto]">
                  <TextEntry dark={dark} label={b('source')} disabled={busy} value={source}
                    issue={source && issue ? b(issue) : undefined} change={value => editMapping(index, { source: value.trim().toLowerCase() })} />
                  <TextEntry dark={dark} label={b('target')} disabled={busy} value={target}
                    issue={target && !uuid.safeParse(target).success ? b('invalidId') : undefined}
                    change={value => editMapping(index, { target: value.trim().toLowerCase() })} />
                  <ButtonControl label={t('remove')} appearance={secondary} iconOnly leading={<IconTrash />} disabled={busy}
                    onClick={() => { reset(); replace(mappings.filter((_, i) => i !== index)) }} />
                </div>
              })}
              <div><ButtonControl label={b('map')} appearance={secondary} leading={<IconPlus />} disabled={busy}
                onClick={() => { reset(); replace([...mappings, { source: '', target: '' }]) }} /></div>
            </section>
          </>}
        </>}
        {result && <section className="grid gap-1 rounded-lg border-card border-divider bg-surface p-3 wrap-anywhere">
          <h2 className="font-semibold">{b(receipt ? 'accepted' : 'summary')}</h2>
          <p>{result.selected.map(sectionName).join(', ')}</p>
          {!!result.objects.length && <p>{b('changedObjects')} · {result.objects.join(', ')}</p>}
          <p>{b('records')} · {result.records}</p>
          <p className="text-sm text-muted">{b('revision')} · {result.revision}</p>
        </section>}
        {error && <Alert tone="error" dark={dark} title={diagnostic ? b(diagnostic) : problem(error)}
          description={reasons.size ? <span className="grid gap-1">{Array.from(reasons, ([reason, targets]) =>
            <span key={reason}>{reason} <strong>{Array.from(targets).join(', ')}</strong></span>)}</span> : undefined} />}
        {receipt && verify.isError && <Alert tone="error" dark={dark} title={b(verify.error instanceof RecordRequestError &&
          verify.error.status === 409 ? 'verifyMismatch' : 'verifyFailed')} />}
        {receipt && verify.isSuccess && <Alert tone="success" dark={dark} title={b('verified')} />}
        <footer className="flex flex-wrap items-center justify-end gap-2">
          {busy && <span role="status">{t('loading')}</span>}
          {embedded && <ButtonControl label={t('back')} appearance={secondary} disabled={busy} onClick={embedded.onBack} />}
          {receipt ? <>
            {verify.isError && <ButtonControl label={b('retry')} appearance={submit} disabled={busy}
              onClick={() => verify.mutate(receipt.revision)} />}
            <ButtonControl label={b('next')} appearance={secondary} disabled={busy} onClick={embedded?.onReset ?? (() => changeFiles([]))} />
          </> : !inspect.data ? <ButtonControl label={b('inspect')} appearance={submit} disabled={busy || !files.length || invalidFile}
            onClick={() => inspect.mutate()} /> :
            preview.data ? <ButtonControl label={b('apply')} appearance={submit} disabled={busy} onClick={() => apply.mutate()} /> :
              !!available.length && <ButtonControl label={b('preview')} appearance={submit}
                disabled={busy || !selection.length || invalidMapping} onClick={() => { apply.reset(); preview.mutate() }} />}
        </footer>
      </div>
    </section>
  </FieldSet>
}
