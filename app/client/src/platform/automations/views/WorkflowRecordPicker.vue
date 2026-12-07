<script setup lang="ts">
import { translateUi, useUiText } from '@core/i18n/ui-text';
import OptionPill from '@core/ui/OptionPill.vue';
import { useObjectDefinitions } from '@core/metadata/use-object-definitions';
import USelect from '@nuxt/ui/components/Select.vue';
import { computed, ref } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import { recordsPort } from '@core/runtime/ports';
import { requireInjection } from '@core/runtime/injection';
import RecordPicker from '@core/ui/RecordPicker.vue';
import type { RecordPickerValue } from '@core/ui/record-picker';
import ErrorState from '@core/ui/ErrorState.vue';
import ExpressionToggle from '@core/ui/ExpressionToggle.vue';
import FieldSegments from '@core/ui/FieldSegments.vue';
import { useObject } from '@core/records/use-record-queries';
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
}>();
const emit = defineEmits<{ 'update:modelValue': [unknown]; 'toggle-expression': [] }>();
const labels = useLabels();
const api = requireInjection(recordsPort);
const names = ref<Record<string, string>>({});
const chosen = ref('');
const target = computed(() =>
  props.objects.includes(chosen.value) ? chosen.value : (props.objects[0] ?? ''),
);
const metadata = useObject(target);
const values = computed<RecordPickerValue[]>(() =>
  (Array.isArray(props.modelValue)
    ? props.modelValue
    : props.modelValue == null
      ? []
      : [props.modelValue]
  ).flatMap((item): RecordPickerValue[] => {
    if (typeof item === 'string' && props.objects.length === 1)
      return [
        {
          objectKey: props.objects[0]!,
          id: item,
          label:
            names.value[item] ??
            titles.data.value?.[item] ??
            translateUi('automationsSelectedRecord'),
        },
      ];
    if (
      item &&
      typeof item === 'object' &&
      typeof item.objectKey === 'string' &&
      typeof item.recordId === 'string'
    )
      return [
        {
          objectKey: item.objectKey,
          id: item.recordId,
          label:
            names.value[item.recordId] ??
            titles.data.value?.[item.recordId] ??
            translateUi('automationsSelectedRecord'),
        },
      ];
    return [];
  }),
);
const titles = useQuery({
  queryKey: computed(() => [
    'workflow-record-labels',
    props.modelValue,
    props.objects,
    props.scope ?? 'active',
    props.scope === 'trash' ? metadata.data.value?.titleField : undefined,
  ]),
  enabled: computed(() => props.scope !== 'trash' || Boolean(metadata.data.value)),
  queryFn: async ({ signal }) => {
    const result: Record<string, string> = {};
    const raw = Array.isArray(props.modelValue)
      ? props.modelValue
      : props.modelValue == null
        ? []
        : [props.modelValue];
    for (const objectKey of props.objects) {
      const ids = raw.flatMap((item) =>
        typeof item === 'string' && props.objects.length === 1
          ? [item]
          : item &&
              typeof item === 'object' &&
              item.objectKey === objectKey &&
              typeof item.recordId === 'string'
            ? [item.recordId]
            : [],
      );
      if (ids.length && props.scope === 'trash') {
        const field = metadata.data.value?.titleField;
        for (const id of ids) {
          const row = await api.trashedRecord(objectKey, id, signal);
          const value = field ? row.values[field] : undefined;
          result[row.id] = typeof value === 'string' && value.trim() ? value : row.id;
        }
      } else if (ids.length)
        for (const item of (await api.labels(objectKey, ids, signal)).items)
          result[item.id] = item.label;
    }
    return result;
  },
});
const otherValues = computed(() =>
  props.multiple ? values.value.filter((item) => item.objectKey !== target.value) : [],
);
const otherDefinitions = useObjectDefinitions(
  () => otherValues.value.map((item) => item.objectKey),
  () => true,
);
function removeOther(item: RecordPickerValue) {
  emit(
    'update:modelValue',
    values.value
      .filter((record) => record.objectKey !== item.objectKey || record.id !== item.id)
      .map((record) => ({ objectKey: record.objectKey, recordId: record.id })),
  );
}
function change(value: RecordPickerValue | RecordPickerValue[] | undefined) {
  const selected = Array.isArray(value) ? value : value ? [value] : [];
  for (const item of selected) names.value[item.id] = item.label;
  const all = props.multiple
    ? [...values.value.filter((item) => item.objectKey !== target.value), ...selected]
    : selected;
  const serialized = all.map((item) =>
    props.objects.length === 1 ? item.id : { objectKey: item.objectKey, recordId: item.id },
  );
  emit('update:modelValue', props.multiple ? serialized : (serialized[0] ?? null));
}
</script>
<template>
  <div class="grid gap-2">
    <USelect
      v-if="objects.length > 1"
      :model-value="target"
      :items="objects.map((key) => ({ value: key, label: labels.entity(key) }))"
      :disabled="disabled"
      :aria-label="uiText('automationsRecordObject')"
      @update:model-value="chosen = String($event)"
    />
    <div v-if="otherValues.length" class="flex flex-wrap gap-1">
      <OptionPill
        v-for="item in otherValues"
        :key="`${item.objectKey}:${item.id}`"
        :label="item.label"
        :color="otherDefinitions[item.objectKey]?.ui.color"
        :description="labels.entity(item.objectKey)"
        :remove-label="disabled ? undefined : uiText('fieldsRemoveValue1', item.label)"
        @remove="removeOther(item)"
      />
    </div>
    <RecordPicker
      v-if="target"
      :key="target"
      :object-key="target"
      :model-value="
        multiple
          ? values.filter((item) => item.objectKey === target)
          : values.find((item) => item.objectKey === target)
      "
      :multiple="multiple"
      :scope="scope"
      :disabled="disabled"
      :invalid="invalid"
      @update:model-value="change"
    >
      <template v-if="fxLabel" #fx>
        <ExpressionToggle
          :label="fxLabel"
          :disabled="disabled"
          @click="emit('toggle-expression')"
        />
      </template>
    </RecordPicker>
    <FieldSegments v-else-if="fxLabel" input :invalid="invalid">
      <p class="px-2.5 py-[5px] text-sm leading-5 text-muted">
        {{ uiText('automationsSelectAnObjectFirst') }}
      </p>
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
