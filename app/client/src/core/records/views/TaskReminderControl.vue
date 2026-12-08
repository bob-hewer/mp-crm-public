<script setup lang="ts">
import NumericInput from '@core/fields/views/NumericInput.vue';
import {
  computed,
  nextTick,
  onBeforeUnmount,
  onMounted,
  reactive,
  watch,
  ref,
  shallowRef,
  useId,
} from 'vue';
import { Temporal } from 'temporal-polyfill';
import UButton from '@nuxt/ui/components/Button.vue';
import DateEditor from '@core/fields/views/DateEditor.vue';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import type { RecordEnvelope, RecordValues } from '../contracts';
import USelect from '@nuxt/ui/components/Select.vue';
import { effectiveZone } from '@core/fields/handlers/temporal-handler';
import { useLabels } from '@core/i18n/use-labels';
import { requireInjection } from '@core/runtime/injection';
import { recordsPort } from '@core/runtime/ports';
import ErrorState from '@core/ui/ErrorState.vue';
import FieldErrorTooltip from '@core/ui/FieldErrorTooltip.vue';
import { useInlineRecordValidation } from '@core/forms/record-validation';
import { publicErrorDescription } from '@core/ui/notification-diagnostics';
import {
  reminderRuleSchema,
  type ReminderDraft,
  type ReminderRule,
  type TaskReminderState,
} from '../task-reminders';

const props = defineProps<{
  record?: RecordEnvelope;
  values?: RecordValues;
  metadata: ObjectDescriptor;
}>();
const { t, timeZone } = useLabels();
const validation = useInlineRecordValidation(() => 'Task');
const records = requireInjection(recordsPort);
const dirty = ref(false);
const busy = ref(false);
const error = shallowRef<unknown>();
const state = shallowRef<TaskReminderState>();
const root = ref<HTMLElement>();
const errorId = useId();
const errorMessage = computed(() =>
  state.value && error.value ? publicErrorDescription(error.value) : undefined,
);
const zone = ref('UTC');
const draft = defineModel<ReminderDraft[]>('draft');
const rows = ref<ReminderDraft[]>(draft.value ?? []);
const incompleteRows = reactive(new Set<number>());
watch(
  rows,
  (value) => {
    if (dirty.value) error.value = undefined;
    if (!props.record) draft.value = value;
  },
  { deep: true },
);
const emit = defineEmits<{ rules: [value: ReminderRule[] | undefined] }>();
const values = computed(() => props.record?.values ?? props.values ?? {});
let serial = Math.max(0, ...rows.value.map((row) => row.id));

const kinds = computed(() => [
  { value: 'before_start' as const, label: t('reminderStart'), disabled: !hasStart.value },
  {
    value: 'before_end' as const,
    label: t('reminderEnd'),
    disabled: typeof values.value['scheduledEndAt'] !== 'string',
  },
  {
    value: 'before_deadline' as const,
    label: t('taskReminderBeforeDeadline'),
    disabled: Object.hasOwn(values.value, 'dueAt')
      ? typeof values.value['dueAt'] !== 'string'
      : !state.value?.hasDeadline,
  },
]);
const rules = computed<ReminderRule[] | undefined>(() => {
  const result: ReminderRule[] = [];
  for (const row of rows.value) {
    const rule = parse(row);
    if (!rule) return;
    result.push(rule);
  }
  return result;
});

function setIncomplete(id: number, value: boolean) {
  if (value) incompleteRows.add(id);
  else incompleteRows.delete(id);
}
function parse(row: ReminderDraft) {
  if (row.kind === 'at_time' && incompleteRows.has(row.id)) return;
  try {
    const rule =
      row.kind !== 'at_time'
        ? {
            kind: row.kind,
            minutes: row.minutes === '' ? undefined : Number(row.minutes) * row.unit,
          }
        : {
            kind: row.kind,
            runAt:
              row.at === row.original?.at
                ? row.original.runAt
                : Temporal.PlainDateTime.from(row.at)
                    .toZonedDateTime(zone.value, { disambiguation: 'reject' })
                    .toInstant()
                    .toString(),
          };
    return reminderRuleSchema.safeParse(rule).data;
  } catch {
    return undefined;
  }
}
function rowError(row: ReminderDraft) {
  return parse(row) ? undefined : t(row.kind === 'at_time' ? 'invalidDate' : 'invalidValue');
}

