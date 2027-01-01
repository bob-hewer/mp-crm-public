import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { expect, it, vi } from 'vitest'
import { CalendarControl } from '../CalendarControl'
import { defaultAppearance } from '../control-appearance'
import { CardSchedule, emptySchedule, type ScheduleValue } from './CardSchedule'
import { changeDates, changeDuration, editSchedule, readSchedule, scheduleIssues } from './schedule'

const range = '2026-03-03 – 2026-03-03'

it('uses the account zone for elapsed seconds, end time and ambiguous deadlines', () => {
  const draft = editSchedule({ ...emptySchedule, timeZone: 'America/New_York' })
  const dates = changeDates(draft, { range: '2026-03-08 – 2026-03-08', from: '01:30', to: '03:30' })
  expect(readSchedule(dates)?.duration).toBe(3600)
  expect(changeDuration(dates, '00:01:00:20').to).toBe('03:30:20')
  expect(readSchedule({ ...dates, deadline: '2026-11-01 01:30' })).toBeUndefined()
})

it('uses the same duration input with minute or second precision', async () => {
  const user = userEvent.setup()
  const props = { appearance: defaultAppearance, locale: 'en', t: (key: string) => key,
    kind: 'duration', value: '', onValueChange: vi.fn() } as const
  render(<>
    <CalendarControl {...props} label="Days, hours, minutes" />
    <CalendarControl {...props} label="Days, hours, minutes, seconds" durationPrecision="seconds" />
  </>)
  const standard = screen.getByRole('textbox', { name: 'Days, hours, minutes' })
  const precise = screen.getByRole('textbox', { name: 'Days, hours, minutes, seconds' })
  await user.type(standard, '36521200')
  await user.type(precise, '365012005999')
  expect(standard).toHaveValue('3652:12:00')
  expect(precise).toHaveValue('3650:12:00:59')
})

it('enforces the task duration limit down to the last second', () => {
  const duration = changeDuration(editSchedule(emptySchedule), '3650:00:00:00')
  expect(readSchedule(duration)?.duration).toBe(315360000)
  const overLimit = { ...duration, duration: '3650:00:00:01' }
  expect(scheduleIssues(overLimit).duration).toBe('taskDurationLimit')
  expect(readSchedule(overLimit)).toBeUndefined()
  expect(scheduleIssues({ ...duration, duration: '3651', allDay: true }).duration).toBe('taskDurationLimit')
  for (const clock of ['24:00:00', '11:60:00', '11:59:60', '11:59:0']) {
    expect(scheduleIssues({ ...duration, duration: '00:' + clock }).duration).toBe('invalidDuration')
  }
})

it('derives elapsed seconds from both endpoints and carries seconds across midnight', () => {
  const draft = changeDates(editSchedule(emptySchedule), { range, from: '22:30', to: '23:45' })
  expect(readSchedule(draft)?.duration).toBe(4500)
  const resized = changeDuration(draft, '00:02:30:08')
  expect(readSchedule(resized)).toMatchObject({
    range: '2026-03-03 – 2026-03-04', from: '22:30', to: '01:00:08', duration: 9008,
  })
  expect(readSchedule(editSchedule(readSchedule(resized)!))).toEqual(readSchedule(resized))
  expect(readSchedule(changeDates(resized, { to: '02:00' }))?.duration).toBe(12600)
})

it('counts whole days inclusively and rejects reversed, incomplete and zero length ranges', () => {
  const draft = changeDates(editSchedule(emptySchedule), { range, allDay: true })
  expect(readSchedule(draft)?.duration).toBe(86400)
  expect(readSchedule(changeDuration(draft, '3'))).toMatchObject({
    range: '2026-03-03 – 2026-03-05', duration: 259200,
  })
  expect(readSchedule(changeDuration(draft, '0'))).toBeUndefined()
  expect(readSchedule(changeDates(draft, { range: '2026-03-03 – 2026-03-02' }))).toBeUndefined()
  expect(readSchedule(changeDates(draft, { range: '2026-03-03 – 2026-03' }))).toBeUndefined()
  expect(readSchedule(changeDates(draft, { allDay: false, to: '09:00' }))).toBeUndefined()
})

