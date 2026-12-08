<script setup lang="ts">
import { translateUi, useUiText } from '@core/i18n/ui-text';
import UCheckbox from '@nuxt/ui/components/Checkbox.vue';
import { layoutEditorPort } from '@core/runtime/ports';
import { useMetricFilter } from '@core/filters/metric-filter-route';
import { useRecordActionCatalogue } from '../use-record-action-catalogue';
import { blocksCachedData } from '@core/http/errors';
import { computed, inject, ref, watch, onBeforeUnmount, defineAsyncComponent } from 'vue';
import { useQueryClient } from '@tanstack/vue-query';
import { useRoute, useRouter } from 'vue-router';
import { useShellUi } from '@core/shell/ui-state';
import RecordOpeningHost from './RecordOpeningHost.vue';
import CalendarRecordDialog from './CalendarRecordDialog.vue';
import { useLayout, useObject, useRecordPrefetch, objectQueryOptions } from '../use-record-queries';
import { recordOpeningMode, recordOpeningParts } from '../record-opening';
import { useRecordsWorkspace } from '../use-records-workspace';
import { useDungeonMaster } from '../use-dungeon-master';
import { useLabels } from '@core/i18n/use-labels';
import { isPolymorphicEndpoint } from '@core/metadata/contracts';
import { layoutFields } from '@core/layouts/contracts';
import PageHeader from '@core/ui/PageHeader.vue';
import LoadingState from '@core/ui/LoadingState.vue';
import { usePaintedSelection } from '@core/ui/use-painted-selection';
import { navigationFeedback } from '@core/routing/navigation-feedback';
import ErrorState from '@core/ui/ErrorState.vue';
import PaginationBar from '@core/ui/PaginationBar.vue';
const RecordTable = defineAsyncComponent(() => import('./RecordTable.vue'));
import RecordViewMenu from './RecordViewMenu.vue';
import RecordViewToolbar from './RecordViewToolbar.vue';
import RecordPanelStack from './RecordPanelStack.vue';
import { provideRecordCreationPanel } from '../use-record-creation-panel';
const KanbanBoard = defineAsyncComponent(() => import('@core/presentation/kanban/KanbanBoard.vue'));
const RecordCalendar = defineAsyncComponent(
  () => import('@core/presentation/calendar/RecordCalendar.vue'),
);
import type { CalendarState } from '@core/presentation/calendar/calendar-state';
import type { CalendarRange } from '@core/presentation/contracts';
import type { LayoutDocument } from '@core/layouts/contracts';
import type { RecordEnvelope, RecordValues } from '../contracts';
import UButton from '@nuxt/ui/components/Button.vue';
import { useSession } from '@core/auth/use-session';
import {
  useRelatedDisplayFields,
  useRelatedDisplayRecords,
} from '@core/relations/related-display-fields';
import type { ExportIntent, ImportIntent } from '../record-exchange-contracts';
const RecordExportDialog = defineAsyncComponent(() => import('./RecordExportDialog.vue'));
const RecordImportDialog = defineAsyncComponent(() => import('./RecordImportDialog.vue'));
import { createCommandKey } from '@core/http/idempotency-key';
import { bulkEditableFields } from '../bulk-edit-fields';
import { effectiveZone } from '@core/fields/handlers/temporal-handler';
const BulkEditDialog = defineAsyncComponent(() => import('./BulkEditDialog.vue'));

