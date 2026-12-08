<script setup lang="ts">
import UFormField from '@nuxt/ui/components/FormField.vue';
import NumericInput from '@core/fields/views/NumericInput.vue';
import { computed, nextTick, ref, shallowRef, watch } from 'vue';
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import UButton from '@nuxt/ui/components/Button.vue';
import DateEditor from '@core/fields/views/DateEditor.vue';
import { configuredFieldDescriptor } from '@core/fields/configured-field';
import UDropdownMenu from '@nuxt/ui/components/DropdownMenu.vue';
import { Temporal } from 'temporal-polyfill';
import USelect from '@nuxt/ui/components/Select.vue';
import { effectiveZone } from '@core/fields/handlers/temporal-handler';
import { useLabels } from '@core/i18n/use-labels';
import { requireInjection } from '@core/runtime/injection';
import { recordsPort } from '@core/runtime/ports';
import FieldErrorTooltip from '@core/ui/FieldErrorTooltip.vue';
import { useInlineRecordValidation } from '@core/forms/record-validation';
import { publicErrorDescription } from '@core/ui/notification-diagnostics';
import type { RecordEnvelope } from '../contracts';
import { repeatUnits, taskRepeatRuleSchema, type TaskRepeatRule } from '../task-repeat';

const props = defineProps<{ record: RecordEnvelope; modelRevision: string; disabled: boolean }>();
const { t, locale, timeZone } = useLabels();
const recordValidation = useInlineRecordValidation(() => 'Task');
const records = requireInjection(recordsPort);
const cache = useQueryClient();
const key = computed(() => ['task-repeat', props.record.id, props.record.version] as const);
const repeat = useQuery({
  queryKey: key,
  queryFn: ({ signal }) => records.taskRepeat(props.record.id, signal),
  retry: false,
});
const open = ref(false);
const busy = ref(false);
const error = shallowRef<unknown>();
const errorMessage = computed(() =>
  error.value ? publicErrorDescription(error.value) : undefined,
);
const attempted = shallowRef<{ rule: TaskRepeatRule | null; close: boolean }>();
const base = shallowRef<{
  version: number;
  token: string | null;
  timeZone: string;
  dated: boolean;
}>();
const unit = ref<(typeof repeatUnits)[number]>('day');
const monthPosition = ref<number | null>();
const interval = ref('1');
const weekdays = ref<number[]>([]);
const until = ref('');
const untilIncomplete = ref(false);
const untilField = configuredFieldDescriptor('repeatUntil', { type: 'date' });
const units = computed(() =>
  repeatUnits.map((value) => ({ value, label: t(`taskRepeatUnit_${value}`) })),
);
const days = computed(() => {
  const formatter = new Intl.DateTimeFormat(locale.value, { weekday: 'short', timeZone: 'UTC' });
  const full = new Intl.DateTimeFormat(locale.value, { weekday: 'long', timeZone: 'UTC' });
  return Array.from({ length: 7 }, (_, value) => {
    const day = new Date(Date.UTC(2024, 0, 1 + value));
    return { value, label: formatter.format(day), name: full.format(day) };
  });
});
const validation = computed(() => {
  if (!base.value) return;
  const common = { timeZone: base.value.timeZone, until: until.value || null };
  return taskRepeatRuleSchema.safeParse(
    base.value.dated
      ? {
          ...common,
          mode: 'scheduled',
          unit: unit.value,
          interval: Number(interval.value),
          ...(unit.value === 'month' && monthPosition.value
            ? { monthPosition: monthPosition.value }
            : {}),
          weekdays: unit.value === 'week' ? weekdays.value : [],
        }
      : { ...common, mode: 'after_completion' },
  );
});
const draft = computed(() => (untilIncomplete.value ? undefined : validation.value?.data));
const intervalError = computed(() =>
  validation.value?.error?.issues.some((issue) => issue.path[0] === 'interval')
    ? t('invalidValue')
    : undefined,
);
const untilError = computed(() =>
  untilIncomplete.value ||
  validation.value?.error?.issues.some((issue) => issue.path[0] === 'until')
    ? t('invalidDate')
    : undefined,
);

let lastDraft: string | undefined;
async function editRepeat(custom = true) {
  if (busy.value || props.disabled) return;
  error.value = undefined;
  attempted.value = undefined;
  busy.value = true;
  open.value = custom;
  base.value = undefined;
  try {
    const version = props.record.version;
    const result = await repeat.refetch({ throwOnError: true });
    if (version !== props.record.version || !result.data?.canConfigure) return;
    const rule = result.data.rule;
    base.value = {
      version,
      token: result.data.token,
      timeZone: rule?.timeZone ?? effectiveZone(timeZone.value),
      dated: typeof props.record.values['dueAt'] === 'string',
    };
    unit.value = rule?.mode === 'scheduled' ? rule.unit : 'day';
    monthPosition.value = rule?.mode === 'scheduled' ? rule.monthPosition : undefined;
    interval.value = String(rule?.mode === 'scheduled' ? rule.interval : 1);
    weekdays.value = rule?.mode === 'scheduled' ? [...rule.weekdays] : [];
    until.value = rule?.until ?? '';
    lastDraft = JSON.stringify(draft.value);
  } catch (cause) {
    error.value = cause;
  } finally {
    busy.value = false;
  }
}

