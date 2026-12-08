<script setup lang="ts">
import UFormField from '@nuxt/ui/components/FormField.vue';
import { useUiText } from '@core/i18n/ui-text';
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import { useLabels } from '@core/i18n/use-labels';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import type { ReferenceOption } from '../application/reference-options';
import { taskCoreFieldKeys } from '../application/task-node-presets';
import WorkflowRecordValue from './WorkflowRecordValue.vue';
import WorkflowRecordPicker from './WorkflowRecordPicker.vue';
import WorkflowTaskMove from './WorkflowTaskMove.vue';
import WorkflowValue from './WorkflowValue.vue';
const uiText = useUiText();
const props = withDefaults(
  defineProps<{
    nodeKind: 'create' | 'update';
    object: ObjectDescriptor;
    objects?: ObjectDescriptor[];
    values: Record<string, unknown>;
    sources: ReferenceOption[];
    taskTransition?: unknown;
    crmObject?: unknown;
  }>(),
  { objects: () => [] },
);
const emit = defineEmits<{
  values: [Record<string, unknown>];
  transition: [unknown];
  crmObject: [string | undefined];
  config: [Record<string, unknown>];
  invalid: [boolean];
}>();
const labels = useLabels();
const placement = ['boardId', 'stageId', 'typeId'];
const keys = computed(() => taskCoreFieldKeys(props.object, props.nodeKind));
const fields = computed(() =>
  keys.value
    .filter((key) => key !== 'lists' && !placement.includes(key))
    .flatMap((key) => props.object.fields.find((field) => field.key === key) ?? []),
);
const crmObjects = computed(() =>
  props.objects.filter(
    (object) =>
      object.ui.tasksEnabled &&
      props.object.relations.some(
        (relation) => relation.field === 'contexts' && relation.relatedObjects.includes(object.key),
      ),
  ),
);
const destination = computed(() =>
  typeof props.crmObject === 'string'
    ? 'crm'
    : Object.hasOwn(props.values, 'lists')
      ? 'list'
      : 'personal',
);
const ownerId = computed(() => {
  if (typeof props.crmObject === 'string')
    return props.objects.find((object) => object.key === props.crmObject)?.objectId;
  const lists = props.values['lists'];
  return Array.isArray(lists) && lists.length === 1 && typeof lists[0] === 'string'
    ? lists[0]
    : undefined;
});
const creationPlacement = computed(() =>
  Object.fromEntries(
    placement
      .filter((key) => Object.hasOwn(props.values, key))
      .map((key) => [key, props.values[key]]),
  ),
);
const errors = ref<Record<string, boolean>>({});
const selectingList = ref(false);
watch(
  () =>
    Object.values(errors.value).some(Boolean) ||
    (selectingList.value &&
      (!props.values['lists'] ||
        (Array.isArray(props.values['lists']) && !props.values['lists'].length))),
  (value) => emit('invalid', value),
);
onBeforeUnmount(() => emit('invalid', false));
function set(key: string, value: unknown) {
  const next = { ...props.values };
  if (value === undefined) delete next[key];
  else next[key] = value;
  emit('values', next);
}
function omit(key: string) {
  delete errors.value[key];
  set(key, undefined);
}
function changeDestination(value: unknown) {
  const next = { ...props.values };
  for (const key of ['lists', ...placement]) delete next[key];
  selectingList.value = value === 'list';
  emit('config', {
    values: next,
    crmObject: value === 'crm' ? crmObjects.value[0]?.key : undefined,
  });
}
function setPlacement(value: Record<string, unknown> | null) {
  const next = { ...props.values };
  for (const key of placement) {
    if (value && Object.hasOwn(value, key)) next[key] = value[key];
    else delete next[key];
  }
  emit('values', next);
}
function setList(value: unknown) {
  if (value === null || value === undefined) omit('lists');
  else set('lists', [value]);
}
</script>

<template>
  <div class="space-y-4" :aria-label="uiText('automationsTaskFields')">
    <p v-if="nodeKind === 'update'" class="text-xs text-muted">
      {{ uiText('automationsUnspecifiedFieldsRetainTheirCurrentTaskValues') }}
    </p>
    <section
      v-if="nodeKind === 'create'"
      class="rounded border border-default p-3 space-y-3"
      :aria-label="uiText('automationsTaskLocation')"
    >
      <UFormField
        class="grid gap-1 text-xs font-medium"
        :label="uiText('automationsWhereToCreateTheTask')"
      >
        <USelect
          :model-value="selectingList ? 'list' : destination"
          :items="[
            { value: 'personal', label: uiText('automationsPersonalTaskOrParentList') },
            { value: 'list', label: uiText('taskMarkdownChecklist') },
            ...(crmObjects.length ? [{ value: 'crm', label: uiText('automationsCRMObject') }] : []),
          ]"
          :aria-label="uiText('automationsWhereToCreateTheTask')"
          @update:model-value="changeDestination"
        />
      </UFormField>
      <WorkflowValue
        v-if="selectingList || destination === 'list'"
        :model-value="values['lists']"
        :sources="sources"
        :label="uiText('taskMarkdownChecklist')"
        :expected="{ kind: 'relation', objects: ['TaskList'], many: true }"
        :literal-default="[]"
        @update:model-value="set('lists', $event)"
        @invalid="errors['lists'] = $event"
      >
        <template #segmented-literal="{ value, fxLabel, toggleExpression, invalid }"
          ><WorkflowRecordPicker
            :model-value="Array.isArray(value) ? value[0] : undefined"
            :objects="['TaskList']"
            :invalid="invalid"
            :fx-label="fxLabel"
            @toggle-expression="toggleExpression"
            @update:model-value="setList"
        /></template>
      </WorkflowValue>
      <UFormField
        v-else-if="destination === 'crm'"
        class="grid gap-1 text-xs font-medium"
        :label="uiText('automationsCRMObject')"
      >
        <USelect
          :model-value="typeof crmObject === 'string' ? crmObject : undefined"
          :items="
            crmObjects.map((object) => ({ value: object.key, label: labels.entity(object.key) }))
          "
          :aria-label="uiText('automationsTaskCRMObject')"
          @update:model-value="emit('crmObject', String($event))"
        />
      </UFormField>
      <p class="text-xs text-muted">
        {{ uiText('automationsTheBoardIsOptionalASubtaskInherits') }}
      </p>
      <WorkflowTaskMove
        creation
        :owner-id="ownerId"
        :model-value="creationPlacement"
        :sources="sources"
        :objects="objects"
        @update:model-value="setPlacement"
        @invalid="errors['placement'] = $event"
      />
    </section>
    <div
      v-for="field in fields"
      :key="field.key"
      :data-task-field="field.key"
      class="rounded border border-default p-2 space-y-1"
    >
      <WorkflowRecordValue
        :object="object"
        :field="field"
        :model-value="values[field.key]"
        :sources="sources"
        @update:model-value="set(field.key, $event)"
        @invalid="errors[field.key] = $event"
      />
      <UButton
        v-if="Object.hasOwn(values, field.key)"
        type="button"
        color="neutral"
        variant="link"
        size="xs"
        @click="omit(field.key)"
        >{{ uiText('automationsLeaveThisFieldUnset') }}</UButton
      >
    </div>
    <WorkflowTaskMove
      v-if="nodeKind === 'update'"
      :model-value="taskTransition"
      :sources="sources"
      :objects="objects"
      @update:model-value="emit('transition', $event)"
      @invalid="errors['placement'] = $event"
    />
  </div>
</template>
