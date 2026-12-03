import type { LayoutDocument, LayoutKind } from '@core/layouts/contracts';
import type { CardVariant } from '@core/layouts/card-layout';
import {
  activeRecordLayoutFields,
  cardTitleLayout,
  migrateRecordLayout,
} from '@core/layouts/widget-layout';
import { computed, inject, toValue, watch, type MaybeRefOrGetter } from 'vue';
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/vue-query';
import { requireInjection } from '@core/runtime/injection';
import { fieldsPort, metadataPort, recordsPort, layoutEditorPort } from '@core/runtime/ports';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import type { MetadataApi } from '@core/metadata/metadata-api';
import type { RecordsApi } from './records-api';
import { relationHydrationSchema, type RecordEnvelope, type RelationHydration } from './contracts';
import { mergeRecordProjection, relationPreviewDisplayOnly } from './record-cache';
import { recordCardKind } from './record-detail-layout';

interface RecordHydrationSelection {
  visibleSections?: readonly string[];
  variant?: CardVariant;
}
export interface RecordHydrationContext extends RecordHydrationSelection {
  metadata: ObjectDescriptor;
  layout: LayoutDocument;
}

export function layoutQueryOptions(
  api: MetadataApi,
  objectKey: string,
  kind: LayoutKind,
  template?: string,
) {
  return {
    queryKey: ['metadata', 'layout', objectKey, kind, ...(template ? [template] : [])],
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      template
        ? api.layout(objectKey, kind, signal, template)
        : api.layout(objectKey, kind, signal),
    staleTime: Infinity,
  };
}

function seedDetailLayout(cache: QueryClient, metadata: ObjectDescriptor) {
  if (metadata.detailLayout)
    cache.setQueryData(['metadata', 'layout', metadata.key, 'detail'], metadata.detailLayout);
}

function seedMissingDetailLayout(cache: QueryClient, metadata: ObjectDescriptor) {
  const state = cache.getQueryState<ObjectDescriptor>(['metadata', 'object', metadata.key]);
  if (
    !state?.isInvalidated &&
    (!state?.data ||
      (state.data.policyRevision === metadata.policyRevision &&
        state.data.modelRevision === metadata.modelRevision &&
        state.data.schemaRevision === metadata.schemaRevision)) &&
    cache.getQueryData(['metadata', 'layout', metadata.key, 'detail']) === undefined
  )
    seedDetailLayout(cache, metadata);
}

export function objectQueryOptions(cache: QueryClient, api: MetadataApi, objectKey: string) {
  return {
    queryKey: ['metadata', 'object', objectKey],
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      const metadata = await api.object(objectKey, signal);
      signal.throwIfAborted();
      // The authorized descriptor and its published layout are one response.
      // Publish structure in its existing Query before metadata enables consumers.
      seedDetailLayout(cache, metadata);
      return metadata;
    },
    staleTime: Infinity,
  };
}

/** Detail modes share one structural layout and trusted field-module registry. */
export function useRecordPresentationPrefetch() {
  const cache = useQueryClient();
  const metadataApi = requireInjection(metadataPort);
  const runtime = requireInjection(fieldsPort);
  return async (
    metadata: ObjectDescriptor,
    _presentation: 'full' | 'compact' | 'mobile',
    signal?: AbortSignal,
  ) => {
    const layout = await cache.fetchQuery(layoutQueryOptions(metadataApi, metadata.key, 'detail'));
    const keys = new Set(
      activeRecordLayoutFields(layout, metadata.fields, {
        variant: _presentation === 'full' ? 'full' : 'standard',
      }),
    );
    const fields = metadata.fields.filter(
      (field) =>
        field.api.read &&
        (keys.has(field.key) || field.key === metadata.titleField || field.type === 'image'),
    );
    signal?.throwIfAborted();
    await runtime.preload?.(fields, signal);
  };
}

export function recordHydration(context: RecordHydrationContext): RelationHydration | undefined {
  const { metadata } = context;
  const layout = migrateRecordLayout(context.layout, [], metadata.fields);
  const visible = activeRecordLayoutFields(
    cardTitleLayout(layout, metadata.titleField),
    metadata.fields,
    {
      ...context,
      includeRelations: recordCardKind(metadata) === 'crm',
    },
  );
  const fields = [
    ...new Set(
      metadata.relations.flatMap((relation) =>
        (visible.includes(relation.field) ||
          (metadata.key === 'Task' && relation.field === 'assignee')) &&
        metadata.fields.some((field) => field.key === relation.field && field.api.read)
          ? [relation.field]
          : [],
      ),
    ),
  ];
  const request = relationHydrationSchema.safeParse({ fields, limit: 50 });
  return request.success ? request.data : undefined;
}