function toDraft(rule: ReminderRule): ReminderDraft {
  if (rule.kind !== 'at_time') {
    return {
      id: ++serial,
      kind: rule.kind,
      minutes: String(rule.minutes),
      unit: 1,
      preset:
        rule.kind === 'before_start' && [0, 15, 60].includes(rule.minutes)
          ? String(rule.minutes)
          : 'custom',
      at: '',
    };
  }
  const at = Temporal.Instant.from(rule.runAt)
    .toZonedDateTimeISO(zone.value)
    .toPlainDateTime()
    .toString({ smallestUnit: 'minute' });
  return {
    id: ++serial,
    kind: rule.kind,
    minutes: '15',
    unit: 1,
    preset: 'at_time',
    at,
    original: { at, runAt: rule.runAt },
  };
}

async function edit() {
  if (busy.value) return;
  busy.value = true;

  error.value = undefined;
  state.value = undefined;
  try {
    zone.value = effectiveZone(timeZone.value);
    if (!props.record) return;
    const saved = await records.taskReminders(props.record.id);
    rows.value = saved.rules.map(toDraft);
    state.value = saved;
  } catch (cause) {
    error.value = cause;
  } finally {
    busy.value = false;
  }
}

const hasStart = computed(() => typeof values.value['startAt'] === 'string');
const dateField = computed(() =>
  props.metadata.fields.find((f) => f.resultType === 'datetime' && f.api.read),
);
const options = computed(() => [
  { value: '0', label: t('remindAtStart'), disabled: !hasStart.value },
  { value: '15', label: t('remind15'), disabled: !hasStart.value },
  { value: '60', label: t('remind60'), disabled: !hasStart.value },
  {
    value: 'custom',
    label: t('scheduleRepeatCustom'),
    disabled: kinds.value.every((item) => item.disabled),
  },
  { value: 'at_time', label: t('taskReminderAtTime') },
]);
function choose(row: ReminderDraft, preset: string) {
  row.preset = preset;
  if (preset === 'at_time') row.kind = 'at_time';
  else if (preset === 'custom') {
    if (row.kind === 'at_time')
      row.kind = kinds.value.find((item) => !item.disabled)?.value ?? 'before_deadline';
  } else {
    row.kind = 'before_start';
    row.minutes = preset;
    row.unit = 1;
  }
  dirty.value = true;
}
function add() {
  const row: ReminderDraft = {
    id: ++serial,
    kind: 'at_time',
    minutes: '15',
    at: '',
    preset: 'at_time',
    unit: 1,
  };
  choose(
    row,
    hasStart.value ? '15' : kinds.value.some((item) => !item.disabled) ? 'custom' : 'at_time',
  );
  rows.value.push(row);
}
onMounted(edit);
watch(
  rules,
  () => {
    if (!props.record) emit('rules', rules.value);
    else if (dirty.value && rules.value) void save();
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  if (props.record || !incompleteRows.size) return;
  incompleteRows.clear();
  emit('rules', rules.value);
});

