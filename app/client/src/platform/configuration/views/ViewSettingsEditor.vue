<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { computed } from 'vue';
import ErrorState from '@core/ui/ErrorState.vue';
import { useQuery } from '@tanstack/vue-query';
import AggregatePicker from '@core/presentation/AggregatePicker.vue';
import {
  aggregateSupports,
  aggregateOperationSchema,
  type AggregateChoice,
} from '@core/presentation/aggregate';
import UCheckbox from '@nuxt/ui/components/Checkbox.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import { useObjectDefinitions } from '@core/metadata/use-object-definitions';
import { calculationPathChoices, expressionSourceObjects } from '../application/calculation-paths';
import {
  cloneJson,
  type ConfigurationBundle,
  type EntitySource,
  type FieldSource,
} from '../application/contracts';
import { readableSourceFields } from '../application/source-field-catalogue';
import { useLabels } from '@core/i18n/use-labels';
import { configurationPort } from '../ports';
import { requireInjection } from '@core/runtime/injection';
import { setSchedule } from '../application/schedule';
const uiText = useUiText();
const props = defineProps<{
  entity: EntitySource;
  bundle: ConfigurationBundle;
  envelopeFields?: Readonly<Record<string, FieldSource>>;
  view?: 'table' | 'kanban' | 'calendar';
}>();
const emit = defineEmits<{ change: [entity: EntitySource] }>();
const { t, field: fieldLabel } = useLabels();
const api = requireInjection(configurationPort).api;

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

const views = computed(() => props.entity.ui?.recordViews ?? {});
const kanban = computed(() => object(views.value['kanban']));
const calendar = computed(() => object(views.value['calendar']));
const enabledKanban = computed(() => kanban.value['enabled'] === true);
const enabledCalendar = computed(() => calendar.value['enabled'] === true);
const calendarRequired = computed(
  () =>
    props.entity.ui?.tasksEnabled === true &&
    props.bundle.pipelines?.some(
      (owner) =>
        owner.objectKey === props.entity.key &&
        owner.configuration.pipelines.some((pipeline) => pipeline.active),
    ) === true,
);
const fieldOptions = useQuery({
  enabled: computed(() => !props.view || props.view === 'kanban'),
  queryKey: computed(() => [
    'configuration',
    'view-fields',
    props.entity.key,
    JSON.stringify(props.entity.fields),
    JSON.stringify(props.bundle.catalogs),
    String(calendar.value['startField'] ?? ''),
  ]),
  queryFn: ({ signal }) => api.viewFields(props.entity, signal, props.bundle.catalogs),
});

function kanbanKeys() {
  return fieldOptions.data.value?.kanban.statusField ?? [];
}

function setView(view: string, patch: Record<string, unknown>) {
  const copy = cloneJson(props.entity);
  const current = object(copy.ui?.recordViews?.[view]);
  for (const [key, value] of Object.entries(patch)) {
    if (value === '' || value === undefined) delete current[key];
    else current[key] = value;
  }
  copy.ui = { ...copy.ui, recordViews: { ...copy.ui?.recordViews, [view]: current } };
  emit('change', copy);
}

function enable(view: 'kanban' | 'calendar', enabled: boolean) {
  if (view === 'calendar') {
    emit('change', setSchedule(props.entity, enabled));
    return;
  }
  const copy = cloneJson(props.entity);
  copy.ui = {
    ...copy.ui,
    recordViews: {
      ...copy.ui?.recordViews,
      [view]: enabled ? { enabled: true, statusField: kanbanKeys()[0] ?? '' } : { enabled: false },
    },
  };
  emit('change', copy);
}

const statusOptions = computed(() => {
  const field = props.entity.fields[String(kanban.value['statusField'] ?? '')];
  const options = field?.config?.['options'];
  return Array.isArray(options)
    ? options.flatMap((item: unknown) => {
        if (typeof item === 'string') return [{ key: item, label: item, color: undefined }];
        const value = object(item);
        return typeof value['key'] === 'string'
          ? [
              {
                key: String(value['key']),
                label: String(value['label'] ?? value['key']),
                color: typeof value['color'] === 'string' ? value['color'] : undefined,
              },
            ]
          : [];
      })
    : [];
});

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

function setCreateOption(key: string, enabled: boolean) {
  const current = new Set(strings(kanban.value['createInOptions']));
  if (enabled) current.add(key);
  else current.delete(key);
  setView('kanban', { createInOptions: [...current] });
}

const authoredBundle = computed(() => ({
  ...props.bundle,
  entities: props.bundle.entities.map((entity) =>
    entity.key === props.entity.key ? props.entity : entity,
  ),
}));
const needsSourceDefinitions = () =>
  enabledKanban.value && (!props.view || props.view === 'kanban');
