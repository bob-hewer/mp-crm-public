import { expect, it, vi } from 'vitest';
import { QueryClient } from '@tanstack/vue-query';
import { Temporal } from 'temporal-polyfill';
import {
  defaultCalendarRange,
  normalizeCalendarRange,
  reconcileCalendarFeed,
  calendarQueryOptions,
} from '@core/presentation/calendar/calendar-query';
import { field, object } from './fixtures';
import { commitRecord } from '@core/records/record-cache';
import type { PresentationsApi } from '@core/presentation/presentations-api';

it('matches Monday-first day/week/month/list ranges with explicit timezone offsets across DST', () => {
  const day = Temporal.PlainDate.from('2026-10-08');
  expect(defaultCalendarRange('week', 'Europe/Moscow', day)).toEqual({
    start: '2026-10-05T00:00:00+03:00',
    endExclusive: '2026-10-12T00:00:00+03:00',
    timeZone: 'Europe/Moscow',
  });
  expect(defaultCalendarRange('list', 'Europe/Moscow', day).endExclusive).toBe(
    '2026-11-01T00:00:00+03:00',
  );
  expect(
    defaultCalendarRange('month', 'Europe/Berlin', Temporal.PlainDate.from('2026-03-20')),
  ).toEqual({
    start: '2026-02-23T00:00:00+01:00',
    endExclusive: '2026-04-06T00:00:00+02:00',
    timeZone: 'Europe/Berlin',
  });
  expect(
    defaultCalendarRange('day', 'Europe/Berlin', Temporal.PlainDate.from('2026-03-29')),
  ).toEqual({
    start: '2026-03-29T00:00:00+01:00',
    endExclusive: '2026-03-30T00:00:00+02:00',
    timeZone: 'Europe/Berlin',
  });
});

it('canonicalizes FullCalendar boundary spellings to the same request as background preparation', () => {
  expect(
    normalizeCalendarRange({
      start: '2026-10-05T00:00:00.000+03:00',
      endExclusive: '2026-10-12T00:00:00+03:00',
      timeZone: 'Europe/Moscow',
    }),
  ).toEqual(defaultCalendarRange('week', 'Europe/Moscow', Temporal.PlainDate.from('2026-10-08')));
});

function scenario() {
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const metadata = object([
    field('name'),
    field('start', 'date', { resultType: 'date' }),
    field('end', 'date', { resultType: 'date' }),
  ]);
  metadata.ui.recordViews.calendar = {
    enabled: true,
    startField: 'start',
    endField: 'end',
    defaultView: 'week',
  };
  cache.setQueryData(['metadata', 'object', metadata.key], metadata);
  const saved = {
    objectKey: metadata.key,
    id: crypto.randomUUID(),
    version: 2,
    createdBy: null,
    updatedBy: null,
    createdAt: '',
    updatedAt: '',
    deletedAt: null,
    values: { name: 'Updated', start: '2026-10-08', end: '2026-10-09' },
  };
  const feed = {
    policyRevision: metadata.policyRevision,
    modelRevision: metadata.modelRevision,
    payloadRevision: 'payload',
    timeZone: 'UTC',
    defaultView: 'week',
    events: [
      {
        recordId: saved.id,
        recordVersion: 1,
        title: 'Original',
        start: '2026-10-05',
        endExclusive: '2026-10-06',
        allDay: true,
        values: { name: 'Original', start: '2026-10-05', end: '2026-10-05' },
      },
    ],
  };
  return { cache, metadata, saved, feed };
}

it('projects newer committed dates before a hidden selection refresh and rejects incompatible metadata', () => {
  const s = scenario();
  s.cache.setQueryData(['records', s.metadata.key, 'one', s.saved.id], s.saved);
  s.cache.setQueryData(['records', s.metadata.key, 'page'], { ...s.feed, items: [s.saved] });
  expect(reconcileCalendarFeed(s.cache, s.metadata, s.feed, 'UTC').events[0]).toMatchObject({
    title: 'Updated',
    recordVersion: 2,
    start: '2026-10-08',
    endExclusive: '2026-10-10',
  });
  expect(reconcileCalendarFeed(s.cache, { ...s.metadata, policyRevision: 2 }, s.feed, 'UTC')).toBe(
    s.feed,
  );
  s.cache.clear();
});

it('reconciles a late interval response against a newer committed record without undoing its date', async () => {
  const s = scenario();
  let finish!: (feed: typeof s.feed) => void;
  const calendar = vi.fn(
    () =>
      new Promise<typeof s.feed>((resolve) => {
        finish = resolve;
      }),
  );
  const options = calendarQueryOptions(
    s.cache,
    { calendar },
    s.metadata.key,
    defaultCalendarRange('week', 'UTC', Temporal.PlainDate.from('2026-10-08')),
    [],
  );
  const read = s.cache.fetchQuery(options);
  s.cache.setQueryData(['records', s.metadata.key, 'one', s.saved.id], s.saved);
  s.cache.setQueryData(['records', s.metadata.key, 'page'], { ...s.feed, items: [s.saved] });
  finish(s.feed);
  expect((await read).events[0]?.start).toBe('2026-10-08');
  s.cache.clear();
});

