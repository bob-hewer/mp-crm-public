import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { IconArrowDown, IconArrowUp, IconTrash } from '@tabler/icons-react'
import { useMemo, useState } from 'react'
import { RecordRequestError, request } from '../records'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { ColorPicker, type CatalogColor } from '../ui/ColorIconField'
import { colorAccent } from '../ui/catalog-colors'
import { FieldSet } from '../ui/field-presentation'
import { Modal } from '../ui/Modal'
import { buttonPalettes, type Tone } from '../ui/order-theme'
import { ToneRow } from '../ui/TonePicker'
import { Choice } from './BuilderFields'
import { ColumnOption, type OptionEdit } from './ColumnOption'
import type { ColumnPublication } from './column-publication'
import type { Lane } from './board-model'
import { catalogWrite } from './catalog-updates'
import { colorPlan, enumColors, type ColorSettings, type ColorView } from './record-colors'
import type { ViewSettings } from './record-view-settings'
import { manager, objectValue, receipt, saveOptionCatalog, type Manager } from './builder-model'
import { quiet, useLabels, useSubject, type Screen } from './runtime'
import { catalogOf, label, type Schema } from './schema'

type Props = Screen & {
  views: ColorView[]
  settings: ViewSettings
  close: () => void
  apply: (patch: ViewSettings) => void
}
const defaultTone: Tone = { palette: 'blue', shade: '500' }

function Swatch({ dark, tone, name, change }: {
  dark: boolean; tone: Tone; name: string; change: (tone: Tone) => void
}) {
  const { t } = useLabels(dark)
  return <ToneRow label={name} tone={tone} onChange={change}>
    <div className="min-w-40 flex-1">
      <Choice dark={dark} label={t('palette')} value={tone.palette} items={buttonPalettes}
        change={key => {
          const palette = buttonPalettes.find(name => name === key)
          if (palette) change({ ...tone, palette })
        }} />
    </div>
  </ToneRow>
}

type Catalog = Manager['optionCatalogs'][string]

// The record schema localizes and projects options. Only the original catalog
// can safely replace the whole list, including inactive and untranslated entries.
export function withOptionColor(list: Catalog, key: string, color: CatalogColor) {
  if (list.readOnly) throw new RecordRequestError(403)
  const options = [...list.options]
  const index = options.findIndex(item => (typeof item === 'string' ? item : objectValue(item).key) === key)
  if (index < 0) throw new RecordRequestError(409)
  const original = options[index]
  options[index] = typeof original === 'string' ? { key, label: original, color } : { ...objectValue(original), color }
  return { key: list.key, name: list.name, names: list.names, options }
}

