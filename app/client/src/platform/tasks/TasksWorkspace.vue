<script setup lang="ts">
import { translateUi, useUiText } from '@core/i18n/ui-text';
import { taskListSettingsAction } from '@core/records/use-task-lists';
import { useMetricFilter } from '@core/filters/metric-filter-route';
import UCheckbox from '@nuxt/ui/components/Checkbox.vue';
import { useRecordPreferences } from '@core/preferences/use-record-preferences';
import { computed, defineAsyncComponent, inject, ref, shallowRef, watch } from 'vue';
import { Temporal } from 'temporal-polyfill';
import { useRoute, useRouter } from 'vue-router';
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import ConfirmDialog from '@core/ui/ConfirmDialog.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import UDropdownMenu, { type DropdownMenuItem } from '@nuxt/ui/components/DropdownMenu.vue';
import { blocksCachedData } from '@core/http/errors';
import { useLabels } from '@core/i18n/use-labels';
import { useMobileLayout } from '@core/layouts/use-mobile-layout';
import { effectiveZone } from '@core/fields/handlers/temporal-handler';
import { useObject } from '@core/records/use-record-queries';
import { useRecordList } from '@core/records/use-record-list';
import { useRecordActions } from '@core/records/use-record-actions';
import { recordTitle } from '@core/records/record-title';
import { sharedTagRelation, tagObjectKey } from '@core/records/tags';
import { taskSectionFilters, taskSectionLabels } from '@core/records/task-sections';
import { useCrmBranchMove } from '@core/records/use-crm-branch-move';
import { useTaskBoards } from '@core/records/use-task-boards';
import { useTaskLists } from '@core/records/use-task-lists';
import {
  routeNames,
  taskCrmRoute,
  taskListRoute,
  taskObjectKey,
  tasksRoute,
  taskSections,
  taskTagRoute,
} from '@core/routing/routes';
import TaskMoveDialog from '@core/records/views/TaskMoveDialog.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import LoadingState from '@core/ui/LoadingState.vue';
import PageHeader from '@core/ui/PageHeader.vue';
import RecordPanelStack from '@core/records/views/RecordPanelStack.vue';
import {
  recordOpeningMode,
  recordOpeningParts,
  recordOpeningContexts,
  type RecordOpeningContext,
} from '@core/records/record-opening';
import SidePane from '@core/shell/SidePane.vue';
import RecordViewToolbar from '@core/records/views/RecordViewToolbar.vue';
import TaskQuickEntry from '@core/records/views/TaskQuickEntry.vue';
import TaskRows from '@core/records/views/TaskRows.vue';
import type { Filter, RecordEnvelope } from '@core/records/contracts';
import { rebaseRejectedTreeMoves, type TaskTreeMove } from '@core/records/task-tree-move';
import type { DraggedTask } from '@core/records/task-drag';
import { requireInjection } from '@core/runtime/injection';
import { useSession } from '@core/auth/use-session';
import { pipelinesPort } from '@core/pipelines/pipelines-api';
import { recordsPort, sessionPort } from '@core/runtime/ports';
import { useNotifications } from '@core/ui/use-notifications';
import { useMinuteSignal } from '@core/ui/use-minute-signal';
import { useTaskViewState } from './use-task-view-state';
const uiText = useUiText();

const TaskListBoards = defineAsyncComponent(() => import('./TaskListBoards.vue'));
const taskCache = useQueryClient();
const { move: moveCrmBranch, disclosure } = useCrmBranchMove();
const boardView = ref(false);
const quickEntry = ref<InstanceType<typeof TaskQuickEntry>>();
const boardToolbar = ref<HTMLElement>();
const typesOpen = ref(false);
const TaskListTypeSettings = defineAsyncComponent(() => import('./TaskListTypeSettings.vue'));
const ganttView = ref(false);
const metricsOpen = ref(false);
const TaskMetrics = defineAsyncComponent(() => import('./TaskMetrics.vue'));
const TaskGantt = defineAsyncComponent(() => import('./TaskGantt.vue'));
const TasksCalendar = defineAsyncComponent(() => import('./TasksCalendar.vue'));
const TaskTagsCatalogue = defineAsyncComponent(() => import('./TaskTagsCatalogue.vue'));

