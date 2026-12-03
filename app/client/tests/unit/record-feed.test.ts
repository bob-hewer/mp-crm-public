import { describe, expect, it } from 'vitest';
import { feedConditionMetadata, feedCriteria } from '@core/collaboration/feed-filters';
import type { Filter } from '@core/records/contracts';
import { field, object } from './fixtures';

const author = { objectKey: 'User', recordId: '12345678-1234-4234-8234-123456789abc' };
const metadata = feedConditionMetadata(
  object([
    field('name', 'short_text', { showInFeed: true }),
    field('private', 'short_text', { showInFeed: true, api: { read: false, write: false } }),
    field('notTracked'),
  ]),
  (key) => key,
);
describe('feed FilterBuilder contract', () => {
  it('offers only supported fields, operators and grouping with authorized User references', () => {
    expect(metadata.filterCapabilities).toEqual({
      logicalOperators: ['and'],
      maxDepth: 0,
      dynamicValues: false,
    });
    expect(metadata.fields.map((item) => [item.key, item.filterOperators])).toEqual([
      ['author', ['eq']],
      ['createdAt', ['gte', 'lte']],
      ['field', ['eq']],
      ['eventType', ['eq']],
    ]);
    expect(metadata.relations[0]?.relatedObjects).toEqual(['User']);
    expect(metadata.fields.find((item) => item.key === 'field')?.config['options']).toEqual([
      { key: 'name', label: 'name' },
    ]);
  });
  it('translates typed builder filters to the existing feed API criteria', () => {
    expect(
      feedCriteria(
        [
          { field: 'author', op: 'eq', value: author },
          { field: 'field', op: 'eq', value: 'name' },
          { field: 'eventType', op: 'eq', value: 'record.update' },
          { field: 'createdAt', op: 'gte', value: '2026-10-01T12:00:00+03:00' },
          { field: 'createdAt', op: 'lte', value: '2026-10-05T12:00:00Z' },
        ],
        metadata,
      ),
    ).toEqual({
      author_id: author.recordId,
      field: 'name',
      event_type: 'record.update',
      since: '2026-10-01T09:00:00Z',
      until: '2026-10-05T12:00:00Z',
    });
    expect(feedCriteria([], metadata)).toEqual({});
  });
  it('intersects repeated time bounds and deduplicates identical equalities', () => {
    expect(
      feedCriteria(
        [
          { field: 'createdAt', op: 'gte', value: '2026-10-01T00:00:00Z' },
          { field: 'createdAt', op: 'gte', value: '2026-10-03T00:00:00Z' },
          { field: 'createdAt', op: 'lte', value: '2026-10-09T00:00:00Z' },
          { field: 'createdAt', op: 'lte', value: '2026-10-05T00:00:00Z' },
          { field: 'field', op: 'eq', value: 'name' },
          { field: 'field', op: 'eq', value: 'name' },
        ],
        metadata,
      ),
    ).toEqual({ field: 'name', since: '2026-10-03T00:00:00Z', until: '2026-10-05T00:00:00Z' });
  });
  it.each(['2026-10-', 'not a date', '2026-02-30T12:00:00Z', '2026-10-01T12:00'])(
    'rejects incomplete or invalid date %s locally',
    (value) => {
      expect(() => feedCriteria([{ field: 'createdAt', op: 'gte', value }], metadata)).toThrow(
        'collaborationEnterAValidDateAndTime',
      );
    },
  );
  it('rejects inverted ranges and contradictory equalities without silently dropping criteria', () => {
    expect(() =>
      feedCriteria(
        [
          { field: 'createdAt', op: 'gte', value: '2026-10-05T12:00:00Z' },
          { field: 'createdAt', op: 'lte', value: '2026-10-01T12:00:00Z' },
        ],
        metadata,
      ),
    ).toThrow('collaborationTheStartDateMustBeOnOr');
    expect(() =>
      feedCriteria(
        [
          { field: 'eventType', op: 'eq', value: 'record.create' },
          { field: 'eventType', op: 'eq', value: 'record.update' },
        ],
        metadata,
      ),
    ).toThrow('collaborationChooseOneValueForValue1');
  });
  it.each<Filter>([
    { logic: 'or', filters: [{ field: 'field', op: 'eq', value: 'name' }] },
    { field: 'author', op: 'eq', value: { ...author, objectKey: 'Group' } },
    { field: 'author', op: 'eq', value: { $context: 'current_user' } },
    { field: 'createdAt', op: 'gte', value: { $context: 'current_datetime' } },
    { field: 'eventType', op: 'in', value: ['record.create'] },
    { field: 'field', op: 'eq', value: 'private' },
    { field: 'other', op: 'eq', value: 'x' },
  ])('rejects unsupported builder condition %j', (filter) => {
    expect(() => feedCriteria([filter], metadata)).toThrow();
  });
});
