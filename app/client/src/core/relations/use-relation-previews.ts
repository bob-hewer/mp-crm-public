import { computed, inject, provide, type InjectionKey } from 'vue';
import { useQueries } from '@tanstack/vue-query';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import type { RecordEnvelope } from '@core/records/contracts';
import { relationsPort } from '@core/runtime/ports';
import { requireInjection } from '@core/runtime/injection';
import { useViewActivity } from '@core/runtime/view-activity';
import { blocksCachedData } from '@core/http/errors';
import { relationPreviewDisplayOnly } from '@core/records/record-cache';

interface Preview {
  items: RecordEnvelope[];
  total: number;
  complete?: boolean;
}
export interface RelationPreviewState {
  page: Preview | undefined;
  pending: boolean;
  error: unknown;
  retry(): void;
  hydrated?: boolean;
  unavailable?: boolean;
}
const previews = Symbol('Table relation previews') as InjectionKey<
  (id: string, field: string) => RelationPreviewState
>;
export const useRelationPreviews = () => inject(previews, undefined);

export function provideRelationPreviews(
  metadata: () => ObjectDescriptor | undefined,
  records: () => readonly RecordEnvelope[],
  fields: () => readonly string[],
  active = useViewActivity(),
  owner?: {
    pending(): boolean;
    error(): unknown;
    retry(): void;
    legacy?: boolean;
    hydration?(): boolean;
  },
) {
  const api = requireInjection(relationsPort);
  const batches = computed(() =>
    (metadata()?.relations ?? [])
      .filter((relation) => fields().includes(relation.field))
      .flatMap((relation) => {
        const result = [];
        const legacy =
          owner?.legacy === false
            ? []
            : records().filter((row) => row.relationPreviews === undefined);
        for (let offset = 0; offset < legacy.length; offset += 50) {
          const rows = legacy.slice(offset, offset + 50);
          for (const target of relation.relatedObjects) result.push({ relation, target, rows });
        }
        return result;
      }),
  );
  const queries = useQueries({
    queries: computed(() =>
      batches.value.map(({ relation, target, rows }) => ({
        enabled: active(),
        queryKey: [
          'records',
          'relation-previews',
          relation,
          rows.map((row) => ({ objectKey: row.objectKey, recordId: row.id })),
          target,
        ],
        queryFn: ({ signal }: { signal: AbortSignal }) =>
          api.previews(
            relation,
            rows.map((row) => ({ objectKey: row.objectKey, recordId: row.id })),
            target,
            signal,
          ),
      })),
    ),
  });
  const recordsById = computed(() => new Map(records().map((row) => [row.id, row])));
  provide(previews, (id, field) => {
    const record = recordsById.value.get(id);
    if (record?.relationPreviews !== undefined && owner?.hydration?.() !== false) {
      const preview = record.relationPreviews[field];
      const current =
        preview &&
        (preview.atVersion === record.version || relationPreviewDisplayOnly(preview)) &&
        preview.policyRevision === metadata()?.policyRevision &&
        preview.modelRevision === metadata()?.modelRevision;
      const display = current && !blocksCachedData(owner?.error());
      return {
        page: display
          ? relationPreviewDisplayOnly(preview)
            ? { ...preview, complete: false }
            : preview
          : undefined,
        pending: preview !== null && (owner?.pending() ?? false),
        error: owner?.error(),
        retry: () => owner?.retry(),
        hydrated: true,
        unavailable: preview === null,
      };
    }
    if (owner?.legacy === false)
      return { page: undefined, pending: false, error: undefined, retry: owner.retry };
    const matching = batches.value.flatMap((batch, index) =>
      batch.relation.field === field && batch.rows.some((row) => row.id === id)
        ? [queries.value[index]!]
        : [],
    );
    const pages = matching.flatMap((query) => (query.data?.[id] ? [query.data[id]] : []));
    return {
      page: pages.length
        ? {
            items: pages.flatMap((page) => page.items),
            total: pages.reduce((sum, page) => sum + page.total, 0),
          }
        : undefined,
      pending: matching.some((query) => query.isPending),
      error: matching.find((query) => query.error)?.error,
      retry: () => {
        for (const query of matching) void query.refetch();
      },
    };
  });
}
