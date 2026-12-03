<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { recordFieldValue, recordFieldValues } from '@core/layouts/record-layout';
import { computed, inject, ref, useId } from 'vue';
import type { FieldDescriptor, ObjectDescriptor } from '@core/metadata/contracts';
import type { RecordEnvelope, RecordValues } from '../contracts';
import { useRecordActions } from '../use-record-actions';
import { sameValue } from '../value-equality';
import { fieldPlacementContext } from '@core/layouts/field-placement-context';
import { useLabels } from '@core/i18n/use-labels';
import PreviewFieldValue from '@core/forms/PreviewFieldValue.vue';
import { recordPreviewContext } from '@core/forms/use-record-preview';
import CopyValueButton from '@core/ui/CopyValueButton.vue';
import RecordFieldShell from '@core/ui/RecordFieldShell.vue';
import WorkingHoursControl from '@core/resources/WorkingHoursControl.vue';
import InlineFieldEditor from './InlineFieldEditor.vue';
import ImageValue from '@core/fields/views/ImageValue.vue';
import { inlineDraftContext } from '@core/forms/inline-draft-context';
import { fieldRuleState } from '@core/filters/field-rules';
import { fieldRuleContext } from '@core/forms/field-rule-context';
import {
  isAllDayCalendarField,
  calendarFieldKeys,
} from '@core/presentation/calendar/event-projection';
import { fieldEditingPort } from '@core/fields/field-editing';
import { fieldAddressKey } from '@core/fields/field-highlight';
import type { InlineControl } from '../inline-field-editor-props';
import { formatPhone, phoneSettings } from '@core/fields/contact-values';
import { usePhoneDefaults } from '@core/fields/phone-defaults';
const uiText = useUiText();
const props = defineProps<{
  field: FieldDescriptor;
  metadata: ObjectDescriptor;
  record: RecordEnvelope;
  disabled?: boolean;
  heading?: boolean;
  label?: string;
  hideLabel?: boolean;
  automatic?: boolean;
  control?: InlineControl;
}>();
const labels = useLabels();
const phoneDefaults = usePhoneDefaults(() => props.field.resultType === 'phone');
const placement = inject(fieldPlacementContext, undefined);
const fieldLabel = computed(
  () =>
    props.label ?? (placement?.value.title || labels.field(props.metadata.key, props.field.key)),
);
const actions = useRecordActions();
const editing = inject(fieldEditingPort, undefined);
const draft = inject(inlineDraftContext, undefined);
const ruleContext = inject(fieldRuleContext, undefined);
const allDay = computed(() =>
  isAllDayCalendarField(
    props.metadata,
    props.field.key,
    ruleContext?.values.value ?? recordFieldValues(props.metadata.fields, props.record),
  ),
);
const ruleState = computed(() =>
  fieldRuleState(
    props.field,
    ruleContext?.values.value ?? recordFieldValues(props.metadata.fields, props.record),
    props.metadata.fields,
  ),
);
const effectiveField = computed(() => ({ ...props.field, required: ruleState.value.required }));
const formId = `inline-field-${useId()}`;
const editor = ref<InstanceType<typeof InlineFieldEditor>>();
const preview = inject(recordPreviewContext, undefined);
const value = computed(() => {
  if (props.field.computed && preview?.value.status === 'ready')
    return preview.value.values[props.field.key];
  return recordFieldValue(props.field, props.record);
});
const hasEditor = computed(
  () =>
    props.metadata.actions['update'] === true &&
    props.field.uiEditable &&
    props.field.inlineEditable &&
    ruleState.value.editable &&
    !props.field.computed,
);
const canEdit = computed(() => hasEditor.value && !props.disabled);
const canCopy = computed(
  () =>
    props.field.copyable &&
    value.value !== null &&
    value.value !== undefined &&
    !Array.isArray(value.value) &&
    !['relation', 'relation_many', 'enum', 'multi_enum'].includes(props.field.resultType),
);
const copyText = computed(() => {
  if (props.field.resultType !== 'phone') return String(value.value);
  return formatPhone(
    value.value,
    phoneSettings(props.field.config, phoneDefaults?.data.value).displayFormat,
  );
});
function cancel() {
  draft?.clear(props.field.key);
}
function autosave(values: RecordValues, baseline: unknown) {
  if (!canEdit.value) return Promise.resolve(undefined);
  return actions.updateQueued(
    () => props.record,
    values,
    props.metadata.modelRevision,
    (latest) => sameValue(recordFieldValue(props.field, latest), baseline),
    undefined,
    { errorMode: 'throw' },
  );
}
defineExpose({ flushAutosave: () => editor.value?.flushAutosave() });
async function save(
  values: RecordValues,
  saved: (accepted?: RecordValues) => void,
  finished?: (error?: unknown) => void,
) {
  let failure: unknown;
  try {
    if (!canEdit.value) return;
    const calendarKeys = calendarFieldKeys(props.metadata);
    if (
      editing &&
      calendarKeys.includes(props.field.key) &&
      Object.keys(values).every((key) => calendarKeys.includes(key))
    ) {
      // Submit the user's edited fields; the server derives calendar companions
      // from the latest committed interval inside the existing transaction.
      const intentions = Object.keys(values).filter((fieldKey) =>
        editing.participants.has(
          fieldAddressKey({ objectKey: props.metadata.key, recordId: props.record.id, fieldKey }),
        ),
      );
      if (intentions.length)
        values = Object.fromEntries(intentions.map((key) => [key, values[key]]));
    }
    const baseline = { ...props.record.values };
    const result = await actions.updateQueued(
      () => props.record,
      values,
      props.metadata.modelRevision,
      (latest) => Object.keys(values).every((key) => sameValue(latest.values[key], baseline[key])),
      undefined,
      { errorMode: 'throw' },
    );
    if (result) {
      saved(result.values);
    }
  } catch (error) {
    failure = error;
  } finally {
    finished?.(failure);
  }
}
</script>