it('applies an estimate to the first chosen day, then derives a new duration when dates are edited', () => {
  const estimate = changeDuration(editSchedule({ ...emptySchedule, allDay: true }), '3')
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
  expect(readSchedule(changeDuration(scheduled, '00:01:00:01'))).toBeUndefined()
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
  expect(date).not.toHaveAttribute('placeholder')
  expect(date).toHaveAttribute('aria-description', 'ДД.ММ.ГГГГ – ДД.ММ.ГГГГ')
  expect(screen.getByRole('textbox', { name: 'Время начала' })).toHaveAttribute('aria-description', 'ЧЧ:ММ')
  expect(screen.getByRole('textbox', { name: 'Длительность' })).toHaveAttribute('aria-description', 'ДД:ЧЧ:ММ:СС')
  await user.type(date, '0303202603032026')
  expect(screen.getByRole('textbox', { name: 'Длительность' })).toHaveValue('00:01:00:00')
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
  const length = await screen.findByRole('textbox', { name: 'Длительность' })
  await user.clear(length)
  await user.type(length, '00173000')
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

it('edits a partial interval without filling its protected endpoint or dropping seconds', async () => {
  const user = userEvent.setup()
  const change = vi.fn()
  render(<CardSchedule locale="en" dark={false} onChange={change}
    available={{ interval: true, start: false, end: true, deadline: true }}
    value={{ ...emptySchedule, timeZone: 'UTC', endpoints: { start: '', end: '2026-03-08 09:30:12' } }} />)
  await user.click(screen.getByRole('button', { name: 'Dates and reminders' }))
  expect(await screen.findByRole('textbox', { name: 'Start' })).toBeDisabled()
  expect(screen.getByRole('textbox', { name: 'End' })).toHaveValue('03/08/2026, 09:30')
  expect(screen.getByRole('textbox', { name: 'Deadline' })).toHaveAttribute('aria-description', 'MM/DD/YYYY, HH:MM')
  await user.type(screen.getByRole('textbox', { name: 'Deadline' }), '030920261100')
  await user.keyboard('{Enter}')
  expect(change).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    endpoints: { start: '', end: '2026-03-08 09:30:12' }, deadline: '2026-03-09 11:00',
  }))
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

it('lets the first click select one day and the second extend the range', async () => {
  const user = userEvent.setup()
  render(<CardSchedule locale="en" dark={false} onChange={vi.fn()}
    value={{ ...emptySchedule, range, duration: 3600 }} />)
  await user.click(screen.getByRole('button', { name: 'Dates and reminders' }))
  const date = await screen.findByRole('textbox', { name: 'Date' })
  const open = async () => {
    await user.click(screen.getAllByRole('button', { name: 'Choose date' })[0])
    await user.click(await screen.findByText('11'))
  }
  await open()
  await user.click(screen.getByRole('button', { name: 'Apply' }))
  expect(date).toHaveValue('03/11/2026 – 03/11/2026')
  await open()
  await user.click(screen.getByText('18'))
  await user.click(screen.getByRole('button', { name: 'Apply' }))
  expect(date).toHaveValue('03/11/2026 – 03/18/2026')
})

it('undoes the automatic reminder when the first date is erased and respects explicit removal', async () => {
  const user = userEvent.setup()
  const change = vi.fn()
  render(<CardSchedule locale="en" dark={false} onChange={change}
    available={{ interval: false, deadline: true, reminder: true, multipleReminders: true }}
    value={{ ...emptySchedule, taskReminders: [] }} />)
  const toggle = screen.getByRole('button', { name: 'Dates and reminders' })
  await user.click(toggle)
  const date = await screen.findByRole('textbox', { name: 'Deadline' })
  await user.type(date, '030320261000')
  await user.clear(date)
  expect(screen.queryByRole('combobox', { name: 'Reminder' })).toBeNull()
  await user.type(date, '030320261000')
  await user.click(screen.getByRole('button', { name: 'Remove reminder' }))
  await user.clear(date)
  await user.type(date, '030420261000')
  await user.click(toggle)
  expect(change).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ deadline: '2026-03-04 10:00', taskReminders: [] }))
})

