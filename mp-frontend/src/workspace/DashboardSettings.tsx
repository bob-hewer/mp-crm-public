import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { z } from 'zod'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { CrmField } from '../ui/CrmField'
import { Modal } from '../ui/Modal'
import { MultiChoiceControl } from '../ui/MultiChoiceControl'
import { Alert } from '../ui/feedback/Feedback'
import { Choice, TextEntry } from './BuilderFields'
import { Filter } from './Filter'
import { dimensions, measuresFor, titleKey } from './board-model'
import { isChart, reductions, widgetKinds, type Widget } from './dashboard-model'
import { schemaQuery, useLabels, useSubject } from './runtime'
import { fieldVisible, label, type CatalogItem } from './schema'

export function useDashboardLabels(dark: boolean) {
  const ui = useLabels(dark)
  return {
    ...ui,
    d: (key: string) => ui.i18n._('dashboard.' + key),
    primary: { ...ui.primary, size: 'md' } as const,
  }
}

export function TabSettings({ dark, title = '', close, accept }: {
  dark: boolean; title?: string; close: () => void; accept: (name: string) => void
}) {
  const { d, t, primary } = useDashboardLabels(dark)
  const [name, rename] = useState(title)
  return <Modal title={d(title ? 'rename' : 'addTab')} open onClose={close}>
    <form className="grid w-96 max-w-full gap-3 p-3" onSubmit={event => {
      event.preventDefault()
      if (name.trim() && name.length <= 200) accept(name.trim())
    }}>
      <TextEntry dark={dark} label={d('tabTitle')} value={name} change={rename} />
      <footer className="flex justify-end gap-2">
        <ButtonControl label={t('cancel')} appearance={dialogSecondary(dark)} onClick={close} />
        <ButtonControl label={t('apply')} appearance={primary} type="submit" disabled={!name.trim() || name.length > 200} />
      </footer>
    </form>
  </Modal>
}

export function WidgetSettings({ dark, csrfToken, items, widget, close, accept }: {
  dark: boolean; csrfToken: string; items: CatalogItem[]; widget?: Widget; close: () => void; accept: (value: Widget) => void
}) {
  const { d, t, input, primary, i18n, problem } = useDashboardLabels(dark)
  const [draft, setDraft] = useState<Widget>(() => widget ?? {
    id: crypto.randomUUID(), title: '', kind: 'metric', object: items[0]?.object ?? '',
    op: 'count', x: 0, y: 0, w: 4, h: 4,
  })
  const [filtering, filter] = useState(false)
  const { kind, object, op } = draft
  const chart = isChart(kind)
  const numeric = chart || kind === 'metric'
  const records = kind === 'list' || kind === 'table'
  const available = items.some(item => item.object === object)
  const source = useQuery({ ...schemaQuery(useSubject(), object, i18n.locale), enabled: available })
  const schema = available ? source.data : undefined
  const groups = schema ? dimensions(schema) : []
  const measures = schema ? measuresFor(schema) : []
  const columns = schema ? Object.keys(schema.fields).filter(key => fieldVisible(schema.fields[key], 'list')) : []
  const group = draft.group ?? groups[0]
  const field = draft.field ?? measures[0]?.key
  const name = schema && titleKey(schema)
  const fields = draft.fields ?? (name ? [name] : columns.slice(0, 1))
  const valid = schema && !source.isError && draft.title.trim() && draft.title.length <= 200 &&
    (!chart || groups.includes(group)) && (!numeric || (draft.unit?.length ?? 0) <= 80) &&
    (!numeric || op === 'count' || measures.some(entry => entry.key === field)) &&
    (!records || fields.every(key => columns.includes(key)) && (kind === 'list' || fields.length > 0))
  function patch(changes: Partial<Widget>) { setDraft({ ...draft, ...changes }) }
  const heading = d(widget ? 'editWidget' : 'addWidget')
  const display = (key: string) => schema && Object.hasOwn(schema.fields, key) ? label(key, schema.fields[key]) : key
  return <Modal title={heading} open onClose={close}>
    <div className="grid w-md max-w-full gap-3 p-3">
      <h2 className="font-semibold">{heading}</h2>
      <TextEntry dark={dark} label={d('widgetTitle')} value={draft.title} change={title => patch({ title })} />
      <Choice dark={dark} label={d('kind')} items={widgetKinds} display={key => ['table', 'list'].includes(key) ? t(key) : d(key)}
        value={kind} change={key => patch({ kind: widgetKinds.find(value => value === key) })} />
      <Choice dark={dark} label={d('object')} items={items.map(item => item.object)} value={object}
        display={key => items.find(item => item.object === key)?.label ?? key}
        change={object => patch({ object, group: undefined, field: undefined, fields: undefined, filter: undefined, search: undefined, op: 'count' })} />
      {!available || source.isError ? <>
        <Alert dark={dark} tone="warning" title={available ? problem(source.error) : t('denied')} />
        {available && <ButtonControl appearance={input} label={t('retry')} onClick={() => void source.refetch()} />}
      </> : !schema ? <p role="status">{t('loading')}</p> : <>
        {chart && (groups.length ? <Choice dark={dark} label={d('group')} items={groups} value={group} display={display}
          change={group => patch({ group })} /> : <Alert dark={dark} tone="warning" title={d('noGroup')} />)}
        {numeric && <>
          <Choice dark={dark} label={d('op')} items={measures.length ? reductions : ['count']}
            display={key => ['min', 'max'].includes(key) ? i18n._('board.' + key) : d(key)}
            value={op} change={key => patch({ op: reductions.find(value => value === key) })} />
          {op !== 'count' && <Choice dark={dark} label={t('field')} items={measures.map(item => item.key)}
            display={key => measures.find(item => item.key === key)?.label ?? key} value={field ?? ''} change={field => patch({ field })} />}
          <TextEntry dark={dark} label={d('unit')} required={false} value={draft.unit ?? ''} change={unit => patch({ unit })} />
        </>}
        {records && <CrmField standalone dark={dark} label={t('fields')} widthUnits="full" fieldType="multi_enum">
          {control => <MultiChoiceControl {...control} items={columns} itemLabels={Object.fromEntries(columns.map(key => [key, display(key)]))}
            value={fields} emptyLabel={t('fields')} removeLabel={t('remove')} onValueChange={fields => patch({ fields })} />}
        </CrmField>}
        <TextEntry dark={dark} label={t('search')} required={false} value={draft.search ?? ''} change={search => patch({ search })} />
        <ButtonControl label={t(draft.filter ? 'filterActive' : 'filter')} appearance={input} onClick={() => filter(true)} />
        {filtering && <Filter dark={dark} csrfToken={csrfToken} schema={schema} value={draft.filter} onClose={() => filter(false)}
          onApply={value => {
            patch({ filter: value && z.record(z.string(), z.json()).parse(value) })
            filter(false)
          }} />}
      </>}
      <footer className="flex justify-end gap-2">
        <ButtonControl label={t('cancel')} appearance={dialogSecondary(dark)} onClick={close} />
        <ButtonControl label={t('apply')} appearance={primary} disabled={!valid} onClick={() => accept({
          ...draft, title: draft.title.trim(), group: chart ? group : undefined, op: numeric ? op : 'count',
          field: numeric && op !== 'count' ? field : undefined, fields: records ? fields : undefined,
          unit: numeric && draft.unit?.trim() || undefined, search: draft.search?.trim() || undefined,
          h: widget?.h ?? (kind === 'metric' ? 4 : 8),
        })} />
      </footer>
    </div>
  </Modal>
}