function toggleWeekday(value: number) {
  weekdays.value = weekdays.value.includes(value)
    ? weekdays.value.filter((day) => day !== value)
    : [...weekdays.value, value].sort((a, b) => a - b);
}

async function save(rule: TaskRepeatRule | null, close = true) {
  if (!base.value || busy.value || props.disabled) return;
  const queryKey = key.value;
  const { id } = props.record;
  const focused = document.activeElement;
  busy.value = true;
  error.value = undefined;
  attempted.value = { rule, close };
  try {
    const result = await records.configureTaskRepeat(id, {
      expectedVersion: base.value.version,
      modelRevision: props.modelRevision,
      token: base.value.token,
      rule,
    });
    cache.setQueryData(queryKey, result);
    recordValidation.accepted('repeat');
    base.value = { ...base.value, token: result.token, version: props.record.version };
    if (close) open.value = false;
  } catch (cause) {
    recordValidation.report(cause, 'repeat');
    error.value = cause;
  } finally {
    busy.value = false;
    await nextTick();
    if (
      focused instanceof HTMLElement &&
      focused.isConnected &&
      document.activeElement === document.body
    )
      focused.focus({ preventScroll: true });
  }
}
watch(draft, (next) => {
  error.value = undefined;
  if (open.value && !busy.value && next && JSON.stringify(next) !== lastDraft) {
    lastDraft = JSON.stringify(next);
    void save(next, false);
  }
});
function retry() {
  const pending = attempted.value;
  if (pending) void save(pending.rule, pending.close);
  else void editRepeat();
}
const presets = computed(() => {
  const due = props.record.values['dueAt'];
  const zone = repeat.data.value?.rule?.timeZone ?? effectiveZone(timeZone.value);
  const common = { timeZone: zone, until: null };
  const options: { label: string; rule: TaskRepeatRule | null }[] = [
    { label: t('scheduleRepeatNone'), rule: null },
  ];
  if (typeof due === 'string') {
    const day = Temporal.Instant.from(due).toZonedDateTimeISO(zone);
    const weekday = day.toLocaleString(locale.value, { weekday: 'long' });
    const position = Math.ceil(day.day / 7);
    const scheduled = (
      label: string,
      unit: (typeof repeatUnits)[number],
      weekdays: number[] = [],
      monthPosition?: number,
    ) =>
      options.push({
        label,
        rule: {
          ...common,
          mode: 'scheduled',
          unit,
          interval: 1,
          weekdays,
          ...(monthPosition ? { monthPosition } : {}),
        },
      });
    scheduled(t('scheduleRepeatDaily'), 'day');
    scheduled(t('scheduleRepeatWeekly') + ' · ' + weekday, 'week', [day.dayOfWeek - 1]);
    scheduled(
      t('scheduleRepeatMonthly') + ' · ' + position + ' · ' + weekday,
      'month',
      [],
      position,
    );
    if (day.day + 7 > day.daysInMonth)
      scheduled(t('scheduleRepeatLast') + ' · ' + weekday, 'month', [], -1);
    scheduled(
      t('scheduleRepeatYearly') +
        ' · ' +
        day.toLocaleString(locale.value, { day: 'numeric', month: 'long' }),
      'year',
    );
    scheduled(t('scheduleRepeatWorkdays'), 'week', [0, 1, 2, 3, 4]);
  } else
    options.push({
      label: t('scheduleRepeatOnCompletion'),
      rule: { ...common, mode: 'after_completion' },
    });
  return options;
});
function matches(rule: TaskRepeatRule | null) {
  const current = repeat.data.value?.rule;
  if (!current || !rule) return !current && !rule;
  if (current.mode !== rule.mode || current.until) return false;
  return (
    current.mode === 'after_completion' ||
    (rule.mode === 'scheduled' &&
      current.unit === rule.unit &&
      current.interval === 1 &&
      (current.monthPosition ?? null) === (rule.monthPosition ?? null) &&
      current.weekdays.join() === rule.weekdays.join())
  );
}
async function applyPreset(rule: TaskRepeatRule | null) {
  await editRepeat(false);
  if (base.value) {
    if (rule) {
      unit.value = rule.mode === 'scheduled' ? rule.unit : 'day';
      monthPosition.value = rule.mode === 'scheduled' ? rule.monthPosition : undefined;
      interval.value = String(rule.mode === 'scheduled' ? rule.interval : 1);
      weekdays.value = rule.mode === 'scheduled' ? [...rule.weekdays] : [];
      until.value = rule.until ?? '';
      lastDraft = JSON.stringify(draft.value);
    }
    await save(rule);
  }
  if (error.value) open.value = true;
}
const presetItems = computed(() => [
  ...presets.value.map((item) => ({ label: item.label, onSelect: () => applyPreset(item.rule) })),
  { label: t('scheduleRepeatCustom'), onSelect: () => editRepeat() },
]);
</script>

