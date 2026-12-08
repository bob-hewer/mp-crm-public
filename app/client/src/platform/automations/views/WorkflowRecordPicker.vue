<script setup lang="ts">
import { translateUi, useUiText } from '@core/i18n/ui-text';
import USelectMenu from '@nuxt/ui/components/SelectMenu.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import type { FieldSize } from '@core/fields/field-theme';
import { computed, ref } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import { recordsPort } from '@core/runtime/ports';
import { requireInjection } from '@core/runtime/injection';
import RecordPicker from '@core/ui/RecordPicker.vue';
import type { RecordPickerValue } from '@core/ui/record-picker';
import ErrorState from '@core/ui/ErrorState.vue';
import ExpressionToggle from '@core/ui/ExpressionToggle.vue';
import FieldSegments from '@core/ui/FieldSegments.vue';
import { useObjectDefinitions } from '@core/metadata/use-object-definitions';
import { useLabels } from '@core/i18n/use-labels';
const uiText = useUiText();
const props = defineProps<{
  modelValue: unknown;
  objects: string[];
  multiple?: boolean;
  disabled?: boolean;
  invalid?: boolean;
  fxLabel?: string;
  scope?: 'active' | 'trash';
  size?: FieldSize;
}>();
const emit = defineEmits<{ 'update:modelValue': [unknown]; 'toggle-expression': [] }>();
const labels = useLabels();
const api = requireInjection(recordsPort);
const names = ref<Record<string, string>>({});
const identity = (objectKey: string, id: string) => `${objectKey}:${id}`;
const chosen = ref('');
const references = computed(() => {
  const raw = Array.isArray(props.modelValue) ? props.modelValue : [props.modelValue];
  return raw.flatMap((item): { objectKey: string; id: string }[] => {
    if (typeof item === 'string' && props.objects.length === 1)
      return [{ objectKey: props.objects[0]!, id: item }];
    if (
      item &&
      typeof item === 'object' &&
      typeof item.objectKey === 'string' &&
      typeof item.recordId === 'string'
    )
      return [{ objectKey: item.objectKey, id: item.recordId }];
    return [];
  });
});
const target = computed(() => {
  const key = chosen.value || (!props.multiple && references.value[0]?.objectKey);
  return key && props.objects.includes(key) ? key : (props.objects[0] ?? '');
});
const metadata = useObjectDefinitions(
  () => (props.scope === 'trash' ? references.value.map((item) => item.objectKey) : []),
  () => true,
);
const values = computed<RecordPickerValue[]>(() =>
  references.value.map((reference) => ({
    ...reference,
    label:
      names.value[identity(reference.objectKey, reference.id)] ??
      titles.data.value?.[identity(reference.objectKey, reference.id)] ??
      translateUi('automationsSelectedRecord'),
  })),
);
const titles = useQuery({
  queryKey: computed(() => [
    'workflow-record-labels',
    props.modelValue,
    props.objects,
    props.scope ?? 'active',
    props.scope === 'trash'
      ? references.value.map((item) => metadata.value[item.objectKey]?.titleField)
      : undefined,
  ]),
  enabled: computed(
    () =>
      props.scope !== 'trash' || references.value.every((item) => metadata.value[item.objectKey]),
  ),
  queryFn: async ({ signal }) => {
    const result: Record<string, string> = {};
    for (const objectKey of props.objects) {
      const ids = references.value
        .filter((item) => item.objectKey === objectKey)
        .map((item) => item.id);
      if (ids.length && props.scope === 'trash') {
        const field = metadata.value[objectKey]?.titleField;
        for (const id of ids) {
          const row = await api.trashedRecord(objectKey, id, signal);
          const value = field ? row.values[field] : undefined;
          result[identity(objectKey, row.id)] =
            typeof value === 'string' && value.trim() ? value : row.id;
        }
      } else if (ids.length)
        for (const item of (await api.labels(objectKey, ids, signal)).items)
          result[identity(objectKey, item.id)] = item.label;
    }
    return result;
  },
});
function change(value: RecordPickerValue | RecordPickerValue[] | undefined) {
  const selected = Array.isArray(value) ? value : value ? [value] : [];
  for (const item of selected) names.value[identity(item.objectKey, item.id)] = item.label;
  const serialized = selected.map((item) =>
    props.objects.length === 1 ? item.id : { objectKey: item.objectKey, recordId: item.id },
  );
  emit('update:modelValue', props.multiple ? serialized : (serialized[0] ?? null));
}
</script>
<template>
  <div class="grid gap-2">
    <RecordPicker
      v-if="target"
      :key="target"
      :size="size"
      :object-key="target"
      :model-value="multiple ? values : values.find((item) => item.objectKey === target)"
      :multiple="multiple"
      :scope="scope"
      :disabled="disabled"
      :invalid="invalid"
      @update:model-value="change"
    >
      <template v-if="objects.length > 1" #before>
        <USelectMenu
          :model-value="target"
          :items="objects.map((key) => ({ value: key, label: labels.entity(key) }))"
          value-key="value"
          :disabled="disabled"
          :aria-label="uiText('automationsRecordObject')"
          @update:model-value="chosen = String($event)"
        />
      </template>
      <template v-if="fxLabel" #fx>
        <ExpressionToggle
          :label="fxLabel"
          :disabled="disabled"
          @click="emit('toggle-expression')"
        />
      </template>
    </RecordPicker>
    <FieldSegments v-else-if="fxLabel" :size="size" :invalid="invalid">
      <UInput :placeholder="uiText('automationsSelectAnObjectFirst')" disabled />
      <template #fx>
        <ExpressionToggle
          :label="fxLabel"
          :disabled="disabled"
          @click="emit('toggle-expression')"
        />
      </template>
    </FieldSegments>
    <p v-else class="text-sm text-muted">{{ uiText('automationsSelectAnObjectFirst') }}</p>
    <ErrorState v-if="titles.error.value" :error="titles.error.value" @retry="titles.refetch()" />
  </div>
</template>
