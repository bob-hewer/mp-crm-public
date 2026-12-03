<script setup lang="ts">
import { computed, watch } from 'vue';
import USelect from '@nuxt/ui/components/Select.vue';
import UFormField from '@nuxt/ui/components/FormField.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import { useLabels } from '@core/i18n/use-labels';
import type { CalendarView } from './calendar-state';
import type {
  CalendarFieldChoices,
  CalendarMappingKey,
  CalendarSettings,
} from './calendar-settings';

const props = withDefaults(
  defineProps<{
    modelValue: CalendarSettings;
    choices?: CalendarFieldChoices;
    fieldLabel?: (key: string) => string;
    startType?: string;
    display?: boolean;
    mappings?: boolean;
    color?: boolean;
    viewChoice?: boolean;
    disabled?: boolean;
  }>(),
  { display: true, mappings: true, color: true, viewChoice: true, disabled: false },
);
const emit = defineEmits<{ change: [patch: CalendarSettings]; valid: [valid: boolean] }>();
const { t } = useLabels();
const startHour = computed(() => props.modelValue.startHour ?? 8);
const endHour = computed(() => props.modelValue.endHour ?? 24);
const mappingFields = computed(() => [
  { key: 'startField' as const, required: true },
  ...(props.startType ? [{ key: 'endField' as const, required: props.startType === 'date' }] : []),
  ...(props.startType === 'datetime'
    ? [
        { key: 'durationField' as const, required: false },
        { key: 'allDayField' as const, required: false },
      ]
    : []),
  ...(props.color ? [{ key: 'colorField' as const, required: false }] : []),
]);
const valid = computed(() => {
  if (
    props.display &&
    (!Number.isInteger(startHour.value) ||
      !Number.isInteger(endHour.value) ||
      startHour.value < 0 ||
      endHour.value > 24 ||
      startHour.value >= endHour.value)
  )
    return false;
  if (!props.mappings) return true;
  const fields = props.modelValue;
  if (!fields.startField || !props.choices?.startField?.includes(fields.startField)) return false;
  if (!fields.endField && !fields.durationField) return false;
  if (
    props.startType === 'date' &&
    (!fields.endField || fields.durationField || fields.allDayField)
  )
    return false;
  return (['endField', 'durationField', 'allDayField', 'colorField'] as const).every(
    (key) => !fields[key] || props.choices?.[key]?.includes(fields[key]!),
  );
});
watch(valid, (value) => emit('valid', value), { immediate: true });
function changeMapping(key: CalendarMappingKey, value: string | undefined) {
  emit(
    'change',
    key === 'startField' && value !== props.modelValue.startField
      ? { startField: value, endField: undefined, durationField: undefined, allDayField: undefined }
      : { [key]: value },
  );
}
</script>
<template>
  <div class="settings-grid settings-grid--two">
    <template v-if="display">
      <UFormField v-if="viewChoice" :label="t('defaultView')">
        <USelect
          class="w-full"
          :model-value="modelValue.defaultView ?? 'week'"
          :disabled="disabled"
          :items="[
            { value: 'week', label: t('week') },
            { value: 'month', label: t('month') },
            { value: 'day', label: t('day') },
            { value: 'list', label: t('calendarSchedule') },
          ]"
          @update:model-value="emit('change', { defaultView: $event as CalendarView })"
        />
      </UFormField>
      <UFormField :label="t('calendarHours')">
        <div class="flex gap-2 items-center">
          <USelect
            :aria-label="t('calendarStartHour')"
            :model-value="startHour"
            :disabled="disabled"
            :items="
              Array.from({ length: endHour }, (_, value) => ({
                value,
                label: `${String(value).padStart(2, '0')}:00`,
              }))
            "
            @update:model-value="emit('change', { startHour: $event })"
          />
          <span>—</span>
          <USelect
            :aria-label="t('calendarEndHour')"
            :model-value="endHour"
            :disabled="disabled"
            :items="
              Array.from({ length: 24 - startHour }, (_, index) => ({
                value: startHour + index + 1,
                label: `${String(startHour + index + 1).padStart(2, '0')}:00`,
              }))
            "
            @update:model-value="emit('change', { endHour: $event })"
          />
        </div>
      </UFormField>
    </template>
    <template v-if="mappings">
      <UFormField
        v-for="mapping in mappingFields"
        :key="mapping.key"
        :label="t(mapping.key)"
        :required="mapping.required"
      >
        <div class="flex gap-2">
          <USelect
            class="grow"
            :model-value="modelValue[mapping.key] || undefined"
            :disabled="disabled"
            :placeholder="t('choose')"
            :items="
              (choices?.[mapping.key] ?? []).map((value) => ({
                value,
                label: fieldLabel?.(value) ?? value,
              }))
            "
            @update:model-value="changeMapping(mapping.key, $event)"
          />
          <UButton
            v-if="!mapping.required"
            color="neutral"
            variant="ghost"
            size="sm"
            :disabled="disabled"
            @click="changeMapping(mapping.key, undefined)"
            >{{ t('clear') }}</UButton
          >
        </div>
      </UFormField>
    </template>
  </div>
</template>
