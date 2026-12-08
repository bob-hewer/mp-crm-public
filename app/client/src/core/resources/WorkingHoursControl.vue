<script setup lang="ts">
import { translateUi, useUiText } from '@core/i18n/ui-text';
import { computed, inject, nextTick, ref } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import UInputTime from '@nuxt/ui/components/InputTime.vue';
import UFieldGroup from '@nuxt/ui/components/FieldGroup.vue';
import UBadge from '@nuxt/ui/components/Badge.vue';
import { parseTime } from '@internationalized/date';
import { fieldFocusClasses } from '@core/fields/field-theme';
import FieldTheme from '@core/fields/FieldTheme.vue';
import { identicalDays, readWeek, writeWeek, type WorkingRange } from './working-hours';
import { recordValidationContext } from '@core/forms/record-validation';
import { publicErrorDescription } from '@core/ui/notification-diagnostics';
import FieldErrorTooltip from '@core/ui/FieldErrorTooltip.vue';
import { useLabels } from '@core/i18n/use-labels';
const uiText = useUiText();

const props = defineProps<{
  value: unknown;
  disabled?: boolean;
  error?: string;
  save: (values: string[]) => boolean | Promise<boolean>;
}>();
const { t } = useLabels();
const validation = inject(recordValidationContext, undefined);
const days = computed(() => [
  translateUi('resourcesMonday'),
  translateUi('resourcesTuesday'),
  translateUi('resourcesWednesday'),
  translateUi('resourcesThursday'),
  translateUi('resourcesFriday'),
  translateUi('resourcesSaturday'),
  translateUi('resourcesSunday'),
]);
const modes = [
  {
    value: 'unlimited',
    get label() {
      return translateUi('resourcesAroundTheClock');
    },
  },
  {
    value: 'daily',
    get label() {
      return translateUi('resourcesEveryDay');
    },
  },
  {
    value: 'weekly',
    get label() {
      return translateUi('resourcesByDayOfWeek');
    },
  },
] as const;
type Mode = (typeof modes)[number]['value'];
const open = ref(false);
const busy = ref(false);
const saveError = ref('');
const modalBody = ref<HTMLElement>();
const mode = ref<Mode>('unlimited');
const week = ref<WorkingRange[][]>([]);
const daily = ref<WorkingRange[]>([]);
const stored = computed(() => readWeek(props.value));
const format = (ranges: WorkingRange[]) =>
  ranges.map((r) => r.start + '–' + (r.end === '00:00' ? '24:00' : r.end)).join(', ');
