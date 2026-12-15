import { useState } from 'react'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { CrmField } from '../ui/CrmField'
import { FieldSet } from '../ui/field-presentation'
import { Alert } from '../ui/feedback/Feedback'
import { Modal } from '../ui/Modal'
import { NumberControl } from '../ui/ValueControls'
import { Choice, Toggle } from './BuilderFields'
import {
  calendarFields, configuredSource, defaultMapping, initialDisplay, timeFields, titleFields, type CalendarSource,
  type GlobalCalendar, type Mapping,
} from './calendar-model'
import { usePlanningLabels } from './planning-labels'
import { enumColors } from './record-colors'
import { label } from './schema'

const periods = ['month', 'week', 'day', 'schedule', 'year'] as const
const hours = Array.from({ length: 25 }, (_, n) => String(n))
const time = (hour: string) => hour.padStart(2, '0') + ':00'
type Props = {
  dark: boolean
  sources: CalendarSource[]
  initial: GlobalCalendar
  global?: boolean
  close: () => void
  apply: (next: GlobalCalendar) => void
}

export function CalendarSettings({ dark, sources, initial, global, close, apply }: Props) {
  const { t, primary, context } = usePlanningLabels(dark)
  const [display, setDisplay] = useState(initial.display ?? initialDisplay)
  const [objects, change] = useState(initial.objects ?? {})
  const [colorByObject, setColor] = useState(initial.colorByObject !== false)
  const [active, select] = useState(sources[0]?.schema.object)
  const source = sources.find(item => item.schema.object === active) ?? sources[0]
  const object = source?.schema.object
  const mapping = source && (objects[object] ?? defaultMapping(source.schema))
  const valid = !source || !!mapping && !!configuredSource(source.schema, mapping)
  const names = new Map(sources.map(item => [item.schema.object, item.label]))
  function update(patch: Partial<Mapping>) {
    if (!mapping) return
    // Omit cleared optional keys from the JSON preference document.
    const next = { ...mapping, ...patch }
    if (patch.startField && source.schema.fields[patch.startField]?.attributes[0]?.kind !== 'datetime') {
      delete next.durationField
      delete next.allDayField
    }
    if (!next.endField) delete next.endField
    if (!next.titleField) delete next.titleField
    if (!next.colorField) delete next.colorField
    if (!next.durationField) delete next.durationField
    if (!next.allDayField) delete next.allDayField
    change({ ...objects, [object]: next })
  }
  function fields(key: keyof Mapping, choices: string[]) {
    const value = mapping?.[key]
    if (!choices.length && !value) return null
    const start = key === 'startField'
    const none = key === 'endField' ? 'point' : key === 'titleField' ? 'objectName' :
      key === 'colorField' ? 'noColor' : 'noMapping'
    return <Choice dark={dark} label={t(key)} items={start ? choices : ['$none', ...choices]}
      value={value && choices.includes(value) ? value : value || start ? '' : '$none'}
      display={id => id === '$none' ? t(none) : label(id, source.schema.fields[id])}
      change={id => update(start ? { startField: id, endField: undefined } : { [key]: id === '$none' ? undefined : id })} />
  }
  function save() {
    if (!valid) return
    apply({ ...initial, display, objects, ...global && { colorByObject } })
    close()
  }
  return <Modal title={t('calendarSettings')} open onClose={close}>
    <FieldSet usage="admin" locale={context.locale}>
      <div className="flex max-h-[90dvh] w-[min(34rem,94vw)] max-w-full flex-col gap-3 p-3">
        <h2 className="font-semibold">{t('calendarSettings')}</h2>
        <div className="grid min-h-0 grid-cols-1 gap-3 overflow-auto p-1">
          <Choice dark={dark} label={t('defaultView')} items={periods} value={display.period}
            display={id => context.t(periods.find(key => key === id)!)}
            change={id => setDisplay({ ...display, period: periods.find(key => key === id) ?? display.period })} />
          <div className="grid grid-cols-2 gap-3">
            <Choice dark={dark} label={t('startHour')} items={hours.slice(0, display.endHour)} value={String(display.startHour)}
              display={time} change={value => setDisplay({ ...display, startHour: Number(value) })} />
            <Choice dark={dark} label={t('endHour')} items={hours.slice(display.startHour + 1)} value={String(display.endHour)}
              display={time} change={value => setDisplay({ ...display, endHour: Number(value) })} />
          </div>
          <CrmField dark={dark} standalone fieldType="integer" widthUnits="full" label={t('allDayHeight')}
            description={t('allDayHeightHint')}>
            {control => <NumberControl {...control} min={24} max={600} step={1} value={display.allDayHeight ?? null}
              increase={t('increaseHeight')} decrease={t('decreaseHeight')}
              onValueChange={value => {
                const next = { ...display }
                if (value === null) delete next.allDayHeight
                else if (Number.isInteger(value) && value >= 24 && value <= 600) next.allDayHeight = value
                setDisplay(next)
              }} />}
          </CrmField>
          {global && <>
            <Toggle dark={dark} label={t('colorByObject')} checked={colorByObject} change={setColor} />
            {!!source && <Choice dark={dark} label={t('source')} items={[...names.keys()]} value={object}
              display={key => names.get(key) ?? key} change={select} />}
          </>}
          {source && mapping && <>
            {!valid && <Alert dark={dark} tone="warning" title={t('missingField')} />}
            {fields('startField', calendarFields(source.schema))}
            {fields('endField', calendarFields(source.schema, mapping.startField))}
            {fields('durationField', timeFields(source.schema, mapping.startField, 'integer'))}
            {fields('allDayField', timeFields(source.schema, mapping.startField, 'boolean'))}
            {fields('titleField', titleFields(source.schema))}
            {(!global || !colorByObject) && fields('colorField', enumColors(source.schema))}
            <ButtonControl label={t('resetMapping')} appearance={dialogSecondary(dark)} onClick={() => {
              const next = { ...objects }
              delete next[object]
              change(next)
            }} />
          </>}
        </div>
        <footer className="flex justify-end gap-2">
          <ButtonControl label={t('cancel')} appearance={dialogSecondary(dark)} onClick={close} />
          <ButtonControl label={t('apply')} appearance={primary} disabled={!valid} onClick={save} />
        </footer>
      </div>
    </FieldSet>
  </Modal>
}
