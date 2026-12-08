<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import UFormField from '@nuxt/ui/components/FormField.vue';
import DateEditor from '@core/fields/views/DateEditor.vue';
import type { FieldSize } from '@core/fields/field-theme';
import { TemporalHandler } from '@core/fields/handlers/temporal-handler';
import { useLabels } from '@core/i18n/use-labels';
import type { FieldDescriptor } from '@core/metadata/contracts';
import FieldErrorTooltip from '@core/ui/FieldErrorTooltip.vue';

const props = withDefaults(
  defineProps<{
    field: FieldDescriptor;
    label: string;
    value: unknown;
    disabled: boolean;
    error?: string;
    size?: FieldSize;
  }>(),
  { size: 'sm' },
);
const emit = defineEmits<{ change: [value: string | null]; invalid: [value: boolean] }>();
const labels = useLabels();
const incomplete = ref(false);
const rejected = ref<string>();
const handler = computed(
  () => new TemporalHandler(props.field.resultType === 'date' ? 'date' : 'datetime'),
);
const context = computed(() => ({
  field: props.field,
  locale: labels.locale.value,
  timeZone: labels.timeZone.value,
}));
const input = computed(
  () =>
    rejected.value ?? (props.value === '' ? '' : handler.value.toInput(props.value, context.value)),
);
const validationError = computed(() =>
  incomplete.value || rejected.value !== undefined ? labels.t('invalidDate') : '',
);
watch(validationError, (value) => emit('invalid', Boolean(value)), { flush: 'sync' });
onBeforeUnmount(() => emit('invalid', false));
function set(value: string | boolean) {
  if (typeof value !== 'string' || incomplete.value) return;
  try {
    const deadline = value ? handler.value.fromInput(value, context.value) : null;
    rejected.value = undefined;
    emit('change', deadline);
  } catch {
    rejected.value = value;
  }
}
</script>

<template>
  <UFormField class="task-deadline-editor" :label="label" :size="size">
    <FieldErrorTooltip v-slot="{ invalid, describedBy }" :error="validationError || error">
      <DateEditor
        :size="size"
        :field="field"
        :label="label"
        :input="input"
        :disabled="disabled"
        :invalid="invalid"
        :described-by="describedBy"
        @change="set"
        @incomplete="incomplete = $event"
      />
    </FieldErrorTooltip>
  </UFormField>
</template>