import ConfirmDialog from '@core/ui/ConfirmDialog.vue';
import { recordsPort, metadataPort } from '@core/runtime/ports';
import { requireInjection } from '@core/runtime/injection';
import { useNotifications } from '@core/ui/use-notifications';
import { invalidateRecords } from '@core/query/invalidation';
import { recordsRoute } from '@core/routing/routes';
import { recordPanelTarget, type RecordPanelEntry } from '../record-panel-stack';
import { recordTableColumns, selectableTableColumns } from '../record-schedule';
const uiText = useUiText();
const shell = useShellUi();
const panelHost = ref<HTMLElement>();
const listHost = ref<HTMLElement>();
let listResize: ResizeObserver | undefined;
watch(listHost, (host) => {
  listResize?.disconnect();
  if (!host) return;
  const measure = () =>
    host.style.setProperty('--records-scrollbar-width', `${host.offsetWidth - host.clientWidth}px`);
  listResize = new ResizeObserver(measure);
  listResize.observe(host);
  measure();
});
watch(panelHost, (host) => {
  shell.panelHost = host;
});
onBeforeUnmount(() => {
  panelNavigation++;
  listResize?.disconnect();
  if (shell.panelHost === panelHost.value) {
    shell.panelHost = undefined;
    shell.panelFull = false;
  }
});
const recordsApi = requireInjection(recordsPort);
const metadataApi = requireInjection(metadataPort);
const calendarDialog = ref<{ recordId?: string; values?: Record<string, unknown> }>();
const prefetchRecord = useRecordPrefetch();
const notices = useNotifications();
const deleteDialog = ref(false);
const skipDeleteAutomations = ref(false);
watch(deleteDialog, (open) => {
  if (open) skipDeleteAutomations.value = false;
});
const deleting = ref(false);
const cache = useQueryClient();
const route = useRoute();
const metricFilter = useMetricFilter(route);
const router = useRouter();
const key = computed(() => String(route.params['objectKey']));
const labels = useLabels();
const metadata = useObject(key);
const exchangeDialog = ref<'export' | 'import'>();
const relatedFields = useRelatedDisplayFields(() => metadata.data.value);
const exportRelations = useRelatedDisplayFields(
  () => (exchangeDialog.value === 'export' ? metadata.data.value : undefined),
  'export',
);
const workspace = useRecordsWorkspace(
  key,
  () => metadata.data.value,
  () => relatedFields.value.map((item) => item.key),
);
const renderedViews = usePaintedSelection(
  () => workspace.selectedView.value,
  navigationFeedback(router),
);
const list = workspace.list;
useRecordActionCatalogue(key, 'object');
// The first card's exact main structure must be ready during the initial list read.
useLayout(key, 'detail', () => Boolean(metadata.data.value));
const listStructure = useLayout(key, 'list', false);
const kanbanStructure = useLayout(key, 'kanban', false);
const kanbanFields = computed(
  () =>
    workspace.preferences.values.value.kanbanFields ??
    (kanbanStructure.data.value ? layoutFields(kanbanStructure.data.value) : undefined),
);
const editorPreview = inject(layoutEditorPort, undefined);
const publishedTableLayout = computed<LayoutDocument>(
  () =>
    list.page.data.value?.layout ??
    listStructure.data.value ?? {
      formatVersion: 3,
      entity: key.value,
      kind: 'list',
      fields:
        metadata.data.value?.fields
          .filter((field) => field.api.read && field.presentation.list)
          .map((field) => field.key) ?? [],
    },
);
const tableLayout = computed(() =>
  metadata.data.value && editorPreview
    ? editorPreview.layout(publishedTableLayout.value, metadata.data.value)
    : publishedTableLayout.value,
);
const visibleTableColumns = computed(() => {
  const descriptor = metadata.data.value;
  return shell.layoutEditorMode && descriptor
    ? recordTableColumns(
        descriptor,
        layoutFields(tableLayout.value),
        new Set(relatedFields.value.map((field) => field.key)),
      )
    : workspace.visibleColumns(tableLayout.value);
});
const relatedRecords = useRelatedDisplayRecords(
  () => relatedFields.value.filter((item) => visibleTableColumns.value.includes(item.key)),
  () => list.page.data.value?.items ?? [],
  () => workspace.selectedView.value === 'table',
);
const { administrativeAccess } = useSession();
const exchangeFields = computed(() => {
  const descriptor = metadata.data.value;
  if (!descriptor) return [];
  return descriptor.fields
    .filter((f) => f.api.read && !f.hidden)
    .map((f) => {
      const relation = descriptor.relations.find((item) => item.field === f.key);
      return {
        key: f.key,
        type: f.type,
        label: labels.field(key.value, f.key, f.labelKey),
        required: f.required,
        userRelation:
          relation?.relatedObjects.length === 1 &&
          relation.relatedObjects[0] === 'User' &&
          !isPolymorphicEndpoint(relation),
        relationTarget: relation?.relatedObjects
          .map((target) => labels.entity(target, true))
          .join(', '),
      };
    });
});
const importFields = computed(() => {
  const permissions = metadata.data.value?.valuesSchemas.create.properties ?? {};
  return exchangeFields.value.filter(
    (f) => Object.hasOwn(permissions, f.key) || ['createdAt', 'updatedAt'].includes(f.key),
  );
});
async function exportRows(intent: ExportIntent) {
  const object = key.value;
  const response = await recordsApi.exportRows(
    object,
    intent.fields,
    intent.scope === 'filtered' ? list.currentQuery.value : undefined,
    intent.scope === 'selected' ? [...workspace.selectedIds.value] : undefined,
  );
  const { writeExchangeFile } = await import('../record-exchange-file');
  await writeExchangeFile(
    { headers: intent.headers, rows: response.rows },
    intent.format,
    intent.encoding,
    labels.entity(object, true),
  );
}
let importAttempt:
  { rows: ImportIntent['rows']; signature: string; key: string; revision: string } | undefined;
