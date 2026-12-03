import { Temporal } from 'temporal-polyfill';
import type { CalendarSpec } from '@core/metadata/contracts';

export type CalendarView = CalendarSpec['defaultView'];
export interface CalendarState {
  view: CalendarView;
  title: string;
  todayVisible: boolean;
}
export const calendarViews: Record<CalendarView, string> = {
  day: 'timeGridDay',
  week: 'timeGridWeek',
  month: 'dayGridMonth',
  list: 'listMonth',
};

/** The majority month of the actual view interval, excluding month-grid padding days. */
export function calendarTitle(start: string, endExclusive: string, locale: string): string {
  let day = Temporal.PlainDate.from(start.slice(0, 10));
  const end = Temporal.PlainDate.from(endExclusive.slice(0, 10));
  const counts = new Map<string, { day: Temporal.PlainDate; count: number }>();
  while (Temporal.PlainDate.compare(day, end) < 0) {
    const key = `${day.year}-${day.month}`;
    const entry = counts.get(key) ?? { day, count: 0 };
    entry.count++;
    counts.set(key, entry);
    day = day.add({ days: 1 });
  }
  const selected = [...counts.values()].sort((a, b) => b.count - a.count)[0]?.day ?? day;
  const date = new Date(Date.UTC(selected.year, selected.month - 1, 1));
  const month = new Intl.DateTimeFormat(locale, { month: 'long', timeZone: 'UTC' }).format(date);
  return `${month.charAt(0).toLocaleUpperCase(locale)}${month.slice(1)} ${selected.year}`;
}

export function calendarContainsDate(start: string, endExclusive: string, date: string): boolean {
  return start.slice(0, 10) <= date && date < endExclusive.slice(0, 10);
}

export function allDayHeight(value: number, calendarHeight: number): number {
  return Math.max(24, Math.min(Math.round(value), Math.floor(calendarHeight / 4)));
}
