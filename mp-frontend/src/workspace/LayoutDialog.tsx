import { useMutation } from '@tanstack/react-query'
import { IconArrowDown, IconArrowLeft, IconArrowRight, IconArrowUp, IconX } from '@tabler/icons-react'
import { useState } from 'react'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { CrmField } from '../ui/CrmField'
import { Alert, MessageDialog } from '../ui/feedback/Feedback'
import { FieldSet } from '../ui/field-presentation'
import { Modal } from '../ui/Modal'
import { NumberControl } from '../ui/ValueControls'
import { Choice, TextEntry, Toggle } from './BuilderFields'
import {
  blank, eligible, layoutTitle, move, moveSection, placeField, publishable, readLayout, removePlacement, removeSection,
  sectionGroups, sections, setPlacement, startTab, transferWidget, type Location, type Variant,
} from './card-layout-model'
import { describeLayout, group, label, layoutFields, type Layout, type LayoutGroup, type Placement } from './schema'
import { useLabels, type Screen } from './runtime'

type Props = Screen & {
  layout: Layout; location: Location; variant: Variant; version: number
  onApply: (layout: Layout, tab: number) => void; onClose: () => void
  onPublish: (layout: Layout | null) => void; busy: boolean; error?: string; onDiscard: () => void
}

function Position({ dark, index, length, horizontal, onMove }: {
  dark: boolean; index: number; length: number; horizontal?: boolean; onMove: (next: number) => void
}) {
  const { t, input } = useLabels(dark)
  const appearance = { ...input, variant: 'subtle', tone: 'content' } as const
  return <>
    <ButtonControl iconOnly leading={horizontal ? <IconArrowLeft /> : <IconArrowUp />} appearance={appearance}
      label={t(horizontal ? 'left' : 'up')} disabled={index === 0} onClick={() => onMove(index - 1)} />
    <ButtonControl iconOnly leading={horizontal ? <IconArrowRight /> : <IconArrowDown />} appearance={appearance}
      label={t(horizontal ? 'right' : 'down')} disabled={index === length - 1} onClick={() => onMove(index + 1)} />
  </>
}

function Stepper({ dark, name, value, min, max, step = 1, set }: {
  dark: boolean; name: string; value: number; min: number; max: number; step?: number; set: (value: number) => void
}) {
  const { t } = useLabels(dark)
  return <CrmField widthUnits="full" standalone label={t(name)} dark={dark} fieldType="integer">
    {control => <NumberControl {...control} min={min} max={max} step={step} increase={t('up')} decrease={t('down')}
      value={value} onValueChange={next => { if (next !== null && Number.isInteger(next)) set(next) }} />}
  </CrmField>
}

function FieldOptions({ dark, schema, name, widget, change }: Pick<Screen, 'dark' | 'schema'> & {
  name: string; widget: LayoutGroup; change: (settings?: Placement) => void
}) {
  const { t, input } = useLabels(dark)
  const options = widget.settings?.[name] ?? {}
  return <div className="grid gap-2 sm:grid-cols-2">
    <TextEntry dark={dark} label={t('placementTitle')} required={false} value={options.title ?? ''}
      change={title => change({ ...options, title: title || undefined })} />
    <Choice dark={dark} label={t('placementStyle')} items={['inheritStyle', 'linear', 'tile']}
      display={t} value={options.style ?? 'inheritStyle'} change={style => change({ ...options,
        style: style === 'linear' || style === 'tile' ? style : undefined })} />
    <Stepper dark={dark} name="placementUnits" min={1} max={8} value={options.units ?? 1}
      set={units => change({ ...options, units })} />
    {(options.style ?? widget.style) === 'linear' &&
      <Stepper dark={dark} name="placementLabelWidth" min={64} max={320} step={4} value={options.labelWidth ?? widget.labelWidth}
        set={labelWidth => change({ ...options, labelWidth })} />}
    {['many', 'parents'].includes(schema.fields[name].relation ?? '') &&
      <Choice dark={dark} label={t('relationView')} items={['tags', 'rows']} display={t}
        value={options.relationView ?? (widget.widget === 'relations' ? 'rows' : 'tags')}
        change={relationView => change({ ...options, relationView: relationView === 'rows' ? 'rows' : 'tags' })} />}
    <ButtonControl label={t('resetPlacement')} appearance={input} disabled={!widget.settings?.[name]} onClick={() => change()} />
  </div>
}

