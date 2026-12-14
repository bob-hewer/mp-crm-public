import { IconArrowDown, IconArrowLeft, IconArrowRight, IconArrowUp, IconX } from '@tabler/icons-react'
import { useState } from 'react'
import { ButtonControl, InputControl } from '../ui/ActionControls'
import { Choice } from './BuilderFields'
import { CrmField } from '../ui/CrmField'
import { Alert } from '../ui/feedback/Feedback'
import { FieldSet } from '../ui/field-presentation'
import { Modal } from '../ui/Modal'
import { NumberControl } from '../ui/ValueControls'
import { group, label, layoutFields, type Layout } from './schema'
import { useLabels, type Screen } from './runtime'

export type Location = { tab: number; group: number; row?: number }
type Props = Screen & {
  layout: Layout; location: Location; onApply: (layout: Layout, tab: number) => void; onClose: () => void
  onPublish: (layout: Layout) => void; busy: boolean; error?: string; onDiscard: () => void
}

function blank(): Layout[number]['groups'][number] {
  return { widget: 'fields', title: '', width: 'full', labelWidth: 160, style: 'linear', rows: [] }
}

function move<T>(items: T[], index: number, next: number) {
  items.splice(next, 0, ...items.splice(index, 1))
}

export function LayoutDialog(props: Props) {
  const { dark, schema, onClose, onApply, onPublish, onDiscard, busy, error } = props
  const { t, input, primary } = useLabels(dark)
  const [layout, setLayout] = useState(() => structuredClone(props.layout))
  const [location, go] = useState(props.location)
  const { tab: index, group: g, row: r } = location
  const tab = layout[index]
  const widget = tab.groups[g]
  const rows = widget.rows
  const placed = new Set(layoutFields(layout))
  const local = new Set(rows.flat())
  const fields = Object.keys(schema.fields).filter(key => !local.has(key))
    .sort((a, b) => Number(placed.has(a)) - Number(placed.has(b)))
  const [field, choose] = useState<string>()
  const [kind, pick] = useState<typeof widget.widget>('fields')
  const selected = field && fields.includes(field) ? field : fields.find(key => !placed.has(key))
  function place(key: string, newRow: boolean) {
    // All layout positions refer to the same field. Move it atomically even
    // when the source is on another tab, removing an emptied source row.
    for (const other of layout.flatMap(item => item.groups)) {
      if (other !== widget) other.rows = other.rows.map(row => row.filter(id => id !== key)).filter(row => row.length)
    }
    if (newRow) {
      const row = r === undefined ? rows.length : r + 1
      rows.splice(row, 0, [key])
      go({ ...location, row })
    } else rows[r ?? rows.length - 1].push(key)
    choose(undefined)
    update()
  }
  const update = () => setLayout([...layout])
  const text = (key: string, value: string, save: (value: string) => void) =>
    <CrmField widthUnits="full" standalone dark={dark} fieldType="short_text" label={t(key)}>
      {control => <InputControl {...control} value={value} onValueChange={v => { save(v); update() }} />}
    </CrmField>
  function select<T extends string>(key: string, values: readonly T[], value: T, save: (item: T) => void) {
    return <Choice dark={dark} label={t(key)} items={values} display={t} value={value} change={v => {
        const option = values.find(item => item === v)
        if (option) { save(option); update() }
      }} />
  }
  function position(current: number, items: unknown[], change: (index: number) => void, horizontal = false) {
    return <>
      <ButtonControl iconOnly leading={horizontal ? <IconArrowLeft /> : <IconArrowUp />} appearance={{ ...input, variant: "subtle", tone: "content" }} label={t(horizontal ? 'left' : 'up')}
        disabled={current === 0} onClick={() => { move(items, current, current - 1); change(current - 1); update() }} />
      <ButtonControl iconOnly leading={horizontal ? <IconArrowRight /> : <IconArrowDown />} appearance={{ ...input, variant: "subtle", tone: "content" }} label={t(horizontal ? 'right' : 'down')}
        disabled={current === items.length - 1} onClick={() => { move(items, current, current + 1); change(current + 1); update() }} />
    </>
  }
  return <FieldSet usage="admin" layout="tile">
    <Modal open onClose={onClose} title={t('layoutOptions')}>
      <div className="grid w-xl max-w-full grid-cols-1 gap-3 p-3" inert={busy}>
        <h2 className="font-semibold">{t('layoutOptions')}</h2>
        {text('tabName', tab.title, name => { tab.title = name })}
        <div className="flex flex-wrap gap-1">
          {position(index, layout, tab => go({ tab, group: g }), true)}
          <ButtonControl label={t('addTab')} appearance={input}
            onClick={() => { layout.push({ title: '', groups: [blank()] }); go({ tab: layout.length - 1, group: 0 }); update() }} />
          <ButtonControl label={t('remove')} appearance={{ ...input, variant: "subtle", tone: "content" }} disabled={layout.length < 2}
            onClick={() => { layout.splice(index, 1); go({ tab: 0, group: 0 }); update() }} />
        </div>
        {text('widgetName', widget.title, name => { widget.title = name })}
        <div className="flex flex-wrap gap-1">
          {position(g, tab.groups, group => go({ tab: index, group }))}
          <ButtonControl label={t('remove')} appearance={{ ...input, variant: "subtle", tone: "content" }} disabled={tab.groups.length < 2}
            onClick={() => { tab.groups.splice(g, 1); go({ tab: index, group: 0 }); update() }} />
        </div>
        <div className="grid grid-cols-2 items-end gap-2">
          {select('widget', group.shape.widget.options, kind, pick)}
          <ButtonControl label={t('addWidget')} appearance={input}
            onClick={() => { tab.groups.push({ ...blank(), widget: kind }); go({ tab: index, group: tab.groups.length - 1 }); update() }} />
          {select('widgetWidth', group.shape.width.options, widget.width, v => { widget.width = v })}
          {widget.widget === 'fields' && select('format', group.shape.style.options, widget.style, v => { widget.style = v })}
        </div>
        {widget.widget === 'fields' && <>
          {widget.style === 'linear' && <CrmField widthUnits="full" standalone label={t('labelWidth')} dark={dark} fieldType="integer">
            {control => <NumberControl {...control} min={64} max={320} step={4} increase={t('up')} decrease={t('down')}
              value={widget.labelWidth} onValueChange={v => { if (v !== null) { widget.labelWidth = v; update() } }} />}
          </CrmField>}
          {r !== undefined && <>
            <div className="flex items-center gap-1">
              <strong className="me-auto">{t('row')} {r + 1}</strong>
              {position(r, rows, row => go({ ...location, row }))}
              <ButtonControl label={t('remove')} appearance={input}
                onClick={() => { rows.splice(r, 1); go({ tab: index, group: g }); update() }} />
            </div>
            {rows[r].map((key, i) => <div className="flex items-center gap-1" key={key}>
              <span className="me-auto truncate">{label(key, schema.fields[key])}</span>
              {position(i, rows[r], () => {}, true)}
              <ButtonControl iconOnly leading={<IconX />} label={t('remove') + ' ' + key} appearance={input}
                onClick={() => { rows[r].splice(i, 1); if (!rows[r].length) { rows.splice(r, 1); go({ tab: index, group: g }) } update() }} />
            </div>)}
          </>}
          <Choice dark={dark} label={t(fields.length ? 'field' : 'noFields')} value={selected ?? ''} items={fields}
            display={key => label(key, schema.fields[key]) + (placed.has(key) ? ' · ' + t('relocate') : '')}
            disabled={!fields.length} change={choose} />
          <div className="flex flex-wrap gap-2">
            <ButtonControl label={t('addRow')} appearance={input} disabled={!selected} onClick={() => selected && place(selected, true)} />
            <ButtonControl label={t('addField')} appearance={input} disabled={!selected || !rows.length}
              onClick={() => selected && place(selected, false)} />
          </div>
        </>}
        {error && <Alert tone="error" dark={dark} title={error} />}
        <div className="flex flex-wrap justify-end gap-2 border-t border-divider pt-2">
          <ButtonControl label={t('reset')} appearance={input} onClick={onDiscard} />
          <ButtonControl label={t('cancel')} appearance={input} onClick={onClose} />
          <ButtonControl label={t('apply')} appearance={input} onClick={() => onApply(layout, index)} />
          <ButtonControl label={t('publish')} appearance={{ ...primary, size: 'md' }} onClick={() => onPublish(layout)} />
        </div>
      </div>
    </Modal>
  </FieldSet>
}
