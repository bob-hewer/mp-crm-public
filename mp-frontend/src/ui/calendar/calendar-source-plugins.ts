import googleCalendarPlugin from '@fullcalendar/google-calendar'
import iCalendarPlugin from '@fullcalendar/icalendar'
import type { PluginInput } from '@fullcalendar/react'
import rrulePlugin from '@fullcalendar/rrule'

// FullCalendar probes every source, including local event arrays. The 7.1.5
// iCalendar declaration requires both strings even when testing other sources.
const icsPlugin: PluginInput = {
  ...iCalendarPlugin,
  eventSourceDefs: iCalendarPlugin.eventSourceDefs.map(source => ({
    ...source,
    parseMeta({ url, format }) {
      return url && format === 'ics' ? source.parseMeta({ url, format }) : null
    },
  })),
}

export const calendarSourcePlugins: PluginInput[] = [rrulePlugin, googleCalendarPlugin, icsPlugin]