function coverageToken(
  version: number,
  context: RecordHydrationContext,
  hydration: RelationHydration,
) {
  return JSON.stringify([
    context.metadata.key,
    version,
    context.metadata.policyRevision,
    context.metadata.modelRevision,
    [...(hydration.fields ?? [])].sort(),
  ]);
}

export function recordHydrationCovered(
  record: RecordEnvelope,
  context: Pick<RecordHydrationContext, 'metadata'>,
  hydration: RelationHydration,
): boolean {
  if (!hydration.fields?.length) return true;
  if (record.relationPreviews === undefined) return false;
  return (hydration.fields ?? []).every((field) => {
    if (!Object.hasOwn(record.relationPreviews!, field)) return false;
    const preview = record.relationPreviews![field];
    return (
      preview === null ||
      Boolean(
        preview &&
        !relationPreviewDisplayOnly(preview) &&
        preview.atVersion === record.version &&
        preview.policyRevision === context.metadata.policyRevision &&
        preview.modelRevision === context.metadata.modelRevision,
      )
    );
  });
}

/** Both opening and mounting a card use this canonical Query and existing metadata owners. */
export function recordQueryOptions(
  cache: QueryClient,
  api: RecordsApi,
  metadataApi: MetadataApi,
  objectKey: string,
  recordId: string,
  selection: RecordHydrationSelection &
    Partial<Pick<RecordHydrationContext, 'metadata' | 'layout'>> = {},
  requested?: (
    version: number,
    context: RecordHydrationContext,
    hydration: RelationHydration,
  ) => void,
  observe = false,
) {
  const queryKey = ['records', objectKey, 'one', recordId];
  return {
    queryKey,
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      const metadata =
        selection.metadata ??
        (await cache.fetchQuery<ObjectDescriptor>(
          objectQueryOptions(cache, metadataApi, objectKey),
        ));
      seedMissingDetailLayout(cache, metadata);
      const layout =
        selection.layout ??
        (await cache.fetchQuery<LayoutDocument>(
          layoutQueryOptions(metadataApi, objectKey, 'detail'),
        ));
      signal.throwIfAborted();
      const context = {
        ...selection,
        metadata,
        layout,
      };
      const hydration = recordHydration(context);
      const before = cache.getQueryData<RecordEnvelope>(queryKey);
      if (hydration) requested?.(before?.version ?? 0, context, hydration);
      const incoming = await api.get(objectKey, recordId, signal, hydration, observe);
      signal.throwIfAborted();
      if (hydration) requested?.(incoming.version, context, hydration);
      const current = cache.getQueryData<RecordEnvelope>(queryKey);
      return current
        ? mergeRecordProjection(current, incoming, {
            policyRevision: metadata.policyRevision,
            modelRevision: metadata.modelRevision,
            preserveDisplay: true,
          })
        : incoming;
    },
  };
}

