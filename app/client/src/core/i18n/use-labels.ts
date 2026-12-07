import { computed } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import { factoryLabels } from './factory-labels';
import { resourcesPort } from '@core/runtime/ports';
import { requireInjection } from '@core/runtime/injection';
import { usePreferences } from '@core/preferences/use-preferences';
import { useSession } from '@core/auth/use-session';
import { sharedQueryState } from '@core/query/shared-query-state';
import { auditProperty } from '@core/layouts/record-layout';
import { systemOptionLabel } from './option-labels';

const labelsState = sharedQueryState((generation) => {
  const api = requireInjection(resourcesPort);
  const { values, data: preferences } = usePreferences();
  const { authenticated } = useSession();
  const locale = computed(() => values.value.language);
  const remote = useQuery({
    queryKey: computed(() => {
      void generation.value;
      return ['translations', locale.value];
    }),
    enabled: computed(() => authenticated.value && preferences.value !== undefined),
    staleTime: Infinity,
    gcTime: Infinity,
    refetchOnWindowFocus: false,
    queryFn: ({ signal }) => api.translations(locale.value, signal),
  });
  const factory = computed(() =>
    locale.value.startsWith('ru') ? factoryLabels.ru : factoryLabels.en,
  );
  const t = (key: string): string =>
    remote.data.value?.common[`ui.${key}`] ?? factory.value.common[key] ?? key;
  const entity = (key: string, plural = false, fallback = key): string => {
    const item = remote.data.value?.entities[key];
    return (
      (plural ? item?.plural : item?.singular) ??
      (plural ? factory.value.entities[key]?.plural : factory.value.entities[key]?.singular) ??
      fallback
    );
  };
  const field = (objectKey: string, fieldKey: string, defaultLabelKey?: string): string => {
    const audit = auditProperty(fieldKey);
    const canonical = audit ?? fieldKey;
    const labelKey =
      defaultLabelKey ?? remote.data.value?.entities[objectKey]?.fieldLabelKeys?.[fieldKey];
    return (
      remote.data.value?.entities[objectKey]?.fields[fieldKey] ??
      remote.data.value?.entities[objectKey]?.fields[canonical] ??
      factory.value.entities[objectKey]?.fields[fieldKey] ??
      factory.value.entities[objectKey]?.fields[canonical] ??
      (labelKey ? t(labelKey) : undefined) ??
      (audit
        ? t(audit)
        : fieldKey === 'recordId'
          ? t(fieldKey)
          : fieldKey.startsWith('$')
            ? t(fieldKey.slice(1))
            : fieldKey)
    );
  };
  const enumLabel = (
    objectKey: string | undefined,
    fieldKey: string,
    key: string,
    fallback: string,
  ) => systemOptionLabel(objectKey, fieldKey, key, fallback, t);
  return { t, entity, field, enumLabel, locale, timeZone: computed(() => values.value.timeZone) };
}, 'translations');

export function useLabels() {
  return labelsState();
}