watch(exchangeDialog, () => {
  importAttempt = undefined;
});
async function importRows(intent: ImportIntent) {
  const descriptor = metadata.data.value;
  if (!descriptor) throw new Error(translateUi('recordsObjectDescriptorUnavailable'));
  const signature = JSON.stringify([
    descriptor.key,
    intent.headers,
    intent.mapping,
    intent.timeZone,
    intent.userFallback,
    intent.relationFallbacks,
    intent.skipAutomations,
    labels.locale.value,
  ]);
  if (importAttempt?.rows !== intent.rows || importAttempt.signature !== signature)
    importAttempt = {
      rows: intent.rows,
      signature,
      key: createCommandKey(),
      revision: descriptor.modelRevision,
    };
  const result = await recordsApi.importRows(
    descriptor.key,
    intent,
    importAttempt.revision,
    importAttempt.key,
    labels.locale.value,
  );
  await Promise.all([
    cache.invalidateQueries({ queryKey: ['metadata'] }),
    cache.invalidateQueries({ queryKey: ['resources'] }),
    cache.invalidateQueries({ queryKey: ['records', descriptor.key] }),
  ]);
  notices.success(translateUi('recordsRecordsImportedValue1', result.created));
}
async function previewImport(intent: ImportIntent) {
  const descriptor = metadata.data.value;
  if (!descriptor) throw new Error(translateUi('recordsObjectDescriptorUnavailable'));
  return recordsApi.previewImport(
    descriptor.key,
    intent,
    descriptor.modelRevision,
    labels.locale.value,
  );
}
function reorderTable(keys: string[]) {
  if (shell.layoutEditorMode && editorPreview) editorPreview.table(tableLayout.value, keys);
  else workspace.preferences.patch({ columnOrder: keys });
}
function resizeTable(key: string, width: number) {
  if (shell.layoutEditorMode && editorPreview)
    editorPreview.table(
      tableLayout.value,
      layoutFields(tableLayout.value).includes(key)
        ? layoutFields(tableLayout.value)
        : [key, ...layoutFields(tableLayout.value)],
      { key, width },
    );
  else
    workspace.preferences.patch({
      widths: { ...workspace.preferences.values.value.widths, [key]: width },
    });
}
const calendarRange = ref<CalendarRange>();
const preparation = useDungeonMaster(
  () => metadata.data.value,
  workspace,
  labels.timeZone,
  calendarRange,
);
watch([preparation.firstResultPainted, renderedViews.pending], ([painted, pending]) => {
  if (painted && !pending) void renderedViews.warm('table');
});
const resizeEnabled = ref(true);
const calendar = ref<InstanceType<typeof RecordCalendar>>();
const calendarState = ref<CalendarState>({
  view: 'week',
  title: '',
  todayVisible: false,
});
const kanbanColumns = ref<{ key: string; label: string }[]>([]);
const creation = provideRecordCreationPanel();
const createFull = computed(() => creation.current.value?.full ?? false);
watch(
  creation.current,
  (draft) => {
    workspace.createOpen.value = Boolean(draft);
    if (draft) shell.chatOpen = false;
  },
  { flush: 'sync' },
);
const stackFull = ref(false);
const externalPanel = ref<RecordPanelEntry>();
const pendingPanel = ref<RecordPanelEntry>();
let panelNavigation = 0;
const panelStack = ref<InstanceType<typeof RecordPanelStack>>();
const panelObjectKey = computed(
  () => externalPanel.value?.objectKey ?? pendingPanel.value?.objectKey ?? key.value,
);
const panelRecordId = computed(
  () =>
    externalPanel.value?.recordId ?? pendingPanel.value?.recordId ?? workspace.panelRecordId.value,
);
const panelFull = computed(
  () => externalPanel.value?.full ?? pendingPanel.value?.full ?? workspace.full.value,
);
const panelModal = computed(
  () => externalPanel.value?.modal ?? pendingPanel.value?.modal ?? workspace.modal.value,
);
watch(
  workspace.panelRecordId,
  (id) => {
    if (!id) stackFull.value = false;
  },
  { flush: 'sync' },
);
watch(
  () => stackFull.value || workspace.full.value || (workspace.createOpen.value && createFull.value),
  (full) => {
    shell.panelFull = full;
  },
  { immediate: true },
);
const configurableColumns = computed(() => {
  const descriptor = metadata.data.value;
  if (!descriptor) return [];
  const keys = new Set(selectableTableColumns(descriptor, layoutFields(tableLayout.value)));
  return descriptor.fields.filter(
    (field) => keys.has(field.key) && field.key !== descriptor.titleField,
  );
});
async function closePanel() {
  panelNavigation++;
  pendingPanel.value = undefined;
  stackFull.value = false;
  await router.push({
    ...(recordsRoute(key.value) as object),
    query: { ...route.query, record: undefined, customize: undefined },
  });
  externalPanel.value = undefined;
}
function recordRemoved(record: RecordEnvelope) {
  workspace.selectPage([record], false);
  if (panelStack.value) panelStack.value.recordRemoved(record.objectKey, record.id);
  else if (panelObjectKey.value === record.objectKey && panelRecordId.value === record.id)
    void closePanel();
}
function panelMode(full: boolean) {
  if (externalPanel.value) externalPanel.value.full = full;
  else if (pendingPanel.value) pendingPanel.value.full = full;
  else workspace.setFull(full);
}
async function openListTarget(objectKey: string, recordId: string) {
  if (panelStack.value && !(await panelStack.value.requestLeave())) return;
  const navigation = ++panelNavigation;
  const feedback = navigationFeedback(router)?.begin();
  await feedback?.ready;
  if (navigation !== panelNavigation) {
    void feedback?.finish();
    return;
  }
  shell.chatOpen = false;
  stackFull.value = false;
  if (objectKey === key.value) {
    externalPanel.value = undefined;
    const opening = recordOpeningParts(
      recordOpeningMode(metadata.data.value?.ui.recordOpening, workspace.selectedView.value),
    );
    pendingPanel.value = { objectKey, recordId, ...opening };
    try {
      const failure = await workspace.openRecord(recordId);
      if (navigation === panelNavigation) {
        const full = !failure && pendingPanel.value?.full;
        pendingPanel.value = undefined;
        if (full) workspace.setFull(true);
      }
    } catch (error) {
      if (navigation === panelNavigation) pendingPanel.value = undefined;
      notices.error(error);
    } finally {
      void feedback?.finish();
    }
  } else {
    pendingPanel.value = undefined;
    try {
      const object = await cache.ensureQueryData(objectQueryOptions(cache, metadataApi, objectKey));
      if (navigation === panelNavigation)
        externalPanel.value = {
          objectKey,
          recordId,
          ...recordOpeningParts(recordOpeningMode(object.ui.recordOpening, 'relation')),
        };
    } catch (error) {
      notices.error(error);
    } finally {
      void feedback?.finish();
    }
  }
}
function followListRelation(event: MouseEvent) {
  if (event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  const anchor = event.target instanceof Element ? event.target.closest('a[href]') : null;
  if (!anchor || anchor.hasAttribute('download') || anchor.getAttribute('target') === '_blank')
    return;
  const target = recordPanelTarget(anchor.getAttribute('href')!, location.href);
  if (!target) return;
  event.preventDefault();
  event.stopPropagation();
  void openListTarget(target.objectKey, target.recordId);
}
function openRecord(id: string) {
  void prefetchRecord(key.value, id);
  shell.chatOpen = false;
  if (externalPanel.value || workspace.panelRecordId.value !== id)
    void openListTarget(key.value, id);
}
async function openCreate(values: Record<string, unknown> = {}, option?: string) {
  const record = await creation.open(
    key.value,
    values,
    option,
    workspace.selectedView.value,
    list.filters.value,
  );
  if (record) openRecord(record.id);
}
function create(option?: string) {
  if (workspace.selectedView.value === 'calendar') {
    calendarDialog.value = { values: {} };
    return;
  }
  const spec = metadata.data.value?.ui.recordViews.kanban;
  void openCreate(option && spec?.enabled ? { [spec.statusField]: option } : {}, option);
}
const bulkEdit = ref<{
  mode: 'edit' | 'owner';
  objectKey: string;
  revision: string;
  records: { id: string; expectedVersion: number }[];
}>();
const bulkForm = ref<InstanceType<typeof BulkEditDialog>>();
const updatingSelection = ref(false);
const editableSelectionFields = computed(() =>
  metadata.data.value ? bulkEditableFields(metadata.data.value) : [],
);
const assignmentField = computed(() => {
  const descriptor = metadata.data.value;
  const owner = descriptor?.ownerField;
  return owner &&
    descriptor.actions.assign &&
    editableSelectionFields.value.some(({ key }) => key === owner)
    ? owner
    : undefined;
});
function editSelection(mode: 'edit' | 'owner') {
  const descriptor = metadata.data.value;
  if (!descriptor || !workspace.selectedRecords.value.length) return;
  bulkEdit.value = {
    mode,
    objectKey: key.value,
    revision: descriptor.modelRevision,
    records: workspace.selectedRecords.value,
  };
}
watch(key, () => {
  bulkEdit.value = undefined;
});
async function updateSelected(values: RecordValues, skipAutomations: boolean) {
  const selection = bulkEdit.value;
  if (!selection || updatingSelection.value) return;
  updatingSelection.value = true;
  try {
    await recordsApi.updateMany(
      selection.objectKey,
      selection.records,
      selection.revision,
      values,
      effectiveZone(labels.timeZone.value),
      labels.locale.value,
      skipAutomations,
    );
    if (bulkEdit.value === selection) {
      bulkEdit.value = undefined;
      workspace.clearSelection();
    }
    await invalidateRecords(cache, {
      [selection.objectKey]: selection.records.map(({ id }) => id),
    });
  } catch (error) {
    if (!bulkForm.value?.reportError(error)) notices.error(error);
  } finally {
    updatingSelection.value = false;
  }
}
async function deleteSelected() {
  if (deleting.value || !metadata.data.value) return;
  deleting.value = true;
  try {
    const records = workspace.selectedRecords.value;
    if (!records.length) return;
    await recordsApi.deleteMany(
      key.value,
      records,
      metadata.data.value.modelRevision,
      skipDeleteAutomations.value,
    );
    workspace.clearSelection();
    deleteDialog.value = false;
    await invalidateRecords(cache, {
      [key.value]: records.map((record) => record.id),
    });
  } catch (error) {
    notices.error(error);
  } finally {
    deleting.value = false;
  }
}
</script>
<template>
  <ErrorState
    v-if="metadata.error.value && (!metadata.data.value || blocksCachedData(metadata.error.value))"
    :error="metadata.error.value"
    @retry="metadata.refetch()"
  /><LoadingState v-else-if="!metadata.data.value" />
  <div
    v-else
    class="page page--wide object-list-page"
    :class="{
      'object-list-page--kanban': workspace.selectedView.value === 'kanban',
      'object-list-page--calendar': workspace.selectedView.value === 'calendar',
    }"
  >
    <ErrorState
      v-if="metadata.error.value"
      :error="metadata.error.value"
      @retry="metadata.refetch()"
    />
    <RecordExportDialog
      v-if="exchangeDialog === 'export'"
      :current-object="labels.entity(metadata.data.value.key)"
      :fields="[
        { key: 'id', label: uiText('recordsIdentifier') },
        ...exchangeFields,
        ...exportRelations,
      ]"
      :visible-columns="[
        ...(metadata.data.value.titleField ? [metadata.data.value.titleField] : []),
        ...visibleTableColumns,
      ]"
      :selected-count="workspace.selectedIds.value.size"
      :submit="exportRows"
      @close="exchangeDialog = undefined"
    />
    <RecordImportDialog
      v-if="exchangeDialog === 'import'"
      :fields="importFields"
      :can-create-fields="administrativeAccess('settings', 'write')"
      :new-field-types="[
        'short_text',
        'long_text',
        'integer',
        'decimal',
        'boolean',
        'date',
        'datetime',
        'duration',
        'url',
        'email',
        'phone',
        'string_array',
      ]"
      :submit="importRows"
      :preview="previewImport"
      @close="exchangeDialog = undefined"
    />
    <BulkEditDialog
      ref="bulkForm"
      v-if="bulkEdit && metadata.data.value"
      :metadata="metadata.data.value"
      :visible-fields="[
        ...(metadata.data.value.titleField ? [metadata.data.value.titleField] : []),
        ...visibleTableColumns,
      ]"
      :owner-field="assignmentField"
      :mode="bulkEdit.mode"
      :busy="updatingSelection"
      @cancel="bulkEdit = undefined"
      @submit="updateSelected"
    />
    <ConfirmDialog
      v-model:open="deleteDialog"
      destructive
      :confirm-label="uiText('recordsYesDelete')"
      :cancel-label="uiText('no')"
      :title="
        metadata.data.value?.persistence === 'physical'
          ? labels
              .t('trashManyConfirm')
              .replace('{count}', String(workspace.selectedIds.value.size))
          : uiText(
              'recordsPermanentlyDeleteSelectedRecordsValue1',
              workspace.selectedIds.value.size,
            )
      "
      :busy="deleting"
      @confirm="deleteSelected"
    >
      <div class="grid gap-4">
        <p v-if="metadata.data.value?.persistence === 'physical'" class="text-sm text-muted">
          {{ labels.t('trashRetention') }}
        </p>
        <UCheckbox
          v-model="skipDeleteAutomations"
          :label="labels.t('skipAutomations')"
          :disabled="deleting"
        />
      </div>
    </ConfirmDialog>
    <div
      class="records-split"
      ref="panelHost"
      :class="{
        'records-split--full':
          stackFull || workspace.full.value || (workspace.createOpen.value && createFull),
      }"
    >
      <div
        ref="listHost"
        class="records-split__list"
        :class="{ 'records-split__list--table': workspace.selectedView.value === 'table' }"
        @click.capture="followListRelation"
      >
        <ErrorState
          v-if="workspace.preferences.error.value"
          :error="workspace.preferences.error.value"
          @retry="workspace.preferences.retry"
        />
        <p
          v-if="workspace.preferences.recovered.value.length"
          class="record-preference-notice"
          role="status"
        >
          {{ uiText('recordsCorruptedViewSettingsWereRestoredOtherSettings') }}
        </p>
        <PageHeader :title="labels.entity(key, true)">
          <RecordViewToolbar
            :dynamic-filter="metricFilter"
            :metadata="metadata.data.value"
            v-model:search="list.searchInput.value"
            :filters="list.filters.value"
            v-model:view="workspace.selectedView.value"
            :selected-ids="[...workspace.selectedIds.value]"
            :can-create="metadata.data.value.actions['create']"
            :can-delete="metadata.data.value.actions['delete']"
            :can-edit-selection="
              metadata.data.value.actions.update && editableSelectionFields.length > 0
            "
            :can-assign-selection="metadata.data.value.actions.update && !!assignmentField"
            @edit-selection="editSelection('edit')"
            @assign-selection="editSelection('owner')"
            :calendar-state="calendarState"
            @update:filters="list.applyFilters"
            @create="create()"
            :selection-total="
              workspace.selectedView.value === 'table' &&
              !list.page.isFetching.value &&
              list.search.value === list.searchInput.value.trim()
                ? list.page.data.value?.total
                : undefined
            "
            :selecting-all="workspace.selectingAll.value"
            @select-all="workspace.selectAll().catch(notices.error)"
            @clear-selection="workspace.clearSelection"
            @delete-selection="deleteDialog = true"
            @calendar-navigate="calendar?.navigate($event)"
            @calendar-view="calendar?.selectView($event)"
          >
            <template #settings>
              <UButton
                size="sm"
                color="neutral"
                variant="outline"
                icon="i-tabler-file-export"
                @click="exchangeDialog = 'export'"
                >{{ uiText('export') }}</UButton
              >
              <UButton
                v-if="metadata.data.value.actions.create"
                size="sm"
                color="neutral"
                variant="outline"
                icon="i-tabler-file-import"
                @click="exchangeDialog = 'import'"
                >{{ uiText('import') }}</UButton
              >
              <RecordViewMenu
                :metadata="metadata.data.value"
                :view="workspace.selectedView.value"
                :preferences="workspace.preferences.values.value"
                :fields="[...configurableColumns, ...relatedFields]"
                :layout-editing="shell.layoutEditorMode"
                :visible-columns="workspace.visibleColumns(tableLayout)"
                :resize-enabled="resizeEnabled"
                :kanban-columns="kanbanColumns"
                :kanban-fields="kanbanFields"
                @patch="workspace.preferences.patch"
                @resize="resizeEnabled = $event"
                @column="workspace.toggleColumn($event, tableLayout)"
                @columns="workspace.preferences.patch({ columns: $event })"
              />
            </template>
          </RecordViewToolbar>
        </PageHeader>
        <LoadingState v-if="renderedViews.pending.value" />
        <section
          class="records-table-view relative"
          v-show="workspace.selectedView.value === 'table'"
          :aria-busy="list.page.isFetching.value"
        >
          <ErrorState
            v-if="list.page.error.value"
            :error="list.page.error.value"
            @retry="list.page.refetch()"
          />
          <div
            v-if="!blocksCachedData(list.page.error.value)"
            class="records-table-content"
            :inert="list.page.isPlaceholderData.value"
            :class="{ 'opacity-60': list.page.isPlaceholderData.value }"
          >
            <RecordTable
              v-if="renderedViews.has('table')"
              :active="workspace.selectedView.value === 'table'"
              :metadata="metadata.data.value"
              :records="list.page.data.value?.items ?? []"
              :related-fields="relatedFields"
              :related-records="relatedRecords"
              :pending="list.page.isFetching.value || !list.page.data.value"
              :error="list.page.error.value"
              @retry="list.page.refetch()"
              :layout="tableLayout"
              :column-keys="visibleTableColumns"
              :selected="workspace.selectedIds.value"
              :sort-field="list.sortField.value"
              :sort-direction="list.sortDirection.value"
              :row-height="workspace.preferences.values.value.rowHeight"
              :column-order="
                shell.layoutEditorMode
                  ? visibleTableColumns
                  : workspace.preferences.values.value.columnOrder
              "
              :widths="
                shell.layoutEditorMode ? undefined : workspace.preferences.values.value.widths
              "
              :resize-enabled="resizeEnabled"
              :kanban-columns="kanbanColumns"
              @sort="workspace.sort"
              @reorder="reorderTable"
              @resize="resizeTable"
              @toggle-record="workspace.toggleRecord"
              @select-page="workspace.selectPage(list.page.data.value?.items ?? [], $event)"
              @open="openRecord"
              @removed="recordRemoved"
            /><PaginationBar
              v-if="list.page.data.value"
              :offset="list.offset.value"
              :limit="list.limit.value"
              :page-sizes="[10, 20, 50, 100]"
              :total="list.page.data.value.total"
              :busy="list.page.isFetching.value"
              @change="list.offset.value = $event"
              @update:limit="list.setLimit"
            />
          </div>
        </section>
        <KanbanBoard
          v-show="workspace.selectedView.value === 'kanban'"
          :active="workspace.selectedView.value === 'kanban'"
          :hidden-columns="workspace.preferences.values.value.hiddenKanbanColumns"
          :card-fields="
            shell.layoutEditorMode ? undefined : workspace.preferences.values.value.kanbanFields
          "
          @columns="kanbanColumns = $event"
          v-if="renderedViews.has('kanban') && metadata.data.value.ui.recordViews.kanban.enabled"
          :metadata="metadata.data.value"
          :filters="list.filters.value"
          :search="list.search.value"
          @open="openRecord"
          @create="create"
          :allow-create="metadata.data.value.actions['create']"
        /><RecordCalendar
          show-unscheduled
          ref="calendar"
          :all-day-height="workspace.preferences.values.value.allDayHeight"
          @resize-all-day="workspace.preferences.patch({ allDayHeight: $event })"
          @state="calendarState = $event"
          @range="calendarRange = $event"
          v-show="workspace.selectedView.value === 'calendar'"
          :active="workspace.selectedView.value === 'calendar'"
          v-if="
            renderedViews.has('calendar') && metadata.data.value.ui.recordViews.calendar.enabled
          "
          :metadata="metadata.data.value"
          :spec="metadata.data.value.ui.recordViews.calendar"
          :card-fields="metadata.data.value.ui.recordViews.calendar.cardFields"
          :filters="list.filters.value"
          :search="list.search.value"
          @open="calendarDialog = { recordId: $event }"
          @create="calendarDialog = { values: $event }"
        />
      </div>
      <RecordPanelStack
        v-if="panelRecordId"
        ref="panelStack"
        :origin-object-key="key"
        :object-key="panelObjectKey"
        :record-id="panelRecordId"
        :full="panelFull"
        :modal="panelModal"
        :suspended="shell.chatOpen || workspace.createOpen.value"
        :configure="route.query['customize'] === '1'"
        @mode="panelMode"
        @expanded="stackFull = $event"
        @close="closePanel"
        @close-all="closePanel"
        @dirty="workspace.sideDirty.value = $event"
      />
      <CalendarRecordDialog
        v-if="calendarDialog"
        :object-key="key"
        :filters="list.filters.value"
        v-bind="calendarDialog"
        @close="calendarDialog = undefined"
      />
      <RecordOpeningHost
        v-for="draft in creation.drafts.value"
        :key="draft.id"
        :active="draft.id === creation.current.value?.id && !shell.chatOpen"
        :object-key="draft.objectKey"
        :context="draft.context ?? 'table'"
        :option-key="draft.option"
        :values="draft.values"
        :filters="draft.filters"
        :related="draft.context === 'relation'"
        @mode="draft.full = $event"
        @close="creation.finish(draft.id)"
        @created="creation.finish(draft.id, $event)"
      />
    </div>
  </div>
</template>
