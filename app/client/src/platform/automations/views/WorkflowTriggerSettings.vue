<script setup lang="ts">
import { translateUi, useUiText } from '@core/i18n/ui-text';

import { computed, onBeforeUnmount, watch } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import UInput from '@nuxt/ui/components/Input.vue';
import UInputMenu from '@nuxt/ui/components/InputMenu.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import { useLabels } from '@core/i18n/use-labels';
import FilterBuilder from '@core/filters/FilterBuilder.vue';
import type { Filter } from '@core/records/contracts';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import { requireInjection } from '@core/runtime/injection';
import { workflowsPort } from '../ports';
import type { WorkflowDefinition } from '../application/workflows-api';
import WorkflowTimerSettings from './WorkflowTimerSettings.vue';
import WorkflowWebhookSettings from './WorkflowWebhookSettings.vue';
const uiText = useUiText();
const props = defineProps<{
  trigger: WorkflowDefinition['trigger'];
  objects: ObjectDescriptor[];
  workflowId: string;
}>();
const emit = defineEmits<{
  change: [trigger: WorkflowDefinition['trigger']];
  action: [id: string];
  invalid: [boolean];
}>();
const api = requireInjection(workflowsPort);
const labels = useLabels();
onBeforeUnmount(() => emit('invalid', false));
const actions = useQuery({
  queryKey: ['workflow-actions-catalogue'],
  queryFn: ({ signal }) => api.actions(signal),
});
watch(
  [actions.data, () => props.trigger.config['actionId']],
  () => {
    const action = actions.data.value?.items.find(
      (item) => item.id === props.trigger.config['actionId'],
    );
    const key = action?.definition['object_key'];
    if (
      props.trigger.kind === 'action' &&
      typeof key === 'string' &&
      key !== props.trigger.object_key
    )
      emit('change', { ...props.trigger, object_key: key });
  },
  { immediate: true },
);
const kinds = computed(
  () =>
    [
      ['action', translateUi('automationsAction')],
      ['subworkflow', 'workflowCallTrigger'],
      ['create', translateUi('automationsRecordCreation')],
      ['read', translateUi('automationsRecordView')],
      ['update', translateUi('automationsRecordUpdate')],
      ['pipeline_transition', translateUi('automationsPipelineStageTransition')],
      ['delete', translateUi('automationsMoveToTrash')],
      ['restore', translateUi('automationsRestoreFromTrash')],
      ['purge', translateUi('purgeAt')],
      ['relate', translateUi('automationsRelationAdded')],
      ['unrelate', translateUi('automationsRelationRemoved')],
      ['webhook', 'Webhook'],
      ['schedule', translateUi('calendarSchedule')],
      ['field_date', translateUi('automationsDateFromField')],
    ] as const,
);
const inputs = computed(() =>
  Array.isArray(props.trigger.config['inputs'])
    ? props.trigger.config['inputs'].map((field) => ({
        name: String(field?.name ?? ''),
        kind: String(field?.kind ?? 'json'),
        ...(typeof field?.objectKey === 'string' ? { objectKey: field.objectKey } : {}),
      }))
    : [],
);
function renameInput(index: number, name: string) {
  set(
    'inputs',
    inputs.value.map((row, i) => (i === index ? { ...row, name } : row)),
  );
}
const object = computed(() => props.objects.find((o) => o.key === props.trigger.object_key));
const settings = computed<Record<string, unknown>>(() => {
  const value = props.trigger.config['event'];
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
});
const fields = computed(() =>
  Array.isArray(settings.value['fields']) ? (settings.value['fields'] as string[]) : [],
);
const filters = computed(() =>
  Array.isArray(settings.value['filters']) ? (settings.value['filters'] as Filter[]) : [],
);
const recordEvent = computed(() =>
  [
    'create',
    'read',
    'update',
    'delete',
    'restore',
    'purge',
    'relate',
    'unrelate',
    'pipeline_transition',
  ].includes(props.trigger.kind),
);
function set(key: string, value: unknown) {
  emit('change', { ...props.trigger, config: { ...props.trigger.config, [key]: value } });
}
function eventSetting(key: string, value: unknown) {
  set('event', { ...settings.value, [key]: value });
}
function kind(value: string) {
  emit('change', {
    kind: value as WorkflowDefinition['trigger']['kind'],
    object_key: null,
    config: { enabled: props.trigger.config['enabled'] !== false },
  });
}
function selectAction(id: string) {
  const action = actions.data.value?.items.find((item) => item.id === id);
  emit('change', {
    ...props.trigger,
    object_key: action ? String(action.definition['object_key']) : null,
    config: {
      enabled: props.trigger.config['enabled'] !== false,
      ...(action ? { actionId: id } : {}),
    },
  });
}
</script>
<template>
  <div class="trigger-settings">
    <label
      >{{ uiText('event')
      }}<USelect
        :aria-label="uiText('automationsTrigger')"
        :model-value="trigger.kind"
        :items="
          kinds.map(([value, label]) => ({
            value,
            label: value === 'subworkflow' ? labels.t(label) : label,
          }))
        "
        @update:model-value="kind(String($event))"
    /></label>
    <section v-if="trigger.kind === 'subworkflow'" class="grid gap-2">
      <span>{{ labels.t('workflowCallInputs') }}</span>
      <div v-for="(row, index) in inputs" :key="index" class="flex gap-2">
        <UInput
          :model-value="row.name"
          :aria-label="labels.t('workflowCallInputName')"
          @update:model-value="renameInput(index, String($event))"
        />
        <USelect
          :model-value="row.kind"
          :items="[
            { value: 'json', label: labels.t('workflowCallAny') },
            { value: 'short_text', label: labels.t('fieldType_short_text') },
            { value: 'integer', label: labels.t('fieldType_integer') },
            { value: 'boolean', label: labels.t('fieldType_boolean') },
            { value: 'array', label: labels.t('workflowCallArray') },
            { value: 'object', label: 'JSON' + ' (' + labels.t('object') + ')' },
            { value: 'record', label: labels.t('record') },
          ]"
          :aria-label="labels.t('workflowCallInputType')"
          @update:model-value="
            set(
              'inputs',
              inputs.map((field, i) =>
                i === index
                  ? {
                      name: field.name,
                      kind: $event,
                      ...($event === 'record' && field.objectKey
                        ? { objectKey: field.objectKey }
                        : {}),
                    }
                  : field,
              ),
            )
          "
        />
        <USelect
          v-if="row.kind === 'record'"
          :aria-label="labels.t('object')"
          :model-value="row.objectKey"
          :items="
            objects
              .filter((o) => o.actions['read'])
              .map((o) => ({ value: o.key, label: labels.entity(o.key) }))
          "
          @update:model-value="
            set(
              'inputs',
              inputs.map((field, i) => (i === index ? { ...field, objectKey: $event } : field)),
            )
          "
        />
        <UButton
          icon="i-tabler-x"
          variant="ghost"
          :aria-label="labels.t('workflowCallRemoveInput')"
          @click="
            set(
              'inputs',
              inputs.filter((_, i) => i !== index),
            )
          "
        />
      </div>
      <UButton
        icon="i-tabler-plus"
        variant="outline"
        @click="set('inputs', [...inputs, { name: '' }])"
        >{{ labels.t('workflowCallAddInput') }}</UButton
      >
    </section>
    <template v-if="trigger.kind === 'action'">
      <label
        >{{ uiText('automationsAction')
        }}<USelect
          :model-value="String(trigger.config['actionId'] ?? '__manual__')"
          :items="[
            { value: '__manual__', label: uiText('automationsManualRunAPIWithoutAction') },
            ...(actions.data.value?.items ?? []).map((action) => ({
              value: action.id,
              label: `${action.definition['label']} · ${action.definition['object_key']}`,
            })),
          ]"
          :aria-label="uiText('automationsTriggerAction')"
          @update:model-value="selectAction($event === '__manual__' ? '' : String($event))"
      /></label>
      <ErrorState
        v-if="actions.error.value"
        :error="actions.error.value"
        @retry="actions.refetch()"
      />
      <p v-if="trigger.config['action'] && !trigger.config['actionId']">
        {{ uiText('automationsThePreviousBuiltInActionSettingsAre') }}
      </p>
      <UButton size="sm" variant="outline" @click="emit('action', 'new')">{{
        uiText('automationsAddAction')
      }}</UButton>
      <UButton
        v-if="trigger.config['actionId']"
        class="mt-2"
        size="sm"
        variant="ghost"
        @click="emit('action', String(trigger.config['actionId']))"
        >{{ uiText('automationsActionSettings') }}</UButton
      >
    </template>
    <label v-if="recordEvent || trigger.kind === 'field_date'"
      >{{ uiText('automationsTriggerObject')
      }}<USelect
        :model-value="trigger.object_key ?? ''"
        :items="objects.map((item) => ({ value: item.key, label: labels.entity(item.key) }))"
        :placeholder="uiText('trashSelectObject')"
        :aria-label="uiText('automationsTriggerObject')"
        @update:model-value="
          emit('change', {
            ...trigger,
            object_key: String($event),
            config: { ...trigger.config, event: {} },
          })
        "
    /></label>
    <template v-if="recordEvent && object">
      <fieldset v-if="['create', 'update'].includes(trigger.kind)">
        <legend>{{ uiText('automationsTrackedFields') }}</legend>
        <p>
          {{
            trigger.kind === 'create'
              ? uiText('automationsFieldsPresentInTheNewRecord')
              : uiText('automationsFieldsWhoseValuesHaveChanged')
          }}
          {{ uiText('automationsLeaveBlankToMatchAnyField') }}
        </p>
        <UInputMenu
          :model-value="fields"
          :items="
            object.fields.map((field) => ({
              value: field.key,
              label: labels.field(object?.key ?? '', field.key),
            }))
          "
          value-key="value"
          multiple
          open-on-focus
          open-on-click
          class="w-full"
          :ui="{ tagsInput: 'outline-none ring-0 focus-visible:outline-none focus-visible:ring-0' }"
          :placeholder="uiText('automationsAnyFields')"
          :aria-label="uiText('automationsTrackedFields')"
          @update:model-value="set('event', { ...settings, fields: $event, field_mode: 'any' })"
        />
      </fieldset>
      <template v-if="['relate', 'unrelate'].includes(trigger.kind)">
        <label
          >{{ uiText('fieldType_relation')
          }}<USelect
            :model-value="String(settings['relation_key'] || '__any__')"
            :items="[
              { value: '__any__', label: uiText('automationsAnyRelation') },
              ...object.relations
                .filter((item) => item.direction === 'forward')
                .map((relation) => ({
                  value: relation.key,
                  label: labels.field(object!.key, relation.field),
                })),
            ]"
            :aria-label="uiText('automationsTriggerRelation')"
            @update:model-value="
              eventSetting('relation_key', $event === '__any__' ? null : $event)
            "
        /></label>
        <label
          >{{ uiText('metadataTargetObject')
          }}<USelect
            :model-value="String(settings['target_key'] || '__any__')"
            :items="[
              { value: '__any__', label: uiText('automationsAny') },
              ...objects.map((item) => ({ value: item.key, label: labels.entity(item.key) })),
            ]"
            :aria-label="uiText('metadataTargetObject')"
            @update:model-value="eventSetting('target_key', $event === '__any__' ? null : $event)"
        /></label>
      </template>
      <template v-else
        ><p>
          {{ uiText('automationsRecordFilters') }}
          {{
            ['delete', 'purge'].includes(trigger.kind)
              ? uiText('automationsBeforeDeletion')
              : uiText('automationsAtEventTime')
          }}
        </p>
        <FilterBuilder
          :key="object.key"
          :metadata="object"
          :model-value="filters"
          @update:model-value="eventSetting('filters', $event)"
      /></template>
    </template>
    <WorkflowWebhookSettings
      v-if="trigger.kind === 'webhook'"
      :trigger="trigger"
      :workflow-id="workflowId"
      @change="emit('change', $event)"
    />
    <WorkflowTimerSettings
      v-if="['schedule', 'field_date'].includes(trigger.kind)"
      :trigger="trigger"
      :objects="objects"
      @change="emit('change', $event)"
      @invalid="emit('invalid', $event)"
    />
  </div>
</template>
<style scoped>
label {
  display: grid;
  gap: 6px;
  margin: 14px 0;
  font-size: 12px;
}
p {
  font-size: 12px;
  color: var(--ui-text-muted);
  margin: 12px 0;
}
fieldset {
  margin-top: 20px;
}
legend {
  font-size: 13px;
  font-weight: 600;
}
</style>