export function useColumnColors({ dark, csrfToken, schema }: Screen, fieldKey?: string) {
  const field = fieldKey && schema.fields[fieldKey]
  const client = useQueryClient()
  const subject = useSubject()
  const { i18n } = useLabels(dark)
  const id = field && catalogOf(field)
  const revision = schema.revision
  const source = useQuery({
    ...quiet, enabled: !!id, staleTime: Infinity, queryKey: ['crm', 'builder', 'column-colors', subject, revision],
    queryFn: async ({ signal }) => {
      const data = manager.parse(await request('admin/metadata/catalogs', { method: 'GET' }, signal))
      if (data.revision !== revision) throw new RecordRequestError(409)
      return data.optionCatalogs
    },
  })
  const list = id ? source.data?.[id] : undefined
  const [edit, setEdit] = useState<OptionEdit & { revision: string; id: string }>()
  const current = edit && edit.id === id && edit.revision === revision ? edit : undefined
  const save = useMutation({
    ...quiet, mutationKey: catalogWrite('options'), scope: id ? { id } : undefined,
    mutationFn: async (change: { key: string; color: CatalogColor } | { options: Catalog['options']; inserted?: () => void; publication?: ColumnPublication }) => {
      if (!id || !list || list.readOnly) throw new RecordRequestError(403)
      if ('options' in change && change.publication) {
        const { body, candidate } = change.publication
        if (body.revision !== revision) throw new RecordRequestError(409)
        const result = receipt.parse(await request('admin/metadata', { method: 'POST', csrfToken, body }))
        if (result.revision !== candidate) throw new RecordRequestError(409)
        return result
      }
      const catalog = 'options' in change ? { key: list.key, name: list.name, names: list.names, options: change.options }
        : withOptionColor(list, change.key, change.color)
      return saveOptionCatalog(csrfToken, { id, revision, ...catalog })
    },
    // The publication changes the model revision. Refresh its consumers without
    // requesting the old revision again or reloading unrelated workspace data.
    onSuccess: (_, change) => {
      if ('options' in change) {
        change.inserted?.()
        setEdit(undefined)
      }
      return Promise.all([
        client.invalidateQueries({ queryKey: ['crm', 'builder'], refetchType: 'none' }),
        client.invalidateQueries({ queryKey: ['crm', 'schema', subject] }),
        client.invalidateQueries({ queryKey: ['crm', 'catalog', subject] }),
      ])
    },
  })
  const keys = useMemo(() => new Set(list?.options.map(item => typeof item === 'string' ? item : objectValue(item).key)), [list])
  const editor = id && list && !list.readOnly && !source.isError ? {
    keys, canAppend: list.options.length < 1000, pipelineBound: list.pipelineBound,
    open: (next: OptionEdit) => { save.reset(); setEdit({ ...next, id, revision }) },
    dark, label: i18n._('board.columnColor'), pending: save.isPending, change: save.mutate,
  } : undefined
  function reload() {
    save.reset()
    void client.invalidateQueries({ queryKey: ['crm'] })
  }
  const dialog = current && editor && fieldKey && list && <ColumnOption dark={dark}
    schema={schema} csrfToken={csrfToken} field={fieldKey} catalogId={current.id} list={list} edit={current} pending={save.isPending} error={save.error}
    save={(options, inserted, publication) => save.mutate({ options, inserted, publication })} close={() => { save.reset(); setEdit(undefined) }}
    reload={() => { setEdit(undefined); reload() }} />
  return { editor, dialog, error: id && !dialog ? save.error ?? source.error : null, reload }
}

export type ColumnColorEditor = ReturnType<typeof useColumnColors>['editor']

export function laneAppearance(lane: Lane, editor?: ColumnColorEditor) {
  const color = colorAccent(lane.color) ?? 'var(--color-slate-500)'
  const key = lane.value
  if (!editor || key === null || !editor.keys.has(key)) return { color }
  const colorPicker = <ColorPicker dark={editor.dark} value={lane.color} disabled={editor.pending}
    onChange={next => { if (next !== lane.color) editor.change({ key, color: next }) }}
    trigger={<button type="button" aria-label={editor.label + ' · ' + lane.label}
      className="-mx-1.5 inline-grid size-6 shrink-0 cursor-pointer place-items-center rounded-full hover:bg-current/10 focus-visible:outline-record-selection">
      <span data-lane-color="" aria-hidden className="size-2.5 rounded-full ring ring-control-border"
        style={{ backgroundColor: color }} />
    </button>} />
  return { color, colorPicker }
}

