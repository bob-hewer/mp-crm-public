<script setup lang="ts">
import { rejectedPipelineValues } from '@core/pipelines/pipeline-inputs';
import { useUiText } from '@core/i18n/ui-text';

import { sectionHasTitle } from '@core/layouts/widget-layout';
import { taskCreationList, taskScopedLayout } from '@core/layouts/task-field-scopes';
import {
  computed,
  defineAsyncComponent,
  nextTick,
  provide,
  reactive,
  ref,
  watch,
  type ComputedRef,
  type Component,
} from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import type { CreationChoices } from '@core/filters/creation-context';
import UBadge from '@nuxt/ui/components/Badge.vue';
import WorkingHoursControl from '@core/resources/WorkingHoursControl.vue';
import UFormField from '@nuxt/ui/components/FormField.vue';
import type { ObjectDescriptor, FieldDescriptor } from '@core/metadata/contracts';
import { layoutFields, type LayoutDocument } from '@core/layouts/contracts';
import RemoteFieldChange from '@core/forms/RemoteFieldChange.vue';
import type { RecordEnvelope, RecordValues, RecordChanges } from '@core/records/contracts';
import { fieldsPort } from '@core/runtime/ports';
import { requireInjection } from '@core/runtime/injection';
import { useLabels } from '@core/i18n/use-labels';
import {
  compileDraft,
  inputEntry,
  draftValue,
  draftFieldType,
  type DraftEntry,
  type ControlDraft,
} from '@core/forms/record-draft';
import { editableFields } from '@core/forms/editable-fields';
import { recordFieldValue, recordFieldValues } from '@core/layouts/record-layout';
import FieldEditor from '@core/fields/FieldEditor.vue';
import FieldTheme from '@core/fields/FieldTheme.vue';
import type { FieldSize } from '@core/fields/field-theme';
import { imageTitle } from '@core/fields/image';
import CopyValueButton from '@core/ui/CopyValueButton.vue';
import { untitledTitle } from '@core/records/use-creation-title';
import { sharedTagRelation } from '@core/records/tags';
import RecordTagRow from '@core/records/views/RecordTagRow.vue';
import TaskSchedulePopover from '@core/records/views/TaskSchedulePopover.vue';
import { groupedScheduleField, scheduleColumn } from '@core/records/record-schedule';
import ImageValue from '@core/fields/views/ImageValue.vue';
import PreviewFieldValue from '@core/forms/PreviewFieldValue.vue';
import { useRecordValidation, recordValidationContext } from './record-validation';
import RecordFieldShell from '@core/ui/RecordFieldShell.vue';
import FieldErrorTooltip from '@core/ui/FieldErrorTooltip.vue';
import type { GeneratedDraft } from '@core/records/records-api';
import { recordPreviewContext, useRecordPreview } from '@core/forms/use-record-preview';
import LayoutRenderer from '@core/layouts/LayoutRenderer.vue';
import {
  recordCardHeaderField,
  recordCardKind,
  recordDetailPresentationLayout,
} from '@core/records/record-detail-layout';
import { migrateRecordLayout } from '@core/layouts/widget-layout';
import type { CardVariant } from '@core/layouts/card-layout';