it('does not project a higher-version row from another authorization or payload epoch', () => {
  const s = scenario();
  const olderPolicy = {
    ...s.saved,
    version: 100,
    values: { ...s.saved.values, name: 'Restricted old row' },
  };
  s.cache.setQueryData(['records', s.metadata.key, 'one', s.saved.id], olderPolicy);
  s.cache.setQueryData(['records', s.metadata.key, 'page', 'old-policy'], {
    ...s.feed,
    policyRevision: s.metadata.policyRevision - 1,
    items: [olderPolicy],
  });
  s.cache.setQueryData(['records', s.metadata.key, 'page', 'old-payload'], {
    ...s.feed,
    payloadRevision: 'obsolete',
    items: [olderPolicy],
  });
  expect(reconcileCalendarFeed(s.cache, s.metadata, s.feed, 'UTC').events[0]).toMatchObject({
    title: 'Original',
    recordVersion: 1,
    start: '2026-10-05',
  });
  s.cache.clear();
});

it('commits a cold calendar event before held refresh without table/board and keeps the newer event after a late read', async () => {
  const s = scenario();
  let finish!: (feed: typeof s.feed) => void;
  const calendar = vi.fn(async () => s.feed);
  const options = calendarQueryOptions(
    s.cache,
    { calendar },
    s.metadata.key,
    defaultCalendarRange('week', 'UTC', Temporal.PlainDate.from('2026-10-08')),
    [],
  );
  await s.cache.fetchQuery(options);
  const before = s.cache.getQueryState(options.queryKey)?.dataUpdatedAt;
  await s.cache.invalidateQueries({ queryKey: options.queryKey, exact: true, refetchType: 'none' });
  calendar.mockImplementationOnce(
    () =>
      new Promise<typeof s.feed>((resolve) => {
        finish = resolve;
      }),
  );
  const refresh = s.cache.fetchQuery(options);
  s.cache.setQueryData(['records', s.metadata.key, 'one', s.saved.id], { ...s.saved, version: 1 });
  commitRecord(s.cache, s.saved, {
    policyRevision: s.metadata.policyRevision,
    modelRevision: s.metadata.modelRevision,
  });
  expect(s.cache.getQueryData<typeof s.feed>(options.queryKey)?.events[0]).toMatchObject({
    title: 'Updated',
    start: '2026-10-08',
    recordVersion: 2,
  });
  expect(s.cache.getQueryState(options.queryKey)).toMatchObject({
    isInvalidated: true,
    dataUpdatedAt: before,
  });
  expect(s.cache.getQueryCache().findAll({ queryKey: ['records'] })).toHaveLength(2);
  finish(s.feed);
  expect((await refresh).events[0]).toMatchObject({ start: '2026-10-08', recordVersion: 2 });
  s.cache.clear();
});

it('rejects an old-policy commit projector even when the record version is higher', async () => {
  const s = scenario();
  const options = calendarQueryOptions(
    s.cache,
    { calendar: vi.fn(async () => s.feed) },
    s.metadata.key,
    defaultCalendarRange('week', 'UTC', Temporal.PlainDate.from('2026-10-08')),
    [],
  );
  await s.cache.fetchQuery(options);
  commitRecord(
    s.cache,
    { ...s.saved, version: 100 },
    { policyRevision: s.metadata.policyRevision - 1, modelRevision: s.metadata.modelRevision },
  );
  expect(s.cache.getQueryData<typeof s.feed>(options.queryKey)?.events[0]).toMatchObject({
    title: 'Original',
    start: '2026-10-05',
    recordVersion: 1,
  });
  s.cache.clear();
});

it('keys display demand independently of interval and canonicalizes duplicate fields', async () => {
  const s = scenario();
  const calendar = vi.fn<PresentationsApi['calendar']>().mockResolvedValue(s.feed);
  const range = defaultCalendarRange('week', 'UTC');
  const select = (fields: string[]) =>
    calendarQueryOptions(
      s.cache,
      { calendar },
      s.metadata.key,
      range,
      [],
      undefined,
      undefined,
      fields,
    );
  await s.cache.fetchQuery(select(['amount', 'name', 'amount']));
  await s.cache.fetchQuery(select(['name', 'amount']));
  expect(calendar).toHaveBeenCalledOnce();
  expect(calendar.mock.calls[0]?.at(7)).toEqual(['amount', 'name']);
  await s.cache.fetchQuery(select(['description']));
  expect(calendar).toHaveBeenCalledTimes(2);
  s.cache.clear();
});
