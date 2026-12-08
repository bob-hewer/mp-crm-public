<script setup lang="ts">
import UFormField from '@nuxt/ui/components/FormField.vue';
import { useUiText } from '@core/i18n/ui-text';
import { copyEntityTranslation } from '../application/source-operations';
import { computed, ref } from 'vue';
import UInput from '@nuxt/ui/components/Input.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import type { ConfigurationBundle } from '../application/contracts';
import { useLabels } from '@core/i18n/use-labels';
import { factoryLabelAreas, factoryLabels } from '@core/i18n/factory-labels';
const uiText = useUiText();
const props = defineProps<{
  bundle: ConfigurationBundle;
}>();
const emit = defineEmits<{
  change: [bundle: ConfigurationBundle];
}>();
const labels = useLabels();
const { t } = labels;
const locale = ref(labels.locale.value);
const object = ref<string>();
const newLocale = ref('');
const resource = ref('objects');
const search = ref('');
const focused = ref<string>();
const locales = computed(() =>
  Array.from(new Set(['ru', 'en', ...Object.keys(props.bundle.translations)])),
);
const translation = computed(() =>
  object.value ? props.bundle.translations[locale.value]?.entities[object.value] : undefined,
);
const entity = computed(() => props.bundle.entities.find((item) => item.key === object.value));
const defaults = computed(() => factoryLabels[locale.value.startsWith('ru') ? 'ru' : 'en']);
const defaultEntity = computed(() =>
  object.value ? defaults.value.entities[object.value] : undefined,
);
const common = computed(() => props.bundle.translations[locale.value]?.common ?? {});
const pathsByCategory = new Map<string, string[]>();
for (const path of Object.keys(factoryLabelAreas).sort()) {
  const directory = path.lastIndexOf('/');
  const category = directory === -1 ? 'general' : path.slice(0, directory);
  const paths = pathsByCategory.get(category) ?? [];
  paths.push(path);
  pathsByCategory.set(category, paths);
}
const resourceOptions = computed(() => [
  [{ value: 'objects', label: t('localizationObjects') }],
  ...[...pathsByCategory].map(([category, paths]) => [
    { type: 'label' as const, label: t('localizationCategory' + labelSuffix(category)) },
    ...paths.map((path) => ({
      value: path,
      label: t('localizationArea' + labelSuffix(path.slice(0, -'.json'.length))),
    })),
  ]),
]);
const objectOptions = computed(() =>
  props.bundle.entities.map(({ key }) => ({ value: key, label: labels.entity(key) })),
);
function labelSuffix(path: string) {
  return path
    .split(/[/-]/)
    .map((segment) => segment.charAt(0).toUpperCase() + segment.slice(1))
    .join('');
}
function matches(...texts: (string | undefined)[]) {
  const query = search.value.trim().toLocaleLowerCase();
  return texts.some((text) => text?.toLocaleLowerCase().includes(query));
}
const commonKeys = computed(() => {
  const base = factoryLabelAreas[resource.value] ?? [];
  const custom =
    resource.value === 'common.json'
      ? Object.keys(common.value)
          .map((key) => key.replace(/^ui\./, ''))
          .filter((key) => !Object.hasOwn(factoryLabels.en.common, key))
      : [];
  return [...new Set([...base, ...custom])]
    .sort()
    .filter(
      (key) =>
        key === focused.value ||
        matches(key, common.value['ui.' + key], defaults.value.common[key]),
    );
});
const entityFields = computed(() =>
  Object.keys(entity.value?.fields ?? {}).filter(
    (key) =>
      key === focused.value ||
      matches(key, translation.value?.fields[key], defaultEntity.value?.fields[key]),
  ),
);
function updateCommon(key: string, value: string) {
  const localeKey = locale.value;
  const localeValue = props.bundle.translations[localeKey] ?? { common: {}, entities: {} };
  const overrides = { ...localeValue.common };
  const logical = 'ui.' + key;
  if (value) overrides[logical] = value;
  else delete overrides[logical];
  emit('change', {
    ...props.bundle,
    translations: {
      ...props.bundle.translations,
      [localeKey]: { ...localeValue, common: overrides },
    },
  });
}
function update(key: string, value: string, field = false) {
  if (!object.value) return;
  const copy = copyEntityTranslation(props.bundle, locale.value, object.value);
  const target = (copy.translations[locale.value] ??= { common: {}, entities: {} });
  const entry = (target.entities[object.value] ??= { fields: {} });
  if (field) {
    if (value) entry.fields[key] = value;
    else delete entry.fields[key];
  } else if (key === 'singular' || key === 'plural') {
    if (value) entry[key] = value;
    else delete entry[key];
  }
  emit('change', copy);
}
function addLocale() {
  if (/^[a-z]{2}(?:-[A-Z]{2})?$/.test(newLocale.value)) {
    const copy = { ...props.bundle, translations: { ...props.bundle.translations } };
    copy.translations[newLocale.value] ??= { common: {}, entities: {} };
    locale.value = newLocale.value;
    newLocale.value = '';
    emit('change', copy);
  }
}
</script>
<template>
  <section class="space-y-4">
    <h2 class="text-xl font-semibold">{{ t('translations') }}</h2>
    <div class="flex flex-wrap gap-2">
      <USelect v-model="locale" :items="locales" :aria-label="t('localizationLocale')" />
      <USelect
        v-model="resource"
        :items="resourceOptions"
        :aria-label="t('localizationResource')"
      />
      <USelect
        v-if="resource === 'objects'"
        v-model="object"
        :items="objectOptions"
        :aria-label="t('object')"
        :placeholder="t('object')"
      />
      <UInput
        v-model="newLocale"
        :aria-label="uiText('localizationNewLocaleCode')"
        :placeholder="uiText('languageCodeExamples')"
      />
      <UButton color="neutral" variant="outline" :disabled="!newLocale" @click="addLocale">{{
        t('addLocale')
      }}</UButton>
    </div>
    <UInput
      v-if="resource !== 'objects' || entity"
      v-model="search"
      icon="i-tabler-search"
      :aria-label="t('localizationSearch')"
      :placeholder="t('localizationSearch')"
    />
    <div v-if="resource !== 'objects'" class="grid gap-4 settings-field-grid">
      <UFormField
        size="md"
        :label="key"
        v-for="key in commonKeys"
        :key="key"
        class="min-w-0 break-words"
      >
        <UInput
          :model-value="common['ui.' + key] ?? ''"
          :placeholder="defaults.common[key] ?? key"
          @focus="focused = key"
          @blur="focused = undefined"
          @update:model-value="updateCommon(key, String($event))"
        />
      </UFormField>
      <p v-if="!commonKeys.length" class="text-sm text-muted">{{ t('localizationNoResults') }}</p>
    </div>
    <div v-else-if="entity" class="grid gap-4 settings-field-grid">
      <UFormField :label="t('singular')">
        <UInput
          :model-value="translation?.singular ?? ''"
          :placeholder="defaultEntity?.singular ?? entity.key"
          @update:model-value="update('singular', String($event))"
        />
      </UFormField>
      <UFormField :label="t('plural')">
        <UInput
          :model-value="translation?.plural ?? ''"
          :placeholder="defaultEntity?.plural ?? entity.key"
          @update:model-value="update('plural', String($event))"
        />
      </UFormField>
      <UFormField size="md" :label="key" v-for="key in entityFields" :key="key">
        <UInput
          :model-value="translation?.fields[key] ?? ''"
          :placeholder="defaultEntity?.fields[key] ?? key"
          @focus="focused = key"
          @blur="focused = undefined"
          @update:model-value="update(key, String($event), true)"
        />
      </UFormField>
    </div>
  </section>
</template>