const summary = computed(() => {
  const data = stored.value;
  if (!data.some((r) => r.length)) return translateUi('resourcesAroundTheClock');
  if (identicalDays(data)) return translateUi('resourcesDaily') + format(data[0]!);
  return (
    translateUi('resourcesByDayOfWeekLabel') +
    data.filter((r) => r.length).length +
    translateUi('resourcesOf7')
  );
});
function start() {
  saveError.value = '';
  week.value = readWeek(props.value);
  daily.value = (week.value.find((r) => r.length) ?? [{ start: '09:00', end: '18:00' }]).map(
    (r) => ({ ...r }),
  );
  mode.value = !week.value.some((r) => r.length)
    ? 'unlimited'
    : identicalDays(week.value)
      ? 'daily'
      : 'weekly';
  open.value = true;
}
function changeMode(next: Mode) {
  if (next === 'weekly' && (mode.value === 'daily' || !week.value.some((r) => r.length)))
    week.value = days.value.map(() => daily.value.map((r) => ({ ...r })));
  mode.value = next;
}
const rows = computed(() => (mode.value === 'daily' ? [daily.value] : week.value));
const intervalMessage = translateUi('resourcesEnterTheStartAndEndOfAt');
function rangeError(range: WorkingRange) {
  return !range.start || !range.end || (range.start === range.end && range.start !== '00:00')
    ? intervalMessage
    : undefined;
}
function parseClock(value: string) {
  return value ? parseTime(value) : undefined;
}
const invalid = computed(
  () =>
    mode.value !== 'unlimited' &&
    (!rows.value.some((r) => r.length) ||
      rows.value.some((ranges) => ranges.some((range) => rangeError(range)))),
);
async function apply() {
  if (invalid.value || busy.value) return;
  busy.value = true;
  validation?.clear('workingHours');
  try {
    const values =
      mode.value === 'unlimited'
        ? []
        : writeWeek(mode.value === 'daily' ? days.value.map(() => daily.value) : week.value);
    if (await props.save(values)) {
      saveError.value = '';
      open.value = false;
    } else saveError.value = t('inlineSaveFailed');
  } catch (reason) {
    validation?.report(reason, 'workingHours');
    saveError.value = validation?.issues.workingHours || publicErrorDescription(reason);
  } finally {
    busy.value = false;
    if (saveError.value) {
      await nextTick();
      modalBody.value?.querySelector<HTMLElement>('[role="combobox"]')?.focus();
    }
  }
}
</script>
<template>
  <FieldTheme size="sm">
    <FieldErrorTooltip
      v-slot="{ invalid: triggerInvalid, describedBy }"
      :error="props.error || validation?.issues.workingHours"
    >
      <UButton
        type="button"
        color="neutral"
        variant="ghost"
        size="sm"
        class="max-w-full justify-start text-left"
        :aria-label="uiText('resourcesWorkingHoursLabel') + summary"
        :aria-invalid="triggerInvalid || undefined"
        :aria-describedby="describedBy"
        @click="start"
        >{{ summary }}</UButton
      >
    </FieldErrorTooltip>
    <UModal
      v-model:open="open"
      :title="uiText('resourcesWorkingHours')"
      :dismissible="!busy"
      :ui="{ content: 'sm:max-w-xl' }"
    >
      <template #body>
        <div ref="modalBody">
          <FieldErrorTooltip
            v-slot="{ invalid: modeInvalid, describedBy }"
            :error="
              saveError ||
              (mode !== 'unlimited' && !rows.some((ranges) => ranges.length)
                ? intervalMessage
                : undefined)
            "
          >
            <UBadge v-if="disabled" color="neutral" variant="subtle">
              {{ modes.find((item) => item.value === mode)?.label }}
            </UBadge>
            <USelect
              v-else
              :aria-label="uiText('resourcesWorkingHoursMode')"
              :items="[...modes]"
              :model-value="mode"
              :disabled="disabled || busy"
              :aria-invalid="modeInvalid || undefined"
              :aria-describedby="describedBy"
              @update:model-value="changeMode"
            />
          </FieldErrorTooltip>
          <div v-if="mode !== 'unlimited'" class="mt-3 divide-y divide-default">
            <div
              v-for="(ranges, day) in rows"
              :key="day"
              class="grid items-start gap-2 py-2 sm:grid-cols-[8rem_1fr]"
            >
              <span class="pt-1 text-sm font-medium">{{
                mode === 'daily' ? uiText('resourcesEveryDay') : days[day]
              }}</span>
              <div class="grid gap-1">
                <span v-if="!ranges.length" class="text-sm text-muted">{{
                  uiText('resourcesDayOff')
                }}</span>
                <div v-for="(range, index) in ranges" :key="index" class="flex items-center gap-1">
                  <span v-if="disabled" class="text-sm">{{ format([range]) }}</span>
                  <FieldErrorTooltip
                    v-else
                    v-slot="{ invalid: rangeInvalid, describedBy }"
                    :error="rangeError(range)"
                  >
                    <UFieldGroup size="sm" class="items-stretch">
                      <UInputTime
                        :model-value="parseClock(range.start)"
                        :aria-label="uiText('resourcesIntervalStart')"
                        :aria-invalid="rangeInvalid || undefined"
                        :aria-describedby="describedBy"
                        :hour-cycle="24"
                        granularity="minute"
                        :ui="{ base: fieldFocusClasses.composite, segment: 'w-auto px-0' }"
                        :disabled="busy"
                        @update:model-value="range.start = $event?.toString().slice(0, 5) ?? ''"
                      />
                      <UInputTime
                        :model-value="parseClock(range.end)"
                        :aria-label="uiText('resourcesIntervalEnd')"
                        :aria-invalid="rangeInvalid || undefined"
                        :aria-describedby="describedBy"
                        :hour-cycle="24"
                        granularity="minute"
                        :ui="{ base: fieldFocusClasses.composite, segment: 'w-auto px-0' }"
                        :disabled="busy"
                        @update:model-value="range.end = $event?.toString().slice(0, 5) ?? ''"
                      />
                      <UButton
                        type="button"
                        color="neutral"
                        variant="outline"
                        icon="i-tabler-x"
                        :aria-label="uiText('resourcesRemoveInterval')"
                        :disabled="busy"
                        @click="ranges.splice(index, 1)"
                      />
                    </UFieldGroup>
                  </FieldErrorTooltip>
                  <UBadge
                    v-if="range.end && range.end <= range.start"
                    color="neutral"
                    variant="subtle"
                    size="sm"
                    >{{ uiText('resources1Day') }}</UBadge
                  >
                </div>
                <UButton
                  v-if="!disabled"
                  size="xs"
                  class="justify-self-start"
                  variant="ghost"
                  color="neutral"
                  icon="i-tabler-plus"
                  :disabled="busy"
                  @click="
                    ranges.push({
                      start: ranges.length ? '' : '09:00',
                      end: ranges.length ? '' : '18:00',
                    })
                  "
                  >{{ uiText('resourcesInterval') }}</UButton
                >
              </div>
            </div>
          </div>
        </div>
      </template>
      <template #footer
        ><UButton variant="ghost" color="neutral" :disabled="busy" @click="open = false">{{
          disabled ? uiText('close') : uiText('cancel')
        }}</UButton
        ><UButton v-if="!disabled" :disabled="invalid || busy" :loading="busy" @click="apply">{{
          uiText('apply')
        }}</UButton></template
      >
    </UModal>
  </FieldTheme>
</template>