const sourceDefinitions = useObjectDefinitions(
  () =>
    needsSourceDefinitions() ? expressionSourceObjects(authoredBundle.value, props.entity) : [],
  needsSourceDefinitions,
);
const aggregateCandidates = computed(() => {
  const fields = readableSourceFields(props.entity, props.envelopeFields);
  return calculationPathChoices(
    authoredBundle.value,
    props.entity,
    fieldLabel,
    props.envelopeFields,
    sourceDefinitions.value,
  ).filter((choice) => {
    const field = fields[choice.value];
    return field && field.storage !== 'virtual' && choice.type;
  });
});
const aggregateFields = computed(() =>
  aggregateCandidates.value
    .filter(
      (choice) =>
        choice.type && aggregateSupports(aggregate.value?.operation ?? 'sum', choice.type),
    )
    .map((choice) => ({ value: choice.value, label: choice.label })),
);
function setAggregate(value: AggregateChoice | undefined) {
  const type = aggregateCandidates.value.find((choice) => choice.value === value?.field)?.type;
  setView('kanban', {
    aggregate:
      value && (!type || !aggregateSupports(value.operation, type))
        ? { ...value, field: '' }
        : value,
  });
}

const aggregate = computed<AggregateChoice | undefined>(() => {
  const value = object(kanban.value['aggregate']);
  const operation = aggregateOperationSchema.safeParse(value['operation']);
  return operation.success
    ? { operation: operation.data, field: String(value['field'] ?? '') }
    : undefined;
});
</script>

<template>
  <div class="space-y-4">
    <ErrorState
      v-if="fieldOptions.error.value"
      :error="fieldOptions.error.value"
      @retry="fieldOptions.refetch()"
    />
    <section v-if="!view || view === 'kanban'" class="settings-section settings-section--nested">
      <h3>{{ uiText('kanban') }}</h3>
      <UCheckbox
        class="checkbox-row mt-3"
        :model-value="enabledKanban"
        :label="uiText('settingsEnableKanban')"
        :disabled="fieldOptions.isPending.value || fieldOptions.isError.value"
        @update:model-value="enable('kanban', $event === true)"
      />

      <div v-if="enabledKanban" class="settings-grid settings-grid--two mt-4">
        <div class="field">
          <span>{{ uiText('settingsKanbanStatusField') }}</span>
          <USelect
            :model-value="String(kanban['statusField'] ?? '') || undefined"
            :items="kanbanKeys()"
            :placeholder="t('choose')"
            @update:model-value="
              setView('kanban', {
                statusField: $event,
                createInOptions: [],
                columnOptions: undefined,
              })
            "
          />
          <ErrorState
            v-if="!kanbanKeys().length && fieldOptions.isSuccess.value"
            :error="uiText('settingsKanbanRequiresEnum')"
          />
        </div>

        <UCheckbox
          :model-value="kanban['colorColumns'] === true"
          :label="uiText('settingsUseStatusColorsForColumns')"
          @update:model-value="setView('kanban', { colorColumns: $event === true })"
        />
        <fieldset v-if="statusOptions.length" class="field">
          <legend>{{ uiText('settingsColumnsForCreatingRecords') }}</legend>
          <p class="field-help">{{ uiText('settingsLeaveBlankToAllowCreationInAll') }}</p>
          <UCheckbox
            v-for="option in statusOptions"
            :key="option.key"
            class="checkbox-row"
            :model-value="strings(kanban['createInOptions']).includes(option.key)"
            :label="option.label"
            @update:model-value="setCreateOption(option.key, $event === true)"
          />
        </fieldset>

        <div class="field">
          <span>{{ uiText('settingsColumnAggregate') }}</span>
          <AggregatePicker
            :model-value="aggregate"
            :fields="aggregateFields"
            @update:model-value="setAggregate"
          />
        </div>
      </div>
    </section>

    <section v-if="!view || view === 'calendar'" class="settings-section settings-section--nested">
      <h3>{{ uiText('calendar') }}</h3>
      <UCheckbox
        class="checkbox-row mt-3"
        :model-value="enabledCalendar"
        :disabled="calendarRequired"
        :label="uiText('settingsEnableCalendar')"
        :description="
          calendarRequired
            ? uiText('settingsTheCalendarSynchronizesDatesWithThePipeline')
            : undefined
        "
        @update:model-value="enable('calendar', $event === true)"
      />

      <UCheckbox
        v-if="enabledCalendar"
        class="checkbox-row mt-3"
        :label="uiText('settingsInGlobalCalendar')"
        :model-value="entity.ui?.globalCalendar ?? false"
        @update:model-value="
          emit('change', { ...entity, ui: { ...entity.ui, globalCalendar: $event === true } })
        "
      />
    </section>
  </div>
</template>
