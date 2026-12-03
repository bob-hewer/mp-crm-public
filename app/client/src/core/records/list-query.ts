import { queryOptions, type QueryClient } from '@tanstack/vue-query';
import type { RecordsApi } from './records-api';
import type { TableRecordQuery } from './contracts';
import { reconcileRecordPage } from './record-cache';
import { capturePayloadReuse } from '@core/presentation/payload-reuse';

/** Foreground and Dungeon Master read the same server-owned page selection. */
export function recordListQueryOptions(
  cache: QueryClient,
  api: RecordsApi,
  objectKey: string,
  request: TableRecordQuery,
) {
  return queryOptions({
    queryKey: ['records', objectKey, 'page', request],
    staleTime: Infinity,
    queryFn: async ({ signal }) => {
      const result = await api.page(
        objectKey,
        request,
        signal,
        capturePayloadReuse(cache, objectKey),
      );
      signal.throwIfAborted();
      const reconciled = reconcileRecordPage(cache, objectKey, result);
      return {
        ...result,
        items: reconciled.items.map((projected, index) => {
          const incoming = result.items[index]!;
          if (request.hydrateRelations === undefined && incoming.relationPreviews === undefined) {
            const { relationPreviews: _previews, ...legacy } = projected;
            return legacy;
          }
          return projected;
        }),
      };
    },
  });
}