export function ColorControls({ dark, schema, views, initial, stage, change, close }: {
  dark: boolean; schema: Schema; views: ColorView[]; initial?: ColorSettings; stage?: string
  change: (next: ColorSettings) => void; close?: () => void
}) {
  const { t, action, primary } = useLabels(dark)
  const button = { ...action, size: 'md' } as const
  const [mode, chooseMode] = useState<ColorSettings['mode']>(initial?.mode ?? 'none')
  const enums = enumColors(schema)
  if (stage) enums.unshift('stage')
  const [field, chooseField] = useState(initial?.mode === 'field' ? initial.field : enums[0])
  const [rules, chooseRules] = useState(initial?.mode === 'rules' ? initial.rules : [])
  const available = useMemo(() => views.filter(view => view.filter && !colorPlan(schema, [view],
    { mode: 'rules', rules: [{ view: view.id, tone: defaultTone }] }).invalid), [schema, views])
  const choices = available.map(view => view.id)
  const first = choices.find(id => !rules.some(rule => rule.view === id))
  const missing = mode === 'field' ? !enums.includes(field) :
    mode === 'rules' && (!rules.length || rules.some(rule => !choices.includes(rule.view)))
  function setMode(next: ColorSettings['mode']) {
    chooseMode(next)
    if (close) return
    if (next === 'none') change({ mode: next })
    if (next === 'field' && enums.includes(field)) change({ mode: next, field })
    if (next === 'rules' && rules.length) change({ mode: next, rules })
  }
  function selectField(next: string) {
    chooseField(next)
    if (!close) change({ mode: 'field', field: next })
  }
  function setRules(next: typeof rules) {
    chooseRules(next)
    if (close) return
    if (next.length) change({ mode: 'rules', rules: next })
    else setMode('none')
  }
  function move(index: number, step: number) {
    const next = [...rules]
    next.splice(index + step, 0, ...next.splice(index, 1))
    setRules(next)
  }
  function save() {
    const colors: ColorSettings = mode === 'field' ? { mode, field } : mode === 'rules' ? { mode, rules } : { mode }
    change(colors)
    close?.()
  }
  const modes = ['none']
  if (enums.length || mode === 'field') modes.push('field')
  if (choices.length || mode === 'rules') modes.push('rules')
  return <>
    <div className="grid min-w-0 grid-cols-1 items-start gap-2.5 @lg:grid-cols-2">
      <Choice dark={dark} label={t(close ? 'rowColor' : 'cardColor')} items={modes}
        value={mode} display={key => t('color.' + key)}
        change={key => setMode(key === 'field' || key === 'rules' ? key : 'none')} />
      {(mode === 'field' || !close && mode === 'none' && !!enums.length) && (enums.length
        ? <Choice dark={dark} label={t('field')} value={enums.includes(field) ? field : ''} items={enums} disabled={mode === 'none'}
            display={key => stage && key === 'stage' ? stage : label(key, schema.fields[key])} change={selectField} />
        : <p>{t('noColorFields')}</p>)}
    </div>
    {mode === 'rules' && <>
      <p className="text-sm text-muted">{t('colorRuleHint')}</p>
      {rules.map((rule, i) => {
        const eligible = choices.filter(id => id === rule.view || !rules.some(other => other.view === id))
        const name = available.find(item => item.id === rule.view)?.name ?? t('missingView')
        const replace = (next: typeof rule) => setRules(rules.map((item, index) => i === index ? next : item))
        return <div key={i} className="grid min-w-0 grid-cols-1 gap-1 rounded-lg border border-divider p-2">
          <div className="flex items-center gap-1">
            <span className="me-auto min-w-0 truncate font-semibold">{i + 1} · {name}</span>
            <ButtonControl label={t('up') + ' · ' + name} appearance={button} iconOnly leading={<IconArrowUp />}
              disabled={i === 0} onClick={() => move(i, -1)} />
            <ButtonControl label={t('down') + ' · ' + name} appearance={button} iconOnly leading={<IconArrowDown />}
              disabled={i === rules.length - 1} onClick={() => move(i, 1)} />
            <ButtonControl label={t('remove') + ' · ' + name} appearance={{ ...button, tone: 'danger' }} iconOnly leading={<IconTrash />}
              onClick={() => setRules(rules.filter((_, n) => n !== i))} />
          </div>
          <Choice dark={dark} label={t('savedFilter')} items={eligible} value={eligible.includes(rule.view) ? rule.view : ''}
            display={id => available.find(item => item.id === id)?.name ?? t('missingView')} change={view => replace({ ...rule, view })} />
          <Swatch dark={dark} name={name} tone={rule.tone} change={tone => replace({ ...rule, tone })} />
        </div>
      })}
      <ButtonControl label={t('addRule')} appearance={dialogSecondary(dark)} disabled={!first || rules.length >= 16}
        onClick={() => { if (first) setRules([...rules, { view: first, tone: defaultTone }]) }} />
    </>}
    {close && <footer className="flex flex-wrap justify-end gap-2">
      <ButtonControl label={t('cancel')} appearance={dialogSecondary(dark)} onClick={close} />
      <ButtonControl label={t('apply')} appearance={{ ...primary, size: 'md' }} disabled={missing} onClick={save} />
    </footer>}
  </>
}

export function RecordColors({ dark, schema, views, settings, close, apply }: Props) {
  const { t } = useLabels(dark)
  return <Modal open onClose={close} title={t('tableColors')}>
    <FieldSet usage="admin">
      <div className="grid max-h-[90dvh] w-[min(34rem,94vw)] max-w-full grid-cols-1 gap-3 overflow-auto p-3">
        <h2 className="font-semibold">{t('tableColors')}</h2>
        <ColorControls dark={dark} schema={schema} views={views} initial={settings.tableColors}
          close={close} change={tableColors => apply({ tableColors })} />
      </div>
    </FieldSet>
  </Modal>
}
