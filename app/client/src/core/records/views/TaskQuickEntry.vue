<script setup lang="ts">
import UFormField from '@nuxt/ui/components/FormField.vue';
import { translateUi, useUiText } from '@core/i18n/ui-text';
import {
  computed,
  inject,
  provide,
  defineAsyncComponent,
  nextTick,
  onMounted,
  ref,
  watch,
} from 'vue';
import { routerKey } from 'vue-router';
import { Temporal } from 'temporal-polyfill';
import UButton from '@nuxt/ui/components/Button.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import UTooltip from '@nuxt/ui/components/Tooltip.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import TaskSchedulePopover from './TaskSchedulePopover.vue';
import TaskReminderControl from './TaskReminderControl.vue';
import TaskEntryType from './TaskEntryType.vue';
import type { ReminderDraft, ReminderRule } from '../task-reminders';
import DurationEditor from '@core/fields/views/DurationEditor.vue';
import { enumOptions } from '@core/fields/handlers/enum-handler';
import { calendarCreateValues } from '@core/presentation/calendar/event-projection';
import OptionPillMenu from '@core/ui/OptionPillMenu.vue';
import { taskCreationList } from '@core/layouts/task-field-scopes';
import {
  creationChoices,
  creationDefaults,
  outsideTextFilter,
  violatesFiniteFilter,
} from '@core/filters/creation-context';
import { fieldRuleContext } from '@core/forms/field-rule-context';
import { fieldRuleState } from '@core/filters/field-rules';
import { sharedTagRelation } from '../tags';
import { recordTitle } from '../record-title';
import { taskRowDates } from '../task-row-dates';
import { useQueryClient } from '@tanstack/vue-query';
import type { Filter, RecordEnvelope, RecordValues } from '../contracts';
import { effectiveZone } from '@core/fields/handlers/temporal-handler';
import { responseCommitIds } from '@core/http/commit-receipts';
import { createCommandKey } from '@core/http/idempotency-key';
import { useLabels } from '@core/i18n/use-labels';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import { invalidateRecords } from '@core/query/invalidation';
import type { RecordReference } from '@core/relations/contracts';
import { recordDetailRoute, taskObjectKey } from '@core/routing/routes';
import { requireInjection } from '@core/runtime/injection';
import TaskCreationLayoutSettings from './TaskCreationLayoutSettings.vue';
import { layoutEditorPort, recordsPort, relationsPort } from '@core/runtime/ports';
import { useRecordValidation, recordValidationContext } from '@core/forms/record-validation';
import { useNotifications } from '@core/ui/use-notifications';
const uiText = useUiText();

const RecordTagRow = defineAsyncComponent(() => import('./RecordTagRow.vue'));
const props = defineProps<{
  metadata: ObjectDescriptor;
  filters?: Filter[];
  listId?: string;
  parentId?: string;
  crmObject?: string;
  startOpen?: boolean;
  lists?: RecordEnvelope[];
  context?: RecordReference;
  tag?: RecordEnvelope;
  boardEntry?: { boardId: string; stageId: string; types: { id: string; name: string }[] };
  assigneeId?: string;
  typeOwnerId?: string;
}>();
const emit = defineEmits<{ created: [] }>();
const editor = inject(layoutEditorPort, undefined);
const relations = inject(relationsPort, undefined);
const router = inject(routerKey, undefined);
const api = requireInjection(recordsPort);
const cache = useQueryClient();
const labels = useLabels();
const notices = useNotifications();
const validation = useRecordValidation(() => props.metadata.key);
provide(recordValidationContext, validation);
const title = ref('');
const creating = ref(false);
const expanded = ref(false);
const form = ref<HTMLFormElement>();
const schedule = ref<RecordValues>({});
const scheduleInvalid = ref(false);
const reminderDraft = ref<ReminderDraft[]>([]);
const reminderRules = ref<ReminderRule[] | undefined>([]);
const durationField = computed(() =>
  props.metadata.fields.find((field) => field.key === 'duration' && writable(field.key)),
);
function setDuration(input: string | boolean) {
  const duration = input === '' ? null : Number(input);
  const values = { ...schedule.value, duration };
  const spec = calendar.value;
  if (
    spec.enabled &&
    spec.endField &&
    typeof duration === 'number' &&
    typeof schedule.value[spec.startField] === 'string'
  ) {
    const start = Temporal.Instant.from(String(schedule.value[spec.startField]));
    schedule.value = { ...values, [spec.endField]: start.add({ seconds: duration }).toString() };
  } else schedule.value = values;
}

