import type { IHttpClient } from '@core/http/i-http-client';
import { z } from 'zod';
import type { RelationDescriptor } from '@core/metadata/contracts';
import { segment } from '@core/http/paths';
import { pageSchema } from '@core/records/contracts';
import {
  relationChangeSchema,
  type RelationAddress,
  type RelationQuery,
  type RecordReference,
  type DraftRelationQuery,
} from './contracts';
function relationPath(address: RelationAddress): string {
  return `/api/relations/${segment(address.descriptor.sourceObject)}/${segment(address.descriptor.key)}`;
}
export class RelationsApi {
  constructor(private readonly http: IHttpClient) {}
  previews(
    descriptor: RelationDescriptor,
    anchors: RecordReference[],
    relatedObject: string,
    signal?: AbortSignal,
  ) {
    return this.http.request(
      `/api/relations/${segment(descriptor.sourceObject)}/${segment(descriptor.key)}/previews`,
      z.record(z.string(), pageSchema),
      {
        method: 'POST',
        body: { anchors, direction: descriptor.direction, relatedObject },
        signal,
      },
    );
  }
  filterCandidates(
    objectKey: string,
    fieldKey: string,
    relatedObject: string,
    query: RelationQuery['query'],
    signal?: AbortSignal,
  ) {
    return this.http.request('/api/relations/filter-candidates', pageSchema, {
      method: 'POST',
      body: { objectKey, fieldKey, relatedObject, query },
      signal,
    });
  }
  draftCandidates(
    objectKey: string,
    fieldKey: string,
    relatedObject: string,
    query: RelationQuery['query'],
    signal?: AbortSignal,
    selected: RecordReference[] = [],
    selectedIds?: string[],
    allowedIds?: string[],
    uniqueContext?: Record<string, unknown>,
  ) {
    return this.http.request('/api/relations/draft-candidates', pageSchema, {
      method: 'POST',
      body: {
        objectKey,
        fieldKey,
        relatedObject,
        query,
        ...(selectedIds === undefined ? { selected } : { selectedIds }),
        ...(allowedIds === undefined ? {} : { allowedIds }),
        ...(uniqueContext && Object.keys(uniqueContext).length ? { uniqueContext } : {}),
      },
      signal,
    });
  }
  query(input: RelationQuery, signal?: AbortSignal) {
    return this.read(input, 'query', signal);
  }
  draftQuery(input: DraftRelationQuery, signal?: AbortSignal) {
    return this.http.request('/api/relations/draft-query', pageSchema, {
      method: 'POST',
      body: input,
      signal,
    });
  }
  candidates(input: RelationQuery, signal?: AbortSignal) {
    return this.read(input, 'candidates', signal);
  }
  private read(input: RelationQuery, kind: 'query' | 'candidates', signal?: AbortSignal) {
    return this.http.request(`${relationPath(input)}/${kind}`, pageSchema, {
      method: 'POST',
      signal,
      body: {
        anchor: input.anchor,
        direction: input.descriptor.direction,
        relatedObject: input.relatedObject,
        query: input.query,
        ...(kind === 'candidates'
          ? input.selectedIds === undefined
            ? { selected: input.selected ?? [] }
            : { selectedIds: input.selectedIds }
          : {}),
        ...(kind === 'query' && input.recordIds !== undefined
          ? { recordIds: input.recordIds }
          : {}),
        ...(kind === 'query' && input.selectedIds !== undefined
          ? { selectedIds: input.selectedIds, proof: input.proof }
          : {}),
      },
    });
  }
  change(
    input: RelationAddress,
    expectedVersion: number,
    modelRevision: string,
    operation: 'set' | 'link' | 'unlink',
    target: RecordReference | null,
  ) {
    return this.http.request(`${relationPath(input)}/${operation}`, relationChangeSchema, {
      method: 'POST',
      body: {
        anchor: input.anchor,
        direction: input.descriptor.direction,
        expectedVersion,
        modelRevision,
        target,
      },
    });
  }
}
