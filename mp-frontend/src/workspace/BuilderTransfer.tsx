import { IconArrowsExchange } from '@tabler/icons-react'
import { useMutation } from '@tanstack/react-query'
import { useState } from 'react'
import { z } from 'zod'
import { RecordRequestError, request, requestRaw } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { AttachmentControl, downloadFile } from '../ui/AttachmentControl'
import { CrmField } from '../ui/CrmField'
import { Modal } from '../ui/Modal'
import { MultiChoiceControl } from '../ui/MultiChoiceControl'
import { Alert } from '../ui/feedback/Feedback'
import { useBuilderLabels } from './BuilderFields'
import { caption, exported, type Manager } from './builder-model'
import { quiet } from './runtime'
import { objectKey } from './schema'

type Props = {
  dark: boolean; data: Manager; csrfToken: string; onPublished: (key: string) => void
}

const review = z.object({
  revision: z.string(), digest: z.string().regex(/^[0-9a-f]{64}$/).optional(), records: z.literal(0),
  objects: objectKey.array(), dependencies: z.record(objectKey, objectKey.array()),
  conflicts: z.array(z.object({ object: z.string(), path: z.string().optional(), code: z.string() })),
})
const path = 'admin/configuration/'
const maxBytes = 16 * 1024 * 1024
class InvalidPackage extends Error {}

// The parsed copy supplies names only. Forward the original package so
// precise numeric defaults survive a trip through the browser unchanged.
function envelope(source: string, objects: string[], keepExisting: string[], digest?: string) {
  const options = JSON.stringify({ objects, keepExisting, digest })
  return '{"package":' + source + ',' + options.slice(1)
}

export function BuilderTransfer(props: Props) {
  const { action, b } = useBuilderLabels(props.dark)
  const [open, show] = useState(false)
  return <>
    <ButtonControl label={b('transfer')} appearance={action} leading={<IconArrowsExchange />} onClick={() => show(true)} />
    {open && <TransferDialog {...props} close={() => show(false)} />}
  </>
}