const route = useRoute();
const mobile = useMobileLayout();
watch(
  () => route.path,
  () => {
    ganttView.value = false;
  },
);
const metricFilter = useMetricFilter(route);
const router = useRouter();
const labels = useLabels();
const notices = useNotifications();
const metadata = useObject(taskObjectKey);
const descriptor = computed(() =>
  blocksCachedData(metadata.error.value) ? undefined : metadata.data.value,
);
const section = computed(
  () => taskSections.find((value) => value === route.params['section']) ?? 'inbox',
);
const calendarActive = computed(() => section.value === 'calendar');
const listId = computed(() =>
  route.params['section'] === 'list' && typeof route.params['listId'] === 'string'
    ? route.params['listId']
    : undefined,
);
const crmObject = computed(() =>
  route.params['section'] === 'crm' && typeof route.params['listId'] === 'string'
    ? route.params['listId']
    : undefined,
);
const crmMetadata = useObject(() => crmObject.value ?? '');
const crmAvailable = computed(
  () =>
    !crmObject.value ||
    (!blocksCachedData(crmMetadata.error.value) &&
      crmMetadata.data.value?.ui.tasksEnabled === true),
);
const pipelines = inject(pipelinesPort, undefined);
const session = inject(sessionPort, undefined) ? useSession() : undefined;
const crmStages = useQuery({
  queryKey: computed(() => ['pipelines', crmObject.value]),
  enabled: computed(() => !!pipelines && !!crmObject.value && crmAvailable.value),
  queryFn: ({ signal }) => pipelines!.list(crmObject.value!, signal),
});
const stageHint = useRecordPreferences(() => crmObject.value ?? 'Task');
const hintClosed = ref(false);
watch(crmObject, () => {
  hintClosed.value = false;
});
const hasStages = computed(() =>
  crmStages.data.value?.pipelines.some((pipeline) => pipeline.active),
);
watch(hasStages, (active) => {
  if (crmObject.value && !active) ganttView.value = false;
});
const boardOwnerId = computed(
  () =>
    listId.value ??
    (crmObject.value && crmAvailable.value ? crmMetadata.data.value?.objectId : undefined),
);
watch(
  boardOwnerId,
  () => {
    boardView.value = false;
  },
  { flush: 'sync' },
);
const crmBoardSettings = useTaskBoards(() => (crmObject.value ? boardOwnerId.value : undefined));
const boardsAvailable = computed(
  () =>
    !!boardOwnerId.value &&
    !!descriptor.value?.fields.some((f) => f.key === 'boardId' && f.api.read),
);
const taskLists = useTaskLists().lists;
const selectedList = computed(() => taskLists.items.value.find((item) => item.id === listId.value));
const tagId = computed(() =>
  section.value === 'tags' && typeof route.params['listId'] === 'string'
    ? route.params['listId']
    : undefined,
);
const tagCatalogueActive = computed(() => section.value === 'tags' && !tagId.value);
const tagRelation = computed(() => sharedTagRelation(descriptor.value));
const api = requireInjection(recordsPort);
const tag = useQuery({
  queryKey: computed(() => ['records', tagObjectKey, 'one', tagId.value]),
  queryFn: ({ signal }) => api.get(tagObjectKey, tagId.value!, signal),
  enabled: computed(() => !!tagId.value && !!tagRelation.value),
  retry: false,
});
const selectedTag = computed(() =>
  blocksCachedData(tag.error.value) ? undefined : tag.data.value,
);
const tagSelection = computed(() =>
  selectedTag.value && tagRelation.value
    ? { field: tagRelation.value.field, id: selectedTag.value.id }
    : undefined,
);
const canCreateInSection = computed(() => {
  const metadata = descriptor.value;
  if (!metadata?.actions.create || !crmAvailable.value) return false;
  const fields = metadata.valuesSchemas.create.properties;
  if (listId.value) return Boolean(selectedList.value && Object.hasOwn(fields, 'lists'));
  if (tagId.value)
    return Boolean(tagSelection.value && Object.hasOwn(fields, tagSelection.value.field));
  return Boolean(crmObject.value || section.value === 'all' || section.value === 'inbox');
});
const heading = computed(() =>
  selectedTag.value
    ? recordTitle(selectedTag.value, 'name')
    : crmObject.value
      ? labels.entity(crmObject.value, true)
      : listId.value
        ? selectedList.value
          ? recordTitle(selectedList.value, 'name')
          : translateUi('taskMarkdownChecklist')
        : taskSectionLabels[section.value],
);
const selectionRoute = (record?: string) =>
  tagId.value
    ? taskTagRoute(tagId.value, record)
    : crmObject.value
      ? taskCrmRoute(crmObject.value, record)
      : listId.value
        ? taskListRoute(listId.value, record)
        : tasksRoute(section.value, record);
