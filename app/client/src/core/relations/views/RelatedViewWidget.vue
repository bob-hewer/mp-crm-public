<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import {
  computed,
  inject,
  onScopeDispose,
  ref,
  watch,
  defineAsyncComponent,
  useTemplateRef,
} from 'vue';
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import RelatedDisplayProjection from './RelatedDisplayProjection.vue';
import DisplayFieldsPicker from '@core/records/views/DisplayFieldsPicker.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import type { RecordEnvelope, RecordValues, Filter } from '@core/records/contracts';
import type {
  RecordPreferences,
  RelatedTablePreferences,
} from '@core/preferences/record-preferences';
import { configuredTableColumns, recordTableColumns } from '@core/records/record-schedule';
import { useRecordPreferences } from '@core/preferences/use-record-preferences';
import { recordCreationPanel } from '@core/records/record-creation-panel';
import RecordViewToolbar from '@core/records/views/RecordViewToolbar.vue';
import RecordViewMenu from '@core/records/views/RecordViewMenu.vue';
import {
  relationWidgetTitleHidden,
  type LayoutWidget,
  type RelationView,
} from '@core/layouts/widget-contracts';
import type { LayoutDocument } from '@core/layouts/contracts';
import type { CardVariant } from '@core/layouts/card-layout';
import { miniTableColumns } from '@core/layouts/mini-table';
import { relatedSectionToolbar } from '@core/layouts/field-placement-context';
import { useMobileLayout } from '@core/layouts/use-mobile-layout';
import { useLabels } from '@core/i18n/use-labels';
import { useObject } from '@core/records/use-record-queries';
import { requireInjection } from '@core/runtime/injection';
import {
  relationsPort,
  recordsPort,
  metadataPort,
  recordCreationViewPort,
  layoutEditorPort,
  preferencesPort,
} from '@core/runtime/ports';
import { invalidateRecords } from '@core/query/invalidation';
import { CreatedRelationLink } from '../created-relation-link';
import { sessionKey, type Session } from '@core/auth/contracts';
const RecordTable = defineAsyncComponent(() => import('@core/records/views/RecordTable.vue'));
const KanbanBoard = defineAsyncComponent(() => import('@core/presentation/kanban/KanbanBoard.vue'));
const RecordCalendar = defineAsyncComponent(
  () => import('@core/presentation/calendar/RecordCalendar.vue'),
);
import type { CalendarState } from '@core/presentation/calendar/calendar-state';
import PaginationBar from '@core/ui/PaginationBar.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import { useViewActivity } from '@core/runtime/view-activity';
const uiText = useUiText();
const props = defineProps<{
  widget: LayoutWidget;
  metadata: ObjectDescriptor;
  record: RecordEnvelope;
  customize?: boolean;
  mini?: boolean;
  variant?: CardVariant;
  height?: number;
}>();
const emit = defineEmits<{
  settings: [];
  'update:view': [value: RelationView];
  open: [objectKey: string, recordId: string];
  expand: [];
}>();
const labels = useLabels();
const sectionToolbar = inject(relatedSectionToolbar, undefined);
const toolbarTarget = computed(() => (props.mini ? sectionToolbar?.(props.widget) : undefined));
const mobile = useMobileLayout();
const active = useViewActivity();
const api = requireInjection(relationsPort);
const cache = useQueryClient();
const creation = inject(recordCreationPanel, undefined);
const creationViews = inject(recordCreationViewPort, undefined);
const layoutEditor = inject(layoutEditorPort, undefined);
const relation = computed(() =>
  props.metadata.relations.find((item) => item.field === props.widget.field),
);
const target = ref('');
watch(
  relation,
  (value) => {
    target.value = value?.relatedObjects[0] ?? '';
  },
  { immediate: true },
);
const targetMetadata = useObject(target);
const userTablePreferences = inject(preferencesPort, undefined)
  ? useRecordPreferences(() => target.value)
  : undefined;
const sourceTablePreferences = userTablePreferences
  ? useRecordPreferences(() => props.metadata.key)
  : undefined;
