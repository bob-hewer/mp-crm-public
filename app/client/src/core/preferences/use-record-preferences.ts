import { computed, toValue, type MaybeRefOrGetter } from 'vue';
import { usePreferences } from './use-preferences';
import type { RecordPreferences } from './record-preferences';

export function useRecordPreferences(key: MaybeRefOrGetter<string>) {
  const query = usePreferences();
  return {
    values: computed(() => query.values.value.records?.[toValue(key)] ?? {}),
    ready: computed(() => Boolean(query.data.value)),
    error: computed(() => query.writer.error.value ?? query.error.value),
    saving: query.writer.saving,
    recovered: computed(
      () =>
        query.data.value?.recovered?.filter(
          (path) => path === 'records' || path.startsWith(`records.${toValue(key)}.`),
        ) ?? [],
    ),
    patch: (value: RecordPreferences) => query.writer.patch({ records: { [toValue(key)]: value } }),
    retry: () => query.writer.retry(),
  };
}