const activeRecord = computed(() =>
  typeof route.query['record'] === 'string' ? route.query['record'] : undefined,
);
const panelFull = ref<boolean>();
watch(activeRecord, () => {
  panelFull.value = undefined;
});
const taskOpening = computed(() => {
  const requested = route.query['openContext'];
  const context: RecordOpeningContext = recordOpeningContexts.some((value) => value === requested)
    ? (requested as RecordOpeningContext)
    : boardView.value
      ? 'kanban'
      : 'taskList';
  return recordOpeningParts(recordOpeningMode(descriptor.value?.ui.recordOpening, context));
});
const zone = computed(() => effectiveZone(labels.timeZone.value));
const clock = useMinuteSignal(() => !tagCatalogueActive.value);
const scopeFilters = computed<Filter[]>(() => {
  const now = Temporal.Instant.fromEpochMilliseconds(clock.value || Date.now()).toZonedDateTimeISO(
    zone.value,
  );
  return tagSelection.value
    ? [
        {
          field: tagSelection.value.field,
          op: 'has' as const,
          value: { objectKey: tagObjectKey, recordId: tagSelection.value.id },
        },
      ]
    : taskSectionFilters(section.value, zone.value, now.toPlainDate());
});
const list = useRecordList(
  taskObjectKey,
  () =>
    !calendarActive.value &&
    (ganttView.value || !boardView.value) &&
    !tagCatalogueActive.value &&
    crmAvailable.value &&
    Boolean(
      descriptor.value &&
      (!listId.value || selectedList.value) &&
      (!tagId.value || tagSelection.value),
    ),
  descriptor,
  () => {
    if (ganttView.value) {
      const fields =
        descriptor.value?.relations
          .filter((r) => ['parent', 'predecessors'].includes(r.field))
          .map((r) => r.field) ?? [];
      return fields.length ? { fields, limit: 25 } : undefined;
    }
    const fields = [
      ...(tagRelation.value ? [tagRelation.value.field] : []),
      ...(descriptor.value?.relations.some((r) => r.field === 'parent') ? ['parent'] : []),
    ];
    return fields.length ? { fields, limit: 5 } : undefined;
  },
  () =>
    listId.value
      ? { kind: 'list', listId: listId.value }
      : crmObject.value
        ? { kind: 'crm', objectKey: crmObject.value }
        : !listId.value && section.value === 'inbox'
          ? { kind: 'inbox' }
          : undefined,
  () => scopeFilters.value,
  () => !ganttView.value,
);
useTaskViewState(() => route.path, list);
const page = list.page;
const actions = useRecordActions();

const manualOrder = computed(
  () =>
    !list.sortField.value &&
    descriptor.value?.actions['update'] === true &&
    (!selectedList.value || taskLists.descriptor.value?.actions['update'] === true),
);
const sortItems = computed<DropdownMenuItem[]>(() => [
  {
    label: labels.t('taskManualOrder'),
    icon: !list.sortField.value ? 'i-tabler-check' : 'i-tabler-list',
    onSelect: () => {
      list.sortField.value = undefined;
      list.sortDirection.value = 'asc';
      list.offset.value = 0;
    },
  },
  ...['dueAt', 'priority', 'name'].flatMap((key): DropdownMenuItem[] => {
    if (!descriptor.value?.fields.some((field) => field.key === key && field.sortable)) return [];
    return [
      {
        label: labels.field(taskObjectKey, key),
        icon:
          list.sortField.value === key
            ? list.sortDirection.value === 'asc'
              ? 'i-tabler-sort-ascending'
              : 'i-tabler-sort-descending'
            : undefined,
        onSelect: () => list.sort(key),
      },
    ];
  }),
]);

