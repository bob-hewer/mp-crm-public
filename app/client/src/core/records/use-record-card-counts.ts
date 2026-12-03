import { computed, inject } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import { collaborationPort } from '@core/collaboration/api';
import type { RelationDescriptor } from '@core/metadata/contracts';
import type { RecordReference, RelationAddress } from '@core/relations/contracts';
import { taskObjectKey } from '@core/routing/routes';
import { requireInjection } from '@core/runtime/injection';
import { relationsPort } from '@core/runtime/ports';
import { useCrmTaskRoot } from './use-crm-task-context';

export function useRecordCardCounts(
  anchor: () => RecordReference,
  enabled: () => boolean,
  planned: () => boolean,
  contexts: () => RelationDescriptor | undefined,
  children: () => RelationDescriptor | undefined,
) {
  const files = inject(collaborationPort, undefined);
  const relations = requireInjection(relationsPort);
  const attachments = useQuery({
    queryKey: computed(() => [
      'records',
      anchor().objectKey,
      anchor().recordId,
      'attachments',
      'count',
    ]),
    enabled: computed(() => enabled() && !!files),
    queryFn: ({ signal }) => files!.attachmentCount(anchor().objectKey, anchor().recordId, signal),
  });
  const root = useCrmTaskRoot(anchor, () => enabled() && !!contexts() && planned());
  const address = computed<RelationAddress | undefined>(() => {
    const relation = contexts();
    if (!enabled() || !relation) return undefined;
    if (!planned() || (!root.isError.value && root.data.value?.active === false))
      return {
        anchor: anchor(),
        descriptor: { ...relation, direction: 'reverse', relatedObjects: [taskObjectKey] },
      };
    const id = root.data.value?.taskId;
    const descriptor = children();
    if (id && descriptor && !root.isError.value)
      return { anchor: { objectKey: taskObjectKey, recordId: id }, descriptor };
    return undefined;
  });
  const related = useQuery({
    queryKey: computed(() => ['records', 'relation', address.value, 'count']),
    enabled: computed(() => !!address.value),
    queryFn: async ({ signal }) =>
      (
        await relations.query(
          {
            ...address.value!,
            relatedObject: taskObjectKey,
            query: { limit: 1, offset: 0 },
          },
          signal,
        )
      ).total,
  });
  return {
    fileCount: computed(() =>
      enabled() && !attachments.isError.value ? attachments.data.value?.total : undefined,
    ),
    taskCount: computed(() => {
      if (address.value && !related.isError.value) return related.data.value;
      if (
        enabled() &&
        contexts() &&
        planned() &&
        !root.isError.value &&
        root.data.value?.active === true &&
        !root.data.value.taskId
      )
        return 0;
      return undefined;
    }),
  };
}
