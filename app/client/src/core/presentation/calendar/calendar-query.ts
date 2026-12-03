import { queryOptions, type QueryClient } from '@tanstack/vue-query';
import { Temporal } from 'temporal-polyfill';
import type { Filter } from '@core/records/contracts';
import type { CalendarSpec, ObjectDescriptor } from '@core/metadata/contracts';
import { calendarFeedSchema, type CalendarRange } from '../contracts';
import type { PresentationsApi } from '../presentations-api';
import { capturePayloadReuse } from '../payload-reuse';
import { effectiveZone } from '@core/fields/handlers/temporal-handler';
import { cachedRecords, type RecordCommitProjection } from '@core/records/record-cache';
import { committedCalendarEvent } from './event-projection';

export function reconcileCalendarFeed(
  cache: QueryClient,
  metadata: ObjectDescriptor,
  feed: Awaited<ReturnType<PresentationsApi['calendar']>>,
  timeZone: string,
  previous?: Awaited<ReturnType<PresentationsApi['calendar']>>,
) {
  if (
    feed.policyRevision !== metadata.policyRevision ||
    feed.modelRevision !== metadata.modelRevision ||
    !feed.payloadRevision
  )
    return feed;
  const known = cachedRecords(
    cache,
    metadata.key,
    new Set(feed.events.map((event) => event.recordId)),
    {
      policyRevision: feed.policyRevision,
      modelRevision: feed.modelRevision,
      payloadRevision: feed.payloadRevision,
    },
  );
  const prior = new Map(
    previous?.policyRevision === feed.policyRevision &&
      previous.modelRevision === feed.modelRevision &&
      previous.payloadRevision === feed.payloadRevision
      ? previous.events.map((event) => [event.recordId, event])
      : [],
  );
  return {
    ...feed,
    events: feed.events.flatMap((event) => {
      const committed = prior.get(event.recordId);
      if (committed && committed.recordVersion > event.recordVersion) event = committed;
      const record = known.get(event.recordId);
      const projected =
        record && (!record.modelRevision || record.modelRevision === metadata.modelRevision)
          ? committedCalendarEvent(event, record, metadata, timeZone)
          : event;
      return projected ? [projected] : [];
    }),
  };
}

/** One spelling for equivalent FullCalendar and background date selections. */
export function normalizeCalendarRange(range: CalendarRange): CalendarRange {
  const timeZone = effectiveZone(range.timeZone);
  const stamp = (value: string) =>
    Temporal.PlainDate.from(value.slice(0, 10))
      .toZonedDateTime({ timeZone, plainTime: '00:00' })
      .toString({ timeZoneName: 'never', calendarName: 'never', fractionalSecondDigits: 0 });
  return { start: stamp(range.start), endExclusive: stamp(range.endExclusive), timeZone };
}

export function defaultCalendarRange(
  view: CalendarSpec['defaultView'],
  timeZone: string,
  today = Temporal.Now.plainDateISO(effectiveZone(timeZone)),
): CalendarRange {
  let start = today;
  let end = today.add({ days: 1 });
  if (view === 'week') {
    start = today.subtract({ days: today.dayOfWeek - 1 });
    end = start.add({ days: 7 });
  } else if (view === 'month' || view === 'list') {
    start = today.with({ day: 1 });
    end = start.add({ months: 1 });
    if (view === 'month') {
      start = start.subtract({ days: start.dayOfWeek - 1 });
      // FullCalendar's month grid defaults to six Monday-first weeks.
      end = start.add({ days: 42 });
    }
  }
  return normalizeCalendarRange({
    start: start.toString(),
    endExclusive: end.toString(),
    timeZone,
  });
}

export function calendarQueryOptions(
  cache: QueryClient,
  api: Pick<PresentationsApi, 'calendar'>,
  objectKey: string,
  range: CalendarRange,
  filters: readonly Filter[],
  search?: string,
  mapping?: CalendarSpec,
  fields?: readonly string[],
) {
  const selection = normalizeCalendarRange(range);
  const demand = [...new Set(fields)].sort();
  const queryKey = [
    'records',
    objectKey,
    'calendar',
    selection,
    filters,
    search || undefined,
    ...(mapping ? [mapping] : []),
    ...(demand.length ? [{ fields: demand }] : []),
  ];
  const mappedMetadata = (metadata: ObjectDescriptor): ObjectDescriptor =>
    mapping
      ? {
          ...metadata,
          ui: { ...metadata.ui, recordViews: { ...metadata.ui.recordViews, calendar: mapping } },
        }
      : metadata;
  const project: RecordCommitProjection = (current, record, proof) => {
    const metadataState = cache.getQueryState<ObjectDescriptor>(['metadata', 'object', objectKey]);
    const metadata = metadataState?.data;
    if (
      !metadata ||
      metadataState.isInvalidated ||
      record.objectKey !== objectKey ||
      proof.policyRevision !== metadata.policyRevision ||
      proof.modelRevision !== metadata.modelRevision ||
      (record.modelRevision !== undefined && record.modelRevision !== metadata.modelRevision)
    )
      return current;
    const result = calendarFeedSchema.safeParse(current);
    if (
      !result.success ||
      result.data.policyRevision !== proof.policyRevision ||
      result.data.modelRevision !== proof.modelRevision
    )
      return current;
    let changed = false;
    const events = result.data.events.flatMap((event) => {
      if (event.recordId !== record.id) return [event];
      const projected = committedCalendarEvent(
        event,
        record,
        mappedMetadata(metadata),
        selection.timeZone,
      );
      changed ||= projected !== event;
      return projected ? [projected] : [];
    });
    return changed ? { ...result.data, events } : current;
  };
  return queryOptions({
    queryKey,
    meta: { recordCommitProjection: project },
    staleTime: Infinity,
    queryFn: async ({ signal }) => {
      const result = await api.calendar(
        objectKey,
        selection,
        filters,
        signal,
        search,
        capturePayloadReuse(cache, objectKey),
        mapping,
        demand,
      );
      signal.throwIfAborted();
      const metadata = cache.getQueryData<ObjectDescriptor>(['metadata', 'object', objectKey]);
      return metadata
        ? reconcileCalendarFeed(
            cache,
            mappedMetadata(metadata),
            result,
            selection.timeZone,
            cache.getQueryData(queryKey),
          )
        : result;
    },
  });
}