export function TransferDialog({ dark, data, csrfToken, onPublished, close, standalone }: Props & { close: () => void; standalone?: boolean }) {
  const { action, primary, b, t, problem } = useBuilderLabels(dark)
  const [importing, mode] = useState(false)
  const [files, choose] = useState<File[]>([])
  const [available, setAvailable] = useState<string[]>()
  const [objects, select] = useState<string[]>([])
  const [keep, preserve] = useState<string[]>([])
  const eligible = data.objects.filter(item => item.instance && item.open)
  const labels = Object.fromEntries(eligible.map(item => [item.key, caption(item) + ' · ' + item.key]))
  const invalid = files.length > 1 || files.length === 1 && (!files[0].size || files[0].size > maxBytes)
  const send = { method: 'POST', csrfToken } as const
  const download = useMutation({
    ...quiet,
    mutationFn: async () => {
      const result = await requestRaw(path + 'export', { ...send, body: { objects } })
      const blob = await result.blob()
      downloadFile(new File([blob], 'mpcrm.configuration.json', { type: 'application/json' }))
    },
  })
  const check = useMutation({
    ...quiet,
    mutationFn: async () => {
      const source = await files[0].text()
      let keys: string[]
      try {
        keys = Object.keys(exported.parse(JSON.parse(source)).objects)
      } catch {
        throw new InvalidPackage()
      }
      if (!keys.length || keys.length > 200) throw new InvalidPackage()
      const chosen = available ? objects : keys
      const rawJSON = envelope(source, chosen, keep)
      const result = review.parse(await request(path + 'preview', { ...send, rawJSON }))
      if (result.revision !== data.revision) throw new RecordRequestError(409)
      return { result, source, keys, chosen, keep }
    },
    onSuccess: ({ keys, chosen }) => { setAvailable(keys); select(chosen) },
  })
  const preview = check.data
  const result = preview?.result
  const apply = useMutation({
    ...quiet,
    mutationFn: async () => {
      if (!preview || !result?.digest || result.conflicts.length) throw new InvalidPackage()
      const rawJSON = envelope(preview.source, preview.chosen, preview.keep, result.digest)
      review.parse(await request(path + 'apply', { ...send, rawJSON }))
    },
    onSuccess: () => { close(); onPublished('') },
    onError: () => check.reset(),
  })
  const busy = download.isPending || check.isPending || apply.isPending
  const error = download.error ?? check.error ?? apply.error
  const reset = () => { check.reset(); apply.reset(); download.reset() }
  function changeFiles(next: File[]) {
    reset()
    choose(next)
    setAvailable(undefined)
    select([])
    preserve([])
  }
  const field = { dark, disabled: busy, standalone: true, widthUnits: 'full' } as const
  const content = <section className="grid max-h-[85dvh] w-2xl max-w-full gap-3 overflow-auto p-4">
      {!standalone && <h2 className="font-semibold">{b('transfer')}</h2>}
      <p className="text-sm text-muted">{b('transferHint')}</p>
      <div className="flex flex-wrap gap-2">
        {[false, true].map(value => <ButtonControl key={String(value)} label={b(value ? 'importDefinitions' : 'exportDefinitions')}
          appearance={value === importing ? primary : action} disabled={busy}
          onClick={() => { if (value !== importing) { changeFiles([]); mode(value) } }} />)}
      </div>
      {importing && <CrmField {...field} fieldType="files" label={b('packageFile')} issue={invalid ? b('invalidPackage') : undefined}>
        {control => <AttachmentControl {...control} value={files} onValueChange={changeFiles} removeLabel={b('removeFile')} />}
      </CrmField>}
      {(!importing || available) && <CrmField {...field} fieldType="multi_enum" label={b('transferObjects')}>
        {control => <MultiChoiceControl {...control} items={available ?? eligible.map(item => item.key)} itemLabels={labels}
          emptyLabel={b('transferObjects')} removeLabel={b('removeTarget')} value={objects}
          onValueChange={values => { reset(); select(values); preserve(keep.filter(key => values.includes(key))) }} />}
      </CrmField>}
      {importing && available && objects.some(key => labels[key]) && <CrmField {...field} fieldType="multi_enum" label={b('keep')}>
        {control => <MultiChoiceControl {...control} items={objects.filter(key => labels[key])} itemLabels={labels}
          emptyLabel={b('keep')} removeLabel={b('removeTarget')} value={keep} onValueChange={v => { reset(); preserve(v) }} />}
      </CrmField>}
      {result && <>
        {result.objects.length > 0 && <p className="wrap-anywhere">{b('modified')} · {result.objects.join(', ')}</p>}
        {Object.entries(result.dependencies).map(([key, dependencies]) =>
          <p key={key} className="wrap-anywhere">{b('depends')} · {key} → {dependencies.join(', ')}</p>)}
        {result.conflicts.map(({ object, code, path }, index) =>
          <Alert key={index} dark={dark} tone="error" title={[object, path, code].filter(Boolean).join(' · ')} />)}
        {!result.conflicts.length && !result.objects.length && <Alert dark={dark} tone="info" title={b('unchanged')} />}
      </>}
      {error && <Alert dark={dark} tone="error" title={error instanceof InvalidPackage ? b('invalidPackage') : problem(error)} />}
      <footer className="flex flex-wrap justify-end gap-2">
        <ButtonControl label={t('back')} appearance={action} disabled={busy} onClick={close} />
        {!importing ? <ButtonControl label={b('download')} appearance={primary} onClick={() => download.mutate()}
          disabled={busy || !objects.length || objects.length > 200} /> :
          result?.digest && !result.conflicts.length && result.objects.length > 0 ?
            <ButtonControl label={b('applyConfig')} appearance={primary} onClick={() => apply.mutate()} disabled={busy} /> :
            <ButtonControl label={b('preview')} appearance={primary} onClick={() => check.mutate()}
              disabled={busy || invalid || !files.length || !!available && !objects.length} />}
      </footer>
    </section>
  return standalone ? content : <Modal title={b('transfer')} open onClose={() => { if (!busy) close() }}>{content}</Modal>
}
