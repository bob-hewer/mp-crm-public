import { Button } from '../components/ui/button'
import { Tabs } from '@base-ui/react/tabs'
import { IconRestore } from '@tabler/icons-react'
import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { RecordRequestError, request } from '../records'
import { EditCancelled } from '../compare-edit'
import { useEditConflict } from '../ui/EditConflict'
import { saveSettings } from './save-settings'
import { renderMessage } from '../message-ref'
import { ButtonControl } from '../ui/ActionControls'
import { CrmField } from '../ui/CrmField'
import { Alert } from '../ui/feedback/Feedback'
import { TextareaControl } from '../ui/ValueControls'
import { ViewTab, ViewTabList } from '../ui/ViewTabs'
import { Choice, TextEntry, useBuilderLabels } from './BuilderFields'
import { caption, manager, receipt, type Manager } from './builder-model'
import { inventory, publication, type Category, type Row } from './translation-editor'

const pageSize = 24
const categories: Category[] = ['objects', 'interface', 'components']

export function BuilderLocalization({ data, locale, editable, csrfToken, dark, onDirty, onPublished }: {
  data: Manager; locale: string; editable: boolean; csrfToken: string; dark: boolean
  onDirty: (dirty: boolean) => void; onPublished: () => Promise<void>
}) {
  const { action, primary, b, t, problem, i18n } = useBuilderLabels(dark)
  // Freeze the revision with the first edit. A background refresh must never
  // silently rebase a replacement document onto a concurrent publication.
  const [base, setBase] = useState<{ data: Manager; locale: string }>()
  const source = useMemo(() => inventory(base?.data ?? data, base?.locale ?? locale), [base, data, locale])
  const [edits, setEdits] = useState<Record<string, string>>({})
  const { issues, body } = useMemo(() => publication(source, edits), [source, edits])
  const conflict = useEditConflict(dark, i18n.locale)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string>()
  const [query, search] = useState('')
  const [category, select] = useState<Category>('objects')
  const [section, choose] = useState('')
  const [page, go] = useState(0)
  const [target, focus] = useState<string>()
  const panel = useRef<HTMLDivElement>(null)
  const dirty = Object.keys(edits).length > 0
  const text = (row: Row) => edits[row.id] ?? row.value
  const label = (key: string) => renderMessage({ key: 'translationEditor.' + key,
    params: { value: '{name}', reference: '{@key}', plural: '{count|one|few|many|other}' } }, {
    locale: i18n.locale, factory: source.factory, overrides: source.overrides,
  })
  const sections = [...new Set(source.rows.filter(row => row.category === category).map(row => row.section))]
  const selected = sections.includes(section) ? section : sections[0]
  const rows = source.rows.filter(row => row.category === category && row.section === selected)
  const needle = query.trim().toLocaleLowerCase(source.locale)
  const matches = needle && source.rows.filter(row => [row.id, row.section + '.' + row.key, text(row), row.factory].some(value =>
    value.toLocaleLowerCase(source.locale).includes(needle)))
  const invalid = source.rows.find(row => issues[row.id])
  const offset = Math.min(page, Math.max(0, Math.ceil(rows.length / pageSize) - 1)) * pageSize
  useLayoutEffect(() => {
    if (!target) return
    const control = panel.current?.querySelector<HTMLTextAreaElement>('[data-match] textarea')
    control?.focus()
    control?.scrollIntoView?.({ block: 'center' })
    focus(undefined)
  }, [target])
  function open(row: Row) {
    select(row.category)
    choose(row.section)
    go(Math.floor(source.rows.filter(item => item.category === row.category && item.section === row.section).indexOf(row) / pageSize))
    search('')
    focus(row.id)
  }
  function update(next: Record<string, string>) {
    const pending = Object.keys(next).length > 0
    setBase(pending ? base ?? { data, locale } : undefined)
    setFailure(undefined)
    setEdits(next)
    onDirty(pending)
  }
  function edit(row: Row, value: string) {
    const next = { ...edits, [row.id]: value }
    if (value === row.value) delete next[row.id]
    update(next)
  }
  async function save() {
    setBusy(true)
    try {
      const path = 'admin/metadata/localization'
      const document = (current: typeof source) => ({
        revision: current.revision, locale: current.locale, messages: current.overrides,
        objects: Object.fromEntries(Object.keys(body.objects).map(key => [key, current.objects[key]])),
      })
      await saveSettings(document(source), body, conflict.choose, async () => {
        const current = inventory(manager.parse(await request(path, { method: 'GET' })), source.locale)
        const editable = new Set(current.rows.filter(row => !row.readonly).map(row => row.id))
        if (Object.keys(edits).some(key => !editable.has(key))) throw new RecordRequestError(403)
        return document(current)
      }, async next => {
        receipt.parse(await request(path, { method: 'PUT', csrfToken, body: next }))
      }, () => undefined)
      await onPublished()
      update({})
    } catch (error) {
      if (!(error instanceof EditCancelled)) setFailure(problem(error))
    } finally {
      setBusy(false)
    }
  }
  return <Tabs.Root value={category} onValueChange={next => { select(next); choose(''); go(0); search('') }}
    className="flex min-h-0 min-w-0 flex-1 flex-col">
    {conflict.dialog}
    <ViewTabList label={i18n._('settings.localization')} dark={dark} variant="subtle-pill" reveal={category}>
      {categories.map(id => <ViewTab key={id} value={id} name={label(id)} active={category === id} />)}
    </ViewTabList>
    <div className="shell-inset shell-inset-top flex items-end gap-2 overflow-x-auto pb-2">
      <div className="min-w-48 max-w-80 flex-1"><Choice dark={dark} label={label('section')} items={sections} value={selected ?? ''}
        display={id => {
          const item = category === 'objects' && data.objects.find(item => item.key === id)
          return item ? caption(item) + ' · ' + id : id
        }} change={id => { choose(id); go(0); search('') }} /></div>
      {editable && <>
        <ButtonControl appearance={action} label={label('cancel')} disabled={!dirty || busy} onClick={() => update({})} />
        <ButtonControl appearance={primary} label={b('save')} disabled={!dirty || busy || !!invalid} onClick={() => void save()} />
      </>}
      <div className="min-w-40 max-w-80 flex-1"><TextEntry dark={dark} label={b('query.search')} required={false}
        value={query} change={search} /></div>
    </div>
    {failure && <Alert dark={dark} tone="error" title={failure} />}
    {invalid && <ButtonControl appearance={action} label={invalid.id + ' · ' + label(issues[invalid.id])} onClick={() => open(invalid)} />}
    <Tabs.Panel value={category} ref={panel} className="shell-inset min-h-0 flex-1 overflow-auto">
      {matches ? <div className="grid justify-items-start gap-1">
        {!matches.length && t('empty')}
        {matches.map(row => <Button key={row.section + ':' + row.id} type="button" onClick={() => open(row)}
          variant="ghost" className="h-auto w-full justify-start text-start wrap-anywhere whitespace-normal">
          {row.id} · {text(row)}{row.category === 'objects' && !row.object && ' · ' + row.section}
        </Button>)}
      </div> : <>
        {category !== 'objects' && <p className="mb-2 text-sm text-muted">{label('syntax')}</p>}
        {rows.length > pageSize && <div className="mb-2 flex items-center gap-2">
          <ButtonControl appearance={action} label={t('back')} disabled={!offset} onClick={() => go(offset / pageSize - 1)} />
          {offset + 1}–{Math.min(offset + pageSize, rows.length)} / {rows.length}
          <ButtonControl appearance={action} label={t('forward')} disabled={offset + pageSize >= rows.length}
            onClick={() => go(offset / pageSize + 1)} />
        </div>}
        {!rows.length && t('empty')}
        <div className="grid max-w-[652px] grid-cols-[repeat(auto-fit,minmax(min(100%,320px),320px))] items-start gap-3 pb-4">
          {rows.slice(offset, offset + pageSize).map(row =>
            <div key={row.id} data-match={row.id === target || undefined} className="relative">
              <CrmField dark={dark} standalone widthUnits="full" fieldType="long_text" label={row.key}
                disabled={!editable || busy || row.readonly}>
                {control => <TextareaControl {...control} value={text(row)} autoRows={16384} onValueChange={value => edit(row, value)}
                  endContent={editable && !row.readonly && <ButtonControl iconOnly leading={<IconRestore />}
                    appearance={{ ...action, variant: 'ghost', size: 'sm' }} label={label('reset') + ' · ' + row.key}
                    disabled={busy || text(row) === row.factory} onClick={() => edit(row, row.factory)} />} />}
              </CrmField>
              {issues[row.id] && <Alert inline dark={dark} tone="error" title={label(issues[row.id])} />}
            </div>)}
        </div>
      </>}
    </Tabs.Panel>
  </Tabs.Root>
}