type QueuedMove = { scope: string; move: TaskTreeMove };
const treeMoves = shallowRef<QueuedMove[]>([]);
const pendingTreeMoves = computed(() =>
  treeMoves.value.filter((entry) => entry.scope === route.path).map((entry) => entry.move),
);
let writes = Promise.resolve();
function moveTreeRow(move: TaskTreeMove): Promise<boolean> {
  const { source, anchor, placement } = move;
  const id = listId.value;
  const crm = crmObject.value;
  const manual = manualOrder.value;
  if (
    !move.promote &&
    placement !== 'inside' &&
    (id !== source.sourceListId || !manual || (!!crm && source.treeParent?.id !== move.parent?.id))
  )
    return Promise.resolve(false);
  const entry = { scope: route.path, move };
  const queued = treeMoves.value.length > 0;
  treeMoves.value = [...treeMoves.value, entry];
  const result = writes.then(async () => {
    let committed = false;
    try {
      // An earlier queued command may have bumped this record, its parent, or its anchor.
      const record = queued ? await api.get(taskObjectKey, source.record.id) : source.record;
      if (crm && (move.promote || placement === 'inside')) {
        const moved = await moveCrmBranch(record, source.modelRevision, {
          crmObject: crm,
          parentId: move.promote ? undefined : anchor.id,
          detachRecord: !!move.promote,
        });
        if (!moved) return false;
      } else if (move.promote && !manual) {
        const values = id ? { parent: null, lists: [id] } : { parent: null };
        if (!(await actions.update(record, values, source.modelRevision))) return false;
      } else if (placement === 'inside') {
        const updated = await actions.update(record, { parent: anchor.id }, source.modelRevision);
        if (!updated) return false;
      } else {
        await api.reorderTaskInList(record.id, {
          listId: id,
          anchor: anchor.id,
          asSibling: true,
          placement,
          expectedVersion: record.version,
          modelRevision: source.modelRevision,
        });
      }
      committed = true;
      return true;
    } catch (error) {
      notices.error(error);
      return false;
    } finally {
      if (!committed) {
        const later = treeMoves.value
          .slice(treeMoves.value.indexOf(entry) + 1)
          .filter((item) => item.scope === entry.scope);
        const rebased = rebaseRejectedTreeMoves(
          entry.move,
          later.map((item) => item.move),
        );
        later.forEach((item, index) => {
          item.move = rebased[index]!;
        });
        treeMoves.value = treeMoves.value.filter((item) => item !== entry);
      }
      try {
        await Promise.all([
          page.refetch(),
          taskCache.invalidateQueries({ queryKey: ['records', 'relation'] }),
        ]);
      } finally {
        treeMoves.value = treeMoves.value.filter((item) => item !== entry);
      }
    }
  });
  writes = result.then(
    () => {},
    () => {},
  );
  return result;
}
const pendingListRemoval = ref<DraggedTask>();

const breadcrumbs = computed(() => [
  { label: translateUi('tasksWorkspace'), to: tasksRoute() },
  ...(tagId.value ? [{ label: translateUi('relationDisplayTags'), to: tasksRoute('tags') }] : []),
]);

function listMenu(record: RecordEnvelope): DropdownMenuItem[] {
  const current = descriptor.value;
  const list = selectedList.value;
  const tag = tagSelection.value;
  if (
    tag &&
    current?.actions['update'] &&
    Object.hasOwn(current.valuesSchemas.patch.properties, tag.field)
  )
    return [
      {
        label: translateUi('tasksRemoveThisTag'),
        icon: 'i-tabler-tag-off',
        disabled: actions.busy.value,
        onSelect: () =>
          actions.update(
            record,
            { [tag.field]: { add: [], remove: [tag.id] } },
            current.modelRevision,
          ),
      },
    ];
  if (
    !list ||
    current?.actions['update'] !== true ||
    !Object.hasOwn(current.valuesSchemas.patch.properties, 'lists')
  )
    return [];
  return [
    {
      label: translateUi('tasksRemoveFromThisList'),
      icon: 'i-tabler-list-details',
      disabled: actions.busy.value,
      onSelect: () => {
        pendingListRemoval.value = {
          record,
          sourceListId: list.id,
          modelRevision: current.modelRevision,
        };
      },
    },
  ];
}

const closePanel = () => router.replace(selectionRoute());
const taskListSplit = computed(
  () => !mobile.value && !calendarActive.value && !boardView.value && !ganttView.value,
);
</script>