import RelationInput from '@core/relations/views/RelationInput.vue';
import { relationDelta } from '@core/relations/relation-delta';
import { relationFormContext } from '@core/relations/relation-values';
import { sameValue } from '@core/records/value-equality';
import { fieldRuleContext } from '@core/forms/field-rule-context';
import { fieldRuleState, invalidRuleValue } from '@core/filters/field-rules';
import {
  isAllDayCalendarField,
  calculateCalendarFields,
  calendarFieldKeys,
} from '@core/presentation/calendar/event-projection';
const uiText = useUiText();
defineOptions({ inheritAttrs: false });
const props = defineProps<{
  descriptor: ObjectDescriptor;
  original?: RecordValues;
  remote?: RecordChanges;
  record?: RecordEnvelope;
  draftRecordId?: string;
  lockedRelation?: string;
  draftPending?: boolean;
  generatedDraft?: GeneratedDraft;
  layout?: LayoutDocument;
  preset?: RecordValues;
  choices?: CreationChoices;
  initialEntries?: Readonly<Record<string, DraftEntry>>;
  busy?: boolean;
  saveDisabled?: boolean;
  formId?: string;
  externalActions?: boolean;
  quiet?: boolean;
  size?: FieldSize;
  cardKind?: 'task' | 'crm';
  ordinaryFields?: boolean;
  formLayout?: Component;
  taskCrmObject?: string;
  taskBoardId?: string;
  dirtySave?: boolean;
  headerFields?: boolean;
  explicitSave?: boolean;
  presentation?: 'full' | 'compact' | 'mobile';
  variant?: CardVariant;
  revealSection?: string;
  customize?: boolean;
  selected?: string;
  creationNumber?: number;
}>();
const emit = defineEmits<{
  save: [values: RecordValues];
  dirty: [value: boolean];
  cancel: [];
  'section-open': [id: string];
  'visible-sections': [ids: string[]];
  layout: [layout: LayoutDocument];
  'select-widget': [id: string];
}>();
const labels = useLabels();
const titleField = computed(() =>
  props.descriptor.fields.find((field) => field.key === props.descriptor.titleField),
);
const imageField = computed(() => props.descriptor.fields.find((field) => field.type === 'image'));
const titlePlaceholder = computed(() =>
  !titleField.value?.computed ? untitledTitle(props.creationNumber) : undefined,
);
provide(
  imageTitle,
  computed(() => {
    const value = titleField.value ? formValues.value[titleField.value.key] : undefined;
    return typeof value === 'string' && value.trim() ? value : (titlePlaceholder.value ?? '');
  }),
);
const runtime = requireInjection(fieldsPort);
const entries = reactive<Record<string, DraftEntry>>({
  ...props.initialEntries,
});
const fieldsByKey = computed(
  () => new Map(props.descriptor.fields.map((field) => [field.key, field])),
);
const calendarKeys = computed(() => calendarFieldKeys(props.descriptor));
const groupedSchedule = computed(() => scheduleColumn(props.descriptor));
const scheduleDeadline = computed(() =>
  props.descriptor.fields.find((field) => field.key === props.descriptor.ui.taskDeadlineField),
);
const scheduleInvalid = ref(false);
const validation = useRecordValidation(
  () => props.descriptor.key,
  (error) => {
    const values = rejectedPipelineValues(error, props.descriptor.key, props.record?.id);
    for (const [key, value] of Object.entries(values ?? {})) {
      const field = fieldsByKey.value.get(key);
      if (field)
        change(key, inputEntry(field, value, runtime, labels.timeZone.value, labels.locale.value));
    }
  },
);
provide(recordValidationContext, validation);
const issues = computed(() => validation.issues);
const errorRevision = ref(0);
const revealFields = computed(() => {
  // Reveal on each validation attempt, but preserve manual section changes on unrelated renders.
  void errorRevision.value;
  const fields = Object.keys(issues.value);
  return scheduleInvalid.value && groupedSchedule.value
    ? [groupedSchedule.value, ...fields]
    : fields;
});
const formRoot = ref<HTMLElement>();
async function focusIssue(key: string) {
  await nextTick();
  const shell = formRoot.value?.querySelector<HTMLElement>(`[data-field-key="${CSS.escape(key)}"]`);
  (
    shell?.querySelector<HTMLElement>(
      'input,textarea,select,[role="combobox"],[contenteditable="true"]',
    ) ?? shell
  )?.focus();
}
const resolutions = reactive<Record<string, unknown>>({});
const editable = computed(() =>
  editableFields(props.descriptor, props.original ? 'patch' : 'create'),
);
const writable = computed(() => new Set(editable.value.map((field) => field.key)));
const draftTags = ref<RecordEnvelope[]>([]);
const createTags = computed(() => {
  if (props.original || props.formLayout || props.ordinaryFields) return undefined;
  const relation = sharedTagRelation(props.descriptor);
  const field = relation && fieldsByKey.value.get(relation.field);
  if (
    relation &&
    field &&
    (props.cardKind ||
      (!field.presentation.create &&
        props.layout &&
        !layoutFields(props.layout).includes(field.key))) &&
    writable.value.has(field.key) &&
    !props.choices?.[field.key] &&
    !props.preset?.[field.key] &&
    state(field).visible
  )
    return { relation, field };
  return undefined;
});
const MarkdownEditor = defineAsyncComponent(() => import('@core/fields/views/MarkdownEditor.vue'));
const taskDescription = computed(() =>
  props.cardKind === 'task' ? fieldsByKey.value.get('descriptionMarkdown') : undefined,
);
const visualDescription = ref(true);
const formattingTarget = ref<HTMLElement>();
const cardOmitted = computed(() => {
  const fields = new Set<string>();
  if (createTags.value) fields.add(createTags.value.field.key);
  if (props.cardKind === 'task') {
    fields.add('description');
    fields.add('descriptionMarkdown');
    fields.add('rollUpDueDate');
  }
  return fields;
});
function setDraftTags(tags: RecordEnvelope[]) {
  if (!createTags.value) return;
  draftTags.value = tags;
  setFieldValue(
    createTags.value.field,
    tags.map((tag) => tag.id),
  );
}
const conflicts = computed(() =>
  Object.entries(entries).filter(([key, entry]) => {
    const field = fieldsByKey.value.get(key);
    return (
      !field ||
      !writable.value.has(key) ||
      (entry.sourceType !== undefined && entry.sourceType !== draftFieldType(field))
    );
  }),
);
const conflictKeys = computed(() => new Set(conflicts.value.map(([key]) => key)));
function discardEntry(key: string) {
  delete entries[key];
  validation.clear(key);
}
const displayed = computed(() =>
  props.descriptor.fields.filter(
    (field) =>
      (field.key === groupedSchedule.value ||
        (!(field.schedulePart && groupedScheduleField(props.descriptor, field.key)) &&
          !(props.headerFields && headerField(field)))) &&
      (!props.remote ||
        field.storage === 'envelope' ||
        Object.hasOwn(props.remote.record.values, field.key) ||
        ['relation', 'relation_many'].includes(field.type)),
  ),
);
function headerField(field: FieldDescriptor) {
  const kind = recordCardKind(props.descriptor);
  return !!kind && recordCardHeaderField(field, kind, props.descriptor);
}
const loadedRelations = reactive<RecordValues>({});
const originalValues = computed(() =>
  props.original
    ? recordFieldValues(props.descriptor.fields, props.record, {
        ...props.original,
        ...loadedRelations,
      })
    : undefined,
);
// Parsing follows each field's own entry/context, so editing a scalar never
// reparses a different large rich-text/relation draft before the preview timer.
const parsedEntries = new Map<string, ComputedRef<{ value: unknown; valid: boolean }>>();
function parsedEntry(key: string) {
  let parsed = parsedEntries.get(key);
  if (!parsed) {
    parsed = computed(() => {
      const field = fieldsByKey.value.get(key);
      const pending = entries[key];
      if (!field || !pending) return { value: invalidRuleValue, valid: false };
      try {
        const value = draftValue(
          field,
          pending,
          runtime,
          labels.timeZone.value,
          labels.locale.value,
          false,
        );
        try {
          if (field.required && !field.rules?.required)
            draftValue(field, pending, runtime, labels.timeZone.value, labels.locale.value);
          return { value, valid: true };
        } catch {
          return { value, valid: false };
        }
      } catch {
        return { value: invalidRuleValue, valid: false };
      }
    });
    parsedEntries.set(key, parsed);
  }
  return parsed.value;
}
const previewInputs = computed(() =>
  Object.entries(entries).map(([key, entry]) => ({
    key,
    revision: entry,
    valid: !conflictKeys.value.has(key) && parsedEntry(key).valid,
  })),
);
const writableDraft = computed(() =>
  compileDraft(
    props.descriptor,
    props.remote && props.record && props.remote.record.version > props.record.version
      ? Object.fromEntries(
          editable.value
            .filter((field) => Object.hasOwn(originalValues.value ?? {}, field.key))
            .map((field) => [
              field.key,
              entries[field.key] ??
                inputEntry(
                  field,
                  originalValues.value?.[field.key],
                  runtime,
                  labels.timeZone.value,
                  labels.locale.value,
                ),
            ]),
        )
      : entries,
    props.remote && props.record && props.remote.record.version > props.record.version
      ? {}
      : props.original,
    runtime,
    labels.timeZone.value,
    labels.locale.value,
    'preview',
  ),
);
const previewDraft = computed(() =>
  writableDraft.value.issues.length ? null : writableDraft.value.values,
);
const recordPreview = useRecordPreview(
  () => props.descriptor,
  () => props.remote?.record ?? props.record,
  () => previewDraft.value,
  () => previewInputs.value,
  () => props.draftRecordId,
  () => props.generatedDraft,
  () => !props.draftPending,
);
provide(recordPreviewContext, recordPreview);
const ruleValues = computed<RecordValues>(() => {
  const values = {
    ...(!props.original
      ? Object.fromEntries(
          props.descriptor.fields.map((field) => [field.key, field.valueSchema?.default]),
        )
      : props.original),
    ...props.preset,
    ...props.generatedDraft?.values,
    ...loadedRelations,
  };
  for (const key of Object.keys(entries)) {
    if (!fieldsByKey.value.has(key)) continue;
    values[key] = parsedEntry(key).value;
  }
  return recordFieldValues(props.descriptor.fields, props.record, values, props.draftRecordId);
});
const formValues = computed(() =>
  Object.fromEntries(
    Object.entries(ruleValues.value).filter(([, value]) => value !== invalidRuleValue),
  ),
);
const taskCreate = computed(() => props.descriptor.key === 'Task' && !props.original);
const taskList = computed(() => taskCreationList(formValues.value.lists, props.taskCrmObject));
const taskBoard = computed(
  () =>
    props.taskBoardId ??
    (typeof formValues.value.boardId === 'string' ? formValues.value.boardId : undefined),
);
const scopedLayout = computed(() => {
  if (!props.layout) return undefined;
  const layout = props.cardKind
    ? migrateRecordLayout(props.layout, [], props.descriptor.fields)
    : props.layout;
  return taskCreate.value ? taskScopedLayout(layout, taskList.value, taskBoard.value) : layout;
});
const activeLayout = computed(() =>
  props.cardKind && scopedLayout.value
    ? recordDetailPresentationLayout(scopedLayout.value, cardOmitted.value)
    : scopedLayout.value,
);
const sectionTitle = computed(() =>
  sectionHasTitle(activeLayout.value, props.descriptor.titleField, props.variant),
);
const placedTaskFields = computed(
  () => new Set(scopedLayout.value && taskCreate.value ? layoutFields(scopedLayout.value) : []),
);
function taskFieldAvailable(key: string) {
  return (
    !taskCreate.value || !props.layout?.taskFieldScopes?.[key] || placedTaskFields.value.has(key)
  );
}
provide(fieldRuleContext, {
  values: ruleValues,
  fields: computed(() => props.descriptor.fields),
  persisted: computed(() =>
    recordFieldValues(props.descriptor.fields, props.record, props.original ?? {}),
  ),
  metadata: computed(() => props.descriptor),
  record: computed(() => props.record),
  draftRecordId: computed(() => props.draftRecordId),
  draftReady: computed(() => !props.draftPending),
});
function state(field: FieldDescriptor) {
  const values = ruleValues.value;
  const result = fieldRuleState(field, values, props.descriptor.fields);
  if (values[field.key] === invalidRuleValue && field.rules?.editable) {
    // Keep the editor mounted while its own operand is incomplete (e.g. "0,").
    const baseline = props.preset?.[field.key] ?? initialValue(field);
    result.editable = fieldRuleState(
      field,
      { ...values, [field.key]: baseline },
      props.descriptor.fields,
    ).editable;
  }
  if (!taskFieldAvailable(field.key))
    return { ...result, visible: false, editable: false, required: false };
  return result;
}
function effectiveField(field: FieldDescriptor) {
  return { ...field, required: state(field).required };
}
function chooseFiltered(field: FieldDescriptor, index: number) {
  const option = props.choices?.[field.key]?.[index];
  if (option)
    change(
      field.key,
      inputEntry(field, option.value, runtime, labels.timeZone.value, labels.locale.value),
    );
}
function setFieldValue(field: FieldDescriptor, value: unknown) {
  change(field.key, inputEntry(field, value, runtime, labels.timeZone.value, labels.locale.value));
}
function setScheduleValues(values: RecordValues) {
  for (const [key, value] of Object.entries(values)) {
    const field = fieldsByKey.value.get(key);
    if (!field || !writable.value.has(key)) continue;
    entries[key] = {
      ...inputEntry(field, value, runtime, labels.timeZone.value, labels.locale.value),
      sourceType: draftFieldType(field),
    };
    validation.clear(key);
  }
}
function setScheduleInvalid(invalid: boolean) {
  scheduleInvalid.value = invalid;
}
function allDay(field: FieldDescriptor) {
  return isAllDayCalendarField(props.descriptor, field.key, formValues.value);
}
provide(relationFormContext, {
  metadata: props.descriptor,
  record: props.record,
  values: formValues,
});
function relationValue(key: string): unknown {
  if (entries[key]) return JSON.parse(String(entries[key].input)) as unknown;
  if (Object.hasOwn(loadedRelations, key)) return loadedRelations[key];
  if (props.original && Object.hasOwn(props.original, key)) return props.original[key];
  return props.preset?.[key];
}
function relationChanged(key: string, value: unknown) {
  change(key, { state: 'value', input: JSON.stringify(value) });
}
function relationPending(field: FieldDescriptor, controls: ControlDraft) {
  const previous = entry(field);
  // Opening the chooser or focusing the rejected reference updates its search
  // session, but only a new selection changes the value the server rejected.
  change(
    field.key,
    { ...previous, controls },
    previous.controls?.invalid === true && !controls.invalid,
  );
}