<template>
  <FieldErrorTooltip :error="errorMessage" interactive>
    <template #default="{ invalid: saveInvalid, describedBy: saveDescription }">
      <UDropdownMenu :items="presetItems">
        <UButton
          size="sm"
          icon="i-tabler-repeat"
          color="neutral"
          variant="ghost"
          trailing-icon="i-tabler-chevron-down"
          :aria-invalid="saveInvalid || undefined"
          :aria-describedby="saveDescription"
          :disabled="
            disabled || busy || repeat.isPending.value || repeat.data.value?.canConfigure === false
          "
        >
          {{ presets.find((item) => matches(item.rule))?.label ?? t('scheduleRepeatCustom') }}
        </UButton>
      </UDropdownMenu>
      <section v-if="open" class="w-full">
        <form class="grid gap-4" novalidate @submit.prevent="draft && save(draft)">
          <fieldset v-if="base" :disabled="busy" class="grid gap-3">
            <div v-if="base.dated" class="grid grid-cols-2 gap-3">
              <UFormField :label="t('taskRepeatInterval')">
                <FieldErrorTooltip v-slot="{ invalid, describedBy }" :error="intervalError">
                  <NumericInput
                    v-model="interval"
                    min="1"
                    max="10000"
                    required
                    class="w-full"
                    :aria-invalid="invalid || saveInvalid || undefined"
                    :aria-describedby="describedBy ?? saveDescription"
                  />
                </FieldErrorTooltip>
              </UFormField>
              <UFormField :label="t('taskRepeatUnit')">
                <USelect
                  v-model="unit"
                  :items="units"
                  class="w-full"
                  :aria-invalid="saveInvalid || undefined"
                  :aria-describedby="saveDescription"
                />
              </UFormField>
            </div>
            <div v-else class="text-sm">{{ t('taskRepeatAfterCompletion') }}</div>
            <fieldset v-if="base.dated && unit === 'week'" class="space-y-2">
              <legend class="text-sm font-medium">{{ t('taskRepeatWeekdays') }}</legend>
              <div class="flex flex-wrap gap-1">
                <UButton
                  v-for="day in days"
                  :key="day.value"
                  type="button"
                  size="xs"
                  :color="weekdays.includes(day.value) ? 'primary' : 'neutral'"
                  variant="soft"
                  :aria-label="day.name"
                  :aria-pressed="weekdays.includes(day.value)"
                  :aria-invalid="saveInvalid || undefined"
                  :aria-describedby="saveDescription"
                  @click="toggleWeekday(day.value)"
                  >{{ day.label }}</UButton
                >
              </div>
            </fieldset>
            <UFormField :label="t('taskRepeatUntil')">
              <FieldErrorTooltip v-slot="{ invalid, describedBy }" :error="untilError">
                <DateEditor
                  :field="untilField"
                  :input="until"
                  :label="t('taskRepeatUntil')"
                  size="sm"
                  class="w-full"
                  :invalid="invalid || saveInvalid"
                  :described-by="describedBy ?? saveDescription"
                  @change="until = String($event)"
                  @incomplete="untilIncomplete = $event"
                />
              </FieldErrorTooltip>
            </UFormField>
            <div class="flex flex-wrap items-center justify-between gap-2">
              <UButton
                v-if="base.token"
                type="button"
                color="neutral"
                variant="ghost"
                :disabled="busy"
                @click="save(null)"
              >
                {{ t('taskRepeatDisable') }}
              </UButton>
              <div class="ml-auto flex gap-2">
                <UButton
                  type="button"
                  color="neutral"
                  variant="ghost"
                  :disabled="busy"
                  @click="open = false"
                  >{{ t('close') }}</UButton
                >
              </div>
            </div>
          </fieldset>
          <span v-else-if="busy" role="status" class="text-muted">{{ t('loading') }}</span>
        </form>
      </section>
    </template>
    <template #actions>
      <UButton
        type="button"
        color="neutral"
        variant="link"
        size="xs"
        class="p-0 text-white underline hover:text-white"
        :disabled="disabled || busy"
        data-retry-task-repeat
        @click="retry"
        >{{ t('retry') }}</UButton
      >
    </template>
  </FieldErrorTooltip>
</template>