<template>
  <ConfirmDialog v-bind="disclosure" />
  <TaskTagsCatalogue v-if="tagCatalogueActive" />
  <div v-else class="page page--wide object-list-page">
    <div class="records-split">
      <section class="records-split__list flex min-h-0 flex-col">
        <PageHeader :title="heading" :breadcrumbs="breadcrumbs">
          <template v-if="descriptor && !calendarActive" #actions>
            <RecordViewToolbar
              :dynamic-filter="metricFilter"
              v-model:search="list.searchInput.value"
              :metadata="descriptor"
              :filters="list.filters.value"
              :views="[]"
              :can-create="ganttView && canCreateInSection"
              view="table"
              @create="quickEntry?.openEntry()"
              @update:filters="list.applyFilters"
            >
              <template #settings>
                <UButton
                  v-if="section === 'all'"
                  :variant="metricsOpen ? 'soft' : 'ghost'"
                  :aria-pressed="metricsOpen"
                  icon="i-tabler-chart-bar"
                  @click="metricsOpen = !metricsOpen"
                  >{{ uiText('tasksMetrics') }}</UButton
                >
                <UDropdownMenu
                  v-if="!boardView"
                  :items="[
                    {
                      label: labels.t('sort'),
                      icon: 'i-tabler-arrows-sort',
                      children: sortItems,
                    },
                    ...(boardOwnerId && session?.administrativeAccess('settings', 'update')
                      ? [taskListSettingsAction(() => (typesOpen = true))]
                      : []),
                  ]"
                >
                  <UButton
                    size="sm"
                    variant="ghost"
                    color="neutral"
                    icon="i-tabler-dots-vertical"
                    :aria-label="uiText('tasksViewActions')"
                  />
                </UDropdownMenu>
                <div ref="boardToolbar" />
              </template>
            </RecordViewToolbar>
          </template>
        </PageHeader>
        <TaskListTypeSettings
          v-if="typesOpen && boardOwnerId"
          :list-id="boardOwnerId"
          @close="typesOpen = false"
        />
        <Teleport to="body">
          <aside
            v-if="
              crmObject &&
              crmAvailable &&
              crmStages.isSuccess.value &&
              !hasStages &&
              stageHint.ready.value &&
              !stageHint.values.value.hideTaskStageHint &&
              !hintClosed
            "
            :aria-label="uiText('pipelinesStageModel')"
            class="fixed bottom-4 right-4 z-40 grid w-96 max-w-[calc(100vw-2rem)] gap-2 rounded-lg border border-default bg-default p-3 text-sm shadow-lg"
          >
            <p>{{ uiText('tasksTheGanttChartAndMainRecordTasks') }}</p>
            <UButton
              v-if="session?.administrativeAccess('settings', 'update')"
              size="sm"
              variant="link"
              class="justify-self-start p-0"
              :to="{
                name: routeNames.entitySettings,
                params: { objectKey: crmObject },
                query: { tab: 'pipelines' },
              }"
              >{{ uiText('tasksConfigureStages') }}</UButton
            >
            <div class="flex items-center justify-end gap-2">
              <UCheckbox
                :label="uiText('tasksDonTShowAgain')"
                @update:model-value="
                  $event === true && stageHint.patch({ hideTaskStageHint: true })
                "
              />
              <UButton
                icon="i-tabler-x"
                :aria-label="uiText('tasksDismissTip')"
                size="xs"
                variant="ghost"
                color="neutral"
                @click="hintClosed = true"
              />
            </div>
          </aside>
        </Teleport>
        <TaskMetrics
          v-if="section === 'all' && metricsOpen && descriptor"
          :filters="list.filters.value"
          @open="metricsOpen = false"
        />
        <ErrorState
          v-if="metadata.error.value && !descriptor"
          :error="metadata.error.value"
          @retry="metadata.refetch()"
        />
        <TasksCalendar
          v-if="descriptor && calendarActive"
          :metadata="descriptor"
          active
          :search="list.search.value"
          v-model:filters="list.filters.value"
          :scope-filters="scopeFilters"
          v-model:search-input="list.searchInput.value"
        />
        <LoadingState v-if="!descriptor && !metadata.error.value" />
        <template v-else-if="crmObject && !crmAvailable && descriptor">
          <LoadingState v-if="crmMetadata.isPending.value" />
          <p v-else class="py-4 text-sm text-muted">{{ uiText('tasksCRMListUnavailable') }}</p>
        </template>
        <template v-else-if="!calendarActive && listId && !selectedList && descriptor">
          <LoadingState v-if="taskLists.query.isFetching.value" />
          <p v-else class="text-sm text-muted">{{ uiText('tasksListUnavailable') }}</p>
        </template>
        <template v-else-if="tagId && !tagSelection && descriptor">
          <LoadingState v-if="tagRelation && tag.isFetching.value" />
          <p v-else class="text-sm text-muted">{{ uiText('tasksTagUnavailable') }}</p>
        </template>
        <template v-else-if="descriptor && !calendarActive">
          <component
            :is="boardsAvailable && !ganttView ? TaskListBoards : 'div'"
            :key="boardOwnerId"
            v-bind="
              boardsAvailable && !ganttView
                ? {
                    listId: boardOwnerId,
                    crmObject,
                    metadata: descriptor,
                    toolbar: boardToolbar,
                    sortItems,
                    viewFilters: list.filters.value,
                    query: list.search.value,
                    sort: list.sortField.value
                      ? { field: list.sortField.value, direction: list.sortDirection.value }
                      : undefined,
                  }
                : {}
            "
            @board-view="boardView = $event"
            @open="router.push(selectionRoute($event))"
          >
            <TaskQuickEntry
              ref="quickEntry"
              :key="route.path"
              v-if="crmObject || section === 'all' || section === 'inbox' || listId || tagSelection"
              :metadata="descriptor"
              :list-id="listId"
              :tag="selectedTag"
              :crm-object="crmObject"
              :lists="taskLists.items.value"
              :type-owner-id="boardOwnerId"
              :filters="list.filters.value"
              @created="list.offset.value = 0"
            />
            <ErrorState v-if="page.error.value" :error="page.error.value" @retry="page.refetch()" />
            <LoadingState
              v-else-if="page.isPending.value || (tagId && page.isPlaceholderData.value)"
            />
            <template v-else-if="page.data.value">
              <TaskGantt
                v-if="ganttView"
                :rows="page.data.value.items"
                :metadata="descriptor"
                :list-id="boardOwnerId"
                @open="router.push(selectionRoute($event))"
                @reload="page.refetch()"
              />
              <TaskRows
                :max-depth="
                  crmObject
                    ? (crmBoardSettings.data.value?.crmOptions?.subtaskDepth ?? 4)
                    : Number(selectedList?.values.subtaskDepth ?? 4)
                "
                draggable
                :source-list-id="listId"
                :source-board-owner-id="boardOwnerId"
                :crm-tree="!!crmObject"
                :manual-order="manualOrder"
                :pending-moves="pendingTreeMoves"
                :persist-move="moveTreeRow"
                v-else-if="page.data.value.items.length"
                :metadata="descriptor"
                :records="page.data.value.items"
                :record-route="selectionRoute"
                :extra-items="listMenu"
              />
              <p
                v-else
                class="rounded-md border border-dashed border-border px-4 py-8 text-center text-sm text-muted"
              >
                {{
                  list.search.value
                    ? uiText('tasksNoTasksFound')
                    : uiText('tasksNoTasksInThisSectionYet')
                }}
              </p>
              <div
                v-if="page.data.value.total > list.limit.value"
                class="flex items-center justify-end gap-2"
              >
                <UButton
                  color="neutral"
                  variant="ghost"
                  :disabled="list.offset.value === 0"
                  @click="list.offset.value -= list.limit.value"
                  >{{ uiText('back') }}</UButton
                >
                <UButton
                  color="neutral"
                  variant="ghost"
                  :disabled="list.offset.value + list.limit.value >= page.data.value.total"
                  @click="list.offset.value += list.limit.value"
                  >{{ uiText('next') }}</UButton
                >
              </div>
            </template>
          </component>
        </template>
        <TaskMoveDialog
          v-if="pendingListRemoval"
          :source="pendingListRemoval"
          :destination="{ kind: 'inbox', id: 'inbox' }"
          @close="pendingListRemoval = undefined"
        />
      </section>
      <RecordPanelStack
        v-if="descriptor && activeRecord && crmAvailable && (!tagId || tagSelection)"
        :object-key="taskObjectKey"
        :record-id="activeRecord"
        :full="panelFull ?? taskOpening.full"
        :modal="taskOpening.modal"
        :persistent-split="taskListSplit"
        @mode="panelFull = $event"
        :origin-route="selectionRoute()"
        :origin-label="heading"
        @close="closePanel"
        @close-all="closePanel"
      />
      <SidePane
        v-else-if="taskListSplit"
        empty
        record-card
        half
        :label="uiText('recordsRecordCard')"
      />
    </div>
  </div>
</template>