for (const [key, value] of Object.entries(props.preset ?? {})) {
  const field = editable.value.find((item) => item.key === key);
  if (field)
    entries[key] = {
      ...inputEntry(field, value, runtime, labels.timeZone.value, labels.locale.value),
      sourceType: draftFieldType(field),
    };
}
const dirtyEntries = new Map<string, ComputedRef<boolean>>();
function entryDirty(key: string) {
  let dirty = dirtyEntries.get(key);
  if (!dirty) {
    dirty = computed(() => {
      const pending = entries[key];
      if (!pending) return false;
      const field = fieldsByKey.value.get(key);
      if (
        !field ||
        !writable.value.has(key) ||
        (pending.sourceType !== undefined && pending.sourceType !== draftFieldType(field))
      )
        return true;
      const baseline = inputEntry(
        field,
        resolved(key)
          ? props.remote?.record.values[key]
          : props.original
            ? originalValues.value?.[key]
            : props.preset && Object.hasOwn(props.preset, key)
              ? props.preset[key]
              : field.valueSchema?.default,
        runtime,
        labels.timeZone.value,
        labels.locale.value,
      );
      if (!pending.controls && pending.input === baseline.input) return false;
      try {
        return !sameValue(
          draftValue(field, pending, runtime, labels.timeZone.value, labels.locale.value),
          draftValue(field, baseline, runtime, labels.timeZone.value, labels.locale.value),
        );
      } catch {
        return true;
      }
    });
    dirtyEntries.set(key, dirty);
  }
  return dirty.value;
}
const dirty = computed(() => Object.keys(entries).some(entryDirty));
watch(dirty, (value) => emit('dirty', value), {
  immediate: true,
  flush: 'sync',
});
function initialValue(field: FieldDescriptor): unknown {
  const generated = props.generatedDraft?.values[field.key];
  if (generated !== undefined) return generated;
  if (field.computed && props.remote) return props.remote.record.values[field.key];
  if (field.storage === 'envelope' || field.key.startsWith('$'))
    return recordFieldValue(field, props.record, props.draftRecordId);
  return props.original === undefined ? field.valueSchema?.default : props.original[field.key];
}
function entry(field: FieldDescriptor): DraftEntry {
  const pending = entries[field.key];
  return (
    pending ??
    inputEntry(field, initialValue(field), runtime, labels.timeZone.value, labels.locale.value)
  );
}
function change(key: string, value: DraftEntry, clearIssue = true) {
  const before = calendarKeys.value.includes(key) ? formValues.value : undefined;
  const field = fieldsByKey.value.get(key);
  entries[key] = {
    ...value,
    sourceType: entries[key]?.sourceType ?? value.sourceType ?? (field && draftFieldType(field)),
  };
  if (clearIssue) validation.clear(key);
  if (!field || !before) return;
  let next: unknown;
  try {
    next = draftValue(
      field,
      entries[key]!,
      runtime,
      labels.timeZone.value,
      labels.locale.value,
      false,
    );
  } catch {
    return;
  }
  const calculated = calculateCalendarFields(
    props.descriptor,
    before,
    { [key]: next },
    labels.timeZone.value,
  );
  for (const [relatedKey, relatedValue] of Object.entries(calculated)) {
    if (relatedKey === key && sameValue(relatedValue, next)) continue;
    const relatedField = fieldsByKey.value.get(relatedKey);
    if (!relatedField) continue;
    entries[relatedKey] = {
      ...inputEntry(
        relatedField,
        relatedValue,
        runtime,
        labels.timeZone.value,
        labels.locale.value,
      ),
      sourceType: draftFieldType(relatedField),
    };
    validation.clear(relatedKey);
  }
}
function remoteChanged(field: FieldDescriptor): boolean {
  return (
    !!props.remote &&
    !!props.record &&
    props.remote.record.version >= props.record.version &&
    Object.hasOwn(originalValues.value ?? {}, field.key) &&
    Object.hasOwn(props.remote.record.values, field.key) &&
    !sameValue(originalValues.value?.[field.key], props.remote.record.values[field.key])
  );
}
function resolved(key: string): boolean {
  return key in resolutions && sameValue(resolutions[key], props.remote?.record.values[key]);
}
function applyRemote(field: FieldDescriptor) {
  if (!props.remote || !writable.value.has(field.key)) return;
  change(
    field.key,
    inputEntry(
      field,
      props.remote.record.values[field.key],
      runtime,
      labels.timeZone.value,
      labels.locale.value,
    ),
  );
  resolutions[field.key] = props.remote.record.values[field.key];
}
function saveVersion() {
  return props.remote?.record.version ?? props.record?.version;
}
function collect(): RecordValues | undefined {
  if (props.busy) return undefined;
  errorRevision.value++;
  if (scheduleInvalid.value) {
    if (groupedSchedule.value) void focusIssue(groupedSchedule.value);
    return undefined;
  }
  validation.clear();
  const result = compileDraft(
    props.descriptor,
    props.original
      ? Object.fromEntries(
          Object.entries(entries).filter(([key, value]) => {
            const calendar = props.descriptor.ui.recordViews.calendar;
            if (
              calendar.enabled &&
              [
                calendar.startField,
                calendar.endField,
                calendar.durationField,
                calendar.allDayField,
              ].includes(key)
            )
              return true;
            if (resolved(key)) return true;
            const field = props.descriptor.fields.find((item) => item.key === key);
            if (!field || conflictKeys.value.has(key)) return true;
            try {
              return !sameValue(
                draftValue(field, value, runtime, labels.timeZone.value, labels.locale.value),
                originalValues.value?.[key],
              );
            } catch {
              return true;
            }
          }),
        )
      : Object.fromEntries(
          Object.entries({
            ...Object.fromEntries(
              editable.value
                .filter((field) => state(field).editable)
                .map((field) => [field.key, entry(field)]),
            ),
            ...entries,
          }).filter(([key]) => taskFieldAvailable(key)),
        ),
    props.remote
      ? { ...originalValues.value, ...props.remote.record.values }
      : originalValues.value,
    runtime,
    labels.timeZone.value,
    labels.locale.value,
    'form',
  );
  if (props.original && !result.issues.length)
    for (const field of props.descriptor.fields) {
      if (field.type !== 'relation_many' || !Object.hasOwn(result.values, field.key)) continue;
      const delta = relationDelta(originalValues.value?.[field.key], result.values[field.key]);
      if (delta) result.values[field.key] = delta;
      else {
        result.issues.push({ field: field.key, code: 'invalidValue' });
      }
    }
  if (result.issues[0]) {
    validation.show(result.issues.map(({ field, code }) => ({ field, text: labels.t(code) })));
    void focusIssue(result.issues[0].field);
  }
  return result.issues.length ? undefined : result.values;
}
function save() {
  const values = collect();
  if (values) emit('save', values);
}
function reportError(error: unknown): boolean {
  if (!validation.report(error)) return false;
  errorRevision.value++;
  const firstField = Object.keys(issues.value).find((key) => fieldsByKey.value.has(key));
  if (firstField) void focusIssue(firstField);
  return true;
}
function reset() {
  draftTags.value = [];
  scheduleInvalid.value = false;
  validation.clear();
  for (const key of Object.keys(entries)) delete entries[key];
}
defineExpose({
  taskList,
  taskBoard,
  values: formValues,
  snapshotValues: computed(() => ({ ...formValues.value, ...recordPreview.value.values })),
  writableValues: computed(() => writableDraft.value.values),
  scheduleInvalid,
  setHeaderValues: setScheduleValues,
  setScheduleInvalid,
  collect,
  reportError,
  reportIssues: validation.show,
  validation,
  saveVersion,
  reset,
  submit: save,
});
</script>