export function LayoutDialog(props: Props) {
  const { dark, schema, variant, onClose, onApply, onPublish, onDiscard, busy, error } = props
  const { t, input, primary, problem } = useLabels(dark)
  const [layout, setLayout] = useState(props.layout)
  const [location, go] = useState(props.location)
  const [field, choose] = useState<string>()
  const [kind, pick] = useState<LayoutGroup['widget']>('fields')
  const [confirm, ask] = useState<'removeShared' | 'baseLayout' | 'copyVariant'>()
  const { tab: index, group: g, row: r } = location
  const tab = layout[index]
  const widget = tab.groups[g]
  const s = widget.section ?? 0
  const section = sections(tab)[s]
  const neighbors = sectionGroups(tab, s)
  const rows = widget.rows
  const placed = new Set(layoutFields(layout))
  const fields = Object.keys(schema.fields).filter(key => eligible(schema, widget, key) &&
    !(rows[r ?? rows.length - 1]?.includes(key) && r !== undefined))
    .sort((a, b) => Number(placed.has(a)) - Number(placed.has(b)))
  const selected = field && fields.includes(field) ? field : fields.find(key => !placed.has(key))
  function load(next: Layout) {
    const tab = startTab(next)
    setLayout(next)
    go({ tab, group: 0 })
    choose(undefined)
  }
  const other = variant === 'compact' ? 'detail' : 'compact'
  const copy = useMutation({
    mutationFn: async () => {
      const result = await readLayout(schema, other, new AbortController().signal)
      if (!result.version || !result.layout) throw new Error(t('missingVariant'))
      return result.layout
    },
    onSuccess: load,
  })
  const pending = busy || copy.isPending
  function edit(update: (next: Layout, page: Layout[number], item: LayoutGroup) => Location | void) {
    const next = structuredClone(layout)
    const result = update(next, next[index], next[index].groups[g])
    if (result) { choose(undefined); go(result) }
    setLayout(next)
  }
  function select<T extends string>(key: string, values: readonly T[], value: T, save: (item: T) => void) {
    return <Choice dark={dark} label={t(key)} items={values} display={t} value={value} change={v => {
      const option = values.find(item => item === v)
      if (option) save(option)
    }} />
  }
  const destinations = layout.flatMap((page, tab) => sections(page).map((part, section) => ({
    tab, section, caption: (layoutTitle(page, t) || t('tab') + ' ' + (tab + 1)) + ' · ' + (layoutTitle(part, t) || t('section') + ' ' + (section + 1)),
  })))
  const fieldWidget = widget.widget === 'fields' || widget.widget === 'relations'
  const valid = publishable(layout, schema)
  return <FieldSet usage="admin" layout="tile">
    <Modal open onClose={() => { if (!pending && !confirm) onClose() }} title={t('layoutOptions')}>
      <div className="grid w-xl max-w-full grid-cols-1 gap-3 p-3" inert={pending}>
        <h2 className="font-semibold">{t('layoutOptions')} · {t('variant' + variant)}</h2>
        <div className="flex flex-wrap gap-1">
          <ButtonControl label={t('baseLayout')} appearance={input} onClick={() => ask('baseLayout')} />
          <ButtonControl label={t('copyVariant') + ' · ' + t('variant' + other)} appearance={input} onClick={() => ask('copyVariant')} />
          {props.version > 0 && <ButtonControl label={t('removeShared')} appearance={input} onClick={() => ask('removeShared')} />}
        </div>
        {copy.isError && <Alert dark={dark} tone="error"
          title={copy.error.message === t('missingVariant') ? t('missingVariant') : problem(copy.error)} />}
        <div className="grid items-end gap-2 sm:grid-cols-2">
          <TextEntry dark={dark} label={t('tabName')} required={false} value={layoutTitle(tab, t)}
            change={title => edit((_, page) => { page.title = title; delete page.titleKey })} />
          <Toggle dark={dark} label={t('startTab')} checked={startTab(layout) === index} change={yes => edit(next => {
            next.forEach(item => { delete item.start })
            if (yes) next[index].start = true
          })} />
        </div>
        <div className="flex flex-wrap gap-1">
          <Position dark={dark} index={index} length={layout.length} horizontal onMove={to =>
            edit(next => { move(next, index, to); return { ...location, tab: to } })} />
          <ButtonControl label={t('addTab')} appearance={input} onClick={() => edit(next => ({
            tab: next.push({ title: '', groups: [blank(0)] }) - 1, group: 0,
          }))} />
          <ButtonControl label={t('removeTab')} appearance={input} disabled={layout.length < 2}
            onClick={() => edit(next => { next.splice(index, 1); return { tab: 0, group: 0 } })} />
        </div>
        <div className="grid items-end gap-2 border-t border-divider pt-2 sm:grid-cols-2">
          <TextEntry dark={dark} label={t('sectionName')} required={false} value={layoutTitle(section, t)}
            change={title => edit((_, page) => {
              const entry = (page.sections ??= sections(page))[s]
              entry.title = title
              delete entry.titleKey
            })} />
          <Stepper dark={dark} name="layoutColumns" min={1} max={4} value={section.columns}
            set={value => edit((_, page) => { (page.sections ??= sections(page))[s].columns = value })} />
          <Toggle dark={dark} label={t('foldSection')} checked={!!section.collapsed}
            change={value => edit((_, page) => { (page.sections ??= sections(page))[s].collapsed = value })} />
        </div>
        <div className="flex flex-wrap gap-1">
          <Position dark={dark} index={s} length={sections(tab).length} onMove={to => edit((_, page) => moveSection(page, s, to))} />
          <ButtonControl label={t('addSection')} appearance={input} onClick={() => edit((_, page) => {
            const section = (page.sections ??= sections(page)).push({ title: '', columns: 2 }) - 1
            return { tab: index, group: page.groups.push(blank(section)) - 1 }
          })} />
          <ButtonControl label={t('removeSection')} appearance={input} disabled={sections(tab).length < 2}
            onClick={() => edit((_, page) => { removeSection(page, s); return { tab: index, group: 0 } })} />
        </div>
        <div className="grid items-end gap-2 border-t border-divider pt-2 sm:grid-cols-2">
          <TextEntry dark={dark} label={t('widgetName')} required={false} value={layoutTitle(widget, t)}
            change={title => edit((_, __, item) => { item.title = title; delete item.titleKey })} />
          {select('widgetWidth', group.shape.width.options, widget.width, width => edit((_, __, item) => { item.width = width }))}
          <Toggle dark={dark} label={t('hideWidgetTitle')} checked={!!widget.hideTitle}
            change={value => edit((_, __, item) => { item.hideTitle = value; if (value) delete item.collapsed })} />
          {!widget.hideTitle && <Toggle dark={dark} label={t('foldWidget')} checked={!!widget.collapsed}
            change={value => edit((_, __, item) => { item.collapsed = value })} />}
          {destinations.length > 1 && <Choice dark={dark} label={t('moveWidget')}
            items={destinations.map((_, i) => String(i))} display={id => destinations[Number(id)].caption}
            value={String(destinations.findIndex(item => item.tab === index && item.section === s))}
            change={value => {
              const to = destinations[Number(value)]
              if (to.tab !== index || to.section !== s) edit(next => transferWidget(next, location, to.tab, to.section))
            }} />}
          <div className="flex gap-1">
            <Position dark={dark} index={neighbors.indexOf(g)} length={neighbors.length} onMove={to => edit((_, page) => {
              move(page.groups, g, neighbors[to]); return { ...location, group: neighbors[to] }
            })} />
            <ButtonControl label={t('removeWidget')} appearance={input} disabled={neighbors.length < 2}
              onClick={() => edit((_, page) => {
                page.groups.splice(g, 1)
                return { tab: index, group: sectionGroups(page, s)[0] }
              })} />
          </div>
          {select('widget', group.shape.widget.options, kind, pick)}
          <ButtonControl label={t('addWidget')} appearance={input}
            onClick={() => edit((_, page) => ({ tab: index, group: page.groups.push(blank(s, kind)) - 1 }))} />
        </div>
        {fieldWidget && <>
          <div className="grid items-end gap-2 sm:grid-cols-2">
            {select('format', group.shape.style.options, widget.style, style => edit((_, __, item) => { item.style = style }))}
            {widget.style === 'linear' && <Stepper dark={dark} name="labelWidth" min={64} max={320} step={4}
              value={widget.labelWidth} set={value => edit((_, __, item) => { item.labelWidth = value })} />}
          </div>
          {r !== undefined && <>
            <div className="flex items-center gap-1">
              <strong className="me-auto">{t('row')} {r + 1}</strong>
              <Position dark={dark} index={r} length={rows.length} onMove={row => edit((_, __, item) => {
                move(item.rows, r, row); return { ...location, row }
              })} />
              <ButtonControl label={t('removeRow')} appearance={input} onClick={() => edit((_, __, item) => {
                for (const name of item.rows[r]) setPlacement(item, name)
                item.rows.splice(r, 1)
                return { tab: index, group: g }
              })} />
            </div>
            {rows[r].map((key, i) => <div key={key} className="grid gap-2">
              <div className="flex items-center gap-1">
                <ButtonControl label={label(key, schema.fields[key])} appearance={input} className="me-auto"
                  disabled={!eligible(schema, widget, key)} aria-expanded={key === location.field}
                  onClick={() => go({ ...location, field: location.field === key ? undefined : key })} />
                <Position dark={dark} horizontal index={i} length={rows[r].length}
                  onMove={to => edit((_, __, item) => move(item.rows[r], i, to))} />
                <ButtonControl iconOnly leading={<IconX />} label={t('remove') + ' ' + key} appearance={input}
                  disabled={!eligible(schema, widget, key)}
                  onClick={() => edit((_, __, item) => {
                    removePlacement(item, key)
                    return { tab: index, group: g, row: rows[r].length > 1 ? r : undefined }
                  })} />
              </div>
              {key === location.field && eligible(schema, widget, key) && <FieldOptions {...props} name={key}
                widget={widget} change={settings => edit((_, __, item) => setPlacement(item, key, settings))} />}
            </div>)}
          </>}
          <Choice dark={dark} label={t(fields.length ? 'field' : 'noFields')} value={selected ?? ''} items={fields}
            display={key => label(key, schema.fields[key]) + (placed.has(key) ? ' · ' + t('relocate') : '')}
            disabled={!fields.length} change={choose} />
          <div className="flex flex-wrap gap-2">
            <ButtonControl label={t('addRow')} appearance={input} disabled={!selected}
              onClick={() => selected && edit(next => placeField(next, location, selected, true))} />
            <ButtonControl label={t('addField')} appearance={input} disabled={!selected || !rows.length}
              onClick={() => selected && edit(next => placeField(next, location, selected, false))} />
          </div>
        </>}
        <div className="sticky bottom-0 grid gap-2 border-t border-divider bg-surface py-2">
          <p className="text-sm text-muted">{t('layoutScope')}</p>
          {(error || !valid) && <Alert tone="error" dark={dark} title={error || t('layoutInvalid')} />}
          <div className="flex flex-wrap justify-end gap-2">
            <ButtonControl label={t('reset')} appearance={dialogSecondary(dark)} onClick={onDiscard} />
            <ButtonControl label={t('cancel')} appearance={dialogSecondary(dark)} onClick={onClose} />
            <ButtonControl label={t('apply')} appearance={dialogSecondary(dark)} disabled={!valid} onClick={() => onApply(layout, index)} />
            <ButtonControl label={t('publish')} appearance={{ ...primary, size: 'md' }} disabled={!valid}
              onClick={() => onPublish(layout)} />
          </div>
        </div>
      </div>
      {confirm && <MessageDialog open dark={dark} size="md" tone="warning" title={t(confirm)}
        description={t(confirm === 'removeShared' ? 'removeSharedHint' : 'replaceLayoutHint')}
        onClose={() => ask(undefined)} cancelLabel={t('cancel')}
        confirm={{ label: t('confirmLayout'), onClick: () => {
          ask(undefined)
          copy.reset()
          if (confirm === 'removeShared') onPublish(null)
          else if (confirm === 'copyVariant') copy.mutate()
          else load(describeLayout(schema))
        } }} />}
    </Modal>
  </FieldSet>
}
