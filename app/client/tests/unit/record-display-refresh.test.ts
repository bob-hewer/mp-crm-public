import { expect, it, vi } from 'vitest';
import { QueryClient, QueryObserver } from '@tanstack/vue-query';
import { invalidateRecords } from '@core/query/invalidation';
import type { RecordEnvelope } from '@core/records/contracts';

it('keeps an explicit display purge dominant across an in-flight ordinary refresh', async () => {
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const record: RecordEnvelope = {
    objectKey: 'Task',
    id: crypto.randomUUID(),
    version: 1,
    values: { name: 'Task' },
    createdBy: null,
    updatedBy: null,
    createdAt: '',
    updatedAt: '',
    deletedAt: null,
    relationPreviews: {
      owner: {
        items: [],
        total: 0,
        complete: true,
        atVersion: 1,
        policyRevision: 1,
        modelRevision: 'model',
        dependencies: ['User'],
      },
    },
  };
  const key = ['records', 'Task', 'one', record.id];
  cache.setQueryData(key, record);
  const releases: ((record: RecordEnvelope) => void)[] = [];
  const read = vi.fn(
    () =>
      new Promise<RecordEnvelope>((resolve) => {
        releases.push(resolve);
      }),
  );
  const observer = new QueryObserver(cache, { queryKey: key, queryFn: read, staleTime: Infinity });
  const stop = observer.subscribe(() => {});
  const ordinary = invalidateRecords(cache);
  await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
  const purged = invalidateRecords(cache, undefined, undefined, new Set(), undefined, undefined, {
    preserveRelationDisplay: false,
  });
  expect(cache.getQueryData<RecordEnvelope>(key)?.relationPreviews).toEqual({});
  releases[0]!(record);
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  expect(cache.getQueryData<RecordEnvelope>(key)?.relationPreviews).toEqual({});
  releases[1]!({ ...record, relationPreviews: {} });
  await Promise.all([ordinary, purged]);
  expect(cache.getQueryData<RecordEnvelope>(key)?.relationPreviews).toEqual({});
  stop();
  observer.destroy();
  cache.clear();
});
