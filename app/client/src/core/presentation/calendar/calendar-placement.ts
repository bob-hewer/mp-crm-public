import type { CalendarEvent } from '../contracts';

export type CalendarWindow = { startAt: string; endAt: string };

/** An ephemeral overlay supplied by the owner of an external drag. */
export interface CalendarPlacement {
  recordId: string;
  visible: (event: CalendarEvent) => boolean;
  busy: CalendarWindow[];
  free: CalendarWindow[];
}

export function allowsPlacement(placement: CalendarPlacement, start: string, end: string) {
  const from = Date.parse(start);
  const to = Date.parse(end);
  return (
    from < to &&
    placement.free.some((w) => Date.parse(w.startAt) <= from && to <= Date.parse(w.endAt))
  );
}
