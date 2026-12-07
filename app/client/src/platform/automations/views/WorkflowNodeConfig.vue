<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import WorkflowCallSettings from './WorkflowCallSettings.vue';
import AppIcon from '@core/ui/AppIcon.vue';
import { useLabels } from '@core/i18n/use-labels';
import { computed, inject, onBeforeUnmount, ref, watch } from 'vue';
import USelect from '@nuxt/ui/components/Select.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import UCheckbox from '@nuxt/ui/components/Checkbox.vue';
import HumanFieldSettings from './HumanFieldSettings.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import type { ObjectDescriptor, RelationDescriptor } from '@core/metadata/contracts';
import type { WorkflowNode } from '../application/graph';
import type { WorkflowDefinition } from '../application/workflows-api';
import type { ReferenceOption, ValueType } from '../application/reference-options';
import WorkflowActorPicker from './WorkflowActorPicker.vue';
import { referenceOptions } from '../application/reference-options';
import {
  authoredApprovalChoiceSchema,
  authoredHumanFieldSchema,
  defaultApprovalChoices,
  type AuthoredHumanField,
} from '../application/human-tasks-api';
import WorkflowTaskFields from './WorkflowTaskFields.vue';
import WorkflowScheduleValue from './WorkflowScheduleValue.vue';
import WorkflowHttpFields from './WorkflowHttpFields.vue';
import WorkflowFilterValue from './WorkflowFilterValue.vue';
import { workflowBinding, type WorkflowBinding } from '../application/workflow-expression';
import { scheduleFieldKeys, taskCoreFieldKeys } from '../application/task-node-presets';
import WorkflowServiceField from './WorkflowServiceField.vue';
import WorkflowRecordSelector from './WorkflowRecordSelector.vue';
import WorkflowValue from './WorkflowValue.vue';
import WorkflowRecordValue from './WorkflowRecordValue.vue';
import FilterBuilder from '@core/filters/FilterBuilderEditor.vue';
import type { Filter } from '@core/records/contracts';
import { workflowValidationAttemptKey } from '../application/workflow-validation';
const uiText = useUiText();
const props = defineProps<{
  node: WorkflowNode;
  sources: WorkflowNode[];
  objects: ObjectDescriptor[];
  nested: boolean;
  workflowId?: string;
  itemType?: ValueType;
  enclosing?: ReferenceOption[];
  trigger?: WorkflowDefinition['trigger'];
}>();
const emit = defineEmits<{
  openWorkflow: [id: string];
  change: [config: Record<string, unknown>];
  invalid: [boolean];
}>();
const invalidFields = ref<Record<string, boolean>>({});
const validationAttempted = inject(workflowValidationAttemptKey, ref(false));
const labels = useLabels();
onBeforeUnmount(() => emit('invalid', false));
const filters = computed(() =>
  Array.isArray(props.node.config['filters'])
    ? (props.node.config['filters'] as Filter<WorkflowBinding>[])
    : [],
);
watch(invalidFields, (value) => emit('invalid', Object.values(value).some(Boolean)), {
  deep: true,
});
function field(key: string) {
  return object.value?.fields.find((f) => f.key === key);
}
const references = computed(() =>
  referenceOptions(
    props.sources,
    props.objects,
    props.nested,
    props.trigger,
    props.itemType,
    labels,
    props.enclosing,
  ),
);
const object = computed(() => props.objects.find((o) => o.key === props.node.config['objectKey']));
const recordNode = computed(() =>
  ['create', 'read', 'update', 'delete', 'restore', 'relate', 'unrelate'].includes(props.node.kind),
);
function relationAddress(relation: RelationDescriptor) {
  return JSON.stringify([relation.sourceObject, relation.key, relation.direction]);
}
const relation = computed(() => {
  const config = props.node.config;
  const candidates =
    object.value?.relations.filter(
      (item) =>
        item.key === config['relationKey'] &&
        (!config['sourceObject'] || item.sourceObject === config['sourceObject']) &&
        (typeof config['reverse'] !== 'boolean' ||
          (item.direction === 'reverse') === config['reverse']),
    ) ?? [];
  return candidates.length === 1 ? candidates[0] : undefined;
});
function selectRelation(address: string) {
  const selected = object.value?.relations.find((item) => relationAddress(item) === address);
  if (!selected) return;
  emit('change', {
    ...props.node.config,
    relationKey: selected.key,
    sourceObject: selected.sourceObject,
    reverse: selected.direction === 'reverse',
    targetObject: selected.relatedObjects[0],
    targetId: null,
  });
}
const values = computed<Record<string, unknown>>(() => {
  const value = props.node.config['values'];
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
});
const specializedKeys = computed(
  () =>
    new Set(
      object.value
        ? [
            ...scheduleFieldKeys(object.value),
            ...(object.value.key === 'Task' && ['create', 'update'].includes(props.node.kind)
              ? taskCoreFieldKeys(object.value, props.node.kind as 'create' | 'update')
              : []),
          ]
        : [],
    ),
);
const otherValues = computed(() =>
  Object.fromEntries(
    Object.entries(values.value).filter(([key]) => !specializedKeys.value.has(key)),
  ),
);
const rawFields = computed((): unknown[] => {
  const fields = props.node.config['fields'];
  return Array.isArray(fields) ? fields : [];
});
const fields = computed(() =>
  rawFields.value.flatMap((field, index) => {
    const parsed = authoredHumanFieldSchema.safeParse(field);
    return parsed.success ? [{ field: parsed.data, index }] : [];
  }),
);
function changeField(index: number, field: AuthoredHumanField) {
  set(
    'fields',
    rawFields.value.map((item, i) => (i === index ? field : item)),
  );
}
function removeField(index: number) {
  set(
    'fields',
    rawFields.value.filter((_, i) => i !== index),
  );
}
const approvalChoices = computed(() => {
  const parsed = authoredApprovalChoiceSchema
    .array()
    .safeParse(props.node.config['approvalChoices']);
  return parsed.success && parsed.data.length ? parsed.data : defaultApprovalChoices;
});
function approvalChoice(approved: boolean) {
  return approvalChoices.value.find((choice) => choice.approved === approved);
}
function allowApproval(approved: boolean, allowed: boolean) {
  set(
    'approvalChoices',
    allowed
      ? [...approvalChoices.value, { approved, label: '' }]
      : approvalChoices.value.filter((choice) => choice.approved !== approved),
  );
}
function setApprovalLabel(approved: boolean, label: unknown) {
  set(
    'approvalChoices',
    approvalChoices.value.map((choice) =>
      choice.approved === approved ? { ...choice, label } : choice,
    ),
  );
}
function set(key: string, value: unknown) {
  emit('change', { ...props.node.config, [key]: value });
}
function mergeConfig(patch: Record<string, unknown>) {
  const next = { ...props.node.config, ...patch };
  for (const key of Object.keys(patch)) if (patch[key] === undefined) delete next[key];
  emit('change', next);
}
function changeDelivery(delivery: string) {
  if (delivery === 'inline') {
    delete invalidFields.value['config:assigneeId'];
    mergeConfig({ delivery, assigneeId: undefined });
  } else set('delivery', delivery);
}
function scheduleChange(patch: Record<string, unknown>, timeZone: string) {
  mergeConfig({ values: { ...values.value, ...patch }, timeZone });
}
function removeValues(keys: string[]) {
  const next = { ...values.value };
  for (const key of keys) {
    delete next[key];
    delete invalidFields.value[key];
  }
  set('values', next);
}
function setValue(key: string, value: unknown) {
  set('values', { ...values.value, [key]: value });
}
function removeValue(key: string) {
  const next = { ...values.value };
  delete next[key];
  delete invalidFields.value[key];
  set('values', next);
}
function addField(key: string) {
  if (key)
    setValue(key, object.value?.fields.find((f) => f.key === key)?.valueSchema?.default ?? null);
}
</script>
<template>
  <div class="node-settings space-y-4">
    <template v-if="recordNode">
      <label
        >{{ uiText('object')
        }}<USelect
          :model-value="String(node.config['objectKey'] ?? '')"
          :items="objects.map((item) => ({ value: item.key, label: labels.entity(item.key) }))"
          :placeholder="uiText('trashSelectObject')"
          :aria-label="uiText('automationsStepObject')"
          @update:model-value="emit('change', { objectKey: $event })"
      /></label>
      <WorkflowRecordSelector
        v-if="node.kind !== 'create'"
        :model-value="node.config['recordId']"
        :object-key="String(node.config['objectKey'] ?? '')"
        :sources="references"
        :label="
          node.kind === 'read'
            ? uiText('automationsRecordLeaveBlankToSearchByFilters')
            : uiText('record')
        "
        :scope="node.kind === 'restore' ? 'trash' : 'active'"
        @update:model-value="set('recordId', $event)"
        @invalid="invalidFields['config:recordId'] = $event"
      />
      <template v-if="node.kind === 'create' || node.kind === 'update'">
        <WorkflowTaskFields
          v-if="object?.key === 'Task'"
          :key="node.id"
          :node-kind="node.kind"
          :object="object"
          :objects="objects"
          :values="values"
          :sources="references"
          :task-transition="node.config['taskTransition']"
          :crm-object="node.config['crmObject']"
          @values="set('values', $event)"
          @transition="set('taskTransition', $event)"
          @crm-object="mergeConfig({ crmObject: $event })"
          @config="mergeConfig"
          @invalid="invalidFields['config:task'] = $event"
        />
        <WorkflowScheduleValue
          v-if="object"
          :object="object"
          :values="values"
          :sources="references"
          :mode="node.kind === 'create' ? 'create' : 'patch'"
          @change="scheduleChange"
          @remove="removeValues"
          @invalid="invalidFields['config:schedule'] = $event"
        />
        <WorkflowServiceField
          v-if="node.kind === 'update' && object"
          :object-key="object.key"
          @created="setValue($event, null)"
        />
        <div
          v-for="(value, key) in otherValues"
          :key="key"
          class="rounded border border-default p-2"
        >
          <WorkflowRecordValue
            v-if="object && field(String(key))"
            :model-value="value"
            :field="field(String(key))!"
            :object="object"
            :sources="references"
            @update:model-value="setValue(String(key), $event)"
            @invalid="invalidFields[String(key)] = $event"
          />
          <p v-else-if="validationAttempted" role="alert" class="text-sm text-error">
            {{ key }}{{ uiText('automationsFieldUnavailableRemoveItAndSelectA') }}
          </p>
          <UButton
            type="button"
            color="error"
            variant="link"
            size="xs"
            class="mt-1"
            @click="removeValue(String(key))"
          >
            {{ uiText('automationsRemoveField') }}
          </UButton>
        </div>
        <label
          >{{ uiText('addField')
          }}<USelect
            :model-value="''"
            :items="
              (
                object?.fields.filter(
                  (field) =>
                    field.writable &&
                    !Object.hasOwn(values, field.key) &&
                    !specializedKeys.has(field.key),
                ) ?? []
              ).map((field) => ({
                value: field.key,
                label: labels.field(object!.key, field.key, field.labelKey),
              }))
            "
            :placeholder="uiText('importChooseField')"
            :aria-label="uiText('automationsAddStepField')"
            @update:model-value="addField(String($event))"
        /></label>
      </template>
      <template v-if="node.kind === 'read'">
        <FilterBuilder
          v-if="object"
          :metadata="object"
          :model-value="filters"
          :binding-parser="workflowBinding"
          @update:model-value="set('filters', $event)"
        >
          <template #value="{ row, field: filterField, update }"
            ><WorkflowFilterValue
              :model-value="row"
              :object="object"
              :field="filterField"
              :sources="references"
              @update:model-value="update"
              @invalid="invalidFields[`filter:${row.id}`] = $event"
          /></template>
        </FilterBuilder>
        <WorkflowValue
          :model-value="node.config['limit'] ?? 50"
          :sources="references"
          :expected="{ kind: 'integer' }"
          :label="uiText('automationsMaximumRecords')"
          @update:model-value="set('limit', $event)"
          @invalid="invalidFields['config:limit'] = $event"
        >
          <template #literal="{ value, update }"
            ><UInput
              type="number"
              min="1"
              max="500"
              :aria-label="uiText('automationsMaximumRecords')"
              :model-value="Number(value ?? 50)"
              @update:model-value="update(Number($event))"
          /></template>
        </WorkflowValue>
        <WorkflowValue
          :model-value="node.config['offset'] ?? 0"
          :sources="references"
          :expected="{ kind: 'integer' }"
          :label="uiText('automationsSkipRecords')"
          @update:model-value="set('offset', $event)"
          @invalid="invalidFields['config:offset'] = $event"
        >
          <template #literal="{ value, update }"
            ><UInput
              type="number"
              min="0"
              :aria-label="uiText('automationsSkipRecords')"
              :model-value="Number(value ?? 0)"
              @update:model-value="update(Number($event))"
          /></template>
        </WorkflowValue>
        <label
          >{{ uiText('automationsSortBy')
          }}<USelect
            :model-value="String(node.config['sortField'] ?? '__default__')"
            :items="[
              { value: '__default__', label: uiText('default') },
              ...(object?.fields.filter((field) => field.sortable) ?? []).map((field) => ({
                value: field.key,
                label: labels.field(object!.key, field.key, field.labelKey),
              })),
            ]"
            :aria-label="uiText('automationsStepSorting')"
            @update:model-value="set('sortField', $event === '__default__' ? null : $event)"
        /></label>
      </template>
      <template v-if="node.kind === 'relate' || node.kind === 'unrelate'">
        <label
          >{{ uiText('fieldType_relation')
          }}<USelect
            :model-value="relation ? relationAddress(relation) : ''"
            :items="
              (object?.relations ?? []).map((relation) => ({
                value: relationAddress(relation),
                label: labels.field(object!.key, relation.field),
              }))
            "
            :placeholder="uiText('automationsSelectARelation')"
            :aria-label="uiText('automationsStepRelation')"
            @update:model-value="selectRelation(String($event))"
        /></label>
        <label
          >{{ uiText('automationsRelatedRecordObject')
          }}<USelect
            :model-value="String(node.config['targetObject'] ?? '')"
            :items="
              objects
                .filter((item) => relation?.relatedObjects.includes(item.key))
                .map((item) => ({ value: item.key, label: labels.entity(item.key) }))
            "
            :placeholder="uiText('trashSelectObject')"
            :aria-label="uiText('automationsRelatedRecordObject')"
            @update:model-value="set('targetObject', $event)"
        /></label>
        <WorkflowRecordSelector
          :object-key="String(node.config['targetObject'] ?? '')"
          :model-value="node.config['targetId']"
          :sources="references"
          :label="uiText('automationsRelatedRecord')"
          @update:model-value="set('targetId', $event)"
          @invalid="invalidFields['config:targetId'] = $event"
        />
      </template>
    </template>
    <template v-else-if="node.kind === 'condition'">
      <WorkflowValue
        :model-value="node.config['left']"
        :sources="references"
        :label="uiText('automationsValueToCheck')"
        @update:model-value="set('left', $event)"
        @invalid="invalidFields['config:left'] = $event"
      />
      <label
        >{{ uiText('filterOperator')
        }}<USelect
          :model-value="String(node.config['operator'] ?? 'equals')"
          :items="[
            { value: 'equals', label: uiText('equals') },
            { value: 'not_equals', label: uiText('filterNotEqual') },
            { value: 'exists', label: uiText('automationsSet') },
            { value: 'contains', label: uiText('filterContains') },
            { value: 'gt', label: uiText('filterGreater') },
            { value: 'gte', label: uiText('filterGreaterEqual') },
            { value: 'lt', label: uiText('filterLess') },
            { value: 'lte', label: uiText('filterLessEqual') },
          ]"
          :aria-label="uiText('automationsStepCondition')"
          @update:model-value="set('operator', $event)"
      /></label>
      <WorkflowValue
        v-if="node.config['operator'] !== 'exists'"
        :model-value="node.config['right']"
        :sources="references"
        :label="uiText('automationsCompareWith')"
        @update:model-value="set('right', $event)"
        @invalid="invalidFields['config:right'] = $event"
      />
    </template>
    <WorkflowCallSettings
      v-else-if="node.kind === 'call'"
      :config="node.config"
      :workflow-id="workflowId"
      :trigger="trigger"
      :sources="references"
      @change="emit('change', $event)"
      @open="emit('openWorkflow', $event)"
      @invalid="invalidFields['call'] = $event"
    />
    <template v-else-if="node.kind === 'foreach'">
      <WorkflowValue
        :model-value="node.config['items']"
        :expected="{ kind: 'array' }"
        :sources="references"
        :label="uiText('automationsListToIterate')"
        @update:model-value="set('items', $event)"
        @invalid="invalidFields['config:items'] = $event"
      />
      <p>
        {{ uiText('automationsTheEachItemOutputLeadsToThe') }}
        <code v-pre>{{ item }}</code> {{ uiText('automationsAndTheIterationNumber') }}
        <code v-pre>{{ index }}</code
        >.
      </p>
    </template>
    <template v-else-if="node.kind === 'approval' || node.kind === 'form'">
      <label v-if="node.kind === 'form'"
        >{{ labels.t('humanDelivery') }}
        <USelect
          :model-value="String(node.config['delivery'] ?? 'task')"
          :items="[
            { value: 'task', label: labels.t('humanTaskDelivery') },
            { value: 'inline', label: labels.t('humanInlineDelivery') },
          ]"
          @update:model-value="changeDelivery"
        />
      </label>
      <WorkflowValue
        :model-value="node.config['title']"
        :sources="references"
        :label="uiText('automationsAssignmentTitle')"
        text-only
        @update:model-value="set('title', $event)"
        @invalid="invalidFields['config:title'] = $event"
      />
      <WorkflowValue
        :model-value="node.config['description'] ?? ''"
        :sources="references"
        :label="uiText('automationsDescription')"
        text-only
        @update:model-value="set('description', $event)"
        @invalid="invalidFields['config:description'] = $event"
      />
      <fieldset v-if="node.kind === 'approval'" class="space-y-2 text-sm">
        <legend class="mb-2">{{ uiText('automationsApprovalOutcomes') }}</legend>
        <div v-for="approved in [false, true]" :key="String(approved)" class="grid gap-1">
          <UCheckbox
            :model-value="!!approvalChoice(approved)"
            :disabled="approvalChoices.length === 1 && !!approvalChoice(approved)"
            :label="approved ? uiText('approve') : uiText('reject')"
            @update:model-value="allowApproval(approved, $event === true)"
          />
          <WorkflowValue
            v-if="approvalChoice(approved)"
            :model-value="approvalChoice(approved)?.label"
            :sources="references"
            :label="
              approved
                ? uiText('automationsApproveButtonText')
                : uiText('automationsRejectButtonText')
            "
            literal-default=""
            text-only
            hide-label
            @update:model-value="setApprovalLabel(approved, $event)"
            @invalid="invalidFields[`config:approval:${approved}`] = $event"
          >
            <template #literal="{ value, update }">
              <UInput
                :aria-label="
                  approved
                    ? uiText('automationsApproveButtonText')
                    : uiText('automationsRejectButtonText')
                "
                :model-value="String(value ?? '')"
                :placeholder="uiText('automationsButtonLabel')"
                maxlength="120"
                variant="none"
                class="w-full"
                @update:model-value="update(String($event))"
              />
            </template>
          </WorkflowValue>
        </div>
      </fieldset>
      <WorkflowValue
        v-if="node.kind !== 'form' || node.config['delivery'] !== 'inline'"
        :model-value="node.config['assigneeId'] ?? null"
        :sources="references"
        :expected="{ kind: 'record_id', objects: ['User'] }"
        :label="uiText('automationsWhoShouldReceiveTheAssignment')"
        :literal-default="null"
        @update:model-value="set('assigneeId', $event)"
        @invalid="invalidFields['config:assigneeId'] = $event"
      >
        <template #literal="{ value, update }">
          <WorkflowActorPicker
            :model-value="typeof value === 'string' ? value : undefined"
            @update:model-value="update"
          />
          <UButton
            color="neutral"
            variant="link"
            size="xs"
            type="button"
            class="justify-start text-xs text-primary"
            @click="update(null)"
          >
            {{ uiText('automationsRunInitiator')
            }}<AppIcon
              v-if="value == null"
              name="check"
              :size="14"
              class="inline-block align-middle"
            />
          </UButton>
        </template>
      </WorkflowValue>
      <div class="space-y-3">
        <HumanFieldSettings
          v-for="{ field, index } in fields"
          :key="index"
          :field="field"
          :index="index"
          :objects="objects"
          :sources="references"
          :allow-collection="node.kind === 'form'"
          @change="changeField(index, $event)"
          @remove="removeField(index)"
          @invalid="invalidFields[`config:human:${index}`] = $event"
        />
        <UButton
          v-if="!workflowBinding(node.config['fields'])"
          variant="outline"
          color="neutral"
          size="sm"
          @click="
            set('fields', [
              ...rawFields,
              {
                key: `field_${rawFields.length + 1}`,
                label: uiText('importNewField'),
                kind: 'short_text',
                required: true,
                options: [],
              },
            ])
          "
          >{{ uiText('addField') }}</UButton
        >
      </div>
    </template>
    <WorkflowHttpFields
      v-else-if="node.kind === 'http'"
      :key="node.id"
      :config="node.config"
      :sources="references"
      @change="emit('change', $event)"
      @invalid="invalidFields['config:http'] = $event"
    />
    <WorkflowValue
      v-else-if="node.kind === 'end'"
      :model-value="node.config['result'] ?? null"
      :sources="references"
      :label="uiText('automationsResult')"
      @update:model-value="set('result', $event)"
      @invalid="invalidFields['config:result'] = $event"
    />
    <p v-else-if="node.kind === 'trigger'">
      {{ uiText('automationsConfigureTriggerConditionsAboveTheDiagram') }}
    </p>
    <p v-else>{{ uiText('automationsTheExecutorForThisTypeIsNot') }}</p>
  </div>
</template>
<style scoped>
.node-settings label {
  display: grid;
  gap: 5px;
  font-size: 12px;
}
.node-settings p {
  font-size: 12px;
  color: var(--ui-text-muted);
}
</style>