const scheduleSummary = computed(() =>
  taskRowDates({
    now: Date.now(),
    timeZone: effectiveZone(labels.timeZone.value),
    locale: labels.locale.value,
  })(schedule.value),
);
const priority = ref<string[]>([]);
const selectedList = ref<string>();
const selectedType = ref<string>();
watch(selectedList, () => {
  if (!props.boardEntry) selectedType.value = undefined;
});
const placement = computed(() =>
  props.boardEntry && selectedType.value
    ? {
        boardId: props.boardEntry.boardId,
        stageId: props.boardEntry.stageId,
        typeId: selectedType.value,
      }
    : selectedType.value
      ? { typeId: selectedType.value }
      : undefined,
);
const tags = ref<RecordEnvelope[]>([]);
let initialized = false;
const calendar = computed(
  () => props.metadata.ui.schedule ?? props.metadata.ui.recordViews.calendar,
);
const writable = (key: string) =>
  Object.hasOwn(props.metadata.valuesSchemas.create.properties, key);
const canSchedule = computed(() => {
  const spec = calendar.value;
  return (
    spec.enabled &&
    [spec.startField, spec.endField, spec.allDayField, spec.durationField].every(
      (key) => !key || writable(key),
    )
  );
});
const dueField = computed(() =>
  props.metadata.fields.find((f) => f.key === 'dueAt' && writable(f.key)),
);
const priorityField = computed(() =>
  props.metadata.fields.find((f) => f.key === 'priority' && writable(f.key)),
);
const priorityOptions = computed(() =>
  enumOptions(priorityField.value?.config ?? {}).map((o) => ({
    ...o,
    label: labels.enumLabel(props.metadata.key, 'priority', o.key, o.label),
    icon: 'i-tabler-flag',
  })),
);
const tagRelation = computed(() => sharedTagRelation(props.metadata));
const tagField = computed(() =>
  props.metadata.fields.find((f) => f.key === tagRelation.value?.field && writable(f.key)),
);
const quickValues = computed(() => ({
  ...placement.value,
  ...(props.assigneeId ? { assignee: props.assigneeId } : {}),
  ...schedule.value,
  ...(priority.value[0] ? { priority: priority.value[0] } : {}),
  ...(props.metadata.titleField ? { [props.metadata.titleField]: title.value.trim() } : {}),
  ...(selectedList.value ? { lists: [selectedList.value] } : {}),
  ...(props.parentId ? { parent: props.parentId } : {}),
  ...(props.context ? { contexts: [props.context] } : {}),
  ...(tagField.value && tags.value.length
    ? { [tagField.value.key]: tags.value.map((tag) => tag.id) }
    : {}),
}));
const ruleValues = computed(() => ({
  ...Object.fromEntries(
    props.metadata.fields.map((field) => [field.key, field.valueSchema?.default]),
  ),
  ...quickValues.value,
}));
provide(fieldRuleContext, { fields: computed(() => props.metadata.fields), values: ruleValues });
const listRules = computed(() => {
  const field = props.metadata.fields.find((item) => item.key === 'lists');
  return field && fieldRuleState(field, ruleValues.value, props.metadata.fields);
});
const lists = computed(
  () => props.lists?.map((list) => ({ value: list.id, label: recordTitle(list, 'name') })) ?? [],
);
const shortcuts = [
  {
    get label() {
      return translateUi('today');
    },
    icon: 'i-tabler-sun',
    day: 'today',
  },
  {
    get label() {
      return translateUi('recordsTomorrow');
    },
    icon: 'i-tabler-sunrise',
    day: 'tomorrow',
  },
  {
    get label() {
      return translateUi('resourcesNextWeek');
    },
    icon: 'i-tabler-calendar-share',
    day: 'nextWeek',
  },
] as const;
function setDay(day: (typeof shortcuts)[number]['day']) {
  const spec = calendar.value;
  if (!spec.enabled) return;
  const zone = effectiveZone(labels.timeZone.value);
  const today = Temporal.Now.plainDateISO(zone);
  const days = day === 'today' ? 0 : day === 'tomorrow' ? 1 : 8 - today.dayOfWeek;
  const first = today.add({ days });
  schedule.value = {
    ...schedule.value,
    ...calendarCreateValues(
      props.metadata,
      spec,
      first.toString(),
      first.add({ days: 1 }).toString(),
      true,
      zone,
    ),
  };
  scheduleInvalid.value = false;
}
async function openEntry(typeId?: string) {
  if (!initialized) {
    initialized = true;
    selectedList.value = props.listId;
    selectedType.value =
      props.boardEntry?.types.length === 1 ? props.boardEntry.types[0]?.id : undefined;
    tags.value = props.tag ? [props.tag] : [];
  }
  if (typeId && props.boardEntry?.types.some((type) => type.id === typeId))
    selectedType.value = typeId;
  expanded.value = true;
  await nextTick();
  form.value?.querySelector('input')?.focus();
}
watch(
  () => editor?.editing?.(),
  (editing) => {
    if (editing && title.value) expanded.value = true;
  },
);
function closeEntry() {
  validation.clear();
  expanded.value = false;
  title.value = '';
  reminderDraft.value = [];
  reminderRules.value = [];
  schedule.value = {};
  scheduleInvalid.value = false;
  priority.value = [];
  initialized = false;
}
// Nuxt UI renders menus and nested date pickers in portals outside the form.
function containsEditor(target: EventTarget | null) {
  if (!(target instanceof Element)) return false;
  if (form.value?.contains(target)) return true;
  return Boolean(
    target.closest('[data-reka-popper-content-wrapper]') &&
    form.value?.querySelector('[aria-expanded="true"], [data-state="open"]'),
  );
}
watch(expanded, (open, _, cleanup) => {
  if (!open) return;
  const leave = (event: Event) => {
    if (
      !editor?.editing?.() &&
      !creating.value &&
      !Object.keys(validation.issues).length &&
      !containsEditor(event.target)
    )
      expanded.value = false;
  };
  document.addEventListener('pointerdown', leave, true);
  document.addEventListener('focusin', leave, true);
  cleanup(() => {
    document.removeEventListener('pointerdown', leave, true);
    document.removeEventListener('focusin', leave, true);
  });
});
defineExpose({ openEntry });
onMounted(() => {
  if (props.startOpen) void openEntry();
});
let attempt: { signature: string; key: string } | undefined;
const canCreate = computed(() => {
  const descriptor = props.metadata;
  const fields = descriptor.valuesSchemas.create.properties;
  return Boolean(
    descriptor.actions['create'] &&
    descriptor.titleField &&
    Object.hasOwn(fields, descriptor.titleField) &&
    (!props.listId || Object.hasOwn(fields, 'lists')) &&
    (!props.parentId || Object.hasOwn(fields, 'parent')) &&
    (!props.context || Object.hasOwn(fields, 'contexts')) &&
    (!props.tag || !!tagField.value),
  );
});

