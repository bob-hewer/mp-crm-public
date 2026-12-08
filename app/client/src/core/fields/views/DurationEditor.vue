<script setup lang="ts">
import { computed, Fragment, ref, watch } from 'vue';
import { Time } from '@internationalized/date';
import UInput from '@nuxt/ui/components/Input.vue';
import UInputTime, { type InputTimeProps } from '@nuxt/ui/components/InputTime.vue';
import { useFieldGroup } from '@nuxt/ui/composables/useFieldGroup';
import UFieldGroup from '@nuxt/ui/components/FieldGroup.vue';
import ClearValueButton from '@core/ui/ClearValueButton.vue';
import { useUiText } from '@core/i18n/ui-text';
import { useLabels } from '@core/i18n/use-labels';
import { fieldFocusClasses } from '../field-theme';
import { useDormantControl } from '../use-dormant-control';
import { DurationHandler } from '../handlers/duration-handler';
import NumericInput from './NumericInput.vue';
import DateDraftObserver from './DateDraftObserver.vue';
import type { ControlDraft } from '@core/forms/record-draft';
import type { ControlProps } from './control-props';

const props = defineProps<ControlProps>();
const emit = defineEmits<{ change: [value: string | boolean]; pending: [draft: ControlDraft] }>();
const { orientation } = useFieldGroup({});
const uiText = useUiText();
const labels = useLabels();
const daySeconds = 86400n;
const handler = new DurationHandler();
const dayInput = ref('');
const timeIncomplete = ref(false);
const timeReset = ref(0);
const { bind: bindControl } = useDormantControl(() => props.dormant);
const seconds = computed(() =>
  /^\d+$/.test(String(props.input)) ? BigInt(props.input as string) : undefined,
);
const days = computed(() => (seconds.value === undefined ? undefined : seconds.value / daySeconds));
const time = computed(() => {
  if (seconds.value === undefined) return undefined;
  const remainder = Number(seconds.value % daySeconds);
  return new Time(Math.floor(remainder / 3600), Math.floor(remainder / 60) % 60, remainder % 60);
});
const display = computed(() =>
  handler.format(props.input, {
    field: props.field,
    locale: labels.locale.value,
    timeZone: labels.timeZone.value,
    ...(props.allDay ? { allDay: true } : {}),
  }),
);
watch(
  [days, () => props.resetKey],
  ([value]) => {
    dayInput.value = value?.toString() ?? '';
  },
  { immediate: true },
);
watch(
  () => props.resetKey,
  () => {
    timeIncomplete.value = false;
  },
);

function pending() {
  emit('pending', { input: props.input, invalid: true });
}
function update(clock: Pick<Time, 'hour' | 'minute' | 'second'> | undefined) {
  const raw = dayInput.value;
  if (timeIncomplete.value || (raw !== '' && !/^-?\d+$/.test(raw))) return pending();
  const whole = raw === '' ? 0n : BigInt(raw) * daySeconds;
  const rest = clock ? BigInt(clock.hour * 3600 + clock.minute * 60 + clock.second) : 0n;
  emit('change', raw || clock ? String(whole + rest) : '');
}
function changeDays(raw: string) {
  dayInput.value = raw;
  update(props.allDay ? undefined : time.value);
}
function incompleteTime() {
  timeIncomplete.value = true;
  pending();
}
function changeTime(next: InputTimeProps<false>['modelValue']) {
  if (!next) return incompleteTime();
  timeIncomplete.value = false;
  update(next);
}
function clear() {
  timeIncomplete.value = false;
  timeReset.value++;
  dayInput.value = '';
  emit('change', '');
}
</script>

<template>
  <UInput
    v-if="substitutionLabel || dormant || disabled || readOnly"
    :ref="bindControl"
    :id="id"
    :model-value="substitutionLabel ?? display"
    :size="size"
    :disabled="Boolean(substitutionLabel || disabled || readOnly)"
    :variant="disabled || readOnly ? 'none' : (variant ?? 'outline')"
    :aria-label="label ?? field.key"
    :ui="{ base: variant === 'none' ? fieldFocusClasses.dormant : fieldFocusClasses.input }"
    class="w-full"
  >
    <template v-if="$slots.trailing" #trailing><slot name="trailing" /></template>
  </UInput>
  <component
    v-else
    :is="orientation ? Fragment : UFieldGroup"
    v-bind="orientation ? {} : { size, class: 'w-full items-stretch' }"
    :ref="orientation ? undefined : bindControl"
  >
    <NumericInput
      :ref="orientation ? bindControl : undefined"
      :id="id"
      :model-value="dayInput"
      :variant="variant"
      :aria-invalid="invalid || undefined"
      :aria-describedby="describedBy"
      :aria-label="uiText('fieldsDurationInDays', label ?? field.key)"
      :placeholder="uiText('fieldsDurationDayShort')"
      :class="allDay ? 'w-full' : 'min-w-0 basis-1/3'"
      @update:model-value="changeDays"
    >
      <template #trailing>
        <span v-if="dayInput" class="text-muted" aria-hidden="true">{{
          uiText('fieldsDurationDayShort')
        }}</span>
        <template v-if="allDay">
          <ClearValueButton
            v-if="!field.required && dayInput !== ''"
            :label="uiText('fieldsClearDuration')"
            @clear="clear"
          />
          <slot v-else name="trailing" />
        </template>
      </template>
    </NumericInput>
    <UInputTime
      v-if="!allDay"
      :key="`${resetKey}:${timeReset}`"
      :model-value="time"
      :variant="variant"
      :locale="labels.locale.value"
      :hour-cycle="24"
      granularity="second"
      :range="false"
      :aria-invalid="invalid || undefined"
      :aria-describedby="describedBy"
      :aria-label="label ?? field.key"
      :ui="{ base: `gap-0 ${fieldFocusClasses.composite}`, segment: 'w-auto min-w-0 px-0' }"
      class="min-w-0 flex-1"
      @update:model-value="changeTime"
    >
      <DateDraftObserver time @incomplete="incompleteTime" />
      <template #trailing>
        <ClearValueButton
          v-if="!field.required && (input !== '' || timeIncomplete)"
          :label="uiText('fieldsClearDuration')"
          @clear="clear"
        />
        <slot v-else name="trailing" />
      </template>
    </UInputTime>
  </component>
</template>