<template>
  <RecordFieldShell
    :address="{ objectKey: metadata.key, recordId: record.id, fieldKey: field.key }"
    :class="{ 'record-title-field': heading, 'record-field--interactive': canEdit }"
    :data-field-key="field.key"
    :data-label-position="field.type === 'rich_text' ? 'top' : placement?.labelPosition"
    :data-hide-title="placement?.hideTitle || undefined"
  >
    <div class="record-field-heading">
      <span v-if="!heading && !hideLabel" class="text-sm font-medium" :title="fieldLabel">{{
        fieldLabel
      }}</span>
      <span v-else class="sr-only">{{ fieldLabel }}</span>
      <span
        v-if="record.pendingCalculations?.includes(field.key)"
        role="status"
        class="ml-2 text-xs text-muted"
        >{{ uiText('recordsRecalculationIncomplete') }}</span
      >
    </div>
    <WorkingHoursControl
      v-if="
        field.key === 'workingHours' && ['PlanningResource', 'Performer'].includes(metadata.key)
      "
      :value="value"
      :disabled="!canEdit"
      :save="async (hours) => !!(await autosave({ workingHours: hours }, value))"
    />
    <InlineFieldEditor
      v-else-if="hasEditor || field.type === 'rich_text' || control"
      ref="editor"
      :metadata="metadata"
      :automatic="automatic"
      :autosave="automatic ? autosave : undefined"
      :control="control"
      :record="record"
      :field="effectiveField"
      :all-day="allDay"
      :value="value"
      :busy="actions.busy.value"
      quiet
      :heading="heading"
      :read-only="!canEdit"
      :object-key="metadata.key"
      :model-revision="metadata.modelRevision"
      :form-id="formId"
      external-actions
      @save="save"
      @cancel="cancel"
    >
      <template #trailing="{ focused }">
        <CopyValueButton
          v-if="canCopy && !focused"
          :value="copyText"
          :always-visible="heading || field.resultType === 'phone'"
        />
      </template>
    </InlineFieldEditor>
    <ImageValue
      v-else-if="field.type === 'image'"
      :value="value"
      :object-key="metadata.key"
      :cover="field.config['mode'] === 'cover'"
      :size="1024"
      large
    />
    <div v-else-if="heading" class="record-heading-editor">
      <h1 class="record-value">{{ value ?? '' }}</h1>
      <CopyValueButton v-if="canCopy" :value="copyText" always-visible />
    </div>
    <component
      v-else
      :is="heading ? 'h1' : 'div'"
      class="record-control"
      :data-field-type="field.resultType"
    >
      <span class="min-w-0 grow"
        ><PreviewFieldValue
          :field="field"
          :all-day="allDay"
          :value="value"
          :object-key="metadata.key"
          :record-id="record.id"
      /></span>
    </component>
  </RecordFieldShell>
</template>
