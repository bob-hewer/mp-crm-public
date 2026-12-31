import { replaceEqualDeep } from '@tanstack/react-query'
import { compareEdit } from '../compare-edit'
import { RecordRequestError } from '../records'
import { useState, type ReactNode } from 'react'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { CrmField } from '../ui/CrmField'
import { FieldSet } from '../ui/field-presentation'
import { Alert } from '../ui/feedback/Feedback'
import { Modal } from '../ui/Modal'
import { NumberControl } from '../ui/ValueControls'
import { Choice, Toggle, useBuilderLabels } from './BuilderFields'
import {
  calendarFields, configuredSource, defaultMapping, initialDisplay, timeFields, titleFields, type CalendarSource,
  type GlobalCalendar, type Mapping,
} from './calendar-model'
import { CalendarTimingFields } from './CalendarTimingFields'
import { PreferenceComparison, PreferenceReview } from './PreferenceFeedback'
import { resolvePreferences, type CalendarTiming } from './preferences'
import type { WorkspacePreferences } from './record-view-settings'
import { usePlanningLabels } from './planning-labels'
import { enumColors } from './record-colors'
import { label } from './schema'

const periods = ['month', 'week', 'day', 'schedule', 'year'] as const
const hours = Array.from({ length: 25 }, (_, n) => String(n))
const time = (hour: string) => hour.padStart(2, '0') + ':00'
type Props = {
  dark: boolean
  sources: CalendarSource[]
  preferences?: WorkspacePreferences
  initial: GlobalCalendar
  global?: boolean
  viewFilter?: ReactNode
  close: () => void
  apply: (next: GlobalCalendar) => void
}

export function CalendarSettings({ dark, sources, initial, global, preferences, viewFilter, close, apply }: Props) {
  const { i18n } = useBuilderLabels(dark)
  const { t, primary, context } = usePlanningLabels(dark)
  const [edit, setEdit] = useState<{ original: CalendarTiming; value: CalendarTiming }>()
  const [review, ask] = useState(false)
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)
  const base = preferences?.read.data
  const current = base?.canManage && preferences?.values.calendarTiming
  const changed = edit && current && replaceEqualDeep(current, edit.value) !== current
  const conflict = changed && replaceEqualDeep(current, edit.original) !== current
  const [original] = useState(() => ({
    display: initial.display ?? initialDisplay, objects: initial.objects ?? {}, colorByObject: initial.colorByObject !== false,
    showRoots: initial.showRoots !== false,
  }))
  const [display, setDisplay] = useState(original.display)
  const [objects, change] = useState(original.objects)
  const [colorByObject, setColor] = useState(original.colorByObject)
  const [showRoots, setShowRoots] = useState(original.showRoots)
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
  async function save(choice?: 'local' | 'remote') {
    if (!valid || saving) return
    if (conflict && !choice) return ask(true)
    ask(false)
    if (changed && preferences && base && choice !== 'remote') {
      setSaving(true)
      let snapshot = base
      try {
        for (;;) {
          try {
            await preferences.save.mutateAsync({ layer: 'workspace', base: snapshot, patch: { calendarTiming: edit.value } })
            break
          } catch (error) {
            const latest = await preferences.read.refetch({ throwOnError: true })
            if (!(error instanceof RecordRequestError && error.status === 409) || !latest.data?.canManage ||
              snapshot.workspace.revision === latest.data.workspace.revision) throw error
            snapshot = latest.data
            const resolution = compareEdit(current, edit.value, resolvePreferences(snapshot).calendarTiming)
            if (resolution === 'remote') break
            if (resolution === 'conflict') {
              setEdit({ original: current, value: edit.value })
              ask(true)
              return
            }
          }
        }
      } catch {
        setFailed(true)
        return
      } finally {
        setSaving(false)
      }
    }
    // A conflicting shared save can also refresh another tab's personal
    // view. Compare against the opened dialog, not that newer snapshot.
    const view = {
      ...(!edit || display !== original.display) && { display },
      ...(!edit || objects !== original.objects) && { objects },
      ...global && (!edit || colorByObject !== original.colorByObject) && { colorByObject },
      ...global && (!edit || showRoots !== original.showRoots) && { showRoots },
    }
    if (Object.keys(view).length) apply({ ...initial, ...view })
    close()
  }
  return <Modal title={t('calendarSettings')} open onClose={() => { if (!saving) close() }}>
    <FieldSet usage="admin" locale={context.locale}>
      <div className="flex max-h-[90dvh] w-[min(34rem,94vw)] max-w-full flex-col gap-3 p-3">
        <h2 className="font-semibold">{t('calendarSettings')}</h2>
        <div className="grid min-h-0 grid-cols-1 gap-3 overflow-auto p-1" inert={saving}>
          {current && <CalendarTimingFields dark={dark} value={edit?.value ?? current}
            change={value => setEdit({ original: edit?.original ?? current, value })} />}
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
          {viewFilter}
          {global && <>
            <Toggle dark={dark} label={t('colorByObject')} checked={colorByObject} change={setColor} />
            <Toggle dark={dark} label={t('showRoots')} checked={showRoots} change={setShowRoots} />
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
        {review && conflict && <PreferenceReview dark={dark} locale={context.locale} key={JSON.stringify(current)}
          conflicts={[{ path: ['calendarTiming'], local: edit.value, remote: current }]} patch={{ calendarTiming: edit.value }}
          cancel={() => ask(false)} apply={next => void save(next.calendarTiming ? 'local' : 'remote')} />}
        {conflict ? <div className="grid gap-2 text-sm">
          <Alert inline dark={dark} tone="warning" title={i18n._('settings.workspaceConflict')} />
          <PreferenceComparison dark={dark} locale={context.locale} patch={{ calendarTiming: edit.value }}
            conflicts={[{ path: ['calendarTiming'], local: edit.value, remote: current }]} />
        </div> : failed && <Alert inline dark={dark} tone="error" title={i18n._('settings.workspaceFailed')} />}
        <footer className="flex justify-end gap-2">
          <ButtonControl label={t('cancel')} appearance={dialogSecondary(dark)} disabled={saving} onClick={close} />
          <ButtonControl label={t('apply')} appearance={primary} disabled={!valid || saving} onClick={() => void save()} />
        </footer>
      </div>
    </FieldSet>
  </Modal>
}
