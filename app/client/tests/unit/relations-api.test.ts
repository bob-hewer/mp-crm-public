import { describe, expect, it } from 'vitest';
import { RelationsApi } from '@core/relations/relations-api';
import type { IHttpClient, RequestOptions, ResponseDecoder } from '@core/http/i-http-client';
import type { RelationQuery } from '@core/relations/contracts';

const revision = 'a'.repeat(64);

describe('relation mutations', () => {
  it('preserves legacy request shapes until callers explicitly opt in to compact selection', async () => {
    const calls: Array<[string, unknown]> = [];
    const api = new RelationsApi({
      async request(path, decoder, options) {
        calls.push([path, options?.body]);
        return decoder.parse({ items: [], total: 0, policyRevision: 1 });
      },
    });
    const descriptor: RelationQuery['descriptor'] = {
      key: 'parent',
      field: 'parent',
      kind: 'polymorphic_to_one',
      sourceObject: 'Child',
      relatedObjects: ['Target', 'Other'],
      direction: 'forward',
      cardinality: 'one',
    };
    const anchor = { objectKey: 'Child', recordId: crypto.randomUUID() };
    const selected = [{ objectKey: 'Other', recordId: crypto.randomUUID() }];
    const input = {
      descriptor,
      anchor,
      relatedObject: 'Target',
      query: { limit: 50, offset: 0 },
      selected,
    };
    await api.query(input);
    await api.candidates(input);
    await api.draftCandidates('Child', 'parent', 'Target', input.query, undefined, selected);
    const common = { anchor, direction: 'forward', relatedObject: 'Target', query: input.query };
    expect(calls).toEqual([
      ['/api/relations/Child/parent/query', common],
      ['/api/relations/Child/parent/candidates', { ...common, selected }],
      [
        '/api/relations/draft-candidates',
        {
          objectKey: 'Child',
          fieldKey: 'parent',
          relatedObject: 'Target',
          query: input.query,
          selected,
        },
      ],
    ]);
    const proof = { expectedVersion: 1, modelRevision: revision, policyRevision: 1 };
    await api.query({ ...input, selectedIds: [], proof });
    await api.candidates({ ...input, selectedIds: [] });
    await api.draftCandidates('Child', 'parent', 'Target', input.query, undefined, selected, []);
    expect(calls.slice(3).map(([, body]) => body)).toEqual([
      { ...common, selectedIds: [], proof },
      { ...common, selectedIds: [] },
      {
        objectKey: 'Child',
        fieldKey: 'parent',
        relatedObject: 'Target',
        query: input.query,
        selectedIds: [],
      },
    ]);
  });
  it('sends a selected-ID label filter only through the authorized relation query', async () => {
    const bodies: unknown[] = [];
    const api = new RelationsApi({
      async request(_path, decoder, options) {
        bodies.push(options?.body);
        return decoder.parse({ items: [], total: 0, policyRevision: 1 });
      },
    });
    const input: RelationQuery = {
      descriptor: {
        key: 'contacts',
        field: 'contacts',
        kind: 'many_to_many',
        sourceObject: 'Order',
        relatedObjects: ['Contact'],
        direction: 'forward',
        cardinality: 'many',
      },
      anchor: { objectKey: 'Order', recordId: '29e88c11-d114-4538-835d-47ad4ee356cc' },
      relatedObject: 'Contact',
      query: { limit: 50, offset: 0 },
      recordIds: [],
    };
    await api.query(input);
    await api.candidates(input);
    expect(bodies[0]).toEqual(expect.objectContaining({ recordIds: [] }));
    expect(bodies[1]).not.toHaveProperty('recordIds');
  });
  it('sends the metadata revision required by the command contract', async () => {
    const calls: Array<[string, RequestOptions | undefined]> = [];
    const client: IHttpClient = {
      async request<T>(path: string, decoder: ResponseDecoder<T>, options?: RequestOptions) {
        calls.push([path, options]);
        return decoder.parse({
          objectKey: 'Payment',
          recordId: '29e88c11-d114-4538-835d-47ad4ee356cc',
          version: 2,
          modelRevision: revision,
          changed: true,
        });
      },
    };
    const api = new RelationsApi(client);

    await api.change(
      {
        descriptor: {
          key: 'assignee',
          field: 'assignee',
          kind: 'belongsTo',
          sourceObject: 'Payment',
          relatedObjects: ['User'],
          direction: 'forward',
          cardinality: 'one',
        },
        anchor: {
          objectKey: 'Payment',
          recordId: '29e88c11-d114-4538-835d-47ad4ee356cc',
        },
      },
      1,
      revision,
      'set',
      {
        objectKey: 'User',
        recordId: '9a8bb9c6-5430-41d4-805e-89458851e2ac',
      },
    );

    expect(calls).toEqual([
      [
        '/api/relations/Payment/assignee/set',
        expect.objectContaining({
          body: expect.objectContaining({ modelRevision: revision }),
        }),
      ],
    ]);
  });
});
