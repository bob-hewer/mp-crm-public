<script setup lang="ts">
import { translateUi, useUiText } from '@core/i18n/ui-text';

import RecordSectionSummary from '@core/records/views/RecordSectionSummary.vue';
import { computed, ref, watch } from 'vue';
import ResourceGrantScope from '@core/resources/ResourceGrantScope.vue';
import { resourceGrantModes } from '@core/resources/resource-grants';
import USelect from '@nuxt/ui/components/Select.vue';
import USelectMenu from '@nuxt/ui/components/SelectMenu.vue';
import type { FieldDescriptor } from '@core/metadata/contracts';
import { useLabels } from '@core/i18n/use-labels';
import { supportedTimeZones } from '@core/fields/time-zones';
const uiText = useUiText();

defineOptions({ inheritAttrs: false });
const props = defineProps<{
  objectKey: string;
  fields: FieldDescriptor[];
  values: Record<string, unknown>;
  issues: Record<string, string>;
  busy?: boolean;
  setFieldValue: (field: FieldDescriptor, value: unknown) => void;
}>();
const labels = useLabels();
const access = [...Object.keys(resourceGrantModes), ...Object.values(resourceGrantModes)];
function modeFor(key: string) {
  return props.fields.find((field) => field.key === resourceGrantModes[key]);
}
const order = [
  'name',
  'kind',
  'contact',
  'capacity',
  'timeZone',
  'showInCalendar',
  'workingHours',
  'wipLimit',
];
const main = computed(() =>
  props.fields
    .filter(
      (field) => !access.includes(field.key) && (field.key !== 'section' || !!props.issues.section),
    )
    .sort((a, b) => rank(a.key) - rank(b.key)),
);
function rank(key: string) {
  const index = order.indexOf(key);
  return index === -1 ? order.length : index;
}
const permissions = computed(() => props.fields.filter((field) => field.key in resourceGrantModes));
const expanded = ref(false);
watch(
  () => access.some((key) => !!props.issues[key]),
  (invalid) => {
    if (invalid) expanded.value = true;
  },
);
const yesNo = [
  {
    get label() {
      return translateUi('yes');
    },
    value: 'yes',
  },
  {
    get label() {
      return translateUi('no');
    },
    value: 'no',
  },
];
</script>

<template>
  <div class="resource-create-fields grid gap-x-5 gap-y-3 sm:grid-cols-2">
    <div
      v-for="field in main"
      :key="field.key"
      class="min-w-0"
      :class="{ 'sm:col-span-2': field.key === 'name' }"
    >
      <label
        v-if="field.key === 'timeZone' || field.key === 'showInCalendar'"
        class="grid gap-1 py-1"
        :data-field-key="field.key"
      >
        <span class="text-sm font-medium"
          >{{ labels.field(objectKey, field.key)
          }}<span v-if="field.required" class="ml-1 text-error">*</span></span
        >
        <USelectMenu
          v-if="field.key === 'timeZone'"
          :model-value="String(values[field.key] ?? '')"
          :items="supportedTimeZones"
          :disabled="busy"
          :aria-label="labels.field(objectKey, field.key)"
          @update:model-value="setFieldValue(field, $event)"
        />
        <USelect
          v-else
          :items="yesNo"
          :model-value="values[field.key] ? 'yes' : 'no'"
          :disabled="busy"
          :aria-label="labels.field(objectKey, field.key)"
          @update:model-value="setFieldValue(field, $event === 'yes')"
        />
        <span v-if="issues[field.key]" class="text-sm text-error">{{
          labels.t(issues[field.key]!)
        }}</span>
      </label>
      <slot v-else :field="field" />
    </div>
    <details
      v-if="permissions.length"
      :open="expanded"
      @toggle="expanded = ($event.currentTarget as HTMLDetailsElement).open"
      class="sm:col-span-2"
    >
      <RecordSectionSummary>{{ uiText('recordsWhoCanManageIt') }}</RecordSectionSummary>
      <div v-if="expanded" class="grid gap-x-5 gap-y-3 sm:grid-cols-2">
        <template v-for="field in permissions" :key="field.key">
          <ResourceGrantScope
            v-if="modeFor(field.key)"
            :label="labels.field(objectKey, field.key)"
            :everyone="values[modeFor(field.key)!.key] === true"
            :disabled="busy"
            @change="setFieldValue(modeFor(field.key)!, $event)"
          >
            <slot :field="field" />
          </ResourceGrantScope>
          <slot v-else :field="field" />
        </template>
      </div>
    </details>
  </div>
</template>

<style scoped>
.resource-create-fields :deep(.record-field-heading > :first-child) {
  white-space: normal;
  overflow: visible;
  text-overflow: clip;
}
</style>