it('keeps the first equivalent reminder and the other schedule edits on dismissal', async () => {
  const user = userEvent.setup()
  const change = vi.fn()
  render(<CardSchedule locale="en" dark={false} onChange={change}
    available={{ interval: false, deadline: true, reminder: true, multipleReminders: true }}
    value={{ ...emptySchedule, taskReminders: [] }} />)
  const toggle = screen.getByRole('button', { name: 'Dates and reminders' })
  await user.click(toggle)
  await user.type(await screen.findByRole('textbox', { name: 'Deadline' }), '030320261000')
  expect(screen.getByRole('combobox', { name: 'Reminder' })).toHaveTextContent('At start')
  const add = screen.getByRole('button', { name: 'Add reminder' })
  await user.click(add)
  await user.click(add)
  const first = screen.getAllByRole('textbox', { name: 'Reminder offset' })[0]
  await user.clear(first)
  await user.type(first, '60')
  await user.click(toggle)
  expect(change).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    deadline: '2026-03-03 10:00', taskReminders: [
      expect.objectContaining({ amount: '0' }), expect.objectContaining({ amount: '60', unit: 'minutes' }),
    ],
  }))
})

it('supports monthly ordinal recurrence and independent reminder rows on a task deadline', async () => {
  const user = userEvent.setup()
  const change = vi.fn()
  render(<CardSchedule locale="en" dark={false} onChange={change}
    available={{ interval: false, deadline: true, reminder: true, multipleReminders: true, recurrence: {
      units: ['week', 'month'], weekdays: ['mon', 'wed'], nth: true, every: true, afterCompletion: true, until: true,
    } }}
    value={{ ...emptySchedule, deadline: '2026-03-03 10:00', taskReminders: [], recurrence: {
      unit: '', every: '1', zone: 'UTC', weekdays: [], nth: '', until: '', afterCompletion: false,
    } }} />)
  await user.click(screen.getByRole('button', { name: 'Dates and reminders' }))
  await user.click(await screen.findByRole('combobox', { name: 'Repeat' }))
  expect(screen.queryByRole('option', { name: 'Daily' })).toBeNull()
  await user.click(screen.getByRole('option', { name: 'Monthly' }))
  await user.type(screen.getByRole('textbox', { name: 'Weekday occurrence' }), '-1')
  await user.keyboard('{Enter}')
  expect(change).not.toHaveBeenCalled()
  await user.click(screen.getByRole('button', { name: 'Monday' }))
  const add = screen.getByRole('button', { name: 'Add reminder' })
  await user.click(add)
  await user.click(add)
  await user.click(add)
  const [first, second] = screen.getAllByRole('textbox', { name: 'Reminder offset' })
  await user.clear(first)
  await user.type(first, '525601{Enter}')
  expect(change).not.toHaveBeenCalled()
  await user.clear(first)
  await user.type(first, '30')
  expect(second).toHaveValue('1')
  await user.click(add)
  await user.click(screen.getAllByRole('button', { name: 'Remove reminder' })[3])
  await user.click(second)
  await user.keyboard('{Enter}')
  expect(change).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    recurrence: expect.objectContaining({ unit: 'month', weekdays: ['mon'], nth: '-1' }), taskReminders: [
      { id: 1, amount: '0', unit: 'minutes' }, { id: 2, amount: '30', unit: 'minutes' }, { id: 3, amount: '1', unit: 'hours' },
    ],
  }))
})

it('turns a task interval into a milestone at its start and permits entering a new end', async () => {
  const user = userEvent.setup()
  const change = vi.fn()
  const options = { interval: true, start: true, end: true, duration: true, milestone: true, deadline: false }
  const props = { locale: 'en', dark: false, available: options, onChange: change } as const
  const view = render(<CardSchedule {...props} value={{ ...emptySchedule, range, duration: 3600 }} />)
  const open = () => user.click(screen.getByRole('button', { name: 'Dates and reminders' }))
  const toggle = () => user.click(screen.getByRole('checkbox', { name: 'Milestone' }))
  const apply = () => user.click(document.body)
  await open()
  await toggle()
  await apply()
  expect(change).toHaveBeenCalledWith(expect.objectContaining({
    endpoints: { milestone: true, start: '2026-03-03 09:00' }, duration: null,
  }))
  view.rerender(<CardSchedule {...props} value={change.mock.calls[0][0]} available={{ ...options, end: false, duration: false }} />)
  await open()
  await toggle()
  await user.type(screen.getByRole('textbox', { name: 'End' }), '030320261100')
  await apply()
  expect(change).toHaveBeenLastCalledWith(expect.objectContaining({
    endpoints: { milestone: false, start: '2026-03-03 09:00', end: '2026-03-03 11:00' },
  }))
})
