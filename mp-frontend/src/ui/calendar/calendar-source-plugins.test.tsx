import FullCalendar, { type CalendarRef } from '@fullcalendar/react'
import dayGridPlugin from '@fullcalendar/react/daygrid'
import classicThemePlugin from '@fullcalendar/react/themes/classic'
import { render, waitFor } from '@testing-library/react'
import { createRef } from 'react'
import { expect, it, vi } from 'vitest'
import { calendarSourcePlugins } from './calendar-source-plugins'

it('keeps local events and recurrence exceptions alongside Google and iCalendar feeds', async () => {
  const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.pathname === '/team.ics') {
      return new Response([
        'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//MP CRM//Test//EN', 'BEGIN:VEVENT',
        'UID:meeting', 'DTSTAMP:20260126T090000Z', 'DTSTART:20260128T100000Z',
        'DTEND:20260128T103000Z', 'SUMMARY:Meeting', 'END:VEVENT', 'END:VCALENDAR', '',
      ].join('\r\n'))
    }
    if (url.pathname === '/calendars/studio/events') {
      return Response.json({ items: [{
        id: 'one', summary: 'Recording', start: { dateTime: '2026-01-28T12:00:00Z' },
        end: { dateTime: '2026-01-28T12:30:00Z' },
      }] })
    }
    throw new Error('Unexpected calendar request ' + url.pathname)
  })
  try {
    const ref = createRef<CalendarRef>()
    render(<FullCalendar ref={ref} plugins={[classicThemePlugin, dayGridPlugin, ...calendarSourcePlugins]}
      initialView="dayGridMonth" initialDate="2026-01-28" timeZone="UTC"
      events={[
        { title: 'Local', start: '2026-01-28' },
        { title: 'Daily', rrule: { freq: 'daily', count: 3, dtstart: '2026-01-26' }, exdate: ['2026-01-27'] },
      ]}
      eventSources={[
        { url: 'https://calendar.invalid/team.ics', format: 'ics' },
        { googleCalendarApiBase: 'https://calendar.invalid/calendars', googleCalendarId: 'studio', googleCalendarApiKey: 'fixture' },
      ]} />)
    await waitFor(() => {
      const events = ref.current?.getApi().getEvents()
      expect(events?.map(event => [event.title, event.startStr.slice(0, 10)]).sort()).toEqual([
        ['Daily', '2026-01-26'], ['Daily', '2026-01-28'], ['Local', '2026-01-28'],
        ['Meeting', '2026-01-28'], ['Recording', '2026-01-28'],
      ])
    })
    expect(request).toHaveBeenCalledTimes(2)
  } finally {
    request.mockRestore()
  }
})