const preferenceScope = computed(() => `${props.widget.id}:${target.value}`);
const view = ref<'table' | 'kanban' | 'calendar'>('table');
const offset = ref(0);
const limit = ref(50);
const pageLimit = computed(() =>
  props.mini && mobile.value
    ? 5
    : props.mini
      ? props.height
        ? Math.max(1, Math.min(100, Math.floor((props.height - 100) / 36)))
        : 5
      : limit.value,
);
const createdLink = new CreatedRelationLink(
  requireInjection(recordsPort),
  requireInjection(metadataPort),
  api,
  async ({ address, child }) => {
    await invalidateRecords(cache, {
      [address.anchor.objectKey]: [address.anchor.recordId],
      [child.objectKey]: [child.recordId],
    });
  },
);
const busy = createdLink.busy;
const pendingLink = createdLink.pending;
const linkError = createdLink.error;
const replacement = createdLink.replacement;
const actorId = () => {
  const session = cache.getQueryData<Session>(sessionKey);
  return session?.authenticated ? session.user.id : undefined;
};
const originalActor = actorId();
const actorQuery = cache.getQueryCache().find({ queryKey: sessionKey, exact: true });
const stopActor = cache.getQueryCache().subscribe((event) => {
  if (event.query.queryKey[0] !== sessionKey[0]) return;
  if (
    actorId() !== originalActor ||
    cache.getQueryCache().find({ queryKey: sessionKey, exact: true }) !== actorQuery
  )
    createdLink.cancel();
});
onScopeDispose(() => {
  stopActor();
  createdLink.cancel();
});
const searchInput = ref('');
const search = ref('');
const extraFilters = ref<Filter[]>([]);
const preferences = ref<RecordPreferences>({});
const tablePreferences = computed<RelatedTablePreferences>(() =>
  props.customize
    ? {}
    : sourceTablePreferences
      ? (sourceTablePreferences.values.value.relatedTables?.[preferenceScope.value] ?? {})
      : preferences.value,
);

