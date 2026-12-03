import { expect, it } from 'vitest';
import { QueryClient } from '@tanstack/vue-query';
import { RecordsApi } from '@core/records/records-api';
import type { IHttpClient, RequestOptions } from '@core/http/i-http-client';
import { snapshotKnownRecords } from '@core/presentation/payload-reuse';

const id = '00000000-0000-4000-8000-000000000001';
const proof = { policyRevision: 1, modelRevision: 'model', payloadRevision: 'identity' };
const row = {
  id,
  objectKey: 'Task',
  version: 1,
  createdAt: '',
  updatedAt: '',
  createdBy: null,
  updatedBy: null,
  deletedAt: null,
};
const layout = { formatVersion: 3, kind: 'list', entity: 'Task', fields: ['name'] };

it('restores table values from the exact calendar snapshot while decoding current layout and hydration', async () => {
  const cache = new QueryClient();
  cache.setQueryData(['records', 'Task', 'calendar', 'range'], {
    ...proof,
    events: [
      { recordId: id, recordVersion: 1, values: { name: 'Cached', extra: 'not requested' } },
    ],
  });
  const snapshot = snapshotKnownRecords(cache, 'Task')!;
  let sent: RequestOptions | undefined;
  const http: IHttpClient = {
    async request(_path, decoder, options) {
      sent = options;
      return decoder.parse({
        ...proof,
        total: 1,
        layout,
        items: [
          { ...row, reuseValues: true, reusedFields: ['name'], relationPreviews: { owner: null } },
        ],
      });
    },
  };
  const api = new RecordsApi(http);
  const result = await api.page(
    'Task',
    { limit: 50, offset: 0, hydrateRelations: { fields: ['owner'], limit: 2 } },
    undefined,
    snapshot,
  );
  expect(sent?.body).toEqual({
    limit: 50,
    offset: 0,
    hydrateRelations: { fields: ['owner'], limit: 2 },
    knownRecords: snapshot.request,
  });
  expect(result.items[0]?.values).toEqual({ name: 'Cached' });
  expect(result.items[0]?.relationPreviews).toEqual({ owner: null });
  expect(result.layout).toEqual(layout);
  cache.clear();
});

it('leaves ordinary table reads opt-in and rejects unrequested or mismatched reused rows', async () => {
  const cache = new QueryClient();
  cache.setQueryData(['records', 'Task', 'page'], {
    ...proof,
    items: [{ ...row, values: { name: 'Cached' } }],
  });
  const snapshot = snapshotKnownRecords(cache, 'Task')!;
  let reused = false;
  let invalid = false;
  let sent: RequestOptions | undefined;
  const http: IHttpClient = {
    async request(_path, decoder, options) {
      sent = options;
      return decoder.parse({
        ...proof,
        ...(invalid ? { payloadRevision: 'wrong' } : {}),
        total: 1,
        layout,
        items: [
          {
            ...row,
            ...(reused
              ? { reuseValues: true, reusedFields: ['name'] }
              : { values: { name: 'Current' } }),
          },
        ],
      });
    },
  };
  const api = new RecordsApi(http);
  const query = { limit: 50, offset: 0 };
  expect((await api.page('Task', query)).items[0]?.values).toEqual({ name: 'Current' });
  expect(sent?.body).toEqual(query);
  reused = true;
  await expect(api.page('Task', query)).rejects.toThrow('Unrequested reused record payload');
  invalid = true;
  await expect(api.page('Task', query, undefined, snapshot)).rejects.toThrow(
    'Invalid reused record payload',
  );
  cache.clear();
});