async function create() {
  const { metadata, parentId, context, crmObject, filters } = props;
  const name = title.value.trim();
  if (
    !metadata.titleField ||
    !canCreate.value ||
    (props.boardEntry && !selectedType.value) ||
    !name ||
    creating.value ||
    scheduleInvalid.value ||
    !reminderRules.value
  )
    return;
  const zone = effectiveZone(labels.timeZone.value);
  const locale = labels.locale.value;
  const reminders = reminderRules.value;
  const draft = quickValues.value;
  validation.clear();
  creating.value = true;
  try {
    const defaults = filters?.length
      ? creationDefaults(await creationChoices(metadata, filters, relations))
      : {};
    const values = { ...defaults, ...draft };
    const signature = JSON.stringify([
      metadata.modelRevision,
      values,
      zone,
      locale,
      crmObject,
      reminders,
    ]);
    if (attempt?.signature !== signature) attempt = { signature, key: createCommandKey() };
    const record = await api.create(
      taskObjectKey,
      metadata.modelRevision,
      values,
      attempt.key,
      zone,
      locale,
      crmObject,
      reminders.length ? reminders : undefined,
    );
    const saved = { ...values, ...record.values };
    if (
      filters?.length &&
      (violatesFiniteFilter(metadata, filters, saved) || outsideTextFilter(filters, saved))
    )
      notices.createdOutsideFilter(() => router?.push(recordDetailRoute(taskObjectKey, record.id)));
    attempt = undefined;
    closeEntry();
    emit('created');
    await invalidateRecords(
      cache,
      { [taskObjectKey]: [record.id] },
      {
        ...(context ? { [context.objectKey]: [context.recordId] } : {}),
        ...(parentId ? { [taskObjectKey]: [parentId] } : {}),
      },
      new Set(),
      responseCommitIds(record),
    );
  } catch (error) {
    if (!validation.report(error)) notices.error(error);
  } finally {
    creating.value = false;
  }
}
</script>

