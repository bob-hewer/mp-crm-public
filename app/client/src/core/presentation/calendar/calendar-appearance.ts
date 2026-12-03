import type { CalendarOptions } from '@fullcalendar/vue3';

export const calendarAppearance = {
  slotHeaderFormat: { hour: '2-digit', minute: '2-digit', hour12: false },
  slotHeaderAlign: 'start',
  slotHeaderInterval: '01:00:00',
  slotHeaderClass: 'calendar-hour-label',
  slotHeaderInnerClass: 'calendar-hour-text',
  slotHeaderContent: (info) => (info.isFirst ? '' : info.text),
  slotLaneClass: 'calendar-hour-lane',
  dayCellClass: (info) => `calendar-day-cell${info.isToday ? ' calendar-day--today' : ''}`,
  dayHeaderClass: (info) => `calendar-day-header${info.isToday ? ' calendar-day--today' : ''}`,
  dayLaneClass: (info) => `calendar-day-lane${info.isToday ? ' calendar-day--today' : ''}`,
  eventInnerClass: 'calendar-event-inner',
  tableClass: 'calendar-grid',
  viewClass: 'calendar-view',
  expandRows: true,
  displayEventEnd: true,
  eventTimeFormat: { hour: '2-digit', minute: '2-digit', hour12: false },
  eventClass: (info) =>
    [
      'calendar-event',
      info.view.type.startsWith('list')
        ? 'calendar-event--list'
        : info.event.allDay
          ? 'calendar-event--all-day'
          : 'calendar-event--timed',
    ].join(' '),
} satisfies CalendarOptions;
