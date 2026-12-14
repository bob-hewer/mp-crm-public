import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { expect, it, vi } from 'vitest'
import { CalendarControl } from '../CalendarControl'
import { defaultAppearance } from '../control-appearance'
import { CardSchedule, emptySchedule, type ScheduleValue } from './CardSchedule'
import { changeDates, changeDuration, editSchedule, readSchedule, scheduleIssues } from './schedule'

const range = '2026-03-03 – 2026-03-03'

it('keeps the standard duration mask and reserves exactly two hour digits for a split duration', async () => {
  const user = userEvent.setup()
  const props = { appearance: defaultAppearance, locale: 'en', t: (key: string) => key,
    kind: 'duration', value: '', onValueChange: vi.fn() } as const
  render(<>
    <CalendarControl {...props} label="Days, hours, minutes" />
    <CalendarControl {...props} label="Hours, minutes, seconds" durationFormat="clock" />
  </>)
  const standard = screen.getByRole('textbox', { name: 'Days, hours, minutes' })
  const split = screen.getByRole('textbox', { name: 'Hours, minutes, seconds' })
  await user.type(standard, '36521200')
  await user.type(split, '12005999')
  expect(standard).toHaveValue('3652:12:00')
  expect(split).toHaveValue('12:00:59')
})

it('enforces the task duration limit down to the last second', () => {
  const duration = changeDuration(editSchedule(emptySchedule), { days: '3650', clock: '00:00:00' })
  expect(readSchedule(duration)?.duration).toBe(315360000)
  const overLimit = { ...duration, clock: '00:00:01' }
  expect(scheduleIssues(overLimit).duration).toBe('taskDurationLimit')
  expect(readSchedule(overLimit)).toBeUndefined()
  expect(scheduleIssues({ ...duration, days: '3651', allDay: true, clock: '' }).duration).toBe('taskDurationLimit')
  for (const clock of ['24:00:00', '11:60:00', '11:59:60', '11:59:0']) {
    expect(scheduleIssues({ ...duration, clock }).duration).toBe('invalidDuration')
  }
})

it('derives elapsed seconds from both endpoints and carries seconds across midnight', () => {
  const draft = changeDates(editSchedule(emptySchedule), { range, from: '22:30', to: '23:45' })
  expect(readSchedule(draft)?.duration).toBe(4500)
  const resized = changeDuration(draft, { clock: '02:30:08' })
  expect(readSchedule(resized)).toMatchObject({
    range: '2026-03-03 – 2026-03-04', from: '22:30', to: '01:00:08', duration: 9008,
  })
  expect(readSchedule(editSchedule(readSchedule(resized)!))).toEqual(readSchedule(resized))
  expect(readSchedule(changeDates(resized, { to: '02:00' }))?.duration).toBe(12600)
})

it('counts whole days inclusively and rejects reversed, incomplete and zero length ranges', () => {
  const draft = changeDates(editSchedule(emptySchedule), { range, allDay: true })
  expect(readSchedule(draft)?.duration).toBe(86400)
  expect(readSchedule(changeDuration(draft, { days: '3' }))).toMatchObject({
    range: '2026-03-03 – 2026-03-05', duration: 259200,
  })
  expect(readSchedule(changeDuration(draft, { days: '0' }))).toBeUndefined()
  expect(readSchedule(changeDates(draft, { range: '2026-03-03 – 2026-03-02' }))).toBeUndefined()
  expect(readSchedule(changeDates(draft, { range: '2026-03-03 – 2026-03' }))).toBeUndefined()
  expect(readSchedule(changeDates(draft, { allDay: false, to: '09:00' }))).toBeUndefined()
})

it('applies an estimate to the first chosen day, then derives a new duration when dates are edited', () => {
  const estimate = changeDuration(editSchedule({ ...emptySchedule, allDay: true }), { days: '3' })
  const partial = { range: range.slice(0, -1) }
  const scheduled = changeDates(changeDates(estimate, partial), { range })
  expect(scheduled.range).toBe('2026-03-03 – 2026-03-05')
  const reduced = changeDates(changeDates(scheduled, partial), { range })
  expect(readSchedule(reduced)).toMatchObject({ range, duration: 86400 })
})

it('allows a deadline to anchor a repeat rule and keeps the deadline after the scheduled end', () => {
  const draft = editSchedule({ ...emptySchedule, repeat: { ...emptySchedule.repeat, preset: 'daily' } })
  expect(readSchedule(draft)).toBeUndefined()
  const deadline = '2026-03-03 10:00'
  expect(readSchedule({ ...draft, deadline })).toMatchObject({ deadline })
  const scheduled = changeDates({ ...draft, deadline }, { range })
  expect(readSchedule(scheduled)?.duration).toBe(3600)
  expect(readSchedule(changeDuration(scheduled, { clock: '01:00:01' }))).toBeUndefined()
})

