import { computed } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import { recordsPort, relationsPort } from '@core/runtime/ports';
import { requireInjection } from '@core/runtime/injection';
import type { RecordEnvelope } from '@core/records/contracts';
import type { RecordReference, RelationAddress } from './contracts';

export const RELATION_LABEL_PAGE_SIZE = 50;
const identity = (value: RecordReference) => `${value.objectKey}:${value.recordId}`;

/** Only the visible slice receives labels; the saved-edge reader owns restricted references. */
export function useSelectedRelationLabels(
  address: () => RelationAddress,
  visible: () => RecordReference[],
  saved: () => RecordReference[],
  enabled: () => boolean,
) {
  const records = requireInjection(recordsPort);
  const relations = requireInjection(relationsPort);
  return useQuery({
    queryKey: computed(() => ['records', 'relation', address(), 'labels', visible(), saved()]),
    enabled: computed(() => enabled() && visible().length > 0),
    queryFn: async ({ signal }) => {
      const references = visible();
      if (references.length > RELATION_LABEL_PAGE_SIZE)
        throw new Error('Relation label presentation exceeds its page size');
      const location = address();
      const membership = new Set(saved().map(identity));
      const result: { rows: RecordEnvelope[]; labels: Record<string, string> } = {
        rows: [],
        labels: {},
      };
      for (const objectKey of new Set(references.map((item) => item.objectKey))) {
        const group = references.filter((item) => item.objectKey === objectKey);
        const linked = group.filter((item) => membership.has(identity(item)));
        if (location.anchor.recordId && linked.length) {
          const page = await relations.query(
            {
              ...location,
              relatedObject: objectKey,
              recordIds: linked.map((item) => item.recordId),
              query: { limit: RELATION_LABEL_PAGE_SIZE, offset: 0 },
            },
            signal,
          );
          result.rows.push(...page.items);
        }
        const added = group.filter((item) => !membership.has(identity(item)));
        if (added.length) {
          const page = await records.labels(
            objectKey,
            added.map((item) => item.recordId),
            signal,
          );
          for (const item of page.items)
            result.labels[identity({ objectKey, recordId: item.id })] = item.label;
        }
      }
      return result;
    },
  });
}
