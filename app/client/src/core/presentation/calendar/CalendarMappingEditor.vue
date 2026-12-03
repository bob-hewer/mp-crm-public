<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { computed } from 'vue';
import type { CalendarSpec, ObjectDescriptor } from '@core/metadata/contracts';
import { useLabels } from '@core/i18n/use-labels';
import CalendarSettingsEditor from './CalendarSettingsEditor.vue';
import type { CalendarFieldChoices, CalendarSettings } from './calendar-settings';
const uiText = useUiText();
const props = defineProps<{
  metadata: ObjectDescriptor;
  modelValue?: CalendarSpec;
  colorByObject?: boolean;
}>();
const emit = defineEmits<{ 'update:modelValue': [value: CalendarSpec]; valid: [valid: boolean] }>();
const labels = useLabels();
const readable = computed(() =>
  props.metadata.fields.filter(
    (field) => field.api.read && field.storage === 'column' && !field.computed,
  ),
);
const temporal = computed(() =>
  readable.value.filter((field) => ['date', 'datetime'].includes(field.type)),
);
const type = computed(
  () => temporal.value.find((field) => field.key === props.modelValue?.startField)?.type,
);
const choices = computed<CalendarFieldChoices>(() => {
  const keys = (fieldType: string) =>
    readable.value
      .filter((field) => field.type === fieldType && field.key !== props.modelValue?.startField)
      .map((field) => field.key);
  return {
    startField: temporal.value.map((field) => field.key),
    endField: type.value ? keys(type.value) : [],
    durationField: type.value === 'datetime' ? keys('duration') : [],
    allDayField: type.value === 'datetime' ? keys('boolean') : [],
    colorField: keys('enum'),
  };
});
function change(patch: CalendarSettings) {
  const mapping = {
    enabled: true,
    defaultView: 'week',
    startField: '',
    ...props.modelValue,
    ...patch,
  };
  emit('update:modelValue', mapping as CalendarSpec);
}
</script>
<template>
  <p v-if="!temporal.length" class="text-sm text-muted">
    {{ uiText('presentationAddDateOrDateAndTimeFields') }}
  </p>
  <CalendarSettingsEditor
    v-else
    :model-value="modelValue ?? {}"
    :display="false"
    :choices="choices"
    :start-type="type"
    :color="!colorByObject"
    :field-label="(key) => labels.field(metadata.key, key)"
    @change="change"
    @valid="emit('valid', $event)"
  />
</template>
