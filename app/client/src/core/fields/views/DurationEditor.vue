<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { computed } from 'vue';
import DormantTemporalInput from './DormantTemporalInput.vue';
import { useDormantControl } from '../use-dormant-control';
import UInput from '@nuxt/ui/components/Input.vue';
import UInputTime, { type InputTimeProps } from '@nuxt/ui/components/InputTime.vue';
import { Time } from '@internationalized/date';
import ClearValueButton from '@core/ui/ClearValueButton.vue';
import { useControlFocus } from '@core/ui/use-control-focus';
import { useLabels } from '@core/i18n/use-labels';
import type { ControlProps } from './control-props';
const uiText = useUiText();
const props = defineProps<ControlProps>();
const { bind: control } = useDormantControl(() => props.dormant);
const emit = defineEmits<{ change: [value: string | boolean] }>();
const labels = useLabels();
const controls = useControlFocus(
  () => Boolean(props.quiet),
  () => props.variant,
);
const seconds = computed(() => {
  const raw = String(props.input).trim();
  if (!raw) return undefined;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
});
const days = computed(() =>
  seconds.value === undefined ? undefined : Math.floor(seconds.value / 86400),
);
const dayUnit = computed(
  () =>
    new Intl.NumberFormat(labels.locale.value, {
      style: 'unit',
      unit: 'day',
      unitDisplay: 'short',
    })
      .formatToParts(days.value ?? 0)
      .find((part) => part.type === 'unit')?.value ?? labels.t('fieldsDurationDayShort'),
);
const time = computed(() =>
  seconds.value === undefined
    ? undefined
    : new Time(
        Math.floor((seconds.value % 86400) / 3600),
        Math.floor((seconds.value % 3600) / 60),
        seconds.value % 60,
      ),
);
function updateDays(raw: string | number) {
  if (String(raw).trim() === '') {
    emit('change', '');
    return;
  }
  const count = Number(raw);
  emit('change', String(Number.isFinite(count) ? Math.trunc(count) * 86400 : raw));
}
function updateTime(next: InputTimeProps<false>['modelValue']) {
  emit('change', next == null ? '' : String(next.hour * 3600 + next.minute * 60 + next.second));
}
function focus(event: FocusEvent) {
  if (event.target instanceof Element && event.target.closest('[data-slot="segment"]'))
    controls.focus('duration');
}
</script>

<template>
  <UInput
    v-if="substitutionLabel"
    size="md"
    :model-value="substitutionLabel"
    disabled
    class="field-input-control"
    :data-quiet="quiet ? 'true' : undefined"
  />
  <UInput
    v-else-if="allDay"
    :key="`days-${resetKey}`"
    :id="id"
    size="md"
    class="field-input-control"
    :data-quiet="quiet ? 'true' : undefined"
    :aria-invalid="invalid || undefined"
    :aria-describedby="describedBy"
    type="number"
    inputmode="numeric"
    :min="0"
    :step="1"
    :variant="controls.variant('duration')"
    :ui="{ base: $slots['actions-start'] ? 'pe-16' : 'pe-9' }"
    :model-value="days === undefined ? '' : String(days)"
    :disabled="disabled"
    :aria-label="uiText('fieldsDurationInDays', label ?? field.key)"
    @focus="controls.focus('duration')"
    @blur="controls.blur('duration', $event)"
    @update:model-value="updateDays"
  >
    <template #default="{ ui }">
      <span
        v-if="seconds !== undefined || controls.isActive('duration')"
        :class="
          ui.base({
            class:
              'pointer-events-none absolute inset-y-0 start-0 flex w-auto items-center gap-1 bg-transparent pe-0 ring-0',
          })
        "
        aria-hidden="true"
      >
        <span class="invisible whitespace-pre" data-duration-number>{{
          days === undefined ? '' : String(days)
        }}</span>
        <span class="text-muted" data-duration-unit>{{ dayUnit }}</span>
      </span>
    </template>
    <template #trailing>
      <slot name="actions-start" />
      <slot v-if="!controls.isActive('duration')" name="trailing" />
      <ClearValueButton
        v-else
        data-control-action="duration"
        :disabled="disabled"
        :label="uiText('fieldsClearDuration')"
        @blur="controls.blur('duration', $event)"
        @clear="emit('change', '')"
      />
    </template>
  </UInput>
  <component
    :is="dormant ? DormantTemporalInput : UInputTime"
    :ref="control"
    v-bind="dormant ? { timeOnly: true } : {}"
    v-else
    :key="`time-${resetKey}`"
    :id="id"
    size="md"
    class="field-temporal-control w-full min-w-0"
    :data-quiet="quiet ? 'true' : undefined"
    :aria-invalid="invalid || undefined"
    :aria-describedby="describedBy"
    :variant="controls.variant('duration')"
    :ui="{
      base: `gap-0 ${$slots['actions-start'] ? 'pe-16' : 'pe-9'}`,
      segment: `px-0 min-w-[2ch] not-data-[segment=literal]:w-auto data-[segment=literal]:min-w-0 ${!time && !controls.isActive('duration') ? 'opacity-0' : ''}`,
    }"
    :model-value="time"
    :range="false"
    :locale="labels.locale.value"
    :hour-cycle="24"
    granularity="minute"
    :disabled="disabled"
    :aria-label="label ?? field.key"
    @focusin="focus"
    @focusout="controls.blur('duration', $event)"
    @update:model-value="updateTime"
  >
    <template #trailing>
      <slot name="actions-start" />
      <slot v-if="!controls.isActive('duration')" name="trailing" />
      <ClearValueButton
        v-else
        data-control-action="duration"
        :disabled="disabled"
        :label="uiText('fieldsClearDuration')"
        @blur="controls.blur('duration', $event)"
        @clear="emit('change', '')"
      />
    </template>
  </component>
</template>
