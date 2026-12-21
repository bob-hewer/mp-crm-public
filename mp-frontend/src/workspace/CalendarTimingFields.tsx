import { useState } from 'react'
import { Choice, useBuilderLabels } from './BuilderFields'
import { calendarDurations, resizeSteps, type CalendarTiming } from './preferences'
import { useSettingTarget } from './setting-target'

export function CalendarTimingFields({ dark, value: [step, duration], change }: {
  dark: boolean; value: CalendarTiming; change: (value: CalendarTiming) => void
}) {
  const { i18n } = useBuilderLabels(dark)
  const target = useSettingTarget()
  const [rounded, explain] = useState<{ from: number; to: number }>()
  const minutes = (count: string) => i18n._('settings.calendarMinutes', { count })
  return <section className="grid gap-2">
    <h2 className="font-semibold">{i18n._('settings.calendarTiming')}</h2>
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
      <div ref={target('resizeStep')}>
        <Choice dark={dark} label={i18n._('settings.resizeStep')} items={resizeSteps.map(String)}
          display={minutes} value={String(step)} change={key => {
            const next = resizeSteps.find(item => item === Number(key))
            if (!next) return
            const to = calendarDurations(next).find(minutes => minutes >= duration)!
            explain(to === duration ? undefined : { from: duration, to })
            change([next, to])
          }} />
      </div>
      <div ref={target('defaultDuration')}>
        {/* A new set of options must not restore the initial selection from the previous step. */}
        <Choice key={step} dark={dark} label={i18n._('settings.defaultDuration')} items={calendarDurations(step).map(String)}
          display={minutes} value={String(duration)} change={key => {
            explain(undefined)
            change([step, Number(key)])
          }} />
      </div>
    </div>
    {rounded?.to === duration && <p role="status" className="text-sm text-muted">
      {i18n._('settings.durationRounded', rounded)}
    </p>}
  </section>
}
