<script setup lang="ts">
import FieldTheme from '@core/fields/FieldTheme.vue';
import { useUiText } from '@core/i18n/ui-text';
import { useQueryClient } from '@tanstack/vue-query';
import { invalidateConfiguration } from '@core/query/invalidation';
import { computed, ref, shallowRef, watch } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import { useConfigurationDraft } from '../application/use-configuration-draft';
import { cloneJson } from '../application/contracts';
import { setEntity } from '../application/source-operations';
import type { ConfigurationBundle, EntitySource } from '../application/contracts';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import type { RecordView } from '@core/records/record-workspace-preferences';
import ColoringEditor from '@core/presentation/ColoringEditor.vue';
import type { Coloring } from '@core/presentation/coloring';
import ColumnRuleDialog from '@core/pipelines/ColumnRuleDialog.vue';
import DisplayFieldsPicker from '@core/records/views/DisplayFieldsPicker.vue';
import DisplayLayoutFields from './DisplayLayoutFields.vue';
import KanbanLayoutColumns from './KanbanLayoutColumns.vue';
import { orderedKanbanOptions } from '@core/presentation/kanban/column-options';
import { enumOptions } from '@core/fields/handlers/enum-handler';
import { sourceFieldDescriptor } from '../application/source-field-descriptor';
import { setSchedule } from '../application/schedule';
import ViewSettingsEditor from './ViewSettingsEditor.vue';
import LoadingState from '@core/ui/LoadingState.vue';
import ErrorState from '@core/ui/ErrorState.vue';
const uiText = useUiText();
const props = defineProps<{
  metadata: ObjectDescriptor;
  view: RecordView;
  section: 'settings' | 'field' | 'conditions' | 'columns' | 'displayFields';
  columnPosition?: { anchor: string; side: 'left' | 'right' };
  columnMove?: { source: string; target: string };
}>();
const emit = defineEmits<{ close: []; moveError: [cause: unknown] }>();
const draft = useConfigurationDraft();
const cache = useQueryClient();
const bundleDraft = shallowRef<ConfigurationBundle>();
function stageBundle(bundle: ConfigurationBundle) {
  bundleDraft.value = bundle;
  entity.value = bundle.entities.find((item) => item.key === props.metadata.key);
  if (props.section === 'columns' && !props.columnMove) void save();
  else if (draft.layoutEditing?.value) draft.change(bundle);
}
const baseRevision = ref<string>();
const entity = ref<EntitySource>();
const busy = ref(false);
watch(
  draft.bundle,
  (bundle) => {
    const source = bundle?.entities.find((item) => item.key === props.metadata.key);
    if (!source || !bundle || entity.value) return;
    baseRevision.value = draft.revision.value;
    entity.value = cloneJson(source);
    const move = props.columnMove;
    if (!move) return;
    const spec = object(source.ui?.recordViews?.kanban);
    const key = String(spec['statusField']);
    const field = source.fields[key];
    if (!field) return emit('close');
    const options = enumOptions(sourceFieldDescriptor(key, field, bundle.catalogs).config);
    const keys = orderedKanbanOptions(
      options,
      Array.isArray(spec.columnOptions) ? spec.columnOptions : undefined,
    ).map((option) => option.key);
    const from = keys.indexOf(move.source);
    const to = keys.indexOf(move.target);
    if (from < 0 || to < 0) return emit('close');
    keys.splice(to, 0, keys.splice(from, 1)[0]!);
    entity.value.ui = {
      ...source.ui,
      recordViews: {
        ...source.ui?.recordViews,
        kanban: { ...spec, columnOptions: keys },
      },
    };
    void persist()
      .then((saved) => {
        if (!saved) emit('moveError', draft.saveError.value);
      })
      .catch((cause) => emit('moveError', cause))
      .finally(() => emit('close'));
  },
  { immediate: true },
);
function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
const coloring = computed(() => {
  const view = object(entity.value?.ui?.recordViews?.[props.view]);
  return (
    (view['coloring'] as Coloring | undefined) ??
    (typeof view['colorField'] === 'string'
      ? { mode: 'field' as const, field: view['colorField'] }
      : undefined)
  );
});
function color(value: Coloring | undefined) {
  if (!entity.value) return;
  const copy = cloneJson(entity.value);
  const views = { ...copy.ui?.recordViews };
  const view = { ...object(views[props.view]) };
  if (props.view === 'table') view['enabled'] = true;
  delete view['colorField'];
  if (value) view['coloring'] = value;
  else delete view['coloring'];
  views[props.view] = view;
  entity.value = { ...copy, ui: { ...copy.ui, recordViews: views } };
}
function selectedViewEntity(current: EntitySource, source: EntitySource): EntitySource {
  if (props.view === 'calendar') {
    const calendar = source.ui?.recordViews?.calendar;
    const enabled = object(calendar)['enabled'] === true;
    const changed = enabled !== (object(current.ui?.recordViews?.calendar)['enabled'] === true);
    const next = changed ? setSchedule(current, enabled) : current;
    return {
      ...next,
      ui: {
        ...next.ui,
        globalCalendar: source.ui?.globalCalendar,
        recordViews: {
          ...next.ui?.recordViews,
          calendar: changed ? next.ui?.recordViews?.calendar : calendar,
        },
      },
    };
  }
  // Merge only the selected view into the shared configuration draft.
  return {
    ...current,
    ui: {
      ...current.ui,
      recordViews: {
        ...current.ui?.recordViews,
        [props.view]: source.ui?.recordViews?.[props.view],
      },
    },
  };
}
watch(
  entity,
  (source, previous) => {
    if (
      !source ||
      !previous ||
      !draft.layoutEditing?.value ||
      bundleDraft.value ||
      !draft.bundle.value
    )
      return;
    const current = draft.bundle.value.entities.find((item) => item.key === props.metadata.key);
    if (current) draft.change(setEntity(draft.bundle.value, selectedViewEntity(current, source)));
  },
  { flush: 'sync' },
);
async function persist() {
  if (busy.value || !entity.value || !draft.bundle.value) return false;
  busy.value = true;
  try {
    const current = draft.bundle.value.entities.find((item) => item.key === props.metadata.key);
    if (!current) return false;
    const next =
      bundleDraft.value ?? setEntity(draft.bundle.value, selectedViewEntity(current, entity.value));
    const saved =
      props.section === 'columns' || props.section === 'displayFields'
        ? await draft.save(next, baseRevision.value, { restoreOnFailure: true })
        : await draft.save(next);
    if (saved) {
      baseRevision.value = draft.revision.value;
      bundleDraft.value = undefined;
    }
    return saved;
  } finally {
    busy.value = false;
  }
}
async function save() {
  if (props.section === 'displayFields' && props.view !== 'calendar' && !bundleDraft.value)
    return emit('close');
  if (await persist()) emit('close');
}
const calendarFields = computed<string[]>({
  get() {
    const keys = object(entity.value?.ui?.recordViews?.calendar)['cardFields'];
    return Array.isArray(keys) ? keys.filter((key): key is string => typeof key === 'string') : [];
  },
  set(keys) {
    if (!entity.value) return;
    const views = entity.value.ui?.recordViews;
    entity.value = {
      ...entity.value,
      ui: {
        ...entity.value.ui,
        recordViews: {
          ...views,
          calendar: { ...object(views?.calendar), cardFields: keys },
        },
      },
    };
  },
});
const editBoardWip = ref(false);
const pipelineStatus = computed(() => {
  const spec = props.metadata.ui.recordViews.kanban;
  return spec.enabled &&
    props.metadata.fields.some(
      (f) => f.key === spec.statusField && f.config.pipelineRole === 'status',
    )
    ? spec.statusField
    : undefined;
});
async function preparePipeline() {
  if (!entity.value) return false;
  const original = draft.bundle.value?.entities.find((item) => item.key === props.metadata.key);
  return (
    JSON.stringify(original?.ui?.recordViews?.kanban) ===
      JSON.stringify(entity.value.ui?.recordViews?.kanban) || (await persist())
  );
}
</script>
<template>
  <FieldTheme size="md" settings>
    <UModal
      :open="!columnMove || !!draft.loaded.error.value"
      :title="
        section === 'displayFields'
          ? uiText('recordsVisibleFields')
          : section === 'columns'
            ? uiText('addColumn')
            : section === 'settings'
              ? uiText('recordsViewSettings')
              : section === 'field'
                ? uiText('settingsColorByField')
                : uiText('settingsColorByConditions')
      "
      :dismissible="!busy"
      :ui="{
        content:
          section === 'displayFields' ? 'sm:max-w-[min(46rem,calc(100vw-2rem))]' : 'sm:max-w-3xl',
      }"
      @update:open="!$event && emit('close')"
    >
      <template #body>
        <ErrorState
          v-if="draft.loaded.error.value"
          :error="draft.loaded.error.value"
          @retry="draft.reload"
        />
        <LoadingState v-else-if="!entity" />
        <template v-else>
          <DisplayLayoutFields
            v-if="section === 'displayFields' && view !== 'calendar'"
            :metadata="metadata"
            :bundle="bundleDraft ?? draft.bundle.value!"
            :kind="view === 'table' ? 'list' : 'kanban'"
            @change="stageBundle"
          />
          <DisplayFieldsPicker
            v-else-if="section === 'displayFields'"
            v-model="calendarFields"
            :metadata="metadata"
            cards
          />
          <KanbanLayoutColumns
            v-else-if="section === 'columns'"
            :entity="entity"
            :bundle="bundleDraft ?? draft.bundle.value!"
            add-only
            :in-flight="busy || !!bundleDraft"
            :column-position="columnPosition"
            :prepare-pipeline="preparePipeline"
            @change="stageBundle"
            @pipeline-change="
              invalidateConfiguration(cache);
              draft.reload();
              emit('close');
            "
          />
          <ViewSettingsEditor
            v-else-if="section === 'settings'"
            :entity="entity"
            :bundle="draft.bundle.value!"
            :envelope-fields="draft.capabilities.data.value?.envelopeFields"
            :view="view"
            @change="entity = $event"
          />
          <ColoringEditor
            v-else
            :metadata="metadata"
            :mode="section"
            :model-value="coloring"
            @update:model-value="color"
          />
          <UButton
            v-if="section === 'settings' && view === 'kanban' && pipelineStatus"
            variant="outline"
            color="neutral"
            icon="i-tabler-gauge"
            @click="editBoardWip = true"
            >{{ uiText('settingsBoardWIPLimits') }}</UButton
          >
          <ColumnRuleDialog
            v-if="editBoardWip && pipelineStatus"
            :object-key="metadata.key"
            :status-field="pipelineStatus"
            :prepare="preparePipeline"
            rule="boardWip"
            :label="uiText('recordsLimitsForTheSelectedStageModel')"
            @close="editBoardWip = false"
          />
          <ErrorState v-if="draft.saveError.value" :error="draft.saveError.value" />
        </template>
      </template>
      <template #footer
        ><UButton
          v-if="!draft.layoutEditing?.value"
          color="neutral"
          variant="ghost"
          :disabled="busy"
          @click="emit('close')"
          >{{ uiText('cancel') }}</UButton
        >
        <UButton
          v-if="section !== 'columns' || bundleDraft"
          class="ml-auto"
          :loading="busy"
          :disabled="!entity || (view === 'calendar' && calendarFields.length > 30)"
          @click="save"
          >{{ draft.layoutEditing?.value ? uiText('completed') : uiText('save') }}</UButton
        ></template
      >
    </UModal>
  </FieldTheme>
</template>
