<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { computed, onBeforeUnmount, ref, shallowRef, watch, provide } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import UModal from '@nuxt/ui/components/Modal.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import UFormField from '@nuxt/ui/components/FormField.vue';
import { pipelineInputsPort } from './pipeline-inputs';
import { requireInjection } from '@core/runtime/injection';
import { fieldsPort, recordsPort, metadataPort } from '@core/runtime/ports';
import { useLabels } from '@core/i18n/use-labels';
import { useRecordValidation } from '@core/forms/record-validation';
import { compileDraft, draftValue, inputEntry, type DraftEntry } from '@core/forms/record-draft';
import { fieldRuleContext } from '@core/forms/field-rule-context';
import { expressionSourceText } from '@core/formulas/expression-source';
import { invalidRuleValue } from '@core/filters/field-rules';
import type { RecordValues } from '@core/records/contracts';
import FieldEditor from '@core/fields/FieldEditor.vue';
import RelationInput from '@core/relations/views/RelationInput.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import LoadingState from '@core/ui/LoadingState.vue';
import type { Filter } from '@core/records/contracts';
import { conditionOperatorLabel } from '@core/filters/condition-types';
import { contextLabels, readDynamicValue } from '@core/filters/dynamic-value';
const uiText = useUiText();
const inputs = requireInjection(pipelineInputsPort);
const api = requireInjection(recordsPort);
const metadataApi = requireInjection(metadataPort);
const registry = requireInjection(fieldsPort);
const labels = useLabels();
const request = inputs.current;
const metadata = useQuery({
  queryKey: computed(() => ['metadata', 'object', request.value?.objectKey]),
  queryFn: ({ signal }) => metadataApi.object(request.value!.objectKey, signal),
  enabled: computed(() => Boolean(request.value)),
});
const record = useQuery({
  queryKey: computed(() => [
    'records',
    request.value?.objectKey,
    'pipeline-input-snapshot',
    request.value?.recordId,
  ]),
  queryFn: ({ signal }) => api.get(request.value!.objectKey, request.value!.recordId, signal),
  enabled: computed(() => Boolean(request.value)),
});
const fields = computed(
  () =>
    request.value?.fields.flatMap((key) => {
      const field = metadata.data.value?.fields.find((field) => field.key === key);
      return field?.api.write && field.uiEditable ? [{ ...field, required: false }] : [];
    }) ?? [],
);
function describe(filter: Filter): string {
  if ('logic' in filter) {
    const operator = uiText(filter.logic === 'or' ? 'pipelinesLogicalOr' : 'pipelinesLogicalAnd');
    return `(${filter.filters.map(describe).join(` ${operator} `)})`;
  }
  const descriptor = metadata.data.value;
  const field = descriptor?.fields.find((field) => field.key === filter.field);
  const name = labels.field(request.value?.objectKey ?? '', filter.field);
  const operator = conditionOperatorLabel(field?.resultType ?? '', filter.op);
  if (!('value' in filter)) return `${name}: ${operator}`;
  const display = (value: unknown): string => {
    const dynamic = readDynamicValue(value);
    if (dynamic && '$expr' in dynamic) return expressionSourceText(dynamic.$expr);
    if (dynamic)
      return '$context' in dynamic
        ? contextLabels[dynamic.$context]
        : labels.field(dynamic.$object ?? request.value?.objectKey ?? '', dynamic.$field);
    return field
      ? registry.resolve(field).handler.format(value, {
          field,
          objectKey: request.value?.objectKey,
          timeZone: labels.timeZone.value,
          locale: labels.locale.value,
        })
      : String(value ?? '—');
  };
  const value = Array.isArray(filter.value)
    ? filter.value.map(display).join(', ')
    : display(filter.value);
  return `${name}: ${operator} ${value}`;
}
const entries = ref<Record<string, DraftEntry>>({});
const validation = useRecordValidation(() => request.value?.objectKey ?? '');
watch(request, () => validation.clear());
watch(
  () => request.value?.error,
  (error) => {
    if (error) validation.report(error);
  },
);
const initialized = shallowRef<unknown>();
provide(fieldRuleContext, {
  fields: computed(() => metadata.data.value?.fields ?? []),
  metadata: computed(() => metadata.data.value),
  record: computed(() => record.data.value),
  persisted: computed(() => record.data.value?.values ?? {}),
  values: computed<RecordValues>(() => {
    const values = { ...record.data.value?.values, ...request.value?.values };
    for (const [key, entry] of Object.entries(entries.value)) {
      const field = fields.value.find((field) => field.key === key);
      if (!field) continue;
      try {
        values[key] = draftValue(
          field,
          entry,
          registry,
          labels.timeZone.value,
          labels.locale.value,
          false,
        );
      } catch {
        values[key] = invalidRuleValue;
      }
    }
    return values;
  }),
});
watch(
  [request, metadata.data, record.data],
  ([current, descriptor, record]) => {
    if (
      !current ||
      !descriptor ||
      !record ||
      record.objectKey !== current.objectKey ||
      record.id !== current.recordId
    )
      return;
    if (initialized.value === current) return;
    initialized.value = current;
    entries.value = {};

    for (const field of fields.value)
      entries.value[field.key] = inputEntry(
        field,
        Object.hasOwn(current.values, field.key)
          ? current.values[field.key]
          : record.values[field.key],
        registry,
        labels.timeZone.value,
        labels.locale.value,
      );
  },
  { immediate: true },
);
function relation(key: string) {
  return metadata.data.value?.relations.find((relation) => relation.field === key);
}
function relationValue(key: string): unknown {
  try {
    return JSON.parse(String(entries.value[key]?.input ?? 'null')) as unknown;
  } catch {
    return null;
  }
}
function relationChanged(key: string, value: unknown) {
  entries.value[key] = { state: 'value', input: JSON.stringify(value) };
}
function submit() {
  if (!metadata.data.value || !record.data.value || !request.value) return;
  const descriptor = {
    ...metadata.data.value,
    fields: metadata.data.value.fields.map(
      (field) => fields.value.find((item) => item.key === field.key) ?? field,
    ),
  };
  const result = compileDraft(
    descriptor,
    entries.value,
    { ...record.data.value.values, ...request.value.values },
    registry,
    labels.timeZone.value,
    labels.locale.value,
  );
  if (result.issues.length) {
    validation.show(result.issues.map(({ field, code }) => ({ field, text: labels.t(code) })));
    return;
  }
  request.value.complete(result.values);
}
onBeforeUnmount(() => inputs.cancelAll());
</script>
<template>
  <UModal
    :open="!!request"
    :dismissible="!request?.pending"
    :title="uiText('pipelinesFieldsForTransitionToStage')"
    :ui="{ content: 'sm:max-w-xl' }"
    @update:open="!$event && request?.complete(undefined)"
  >
    <template #body
      ><div class="space-y-4">
        <p class="text-sm text-muted">
          {{ request?.message }} {{ uiText('pipelinesFieldChangesAndTheStageWillBe') }}
        </p>
        <div
          v-if="request?.conditions.length && metadata.data.value"
          class="rounded-md bg-elevated p-3 text-sm"
        >
          <p class="font-medium">{{ uiText('pipelinesPrerequisites') }}</p>
          <ul class="mt-1 space-y-1">
            <li v-for="(condition, index) in request.conditions" :key="index">
              {{ describe(condition) }}
            </li>
          </ul>
        </div>
        <ErrorState
          v-if="metadata.error.value || record.error.value"
          :error="metadata.error.value ?? record.error.value"
          @retry="
            metadata.refetch();
            record.refetch();
          "
        />
        <LoadingState v-else-if="!metadata.data.value || !record.data.value" />
        <template v-else
          ><div v-for="field in fields" :key="field.key">
            <UFormField
              v-if="relation(field.key) && entries[field.key]"
              :label="labels.field(metadata.data.value.key, field.key)"
              size="sm"
            >
              <RelationInput
                size="sm"
                :metadata="metadata.data.value"
                :relation="relation(field.key)!"
                :field="field"
                :record="record.data.value"
                :model-value="relationValue(field.key)"
                :invalid="Boolean(validation.issues[field.key])"
                :disabled="request?.pending"
                :control-draft="entries[field.key]?.controls"
                @update:model-value="relationChanged(field.key, $event)"
                @pending="entries[field.key] = { ...entries[field.key]!, controls: $event }"
              />
            </UFormField>
            <FieldEditor
              size="sm"
              v-else-if="entries[field.key]"
              :field="field"
              :label="labels.field(metadata.data.value.key, field.key)"
              :entry="entries[field.key]!"
              :error="validation.issues[field.key]"
              :disabled="request?.pending"
              :object-key="metadata.data.value.key"
              :record-id="record.data.value.id"
              :record-version="record.data.value.version"
              :model-revision="metadata.data.value.modelRevision"
              @change="entries[field.key] = $event"
            />
            <p
              v-for="origin in request?.fieldOrigins[field.key]"
              :key="origin.direction"
              class="mt-1 text-xs text-muted"
            >
              {{
                origin.direction === 'exit'
                  ? uiText('pipelinesToExitTheStage')
                  : uiText('pipelinesToEnterTheStage')
              }}
              «{{ origin.stage }}»
            </p>
          </div>
          <ErrorState
            v-if="request && fields.length !== request.fields.length"
            :error="uiText('pipelinesRequiredFieldsNotEditable')"
        /></template></div
    ></template>
    <template #footer
      ><div class="flex w-full justify-end gap-2">
        <UButton
          color="neutral"
          variant="outline"
          :disabled="request?.pending"
          @click="request?.complete(undefined)"
          >{{ uiText('cancel') }}</UButton
        ><UButton
          :disabled="
            request?.pending ||
            !record.data.value ||
            !metadata.data.value ||
            initialized !== request ||
            fields.length !== request?.fields.length
          "
          @click="submit"
          >{{ uiText('pipelinesContinueTransition') }}</UButton
        >
      </div></template
    >
  </UModal>
</template>