<template>
  <div v-if="canCreate" class="my-2 min-w-0">
    <UButton
      v-if="!expanded"
      color="neutral"
      variant="ghost"
      icon="i-tabler-plus"
      class="w-full justify-start bg-elevated/50 text-muted"
      @focus="openEntry()"
      @click="openEntry()"
      >{{ title || uiText('recordsAddTask') }}</UButton
    >
    <form
      v-else
      ref="form"
      class="grid gap-1 rounded-lg bg-elevated/50 p-2 ring-1 ring-inset ring-primary/60"
      @submit.prevent="create"
      @keydown.esc.self="closeEntry"
    >
      <fieldset :disabled="creating" class="contents">
        <UInput
          v-model="title"
          v-bind="validation.control(metadata.titleField)"
          size="sm"
          variant="ghost"
          class="w-full min-w-0"
          :placeholder="uiText('recordsWhatWouldYouLikeToDo')"
          :aria-label="uiText('recordsNewTaskName')"
          :disabled="creating"
          @keydown.esc.stop="closeEntry"
        />
        <div class="flex flex-wrap items-center gap-1">
          <TaskSchedulePopover
            v-if="canSchedule || dueField"
            :metadata="metadata"
            :values="schedule"
            :disabled="creating"
            compact
            :summary="scheduleSummary"
            :can-schedule="canSchedule"
            :deadline="dueField"
            @change="schedule = { ...schedule, ...$event }"
            @invalid="scheduleInvalid = $event"
          >
            <template #controls>
              <TaskReminderControl
                v-model:draft="reminderDraft"
                :metadata="metadata"
                :values="schedule"
                @rules="reminderRules = $event"
              />
            </template>
            <template v-if="durationField && !canSchedule" #details>
              <UFormField :label="labels.field(metadata.key, durationField.key)">
                <DurationEditor
                  :field="durationField"
                  :invalid="Boolean(validation.issues[durationField.key])"
                  :input="String(schedule.duration ?? '')"
                  :all-day="schedule.allDay === true"
                  :disabled="creating"
                  @change="setDuration"
                />
              </UFormField>
            </template>
          </TaskSchedulePopover>
          <template v-if="canSchedule">
            <UTooltip v-for="shortcut in shortcuts" :key="shortcut.day" :text="shortcut.label">
              <UButton
                size="sm"
                variant="ghost"
                color="neutral"
                :icon="shortcut.icon"
                :aria-label="shortcut.label"
                @click="setDay(shortcut.day)"
              />
            </UTooltip>
          </template>
          <OptionPillMenu
            v-if="priorityField"
            :options="priorityOptions"
            :values="priority"
            :aria-invalid="Boolean(validation.issues.priority) || undefined"
            :class="{ 'ring ring-inset ring-error': validation.issues.priority }"
            :label="uiText('priority')"
            :placeholder="uiText('priority')"
            @change="priority = $event"
          />
          <USelect
            v-if="
              !context &&
              !crmObject &&
              !parentId &&
              lists.length &&
              writable('lists') &&
              listRules?.visible !== false
            "
            v-model="selectedList"
            :disabled="listRules?.editable === false"
            :required="listRules?.required"
            v-bind="validation.control('lists')"
            :items="lists"
            size="sm"
            variant="ghost"
            icon="i-tabler-list"
            :placeholder="uiText('list')"
            :aria-label="uiText('taskMarkdownChecklist')"
          />
          <RecordTagRow
            v-if="tagRelation && tagField"
            v-model:draft-tags="tags"
            :metadata="metadata"
            :relation="tagRelation"
            :disabled="creating"
          />
          <TaskEntryType
            v-if="!boardEntry && typeOwnerId && (selectedList || crmObject)"
            v-model="selectedType"
            v-bind="validation.control('typeId')"
            :owner-id="selectedList || typeOwnerId"
          />
          <USelect
            v-if="boardEntry && boardEntry.types.length > 1"
            v-model="selectedType"
            v-bind="validation.control('typeId')"
            :items="boardEntry.types.map((type) => ({ label: type.name, value: type.id }))"
            :placeholder="uiText('recordsTaskType')"
            :aria-label="uiText('recordsTaskType')"
            size="sm"
          />
          <UButton
            size="sm"
            class="ms-auto"
            type="submit"
            :disabled="
              !title.trim() ||
              creating ||
              scheduleInvalid ||
              !reminderRules ||
              (!!boardEntry && !selectedType)
            "
            :loading="creating"
            >{{ uiText('add') }}</UButton
          >
        </div>
      </fieldset>
    </form>
    <TaskCreationLayoutSettings
      v-if="expanded && editor?.editing?.()"
      :metadata="metadata"
      :list="taskCreationList(selectedList ? [selectedList] : [], crmObject)"
      :board="boardEntry?.boardId"
    />
  </div>
</template>

<style scoped>
.quick-entry-title,
.quick-entry-title:focus,
.quick-entry-title:focus-visible {
  background: transparent;
  border: 0;
  box-shadow: none;
  outline: none;
}
</style>
