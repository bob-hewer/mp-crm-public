import { Temporal } from 'temporal-polyfill';
import { taskWorkDate } from './task-sections';
import type { RecordValues } from './contracts';

type TaskDateTone = 'overdue' | 'today' | 'default';

function instant(value: unknown): Temporal.Instant | undefined {
  if (typeof value !== 'string') return;
  try {
    return Temporal.Instant.from(value);
  } catch {
    return undefined;
  }
}

export function taskRowDates(options: {
  locale: string;
  timeZone: string;
  dayStart?: string;
  now: number;
}) {
  const { locale, timeZone, dayStart, now } = options;
  const current = Temporal.Instant.fromEpochMilliseconds(now).toZonedDateTimeISO(timeZone);
  const today = current.toPlainDate();

  const dates = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', timeZone });
  const datesWithYear = new Intl.DateTimeFormat(locale, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone,
  });
  const times = new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', timeZone });
  const localDate = (stamp: Temporal.Instant) => stamp.toZonedDateTimeISO(timeZone).toPlainDate();

  return (values: RecordValues): { text: string; tone: TaskDateTone } | undefined => {
    const due = instant(values['dueAt']);
    const start = instant(values['startAt']);
    const end = instant(values['scheduledEndAt']);
    const first = start ?? end ?? due;
    if (!first) return;
    const allDay = !!start && values['allDay'] === true;
    const last =
      end && Temporal.Instant.compare(first, end) < 0
        ? allDay
          ? end.subtract({ milliseconds: 1 })
          : end
        : first;
    const firstDate = localDate(first);
    const lastDate = localDate(last);
    const dateFormat =
      firstDate.year === today.year && lastDate.year === today.year ? dates : datesWithYear;
    const sameDay = firstDate.equals(lastDate);
    const firstStamp = first.epochMilliseconds;
    const lastStamp = last.epochMilliseconds;
    let text: string;
    if (allDay) text = dateFormat.formatRange(firstStamp, lastStamp);
    else if (sameDay)
      text = `${dateFormat.format(firstStamp)}, ${times.formatRange(firstStamp, lastStamp)}`;
    else
      text = `${dateFormat.format(firstStamp)}, ${times.format(firstStamp)} — ${dateFormat.format(lastStamp)}, ${times.format(lastStamp)}`;

    let tone: TaskDateTone = 'default';
    const completion = values['completed'] === true ? instant(values['completedAt']) : undefined;
    const workDate = taskWorkDate(completion?.toZonedDateTimeISO(timeZone) ?? current, dayStart);
    if ((start || end) && (values['completed'] !== true || completion)) {
      if (Temporal.PlainDate.compare(lastDate, workDate) < 0) tone = 'overdue';
      else if (Temporal.PlainDate.compare(firstDate, workDate) <= 0) tone = 'today';
    }
    return { text, tone };
  };
}