function patchTablePreferences(value: RelatedTablePreferences) {
  if (props.mini || props.customize) return;
  if (sourceTablePreferences)
    sourceTablePreferences.patch({
      relatedTables: { [preferenceScope.value]: value },
    });
  else patchPreferences(value);
}
const resizeEnabled = ref(true);
const selected = ref(new Set<string>());
const kanbanColumns = ref<{ key: string; label: string }[]>([]);
let searchTimer: ReturnType<typeof setTimeout> | undefined;
watch(searchInput, (value) => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    search.value = value.trim();
    offset.value = 0;
  }, 250);
});
onScopeDispose(() => clearTimeout(searchTimer));
function patchPreferences(value: RecordPreferences) {
  preferences.value = { ...preferences.value, ...value };
}
function sort(field: string) {
  const current = preferences.value.sort ?? spec.value.sort;
  patchPreferences({
    sort: {
      field,
      direction: current?.field === field && current.direction === 'asc' ? 'desc' : 'asc',
    },
  });
}
function reorderTable(keys: string[]) {
  if (props.mini) {
    if (props.customize && targetMetadata.data.value && !missingPreset.value)
      layoutEditor?.miniTable?.(
        targetMetadata.data.value,
        props.widget,
        props.variant ?? 'standard',
        {
          ...miniColumns.value,
          columns: keys.filter((key) => key !== '__record'),
        },
      );
    return;
  }
  if (props.customize)
    emit('update:view', { ...spec.value, columns: keys.filter((key) => key !== '__record') });
  else patchTablePreferences({ columnOrder: keys });
}
function resizeTable(key: string, width: number) {
  if (props.mini) {
    if (props.customize && targetMetadata.data.value && !missingPreset.value && key !== '__record')
      layoutEditor?.miniTable?.(
        targetMetadata.data.value,
        props.widget,
        props.variant ?? 'standard',
        {
          ...miniColumns.value,
          widths: { ...miniColumns.value.widths, [key]: width },
        },
      );
    return;
  }
  if (props.customize && key !== '__record')
    emit('update:view', { ...spec.value, widths: { ...spec.value.widths, [key]: width } });
  else
    patchTablePreferences({
      widths: { ...tablePreferences.value.widths, [key]: width },
    });
}
function toggleColumn(key: string) {
  if (!selectableColumns.value.some((column) => column.key === key)) return;
  patchTablePreferences({
    columns: columns.value.includes(key)
      ? columns.value.filter((item) => item !== key)
      : [...columns.value, key],
  });
}
const calendar = ref<InstanceType<typeof RecordCalendar>>();
const calendarState = ref<CalendarState>();
const allDayHeight = ref<number>();
const spec = computed(() => props.widget.view!);
const inverse = computed(() =>
  targetMetadata.data.value?.relations.find(
    (item) =>
      item.sourceObject === relation.value?.sourceObject &&
      item.key === relation.value?.key &&
      item.direction !== relation.value?.direction,
  ),
);
const filters = computed<Filter[]>(() => [
  ...(inverse.value
    ? [
        {
          field: inverse.value.field,
          op: 'has' as const,
          value: {
            objectKey: props.record.objectKey,
            recordId: props.record.id,
          },
        },
      ]
    : []),
  ...(spec.value.filters ?? []),
  ...extraFilters.value,
]);
const localFilters = computed(() => [...(spec.value.filters ?? []), ...extraFilters.value]);
const localSort = computed(() => preferences.value.sort ?? spec.value.sort);
const available = computed(() =>
  props.mini
    ? ['table' as const]
    : spec.value.views.filter(
        (item) =>
          item === 'table' ||
          (inverse.value &&
            (item === 'kanban'
              ? targetMetadata.data.value?.ui.recordViews.kanban.enabled
              : targetMetadata.data.value?.ui.recordViews.calendar.enabled)),
      ),
);
watch(
  available,
  (items) => {
    if (!items.includes(view.value)) view.value = items[0] ?? 'table';
  },
  { immediate: true },
);
const page = useQuery({
  queryKey: computed(() => [
    'records',
    'relation',
    {
      descriptor: relation.value,
      anchor: { objectKey: props.record.objectKey, recordId: props.record.id },
      relatedObject: target.value,
    },
    props.widget.id,
    target.value,
    offset.value,
    limit.value,
    pageLimit.value,
    spec.value,
    localFilters.value,
    localSort.value,
    search.value,
  ]),
  enabled: computed(
    () => active() && Boolean(relation.value && target.value) && view.value === 'table',
  ),
  queryFn: ({ signal }) =>
    api.query(
      {
        descriptor: relation.value!,
        anchor: {
          objectKey: props.record.objectKey,
          recordId: props.record.id,
        },
        relatedObject: target.value,
        query: {
          limit: pageLimit.value,
          offset: offset.value,
          filters: localFilters.value,
          sortField: localSort.value?.field,
          sortDirection: localSort.value?.direction,
          ...(search.value ? { search: search.value } : {}),
        },
      },
      signal,
    ),
});
const projection = useTemplateRef<InstanceType<typeof RelatedDisplayProjection>>('projection');
const relatedFields = computed(() => projection.value?.fields ?? []);
const relatedKeys = computed(() => new Set(relatedFields.value.map((field) => field.key)));
const miniColumns = computed(() =>
  targetMetadata.data.value
    ? miniTableColumns(targetMetadata.data.value, props.widget, props.variant ?? 'standard')
    : { columns: [] },
);
const missingPreset = computed(() => {
  const id = props.widget.miniTable?.presets?.[target.value];
  return (
    props.mini &&
    id &&
    targetMetadata.data.value &&
    !targetMetadata.data.value.detailLayout?.miniTablePresets?.[id]
  );
});
// Published columns remain the default. Readers can add authorized single-relation fields.
const configuredColumns = computed(() => {
  const descriptor = targetMetadata.data.value;
  if (!descriptor) return [];
  return recordTableColumns(
    descriptor,
    spec.value.columns ?? descriptor.fields.map((field) => field.key),
    relatedKeys.value,
  );
});
const selectableColumns = computed(() =>
  [...new Set([...configuredColumns.value, ...relatedKeys.value])]
    .filter((key) => key !== targetMetadata.data.value?.titleField)
    .map((key) => relatedFields.value.find((field) => field.key === key) ?? { key }),
);
const columns = computed(() => {
  if (props.mini) return miniColumns.value.columns;
  const descriptor = targetMetadata.data.value;
  const saved = tablePreferences.value.columns;
  if (!descriptor || saved === undefined) return configuredColumns.value;
  const allowed = new Set([...configuredColumns.value, ...relatedKeys.value]);
  return recordTableColumns(descriptor, saved, relatedKeys.value).filter((key) => allowed.has(key));
});
const layout = computed<LayoutDocument>(() => ({
  formatVersion: 3,
  entity: target.value,
  kind: 'list',
  fields: columns.value,
}));
const cardFields = computed(
  () =>
    spec.value.cardFields ??
    targetMetadata.data.value?.fields
      .filter(
        (field) => field.presentation.list && !['relation', 'relation_many'].includes(field.type),
      )
      .slice(0, 5)
      .map((field) => field.key) ??
    [],
);
const calendarFields = computed(
  () => spec.value.calendarFields ?? cardFields.value.filter((key) => !key.includes('.')),
);
const fieldsOpen = ref(false);
const picked = ref<string[]>([]);
function openFields() {
  picked.value = [
    ...(view.value === 'calendar'
      ? calendarFields.value
      : view.value === 'kanban'
        ? cardFields.value
        : configuredColumns.value),
  ];
  fieldsOpen.value = true;
}
function applyFields() {
  if (!props.customize) return;
  const next = { ...spec.value };
  if (view.value === 'table') {
    next.columns = targetMetadata.data.value
      ? configuredTableColumns(targetMetadata.data.value, picked.value)
      : picked.value;
    delete preferences.value.columns;
  } else if (view.value === 'calendar') next.calendarFields = picked.value;
  else {
    next.calendarFields ??= [...calendarFields.value];
    next.cardFields = picked.value;
  }
  emit('update:view', next);
  fieldsOpen.value = false;
}
const cardLayout = computed<LayoutDocument>(() => ({
  formatVersion: 3,
  entity: target.value,
  kind: 'kanban',
  fields: cardFields.value,
}));
const rows = computed(() => page.data.value?.items ?? []);
const publishedKeys = computed(() =>
  props.mini ? miniColumns.value.columns : (spec.value.columns ?? []),
);
watch([target, () => props.record.id, localFilters, localSort], () => {
  offset.value = 0;
  selected.value = new Set();
});
watch(
  () => props.widget.view,
  () => {
    preferences.value = {};
  },
);
const field = computed(() => props.metadata.fields.find((item) => item.key === props.widget.field));
const canCreate = computed(() =>
  Boolean(
    creation &&
    !pendingLink.value &&
    spec.value.allowAdd !== false &&
    field.value?.uiEditable &&
    targetMetadata.data.value?.actions['create'] &&
    creationViews?.resolve(targetMetadata.data.value, 'relation'),
  ),
);
async function create(values: RecordValues = {}, option?: string) {
  if (!creation || !relation.value || busy.value || !canCreate.value) return;
  const objectKey = target.value;
  const anchor = { objectKey: props.record.objectKey, recordId: props.record.id };
  const conditions = [...localFilters.value];
  if (
    relation.value.cardinality === 'many' &&
    inverse.value &&
    Object.hasOwn(targetMetadata.data.value!.valuesSchemas.create.properties, inverse.value.field)
  ) {
    conditions.push({ field: inverse.value.field, op: 'has', value: anchor });
  }
  await createdLink.create(
    {
      descriptor: relation.value,
      anchor,
    },
    props.metadata.modelRevision,
    () => creation.open(objectKey, values, option, 'relation', conditions),
  );
}
function open(id: string) {
  emit('open', target.value, id);
}
</script>
<template>
  <section
    class="related-view-widget flex flex-col min-w-0 min-h-0 gap-2"
    :class="mini ? 'related-view-widget--mini' : 'h-full'"
    :style="mini && height && !mobile ? { height: `${height}px` } : undefined"
  >
    <Teleport :to="toolbarTarget ?? 'body'" :disabled="!toolbarTarget">
      <div
        v-if="mini"
        class="related-view-widget__tools flex items-center gap-1"
        :class="relationWidgetTitleHidden(widget) ? 'min-h-5' : 'min-h-7'"
      >
        <span
          v-if="!relationWidgetTitleHidden(widget)"
          class="min-w-0 flex-1 truncate text-sm font-medium"
          data-related-field-title
          >{{ widget.title || labels.field(metadata.key, widget.field ?? '') }}</span
        >
        <span v-else-if="!toolbarTarget" class="flex-1" aria-hidden="true" />
        <slot name="mini-actions" />
        <UButton
          v-if="canCreate"
          size="xs"
          icon="i-tabler-plus"
          color="neutral"
          variant="ghost"
          :aria-label="labels.t('create')"
          :disabled="busy"
          @click="create()"
        />
        <UButton
          size="xs"
          icon="i-tabler-arrows-maximize"
          color="neutral"
          variant="ghost"
          :aria-label="
            uiText('relationsExpandValue1', labels.field(metadata.key, widget.field ?? ''))
          "
          @click="emit('expand')"
        />
      </div>
    </Teleport>
    <div v-if="pendingLink" class="rounded-md border border-warning/40 p-3 text-sm" role="status">
      <p>{{ uiText('relationsTheRecordWasCreatedSeparatelyItsRelation') }}</p>
      <div class="mt-2 flex flex-wrap gap-2">
        <UButton size="sm" :disabled="busy" @click="createdLink.retry()">{{
          uiText('relationsRetryLinking')
        }}</UButton>
        <UButton
          v-if="replacement"
          size="sm"
          color="warning"
          :disabled="busy"
          @click="createdLink.retry(true)"
          >{{ uiText('relationsReplaceCurrentRelation') }}</UButton
        >
        <UButton
          size="sm"
          variant="outline"
          @click="emit('open', pendingLink.child.objectKey, pendingLink.child.recordId)"
          >{{ uiText('relationsOpenCreatedRecord') }}</UButton
        >
        <UButton size="sm" variant="ghost" :disabled="busy" @click="createdLink.cancel()">{{
          uiText('relationsLeaveUnlinked')
        }}</UButton>
      </div>
    </div>
    <ErrorState v-if="linkError" :error="linkError" />
    <USelect
      v-if="(relation?.relatedObjects.length ?? 0) > 1"
      v-model="target"
      :items="relation?.relatedObjects ?? []"
      :aria-label="uiText('relationsRelatedObject')"
      class="max-w-64 min-w-0"
    />
    <RecordViewToolbar
      v-if="targetMetadata.data.value && !mini"
      :metadata="targetMetadata.data.value"
      v-model:search="searchInput"
      v-model:filters="extraFilters"
      v-model:view="view"
      :views="available"
      :selected-ids="[...selected]"
      :can-create="canCreate"
      :creating="busy"
      :calendar-state="calendarState"
      @create="create()"
      @clear-selection="selected = new Set()"
      @calendar-navigate="calendar?.navigate($event)"
      @calendar-view="calendar?.selectView($event)"
    >
      <template #settings>
        <RecordViewMenu
          :metadata="targetMetadata.data.value"
          :view="view"
          :preferences="preferences"
          :fields="selectableColumns"
          :visible-columns="columns"
          :resize-enabled="resizeEnabled"
          :kanban-columns="kanbanColumns"
          local
          :layout-editing="customize"
          :can-configure="customize && widget.kind === 'relation'"
          @display-fields="openFields"
          @configure="emit('settings')"
          @patch="patchPreferences"
          @resize="resizeEnabled = $event"
          @column="toggleColumn"
          @columns="patchTablePreferences({ columns: $event })"
        />
      </template>
    </RecordViewToolbar>
    <ErrorState
      v-if="missingPreset"
      :error="labels.t('relationMiniTableMissing')"
      @retry="targetMetadata.refetch()"
    />
    <ErrorState
      v-else-if="targetMetadata.error.value || (view === 'table' && page.error.value)"
      :error="targetMetadata.error.value ?? page.error.value"
      @retry="
        targetMetadata.refetch();
        page.refetch();
      "
    />
    <ErrorState v-else-if="!available.length" :error="uiText('relationsSelectedViewUnavailable')" />
    <template v-else-if="targetMetadata.data.value">
      <RelatedDisplayProjection
        v-if="
          view === 'table' &&
          (mini
            ? publishedKeys.some((key) => key.includes('.'))
            : targetMetadata.data.value.relations.some(
                (relation) => relation.cardinality === 'one',
              ))
        "
        ref="projection"
        :metadata="targetMetadata.data.value"
        :rows="rows"
        :keys="mini ? publishedKeys : undefined"
        :selected="columns"
        :active="active()"
      />
      <RecordTable
        v-if="view === 'table'"
        :metadata="targetMetadata.data.value"
        :records="rows"
        :layout="layout"
        :column-keys="columns"
        :related-fields="relatedFields"
        :related-records="projection?.records"
        :sort-field="localSort?.field"
        :sort-direction="localSort?.direction"
        :row-height="preferences.rowHeight"
        :column-order="
          mini
            ? columns
            : customize
              ? spec.columns
              : (tablePreferences.columnOrder ?? configuredColumns)
        "
        :widths="
          mini
            ? miniColumns.widths
            : customize
              ? spec.widths
              : {
                  ...spec.widths,
                  ...userTablePreferences?.values.value.widths,
                  ...tablePreferences.widths,
                }
        "
        :resize-enabled="mini ? customize && !!layoutEditor?.miniTable : resizeEnabled"
        :selected="mini ? undefined : selected"
        :pending="page.isPending.value"
        :class="{ 'min-h-0 flex-1': mini && !!height }"
        @sort="sort"
        @reorder="reorderTable"
        @resize="resizeTable"
        @toggle-record="
          (record) => {
            const next = new Set(selected);
            next.has(record.id) ? next.delete(record.id) : next.add(record.id);
            selected = next;
          }
        "
        @select-page="selected = $event ? new Set(rows.map((record) => record.id)) : new Set()"
        :active="active()"
        @open="open"
      />
      <KanbanBoard
        v-else-if="view === 'kanban'"
        :metadata="targetMetadata.data.value"
        :filters="filters"
        :layout-override="cardLayout"
        :search="search"
        :hidden-columns="preferences.hiddenKanbanColumns"
        @columns="kanbanColumns = $event"
        @create="create({}, $event)"
        :sort="localSort"
        :allow-create="canCreate"
        :active="active()"
        @open="open"
      />
      <RecordCalendar
        v-else-if="targetMetadata.data.value.ui.recordViews.calendar.enabled"
        ref="calendar"
        :key="target"
        :metadata="targetMetadata.data.value"
        :spec="targetMetadata.data.value.ui.recordViews.calendar"
        :active="active()"
        :filters="filters"
        :sort="localSort"
        :card-fields="calendarFields"
        :search="search"
        @create="create($event)"
        :all-day-height="allDayHeight"
        :allow-create="canCreate"
        @state="calendarState = $event"
        @resize-all-day="allDayHeight = $event"
        @open="open"
      />
      <PaginationBar
        v-if="view === 'table' && !mini"
        :offset="offset"
        :limit="limit"
        :page-sizes="[10, 20, 50, 100]"
        :total="page.data.value?.total ?? 0"
        :busy="page.isFetching.value"
        @change="offset = $event"
        @update:limit="
          limit = $event;
          offset = 0;
        "
      />
      <UButton
        v-if="mini && (page.data.value?.total ?? 0) > rows.length"
        color="neutral"
        variant="link"
        size="xs"
        class="self-start"
        @click="emit('expand')"
        >{{ uiText('presentationShowMore') }}
        {{ (page.data.value?.total ?? 0) - rows.length }}</UButton
      >
    </template>
    <UModal
      v-if="customize && targetMetadata.data.value"
      v-model:open="fieldsOpen"
      :title="uiText('recordsVisibleFields')"
      :ui="{ content: 'sm:max-w-[min(46rem,calc(100vw-2rem))]' }"
    >
      <template #body
        ><DisplayFieldsPicker
          v-model="picked"
          :metadata="targetMetadata.data.value"
          :with-related="view !== 'calendar'"
          :cards="view !== 'table'"
          :table="view === 'table'"
          :include-rich-text="view === 'table'"
      /></template>
      <template #footer
        ><UButton color="neutral" variant="ghost" @click="fieldsOpen = false">{{
          uiText('cancel')
        }}</UButton
        ><UButton :disabled="picked.length > (view === 'table' ? 100 : 30)" @click="applyFields">{{
          uiText('apply')
        }}</UButton></template
      >
    </UModal>
  </section>
</template>
<style scoped>
.related-view-widget--mini {
  overflow: hidden;
}
:global(:root[data-interface='mobile']) .related-view-widget--mini {
  overflow: visible;
  height: auto !important;
  min-height: 0;
}
</style>
