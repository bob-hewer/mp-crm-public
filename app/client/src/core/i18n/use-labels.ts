import { computed } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import { factoryLabels } from './factory-labels';
import { resourcesPort } from '@core/runtime/ports';
import { requireInjection } from '@core/runtime/injection';
import { usePreferences } from '@core/preferences/use-preferences';
import { useSession } from '@core/auth/use-session';
import { sharedQueryState } from '@core/query/shared-query-state';
import { keys } from '@core/query/keys';
import { auditProperty } from '@core/layouts/record-layout';
import { systemOptionLabel } from './option-labels';
import { createUiTranslator } from './message-runtime';

const labelsState = sharedQueryState((generation) => {
  const api = requireInjection(resourcesPort);
  const { values, data: preferences } = usePreferences();
  const { authenticated } = useSession();
  const locale = computed(() => values.value.language);
  const enabled = computed(() => authenticated.value && preferences.value !== undefined);
  const remote = useQuery({
    queryKey: computed(() => {
      void generation.value;
      return keys.translations(locale.value);
    }),
    enabled,
    staleTime: Infinity,
    gcTime: Infinity,
    refetchOnWindowFocus: false,
    queryFn: ({ queryKey: [, language], signal }) => api.translations(language, signal),
  });
  const projection = computed(() => (enabled.value ? remote.data.value : undefined));
  const factory = computed(() =>
    locale.value.startsWith('ru') ? factoryLabels.ru : factoryLabels.en,
  );
  const t = createUiTranslator(locale, (key) => projection.value?.common[`ui.${key}`]);
  const entity = (key: string, plural = false, fallback = key): string => {
    const item = projection.value?.entities[key];
    return (
      (plural ? item?.plural : item?.singular) ??
      (plural ? factory.value.entities[key]?.plural : factory.value.entities[key]?.singular) ??
      fallback
    );
  };
  const field = (objectKey: string, fieldKey: string, defaultLabelKey?: string): string => {
    const audit = auditProperty(fieldKey);
    const canonical = audit ?? fieldKey;
    const object = projection.value?.entities[objectKey];
    const labelKey = defaultLabelKey ?? object?.fieldLabelKeys?.[fieldKey];
    return (
      object?.fields[fieldKey] ??
      object?.fields[canonical] ??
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