function Example({ change, initial = emptySchedule }: { change: (value: ScheduleValue) => void; initial?: ScheduleValue }) {
  const [value, setValue] = useState(initial)
  return <>
    <CardSchedule locale="ru" dark={false} value={value} onChange={next => { change(next); setValue(next) }} />
    <button>Outside</button>
  </>
}

it('keeps edits on dismissal, cancels with Escape and keeps the deadline separate', async () => {
  const user = userEvent.setup()
  const change = vi.fn()
  render(<Example change={change} />)
  const button = screen.getByRole('button', { name: 'Даты и напоминания' })
  await user.click(button)
  const date = await screen.findByRole('textbox', { name: 'Дата' })
  expect(date).toHaveAttribute('placeholder', 'ДД.ММ.ГГГГ – ДД.ММ.ГГГГ')
  await user.type(date, '0303202603032026')
  expect(screen.getByRole('textbox', { name: 'Продолжительность' })).toHaveValue('01:00:00')
  await user.click(screen.getByRole('checkbox', { name: 'Весь день' }))
  expect(screen.queryByRole('textbox', { name: 'Время начала' })).toBeNull()
  expect(screen.getByRole('textbox', { name: 'Продолжительность в днях' })).toHaveValue('1')
  await user.type(screen.getByRole('textbox', { name: 'Крайний срок' }), '040320261730')
  await user.click(screen.getByText('Outside'))
  await waitFor(() => expect(change).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    allDay: true, range, duration: 86400, deadline: '2026-03-04 17:30',
  })))
  await user.click(button)
  await user.click(await screen.findByRole('checkbox', { name: 'Весь день' }))
  await user.keyboard('{Escape}')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(change).toHaveBeenCalledTimes(1)
})

it('does not replace the previous value when a date is left unfinished', async () => {
  const user = userEvent.setup()
  const change = vi.fn()
  render(<Example change={change} initial={{ ...emptySchedule, range, duration: 3600 }} />)
  await user.click(screen.getByRole('button', { name: 'Даты и напоминания' }))
  const date = await screen.findByRole('textbox', { name: 'Дата' })
  await user.clear(date)
  await user.type(date, '030320')
  await user.click(screen.getByText('Outside'))
  expect(change).not.toHaveBeenCalled()
})

it('resizes a timed range from its duration, commits on Enter and skips unchanged visits', async () => {
  const user = userEvent.setup()
  const change = vi.fn()
  render(<Example change={change} initial={{ ...emptySchedule, range, duration: 3600 }} />)
  const trigger = screen.getByRole('button', { name: 'Даты и напоминания' })
  await user.click(trigger)
  const length = await screen.findByRole('textbox', { name: 'Продолжительность' })
  await user.clear(length)
  await user.type(length, '173000')
  expect(screen.getByRole('textbox', { name: 'Время окончания' })).toHaveValue('02:30')
  expect(screen.getByRole('textbox', { name: 'Дата' })).toHaveValue('03.03.2026 – 04.03.2026')
  await user.keyboard('{Enter}')
  await waitFor(() => expect(change).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    duration: 63000, from: '09:00', to: '02:30', range: '2026-03-03 – 2026-03-04',
  })))
  await user.click(trigger)
  await screen.findByRole('dialog', { name: 'Даты и напоминания' })
  await user.click(screen.getByText('Outside'))
  expect(change).toHaveBeenCalledTimes(1)
})

it('adds and removes reminders independently of the repeat rule', async () => {
  const user = userEvent.setup()
  const change = vi.fn()
  render(<Example change={change} initial={{ ...emptySchedule, range, duration: 3600 }} />)
  await user.click(screen.getByRole('button', { name: 'Даты и напоминания' }))
  await user.click(await screen.findByRole('combobox', { name: 'Повтор' }))
  await user.click(await screen.findByRole('option', { name: 'По будням' }))
  await user.click(screen.getByRole('button', { name: 'Добавить напоминание' }))
  await user.click(screen.getByRole('button', { name: 'Добавить напоминание' }))
  expect(screen.getAllByRole('combobox', { name: 'Напоминание' })).toHaveLength(2)
  await user.click(screen.getAllByRole('button', { name: 'Удалить напоминание' })[0])
  await user.click(screen.getByText('Outside'))
  await waitFor(() => expect(change).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    repeat: expect.objectContaining({ preset: 'weekdays' }),
    reminders: [expect.objectContaining({ preset: '15' })],
  })))
})