async function save() {
  if (!props.record || !state.value || !rules.value || busy.value) return;
  const focused = document.activeElement;
  busy.value = true;
  error.value = undefined;
  try {
    state.value = await records.saveTaskReminders(
      props.record.id,
      state.value.revision,
      rules.value,
    );
    validation.accepted('reminders');
    dirty.value = false;
  } catch (cause) {
    validation.report(cause, 'reminders');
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
</script>

<template>
  <section ref="root" class="grid w-full gap-2" :aria-label="t('taskReminders')">
    <ErrorState v-if="error && !state" :error="error" @retry="edit" />
    <FieldErrorTooltip :error="errorMessage" :error-id="errorId" :target="root" interactive>
      <template #actions>
        <UButton
          type="button"
          color="neutral"
          variant="link"
          size="xs"
          class="p-0 text-white underline hover:text-white"
          :disabled="busy"
          data-retry-task-reminders
          @click="save"
          >{{ t('retry') }}</UButton
        >
      </template>
    </FieldErrorTooltip>
    <div class="flex items-center gap-1 text-sm text-highlighted">
      <span>{{ t('taskReminders') }}</span>
      <UButton
        size="xs"
        type="button"
        icon="i-tabler-plus"
        variant="ghost"
        :disabled="(!!record && !state) || busy || rows.length >= 10"
        :aria-label="t('taskReminderAdd')"
        :aria-invalid="errorMessage ? true : undefined"
        :aria-describedby="errorMessage ? errorId : undefined"
        @click="add"
      />
    </div>
    <fieldset v-for="row in rows" :key="row.id" class="grid gap-1" :disabled="busy">
      <div class="flex items-center gap-1">
        <USelect
          class="min-w-0 flex-1"
          :items="options"
          :model-value="row.preset"
          :aria-label="t('taskReminderMode')"
          :aria-invalid="errorMessage ? true : undefined"
          :aria-describedby="errorMessage ? errorId : undefined"
          @update:model-value="choose(row, $event)"
        />
        <UButton
          type="button"
          icon="i-tabler-x"
          variant="ghost"
          :aria-label="t('taskReminderRemove')"
          @click="
            rows = rows.filter((item) => item.id !== row.id);
            dirty = true;
          "
        />
      </div>
      <div v-if="row.preset === 'custom'" class="grid grid-cols-[minmax(3rem,1fr)_1fr_2fr] gap-1">
        <FieldErrorTooltip v-slot="{ invalid, describedBy }" :error="rowError(row)">
          <NumericInput
            v-model="row.minutes"
            min="0"
            :max="43200 / row.unit"
            :aria-label="t('taskReminderMinutes')"
            :aria-invalid="invalid || Boolean(errorMessage) || undefined"
            :aria-describedby="describedBy ?? (errorMessage ? errorId : undefined)"
            @update:model-value="dirty = true"
          />
        </FieldErrorTooltip>
        <USelect
          v-model="row.unit"
          :items="[
            { value: 1, label: t('taskReminderMin') },
            { value: 60, label: t('reminderHours') },
            { value: 1440, label: t('taskRepeatUnit_day') },
          ]"
          :aria-label="t('taskRepeatUnit')"
          :aria-invalid="errorMessage ? true : undefined"
          :aria-describedby="errorMessage ? errorId : undefined"
          @update:model-value="dirty = true"
        />
        <USelect
          v-if="row.kind !== 'at_time'"
          v-model="row.kind"
          :items="kinds"
          :aria-label="t('taskReminderMode')"
          :aria-invalid="errorMessage ? true : undefined"
          :aria-describedby="errorMessage ? errorId : undefined"
          @update:model-value="dirty = true"
        />
      </div>
      <FieldErrorTooltip
        v-if="row.preset === 'at_time' && dateField"
        v-slot="{ invalid, describedBy }"
        :error="rowError(row)"
      >
        <DateEditor
          :field="dateField"
          :input="row.at"
          :label="t('taskReminderAtTime')"
          :invalid="invalid || Boolean(errorMessage)"
          :described-by="describedBy ?? (errorMessage ? errorId : undefined)"
          @incomplete="setIncomplete(row.id, $event)"
          @change="
            row.at = String($event);
            dirty = true;
          "
        />
      </FieldErrorTooltip>
    </fieldset>
  </section>
</template>
