<script setup lang="ts">
import { rejectedPipelineValues } from '@core/pipelines/pipeline-inputs';
import { computed, inject, onScopeDispose, provide, reactive, watch } from 'vue';
import { inlineDraftRecoveryPort, type InlineDraftValues } from './inline-draft-recovery';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import type { RecordEnvelope, RecordValues } from '@core/records/contracts';
import { inlineDraftContext } from './inline-draft-context';
import { recordPreviewContext, useRecordPreview } from './use-record-preview';
import { relationFormContext } from '@core/relations/relation-values';
import { sameValue } from '@core/records/value-equality';
import { draftFieldType, inputEntry } from './record-draft';
import { fieldsPort } from '@core/runtime/ports';
import { requireInjection } from '@core/runtime/injection';
import { useLabels } from '@core/i18n/use-labels';
import {
  calculateCalendarFields,
  calendarFieldKeys,
} from '@core/presentation/calendar/event-projection';
import { fieldRuleContext } from './field-rule-context';
import { useRecordValidation, recordValidationContext } from './record-validation';
import { fieldRuleState, invalidRuleValue } from '@core/filters/field-rules';
import { recordFieldValues } from '@core/layouts/record-layout';

const props = defineProps<{
  metadata: ObjectDescriptor;
  record: RecordEnvelope;
  recover?: boolean;
}>();
const emit = defineEmits<{ dirty: [value: boolean]; retained: [keys: string[]] }>();
const runtime = requireInjection(fieldsPort);
const labels = useLabels();
const validation = useRecordValidation(
  () => props.metadata.key,
  (error) => {
    const values = rejectedPipelineValues(error, props.metadata.key, props.record.id);
    for (const [key, value] of Object.entries(values ?? {})) {
      const field = fieldsByKey.value.get(key);
      if (!field || (lease && !lease.current(key))) continue;
      drafts[key] = {
        value,
        valid: true,
        original: drafts[key]?.original ?? props.record.values[key],
        entry: {
          ...inputEntry(field, value, runtime, labels.timeZone.value, labels.locale.value),
          sourceType: draftFieldType(field),
        },
      };
    }
  },
);
provide(recordValidationContext, validation);
const fieldsByKey = computed(
  () => new Map(props.metadata.fields.map((field) => [field.key, field])),
);
const calendarKeys = computed(() => calendarFieldKeys(props.metadata));
const recovery = inject(inlineDraftRecoveryPort, undefined);
const lease = props.recover ? recovery?.acquire(props.metadata, props.record) : undefined;
const drafts = lease?.fields ?? reactive<InlineDraftValues>({});
onScopeDispose(() => lease?.release());
watch(
  [() => props.metadata, () => props.record],
  () => lease?.reconcile(props.metadata, props.record),
  { flush: 'sync', immediate: true },
);
const saving = reactive<Record<string, boolean>>({});
const busy = computed(() => Object.values(saving).some(Boolean));
const changed = computed(() =>
  Object.entries(drafts).filter(([, item]) => !item.valid || !sameValue(item.value, item.original)),
);
const conflicts = computed(() =>
  changed.value
    .filter(([key, item]) => {
      const field = fieldsByKey.value.get(key);
      return (
        !field ||
        !field.uiEditable ||
        (item.entry?.sourceType !== undefined && item.entry.sourceType !== draftFieldType(field))
      );
    })
    .map(([key, item]) => ({ key, input: item.entry?.input })),
);
watch(changed, (items) => emit('dirty', items.length > 0), { immediate: true, flush: 'sync' });
watch(
  () => [...new Set([...Object.keys(drafts), ...Object.keys(saving).filter((key) => saving[key])])],
  (keys, previous) => {
    if (keys.length || previous?.length) emit('retained', keys);
  },
  { flush: 'sync', immediate: true },
);
function snapshot() {
  const calendarKeys = calendarFieldKeys(props.metadata);
  const calendarChanged = changed.value.some(([key]) => calendarKeys.includes(key));
  const pending = calendarChanged
    ? Object.entries(drafts).filter(
        ([key]) =>
          calendarKeys.includes(key) || changed.value.some(([changedKey]) => key === changedKey),
      )
    : changed.value;
  return {
    entries: Object.fromEntries(
      pending.map(([key, item]) => [
        key,
        item.entry
          ? { ...item.entry }
          : { state: 'value' as const, input: JSON.stringify(item.value) },
      ]),
    ),
    original: Object.fromEntries(Object.entries(drafts).map(([key, item]) => [key, item.original])),
  };
}
function reset() {
  validation.clear();
  for (const key of Object.keys(drafts)) delete drafts[key];
  lease?.settle();
}
const autosaves = new Set<() => Promise<void>>();
async function flushAutosaves() {
  for (const flush of [...autosaves]) await flush();
}
defineExpose({ snapshot, busy, reset, flushAutosaves, validation });
const previewInputs = computed(() =>
  Object.entries(drafts).map(([key, item]) => {
    const field = fieldsByKey.value.get(key);
    return {
      key,
      revision: item,
      valid: !(
        !item.valid ||
        !field ||
        !field.uiEditable ||
        (item.entry?.sourceType !== undefined && item.entry.sourceType !== draftFieldType(field))
      ),
    };
  }),
);
const values = computed<RecordValues | null>(() =>
  previewInputs.value.some((input) => !input.valid)
    ? null
    : Object.fromEntries(Object.entries(drafts).map(([key, item]) => [key, item.value])),
);
const preview = useRecordPreview(
  () => props.metadata,
  () => props.record,
  () => values.value,
  () => previewInputs.value,
);
provide(recordPreviewContext, preview);
const candidateValues = computed(() =>
  recordFieldValues(props.metadata.fields, props.record, {
    ...props.record.values,
    ...Object.fromEntries(
      Object.entries(drafts).map(([key, item]) => [
        key,
        item.valid ? item.value : invalidRuleValue,
      ]),
    ),
  }),
);
function fieldVisible(key: string) {
  const field = fieldsByKey.value.get(key);
  return !!field && fieldRuleState(field, candidateValues.value, props.metadata.fields).visible;
}
provide(fieldRuleContext, {
  fields: computed(() => props.metadata.fields),
  persisted: computed(() => recordFieldValues(props.metadata.fields, props.record)),
  metadata: computed(() => props.metadata),
  record: computed(() => props.record),
  values: candidateValues,
});
provide(inlineDraftContext, {
  registerAutosave(flush) {
    autosaves.add(flush);
    return () => autosaves.delete(flush);
  },
  get: (key) => drafts[key],
  captureSave: (keys) => {
    const captured = new Map(keys.map((key) => [key, drafts[key]]));
    return (accepted) => {
      const unchanged = keys.every((key) => drafts[key] === captured.get(key));
      if (!unchanged) {
        for (const key of keys) {
          const current = drafts[key];
          if (current && Object.hasOwn(accepted, key))
            drafts[key] = { ...current, original: accepted[key] };
        }
      }
      return unchanged;
    };
  },
  change: (key, value, valid, entry, original = props.record.values[key]) => {
    if (lease && !lease.current(key)) return;
    const before = calendarKeys.value.includes(key)
      ? {
          ...props.record.values,
          ...Object.fromEntries(
            Object.entries(drafts)
              .filter(([, item]) => item.valid)
              .map(([key, item]) => [key, item.value]),
          ),
        }
      : undefined;
    const field = fieldsByKey.value.get(key);
    const sourceType =
      drafts[key]?.entry?.sourceType ?? entry?.sourceType ?? (field && draftFieldType(field));
    drafts[key] = {
      value,
      valid,
      entry: { ...(entry ?? { state: 'value', input: JSON.stringify(value) }), sourceType },
      original,
    };
    if (valid && before) {
      const calculated = calculateCalendarFields(
        props.metadata,
        before,
        { [key]: value },
        labels.timeZone.value,
      );
      for (const [relatedKey, relatedValue] of Object.entries(calculated)) {
        if (relatedKey === key && sameValue(relatedValue, value)) continue;
        const relatedField = fieldsByKey.value.get(relatedKey);
        if (!relatedField) continue;
        drafts[relatedKey] = {
          value: relatedValue,
          valid: true,
          original: drafts[relatedKey]?.original ?? props.record.values[relatedKey],
          entry: {
            ...inputEntry(
              relatedField,
              relatedValue,
              runtime,
              labels.timeZone.value,
              labels.locale.value,
            ),
            sourceType: draftFieldType(relatedField),
          },
        };
      }
    }
  },
  clear: (key) => {
    const keys = calendarFieldKeys(props.metadata);
    for (const relatedKey of keys.includes(key) ? keys : [key]) delete drafts[relatedKey];
    lease?.settle();
  },
  groupChanges: (key) => {
    const keys = calendarFieldKeys(props.metadata);
    if (!keys.includes(key)) return undefined;
    if (!changed.value.some(([relatedKey]) => keys.includes(relatedKey))) return undefined;
    if (keys.some((relatedKey) => drafts[relatedKey] && !drafts[relatedKey].valid)) return null;
    const pending = Object.fromEntries(
      keys
        .filter((relatedKey) => drafts[relatedKey])
        .map((relatedKey) => [relatedKey, drafts[relatedKey]!.value]),
    );
    return Object.keys(pending).length ? pending : undefined;
  },
  setBusy: (key, value) => {
    saving[key] = value;
  },
});
provide(relationFormContext, {
  metadata: props.metadata,
  record: props.record,
  values: candidateValues,
});
watch(
  () => `${props.record.objectKey}:${props.record.id}`,
  () => {
    validation.clear();
    for (const key of Object.keys(drafts)) delete drafts[key];
  },
);
</script>

<template><slot :conflicts="conflicts" :field-visible="fieldVisible" /></template>