export function useRecordPrefetch() {
  const cache = useQueryClient();
  const api = requireInjection(recordsPort);
  const metadataApi = requireInjection(metadataPort);
  return (key: string, id: string, selection: RecordHydrationSelection = {}) =>
    cache.prefetchQuery(recordQueryOptions(cache, api, metadataApi, key, id, selection));
}
export function useObject(key: MaybeRefOrGetter<string>) {
  const api = requireInjection(metadataPort);
  const cache = useQueryClient();
  // Metadata may have been obtained by a relation picker before its list mounts.
  // Seed a missing structure only from a current descriptor, never from a stale
  // descriptor during configuration invalidation or over a newer layout Query.
  watch(
    () => toValue(key),
    (objectKey) => {
      const state = cache.getQueryState<ObjectDescriptor>(['metadata', 'object', objectKey]);
      if (state?.data) seedMissingDetailLayout(cache, state.data);
    },
    { immediate: true, flush: 'sync' },
  );
  const editor = inject(layoutEditorPort, undefined);
  const query = useQuery({
    queryKey: computed(() => ['metadata', 'object', toValue(key)]),
    enabled: computed(() => Boolean(toValue(key))),
    queryFn: ({ signal }) => objectQueryOptions(cache, api, toValue(key)).queryFn({ signal }),
  });
  return {
    ...query,
    data: computed(() =>
      query.data.value && editor ? editor.metadata(query.data.value) : query.data.value,
    ),
  };
}
export function useRecord(
  key: MaybeRefOrGetter<string>,
  id: MaybeRefOrGetter<string>,
  context?: MaybeRefOrGetter<RecordHydrationContext | undefined>,
) {
  const api = requireInjection(recordsPort);
  const metadataApi = requireInjection(metadataPort);
  const cache = useQueryClient();
  let attempted: string | undefined;
  let attemptedSelection: string | undefined;
  let opening = { observed: false };
  watch(
    [() => toValue(key), () => toValue(id)],
    () => {
      opening = { observed: false };
    },
    { flush: 'sync' },
  );
  const query = useQuery({
    queryKey: computed(() => ['records', toValue(key), 'one', toValue(id)]),
    enabled: computed(() => context === undefined || Boolean(toValue(context))),
    refetchOnMount: 'always',
    queryFn: async ({ signal }) => {
      const intent = opening;
      const value = toValue(context);
      const incoming = await (value
        ? recordQueryOptions(
            cache,
            api,
            metadataApi,
            toValue(key),
            toValue(id),
            value,
            (version, context, hydration) => {
              attempted = coverageToken(version, context, hydration);
              attemptedSelection = `${toValue(id)}:${coverageToken(0, context, hydration)}`;
            },
            !intent.observed,
          ).queryFn({ signal })
        : api.get(toValue(key), toValue(id), signal, undefined, !intent.observed));
      intent.observed = true;
      return incoming;
    },
  });
  watch(
    [() => toValue(context), query.data, query.isFetching],
    ([value, record, fetching]) => {
      if (!record || fetching || query.error.value || (context !== undefined && !value)) return;
      // A speculative prefetch may have owned the shared in-flight Query when
      // the card mounted. Its unobserved result cannot consume the opening intent.
      if (!opening.observed) {
        void query.refetch({ cancelRefetch: false });
        return;
      }
      if (!value) return;
      const hydration = recordHydration(value);
      if (!hydration || recordHydrationCovered(record, value, hydration)) return;
      const token = coverageToken(record.version, value, hydration);
      const selection = `${toValue(id)}:${coverageToken(0, value, hydration)}`;
      // A committed version is reconciled by the shared invalidation owner.
      // Only a new visible selection needs a bounded extra read of this same Query.
      if (attempted === token || attemptedSelection === selection) return;
      attempted = token;
      attemptedSelection = selection;
      void query.refetch({ cancelRefetch: false });
    },
    { flush: 'post', immediate: true },
  );
  return query;
}
export function useRecordChanges(
  key: MaybeRefOrGetter<string>,
  id: MaybeRefOrGetter<string>,
  since: MaybeRefOrGetter<number | undefined>,
) {
  const api = requireInjection(recordsPort);
  return useQuery({
    queryKey: computed(() => ['records', toValue(key), 'changes', toValue(id), toValue(since)]),
    enabled: computed(() => toValue(since) !== undefined),
    queryFn: ({ signal }) => api.changes(toValue(key), toValue(id), toValue(since)!, signal),
  });
}
export function useLayout(
  key: MaybeRefOrGetter<string>,
  kind: MaybeRefOrGetter<LayoutKind>,
  enabled: MaybeRefOrGetter<boolean> = true,
  template?: MaybeRefOrGetter<string | undefined>,
) {
  const api = requireInjection(metadataPort);
  const editor = inject(layoutEditorPort, undefined);
  const cache = useQueryClient();
  const query = useQuery(
    computed(() => {
      const { queryKey, queryFn } = layoutQueryOptions(
        api,
        toValue(key),
        toValue(kind),
        toValue(template),
      );
      return {
        queryKey,
        queryFn,
        enabled: toValue(enabled),
        placeholderData: (previous: LayoutDocument | undefined) =>
          previous?.entity === toValue(key) ? previous : undefined,
      };
    }),
  );
  return {
    ...query,
    data: computed(() => {
      const source = query.data.value;
      const metadata = cache.getQueryData<ObjectDescriptor>(['metadata', 'object', toValue(key)]);
      return source && metadata && editor
        ? editor.layout(source, metadata, toValue(template))
        : source;
    }),
  };
}
