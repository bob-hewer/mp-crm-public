import { translateUi } from '@core/i18n/ui-text';
import { computed } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import { blocksCachedData } from '@core/http/errors';
import { taskFolderObjectKey, taskListObjectKey } from '@core/routing/routes';
import { requireInjection } from '@core/runtime/injection';
import { recordsPort } from '@core/runtime/ports';
import type { RecordEnvelope } from './contracts';
import { useObject } from './use-record-queries';

export function taskListFolder(record: RecordEnvelope): string | undefined {
  return record.relationPreviews?.['folder']?.items[0]?.id;
}

export function taskListPosition(record: RecordEnvelope): number {
  const value = Number(record.values['position']);
  return Number.isSafeInteger(value) ? value : 0;
}

function useTaskNavigationCollection(key: string) {
  const records = requireInjection(recordsPort);
  const metadata = useObject(key);
  const descriptor = computed(() =>
    blocksCachedData(metadata.error.value) ? undefined : metadata.data.value,
  );
  const query = useQuery({
    queryKey: computed(() => [
      'records',
      key,
      'task-navigation',
      descriptor.value?.modelRevision,
      descriptor.value?.policyRevision,
    ]),
    enabled: computed(() => !!descriptor.value),
    async queryFn({ signal }) {
      const items: RecordEnvelope[] = [];
      const limit = 100;
      for (let offset = 0; ; offset += limit) {
        const page = await records.page(
          key,
          {
            limit,
            offset,
            sortField: 'position',
            ...(key === taskListObjectKey &&
            descriptor.value?.fields.some((field) => field.key === 'folder' && field.api.read)
              ? { hydrateRelations: { fields: ['folder'], limit: 1 } }
              : {}),
          },
          signal,
        );
        items.push(...page.items);
        if (offset + page.items.length >= page.total || page.items.length < limit) break;
      }
      return { items: [...new Map(items.map((item) => [item.id, item])).values()] };
    },
  });
  const items = computed(() =>
    blocksCachedData(query.error.value) ? [] : (query.data.value?.items ?? []),
  );
  return { descriptor, items, query };
}

export function useTaskLists() {
  return {
    lists: useTaskNavigationCollection(taskListObjectKey),
    folders: useTaskNavigationCollection(taskFolderObjectKey),
  };
}

export function taskListSettingsAction(onSelect: () => void) {
  return { label: translateUi('tasksTaskListSettings'), icon: 'i-tabler-settings', onSelect };
}