<template>
  <FieldTheme :size="size">
    <form
      v-bind="$attrs"
      ref="formRoot"
      :id="formId"
      class="record-form"
      :class="{ 'space-y-6': !cardKind }"
      novalidate
      @submit.prevent="!explicitSave && save()"
    >
      <div v-for="[key, pending] in conflicts" :key="key" class="space-y-2">
        <p>{{ labels.field(descriptor.key, key) }}</p>
        <FieldErrorTooltip :error="labels.t('draftFieldChanged')">
          <pre class="whitespace-pre-wrap">{{ pending.input }}</pre>
          <UButton color="neutral" variant="outline" :disabled="busy" @click="discardEntry(key)">{{
            labels.t('discardFieldDraft')
          }}</UButton>
        </FieldErrorTooltip>
      </div>
      <div v-if="ordinaryFields" class="space-y-5">
        <UFormField
          v-for="field in editable.filter(
            (f) =>
              !choices?.[f.key] &&
              !(f.schedulePart && groupedScheduleField(descriptor, f.key)) &&
              !(headerFields && headerField(f)),
          )"
          :key="field.key"
          :ui="{ label: 'pointer-events-none select-none' }"
          :label="labels.field(descriptor.key, field.key)"
          :name="field.key"
          :required="state(field).required"
          :error="Boolean(issues[field.key])"
          :data-field-key="field.key"
        >
          <FieldEditor
            :size="size"
            :field="effectiveField(field)"
            :label="labels.field(descriptor.key, field.key)"
            :entry="entry(field)"
            :error="issues[field.key]"
            :error-revision="errorRevision"
            :disabled="busy || !state(field).editable"
            :object-key="descriptor.key"
            :record-id="record?.id"
            hide-label
            :placeholder="field.key === descriptor.titleField ? titlePlaceholder : undefined"
            @change="change(field.key, $event)"
          />
        </UFormField>
      </div>
      <component
        :is="formLayout ?? LayoutRenderer"
        :key="record?.id"
        v-else
        v-bind="formLayout ? { values: formValues, issues, busy, setFieldValue, choices } : {}"
        :layout="activeLayout"
        :fields="
          formLayout
            ? editable
                .filter(
                  (field) =>
                    field.presentation.create && state(field).visible && state(field).editable,
                )
                .map(effectiveField)
            : displayed.filter(
                (field) =>
                  !choices?.[field.key] &&
                  (sectionTitle || field.key !== descriptor.titleField) &&
                  field.type !== 'image',
              )
        "
        :object-key="descriptor.key"
        :title-field="descriptor.titleField"
        :presentation="presentation"
        :variant="variant"
        :collapsible-groups="cardKind === 'crm'"
        :reveal-section="revealSection"
        :customize="customize"
        :selected="selected"
        :reveal-fields="revealFields"
        @section-open="emit('section-open', $event)"
        @visible-sections="emit('visible-sections', $event)"
        @change="emit('layout', $event)"
        @select="emit('select-widget', $event)"
      >
        <template #image>
          <div v-if="imageField" class="record-image-field">
            <FieldEditor
              :size="size"
              v-if="writable.has(imageField.key)"
              :field="effectiveField(imageField)"
              :label="uiText('fieldType_image')"
              :entry="entry(imageField)"
              :disabled="busy || conflictKeys.has(imageField.key) || !state(imageField).editable"
              :error="issues[imageField.key]"
              :error-revision="errorRevision"
              :object-key="descriptor.key"
              :record-id="record?.id"
              @change="change(imageField.key, $event)"
            />
            <ImageValue
              v-else
              :value="initialValue(imageField)"
              :object-key="descriptor.key"
              :cover="imageField.config['mode'] === 'cover'"
              :size="1024"
              large
            />
          </div>
        </template>
        <template #main-footer>
          <div
            v-if="createTags || taskDescription"
            class="grid min-w-0 gap-2 py-2"
            :class="{ 'task-card-body': cardKind === 'task' }"
          >
            <div
              v-if="createTags"
              :class="
                cardKind !== 'crm' &&
                'grid grid-cols-[min(var(--record-label-width),60%)_minmax(0,1fr)] items-center gap-2 text-sm'
              "
            >
              <span v-if="cardKind !== 'crm'" class="text-muted">{{
                cardKind === 'task'
                  ? uiText('relationDisplayTags')
                  : labels.field(descriptor.key, createTags.field.key)
              }}</span>
              <RecordTagRow
                :metadata="descriptor"
                :relation="createTags.relation"
                :draft-tags="draftTags"
                :disabled="!!busy || !state(createTags.field).editable"
                @update:draft-tags="setDraftTags"
              />
            </div>
            <div
              v-if="taskDescription && state(taskDescription).visible"
              :data-field-key="taskDescription.key"
            >
              <FieldErrorTooltip
                v-slot="{ invalid, describedBy }"
                :error="issues[taskDescription.key]"
              >
                <MarkdownEditor
                  :field="effectiveField(taskDescription)"
                  :input="String(entry(taskDescription).input ?? '')"
                  :label="labels.field(descriptor.key, taskDescription.key)"
                  :disabled="
                    busy || !writable.has(taskDescription.key) || !state(taskDescription).editable
                  "
                  :visual="visualDescription"
                  :toolbar-target="formattingTarget"
                  :invalid="invalid"
                  :described-by="describedBy"
                  @change="change(taskDescription.key, { state: 'value', input: $event })"
                />
              </FieldErrorTooltip>
              <div class="flex min-w-0 items-center justify-between gap-2">
                <div ref="formattingTarget" class="task-format-anchor relative min-w-0 flex-1" />
                <UButton
                  v-if="writable.has(taskDescription.key) && state(taskDescription).editable"
                  type="button"
                  size="xs"
                  color="neutral"
                  variant="ghost"
                  :aria-pressed="visualDescription"
                  :aria-label="labels.t('taskToggleFormatting')"
                  :title="labels.t('taskToggleFormatting')"
                  @click="visualDescription = !visualDescription"
                  ><span class="font-semibold underline underline-offset-2" aria-hidden="true"
                    >A</span
                  ></UButton
                >
              </div>
            </div>
          </div>
          <slot name="main-footer" />
        </template>
        <template #analytics="scope"><slot name="analytics" v-bind="scope" /></template>
        <template #body-footer="scope"><slot name="body-footer" v-bind="scope" /></template>
        <template #relation="{ widget, height }">
          <slot name="relation" :widget="widget" :height="height">
            <div
              v-if="cardKind === 'crm' && widget.field"
              :data-field-key="widget.field"
              class="pb-2"
            >
              <FieldErrorTooltip v-slot="{ invalid, describedBy }" :error="issues[widget.field]">
                <RelationInput
                  :size="size"
                  v-if="
                    writable.has(widget.field) &&
                    descriptor.relations.some((relation) => relation.field === widget.field)
                  "
                  :metadata="descriptor"
                  :field="effectiveField(fieldsByKey.get(widget.field)!)"
                  :relation="
                    descriptor.relations.find((relation) => relation.field === widget.field)!
                  "
                  :model-value="relationValue(widget.field)"
                  :disabled="
                    busy ||
                    widget.field === lockedRelation ||
                    !state(fieldsByKey.get(widget.field)!).editable
                  "
                  :control-draft="entries[widget.field]?.controls"
                  :invalid="invalid"
                  :described-by="describedBy"
                  quiet
                  @update:model-value="relationChanged(widget.field!, $event)"
                  @pending="relationPending(fieldsByKey.get(widget.field!)!, $event)"
                />
                <p v-else class="text-sm text-muted">
                  {{ uiText('formsRelatedRecordsAreAvailableAfterSaving') }}
                </p>
              </FieldErrorTooltip>
            </div>
          </slot>
        </template>
        <template #title>
          <div
            v-if="titleField && !choices?.[titleField.key]"
            v-show="state(titleField).visible || issues[titleField.key]"
            class="record-workspace-heading record-title-field"
            :class="{
              'record-title-field--form': !cardKind,
              'record-title-field--card': cardKind,
              'crm-card-heading': cardKind === 'crm',
              'task-card-primary': cardKind === 'task',
            }"
            :data-field-key="titleField.key"
          >
            <RemoteFieldChange
              v-if="remoteChanged(titleField)"
              :field="titleField"
              :metadata="descriptor"
              :before="originalValues?.[titleField.key]"
              :after="remote?.record.values[titleField.key]"
              :change="remote?.fields.find((item) => item.field === titleField?.key)"
              :writable="writable.has(titleField.key)"
              :resolved="resolved(titleField.key)"
              :busy="busy"
              @apply="applyRemote(titleField)"
            />
            <FieldEditor
              :size="size"
              pills
              :hide-label="!!cardKind"
              :quiet="quiet"
              heading
              v-if="writable.has(titleField.key)"
              :placeholder="titlePlaceholder"
              :field="effectiveField(titleField)"
              :label="labels.field(descriptor.key, titleField.key)"
              :entry="entry(titleField)"
              :disabled="busy || conflictKeys.has(titleField.key) || !state(titleField).editable"
              :error="issues[titleField.key]"
              :error-revision="errorRevision"
              :object-key="descriptor.key"
              :record-id="record?.id"
              :model-revision="descriptor.modelRevision"
              @change="change(titleField.key, $event)"
            />
            <div v-else class="record-heading-editor">
              <h1>{{ initialValue(titleField) ?? '' }}</h1>
              <CopyValueButton
                v-if="titleField.copyable && initialValue(titleField)"
                :value="String(initialValue(titleField))"
                :size="size"
                always-visible
              />
            </div>
            <slot name="title-actions" />
          </div>
          <div
            v-if="groupedSchedule && !headerFields"
            :data-field-key="groupedSchedule"
            tabindex="-1"
          >
            <TaskSchedulePopover
              :metadata="descriptor"
              :values="formValues"
              :disabled="!!busy"
              :deadline="scheduleDeadline"
              :label="labels.t('recordSchedule')"
              :mode="original ? 'patch' : 'create'"
              can-schedule
              @change="setScheduleValues"
              @invalid="scheduleInvalid = $event"
            />
          </div>
        </template>
        <template #default="{ field }">
          <TaskSchedulePopover
            v-if="field.key === groupedSchedule"
            :metadata="descriptor"
            :values="formValues"
            :disabled="!!busy"
            :deadline="scheduleDeadline"
            :label="labels.t('recordSchedule')"
            :mode="original ? 'patch' : 'create'"
            can-schedule
            @change="setScheduleValues"
            @invalid="scheduleInvalid = $event"
          />
          <RecordFieldShell
            v-else-if="!choices?.[field.key]"
            class="relative"
            :data-field-key="field.key"
            tabindex="-1"
          >
            <RemoteFieldChange
              class="absolute right-0 top-0 z-10"
              v-if="remoteChanged(field)"
              :field="field"
              :metadata="descriptor"
              :before="originalValues?.[field.key]"
              :after="remote?.record.values[field.key]"
              :change="remote?.fields.find((item) => item.field === field.key)"
              :writable="writable.has(field.key)"
              :resolved="resolved(field.key)"
              :busy="busy"
              @apply="applyRemote(field)"
            />
            <template v-if="conflictKeys.has(field.key)" />
            <div
              v-else-if="
                field.key === 'workingHours' &&
                ['PlanningResource', 'Performer'].includes(descriptor.key)
              "
              class="record-field-editor"
            >
              <div class="record-field-heading">
                <span class="text-sm font-medium">{{
                  labels.field(descriptor.key, field.key)
                }}</span>
              </div>
              <WorkingHoursControl
                :value="formValues[field.key]"
                :error="issues[field.key]"
                :disabled="busy || !writable.has(field.key) || !state(field).editable"
                :save="
                  (hours) => {
                    setFieldValue(field, hours);
                    return true;
                  }
                "
              />
            </div>
            <div
              v-else-if="['relation', 'relation_many'].includes(field.type)"
              class="record-field-editor"
            >
              <div class="record-field-heading">
                <span class="text-sm font-medium" :title="labels.field(descriptor.key, field.key)"
                  >{{ labels.field(descriptor.key, field.key)
                  }}<span
                    v-if="state(field).required && writable.has(field.key)"
                    class="text-error ml-1"
                    >*</span
                  ></span
                >
              </div>
              <FieldErrorTooltip v-slot="{ invalid, describedBy }" :error="issues[field.key]">
                <RelationInput
                  :size="size"
                  :quiet="quiet"
                  v-if="descriptor.relations.find((item) => item.field === field.key)"
                  :metadata="descriptor"
                  :field="effectiveField(field)"
                  :relation="descriptor.relations.find((item) => item.field === field.key)!"
                  :record="record"
                  :model-value="relationValue(field.key)"
                  :original-value="originalValues?.[field.key]"
                  :disabled="
                    busy ||
                    field.key === lockedRelation ||
                    !writable.has(field.key) ||
                    !state(field).editable
                  "
                  :control-draft="entries[field.key]?.controls"
                  :invalid="invalid"
                  :described-by="describedBy"
                  class="record-control"
                  @update:model-value="relationChanged(field.key, $event)"
                  @pending="relationPending(field, $event)"
                  @loaded="
                    !Object.hasOwn(loadedRelations, field.key) &&
                    (loadedRelations[field.key] = $event)
                  "
                />
              </FieldErrorTooltip>
            </div>
            <FieldEditor
              :size="size"
              pills
              :quiet="quiet"
              v-else-if="writable.has(field.key) && state(field).editable"
              compact-actions
              :field="effectiveField(field)"
              :all-day="allDay(field)"
              :label="labels.field(descriptor.key, field.key)"
              :entry="entry(field)"
              :error="issues[field.key]"
              :error-revision="errorRevision"
              :disabled="busy || conflictKeys.has(field.key) || !state(field).editable"
              :object-key="descriptor.key"
              :record-id="record?.id"
              :model-revision="descriptor.modelRevision"
              @change="change(field.key, $event)"
            />
            <div v-else class="record-field-editor">
              <div class="record-field-heading">
                <span
                  class="text-sm font-medium"
                  :title="labels.field(descriptor.key, field.key)"
                  >{{ labels.field(descriptor.key, field.key) }}</span
                >
                <UBadge class="record-field-status" color="neutral" variant="subtle" size="xs">
                  {{
                    labels.t(
                      field.computed
                        ? 'computed'
                        : field.editability === 'api_only'
                          ? 'apiOnly'
                          : 'readOnly',
                    )
                  }}
                </UBadge>
              </div>
              <div class="record-control" :data-field-type="field.resultType">
                <FieldErrorTooltip :error="issues[field.key]">
                  <PreviewFieldValue
                    :size="size"
                    :field="field"
                    :all-day="allDay(field)"
                    :value="initialValue(field)"
                    :object-key="descriptor.key"
                    :record-id="record?.id"
                  />
                </FieldErrorTooltip>
              </div>
            </div>
          </RecordFieldShell>
        </template>
      </component>
      <UFormField
        v-for="field in editable.filter((f) => choices?.[f.key] && state(f).visible)"
        :key="field.key"
        :label="labels.field(descriptor.key, field.key)"
        :size="size"
      >
        <FieldErrorTooltip v-slot="{ invalid, describedBy }" :error="issues[field.key]">
          <USelect
            :model-value="
              choices![field.key]!.findIndex((o) => sameValue(o.value, formValues[field.key]))
            "
            :disabled="busy || !state(field).editable || choices![field.key]!.length < 2"
            :items="choices![field.key]!.map((o, i) => ({ value: i, label: o.label }))"
            :aria-invalid="invalid || undefined"
            :aria-describedby="describedBy"
            :placeholder="
              choices![field.key]!.length
                ? uiText('selectValue')
                : uiText('formsNoAvailableOptions')
            "
            @update:model-value="chooseFiltered(field, Number($event))"
          />
        </FieldErrorTooltip>
      </UFormField>
      <slot name="after-fields" />

      <div
        v-if="!externalActions"
        class="sticky bottom-0 flex justify-end gap-2 border-t border-default bg-default/95 py-4 backdrop-blur"
      >
        <UButton color="neutral" variant="outline" :disabled="busy" @click="emit('cancel')">
          {{ labels.t('cancel') }}
        </UButton>
        <UButton
          v-if="!dirtySave || dirty"
          type="submit"
          :loading="busy"
          :disabled="saveDisabled"
          variant="ghost"
          size="md"
          >{{ labels.t(original ? 'save' : 'create') }}</UButton
        >
      </div>
    </form>
  </FieldTheme>
</template>
