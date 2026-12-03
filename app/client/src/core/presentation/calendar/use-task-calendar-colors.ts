import { computed } from 'vue';
import { useQueries, useQuery } from '@tanstack/vue-query';
import { blocksCachedData } from '@core/http/errors';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import type { TaskCalendarPreferences } from '@core/preferences/contracts';
import { sharedTagRelation, tagColor } from '@core/records/tags';
import { useTaskLists } from '@core/records/use-task-lists';
import { taskListObjectKey } from '@core/routing/routes';
import { requireInjection } from '@core/runtime/injection';
import { recordsPort, relationsPort, resourcesPort } from '@core/runtime/ports';

export function useTaskCalendarColors(
  metadata: () => ObjectDescriptor,
  recordIds: () => readonly string[],
  colorBy: () => TaskCalendarPreferences['colorBy'],
) {
  const relations = requireInjection(relationsPort);
  const records = requireInjection(recordsPort);
  const resources = requireInjection(resourcesPort);
  const { lists } = useTaskLists();
  const navigation = useQuery({
    queryKey: ['navigation'],
    enabled: computed(() => colorBy() === 'list' && recordIds().length > 0),
    queryFn: ({ signal }) => resources.navigation(signal),
  });
  const listColors = computed(
    () => new Map(lists.items.value.map((record) => [record.id, tagColor(record)])),
  );
  const crmColors = computed(
    () =>
      new Map(
        (navigation.error.value ? [] : (navigation.data.value?.entries ?? [])).flatMap((entry) =>
          entry.objectKey && entry.tasksEnabled && entry.color
            ? [[entry.objectKey, entry.color] as const]
            : [],
        ),
      ),
  );
  const batches = computed(() => {
    const ids = [...new Set(recordIds())].sort();
    const slices: string[][] = [];
    for (let offset = 0; offset < ids.length; offset += 50)
      slices.push(ids.slice(offset, offset + 50));
    return slices;
  });
  const listDependencies = computed(() => [
    taskListObjectKey,
    ...(metadata().relations.find((relation) => relation.field === 'contexts')?.relatedObjects ??
      []),
  ]);
  const locations = useQueries({
    queries: computed(() =>
      colorBy() === 'list'
        ? batches.value.map((ids) => ({
            queryKey: [
              'records',
              metadata().key,
              'task-list-locations',
              ids,
              listDependencies.value,
            ],
            queryFn: ({ signal }: { signal: AbortSignal }) =>
              records.taskListLocations(ids, signal),
          }))
        : [],
    ),
  });
  const tagBatches = computed(() => {
    const relation = colorBy() === 'tag' ? sharedTagRelation(metadata()) : undefined;
    if (!relation) return [];
    return batches.value.flatMap((ids) => {
      const anchors = ids.map((recordId) => ({ objectKey: metadata().key, recordId }));
      return relation.relatedObjects.map((target) => ({ relation, anchors, target }));
    });
  });
  const previews = useQueries({
    queries: computed(() =>
      tagBatches.value.map(({ relation, anchors, target }) => ({
        queryKey: ['records', 'relation-previews', relation, anchors, target],
        queryFn: ({ signal }: { signal: AbortSignal }) =>
          relations.previews(relation, anchors, target, signal),
      })),
    ),
  });
  return computed(() => {
    const colors = new Map<string, string>();
    if (colorBy() === 'list') {
      for (const query of locations.value) {
        if (!query.data || blocksCachedData(query.error)) continue;
        for (const [id, location] of Object.entries(query.data)) {
          const color =
            location.kind === 'list' && location.listId
              ? listColors.value.get(location.listId)
              : location.kind === 'crm' && location.crmObject
                ? crmColors.value.get(location.crmObject)
                : undefined;
          if (color) colors.set(id, color);
        }
      }
      return colors;
    }
    for (const query of previews.value) {
      if (!query.data || blocksCachedData(query.error)) continue;
      for (const [id, page] of Object.entries(query.data)) {
        if (colors.has(id)) continue;
        for (const item of page.items) {
          if (item.referenceReadable === false) continue;
          const color = tagColor(item);
          if (color) {
            colors.set(id, color);
            break;
          }
        }
      }
    }
    return colors;
  });
}
