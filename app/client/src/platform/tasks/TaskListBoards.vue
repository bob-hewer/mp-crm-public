<script setup lang="ts">
import { LocalizedError } from '@core/i18n/localized-error';
import { translateUi, useUiText } from '@core/i18n/ui-text';
import { computed, ref, watch, inject, nextTick, type ComponentPublicInstance } from 'vue';
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import KanbanSurface from '@core/presentation/kanban/KanbanSurface.vue';
import { useKanbanDrag } from '@core/presentation/kanban/use-kanban-drag';
import type { OptimisticKanbanMove } from '@core/presentation/kanban/optimistic-move';
import { taskDropTarget, type DraggedTask } from '@core/records/task-drag';
import UDropdownMenu, { type DropdownMenuItem } from '@nuxt/ui/components/DropdownMenu.vue';
import AppIcon from '@core/ui/AppIcon.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import USelectMenu from '@nuxt/ui/components/SelectMenu.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import { requireInjection } from '@core/runtime/injection';
import { recordsPort, metadataPort, presentationsPort } from '@core/runtime/ports';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import type { Filter, RecordEnvelope } from '@core/records/contracts';
import { blocksCachedData } from '@core/http/errors';
import { useTaskDrag } from '@core/shell/ui-state';
import {
  canAssignUnassignedTask,
  useTaskBoards,
  useTaskDistribution,
} from '@core/records/use-task-boards';
import { resourcePlanningPort } from '@core/resources/resource-planning';
import { distributionType, targetStages, type TaskBoard } from '@core/records/task-boards';
import { useNotifications } from '@core/ui/use-notifications';
import LoadingState from '@core/ui/LoadingState.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import ColumnRuleMenu from '@core/pipelines/ColumnRuleMenu.vue';
import type { ColumnRuleSource } from '@core/pipelines/column-rules';
import KanbanColumn from '@core/presentation/kanban/KanbanColumn.vue';
import { boardQueryOptions } from '@core/presentation/kanban/board-query';
import type { Placement } from '@core/presentation/contracts';
import type { TaskKanbanScope } from '@core/presentation/presentations-api';
import { DungeonMaster } from '@core/records/dungeon-master';
import { useLayout, layoutQueryOptions } from '@core/records/use-record-queries';
import { dynamicRefreshInterval } from '@core/filters/live-condition';
import { workflowTaskState } from '@core/records/workflow-task-state';
import TaskBoardSettings from './TaskBoardSettings.vue';
import TaskQuickEntry from '@core/records/views/TaskQuickEntry.vue';
import CalendarBacklogPanel from '@core/presentation/calendar/CalendarBacklogPanel.vue';
import BoardSlotConflict from '@core/resources/BoardSlotConflict.vue';
import BoardBooking from '@core/resources/BoardBooking.vue';
const uiText = useUiText();

const props = defineProps<{
  listId: string;
  crmObject?: string;
  metadata: ObjectDescriptor;
  toolbar?: HTMLElement;
  sortItems?: DropdownMenuItem[];
  viewFilters?: Filter[];
  query?: string;
  sort?: { field: string; direction: 'asc' | 'desc' };
}>();
const emit = defineEmits<{
  open: [id: string];
  boardView: [active: boolean];
}>();
const quickEntries = new Map<string, InstanceType<typeof TaskQuickEntry>>();
const pendingCreation = ref<{ boardId: string; stageId: string; typeId: string }>();
function quickEntryRef(boardId: string, stageId: string) {
  const key = boardId + '/' + stageId;
  return (entry: Element | ComponentPublicInstance | null) => {
    if (entry) quickEntries.set(key, entry as InstanceType<typeof TaskQuickEntry>);
    else quickEntries.delete(key);
  };
}
function afterCreationMenuClose(event: Event) {
  const entry = pendingCreation.value;
  if (!entry) return;
  event.preventDefault();
  pendingCreation.value = undefined;
  void quickEntries.get(entry.boardId + '/' + entry.stageId)?.openEntry(entry.typeId);
}
const api = requireInjection(recordsPort);
const cache = useQueryClient();
async function loadRules(boardId: string): Promise<ColumnRuleSource> {
  const listId = props.listId;
  const config = await api.taskBoards(listId);
  const board = config.boards.find((b) => b.id === boardId);
  if (!config.canConfigure || !board) throw new LocalizedError('tasksBoardSettingsUnavailable');
  return {
    models: [board],
    async save(model) {
      const boards = config.boards.map((b) =>
        b.id === board.id ? { ...b, stages: model.stages, transitions: model.transitions } : b,
      );
      const updated = await api.saveTaskBoards(listId, config.revision, boards);
      cache.setQueryData(['task-boards', listId], updated);
    },
  };
}
const catalog = useTaskBoards(() => props.listId);
const available = computed(() =>
  blocksCachedData(catalog.error.value) ? undefined : catalog.data.value,
);
const drag = useTaskDrag();
const { move, choice, booking, slotConflict, retrySlot, reserve, busy, pending } =
  useTaskDistribution();
const boardsOpen = ref(true);
const settings = ref<{
  boardId: string;
  stageId?: string;
  types?: boolean;
  boardWip?: boolean;
  insertAt?: number;
}>();
const notices = useNotifications();
async function reorderColumn(source: string, target: string) {
  const board = selected.value;
  const config = available.value;
  if (!config?.canConfigure || !board || !source || source === target) return;
  const stages = [...board.stages];
  const from = stages.findIndex((s) => s.id === source);
  const to = stages.findIndex((s) => s.id === target);
  if (from < 0 || to < 0) return;
  stages.splice(to, 0, stages.splice(from, 1)[0]!);
  const listId = props.listId;
  try {
    const updated = await api.saveTaskBoards(
      listId,
      config.revision,
      config.boards.map((b) =>
        b.id === board.id ? { ...board, stages: stages.map((s, order) => ({ ...s, order })) } : b,
      ),
    );
    cache.setQueryData(['task-boards', listId], updated);
  } catch (error) {
    notices.error(error);
    throw error;
  }
}
const boardId = ref('');
const selected = computed(() => available.value?.boards.find((b) => b.id === boardId.value));
watch(selected, (value) => emit('boardView', !!value), { immediate: true });
const executor = ref<{ id: string; label: string }>();
const search = ref('');
const userOffset = ref(0);
watch(search, () => {
  userOffset.value = 0;
});
const assignee = computed(() => props.metadata.relations.find((r) => r.field === 'assignee'));
const users = useQuery({
  queryKey: computed(() => ['records', 'User', 'board-executors', search.value, userOffset.value]),
  enabled: computed(
    () =>
      !!selected.value &&
      !!assignee.value &&
      props.metadata.fields.some((f) => f.key === 'assignee' && f.api.read),
  ),
  queryFn: ({ signal }) =>
    api.searchLabels(assignee.value!.relatedObjects[0]!, search.value, userOffset.value, signal),
});
const backlogOpen = ref(false);
watch(boardId, () => {
  backlogOpen.value = false;
});
const filters = computed<Filter[]>(() =>
  executor.value && assignee.value
    ? [
        {
          field: 'assignee',
          op: 'eq',
          value: {
            objectKey: assignee.value.relatedObjects[0],
            recordId: executor.value.id,
          },
        },
      ]
    : [],
);
function assignment(board: TaskBoard, record?: RecordEnvelope) {
  return selected.value?.id === board.id &&
    executor.value &&
    record &&
    !record.values['boardId'] &&
    canAssignUnassignedTask(record, props.metadata)
    ? executor.value
    : undefined;
}
function targetLabel(board: TaskBoard, label: string) {
  const user = assignment(board, drag.sourceTask?.record);
  return user ? translateUi('tasksValue1AssignToValue2', label, user.label) : label;
}
const backlogKey = 'backlog';
const presentations = requireInjection(presentationsPort);
const metadataApi = requireInjection(metadataPort);
const boardFilters = computed(() => [...(props.viewFilters ?? []), ...filters.value]);
function workspace(boardId?: string): TaskKanbanScope {
  const owner = props.crmObject
    ? { kind: 'crm' as const, objectKey: props.crmObject }
    : { kind: 'list' as const, listId: props.listId };
  return { ...owner, ...(boardId ? { boardId } : { backlog: true }) };
}
function selection(boardId?: string) {
  return boardQueryOptions(
    presentations,
    'Task',
    boardId ? boardFilters.value : [],
    props.query,
    props.sort,
    cache,
    workspace(boardId),
  );
}
const layout = useLayout('Task', 'kanban', () => !!selected.value);
const boardPage = useQuery(
  computed(() => ({
    ...selection(boardId.value),
    enabled: !!selected.value,
    refetchInterval: dynamicRefreshInterval(boardFilters.value, props.metadata.fields),
  })),
);
const backlogPage = useQuery(computed(() => ({ ...selection(), enabled: !!selected.value })));
watch(
  () =>
    [
      available.value,
      props.crmObject,
      props.listId,
      boardFilters.value,
      props.query,
      props.sort,
    ] as const,
  ([config], _, cleanup) => {
    if (!config?.boards.length) return;
    const manager: DungeonMaster = new DungeonMaster(cache, () =>
      cache
        .getQueryCache()
        .findAll({ fetchStatus: 'fetching' })
        .some((q) => !manager.owns(q.queryHash)),
    );
    cleanup(() => manager.dispose());
    void manager.preparePresentations([
      {
        key: backlogKey,
        prepareStructure: (dm) => dm.prepare(layoutQueryOptions(metadataApi, 'Task', 'kanban')),
        prepareData: (dm) => dm.prepare(selection()),
      },
      ...config.boards.map((board) => ({
        key: board.id,
        prepareData: (dm: DungeonMaster) => dm.prepare(selection(board.id)),
      })),
    ]);
  },
  { immediate: true },
);
const boardColumns = computed(() => {
  const board = selected.value;
  if (!board) return [];
  const createFields = props.metadata.valuesSchemas.create.properties;
  const canCreateTask =
    !!props.metadata.actions.create &&
    !!props.metadata.titleField &&
    Object.hasOwn(createFields, props.metadata.titleField) &&
    (props.crmObject || Object.hasOwn(createFields, 'lists')) &&
    (!executor.value || Object.hasOwn(createFields, 'assignee'));
  return [
    {
      key: backlogKey,
      label: translateUi('tasksNoBoard'),
      reorderable: false,
      stage: undefined,
    },
    ...board.stages.map((stage) => ({
      key: stage.id,
      label: targetLabel(board, stage.label),
      stage,
      reorderable: true,
    })),
  ].map((column) => {
    const query = column.stage ? boardPage : backlogPage;
    const stored = query.data.value?.columns.find((c) => c.optionKey === column.key);
    const count = Math.max(
      0,
      optimistic.value.reduce(
        (count, move) =>
          count +
          Number(move.targetOption === column.key) -
          Number(move.sourceOption === column.key),
        stored?.count ?? 0,
      ),
    );
    const canDropHere = column.stage
      ? canDrop(board, column.key, true)
      : !!drag.sourceTask &&
        (!!drag.sourceTask.record.values.boardId || cardDrag.dragging.value?.option === backlogKey);
    return {
      ...column,
      model: {
        ...stored,
        label: column.label,
        kind: 'option' as const,
        optionKey: column.key,
        color: column.stage?.color,
        canDrop: canDropHere,
        count,
        canCreate: !!column.stage && !!canCreateTask && board.entryStageIds.includes(column.key),
      },
      updatedAt: query.dataUpdatedAt.value,
      taskWorkspace: workspace(column.stage ? board.id : undefined),
    };
  });
});
const boardCreation = computed(() => {
  const board = selected.value;
  if (!board) return [];
  const stages = boardColumns.value.filter((column) => column.model.canCreate);
  const stage = stages.find((column) => column.key === board.defaultStageId) ?? stages[0];
  if (!stage) return [];
  const types = (available.value?.types ?? []).filter((type) =>
    board.allowedTypeIds.includes(type.id),
  );
  return types.map((type) => ({
    label: type.name,
    onSelect: () => {
      if (types.length > 1)
        pendingCreation.value = { boardId: board.id, stageId: stage.key, typeId: type.id };
      else void quickEntries.get(board.id + '/' + stage.key)?.openEntry(type.id);
    },
  }));
});
function movable(record: RecordEnvelope) {
  return !!props.metadata.actions.update && !workflowTaskState(record);
}
function taskSource(record: RecordEnvelope): DraggedTask {
  return {
    record,
    modelRevision: props.metadata.modelRevision,
    sourceBoardOwnerId: props.listId,
    sourceListId: props.crmObject ? undefined : props.listId,
  };
}
function distribute(option: string, placement: Placement, record: RecordEnvelope) {
  const board = selected.value;
  if (!board) return;
  const source = taskSource(record);
  return move(
    option === backlogKey
      ? { source, listId: props.listId, placement }
      : {
          source,
          listId: props.listId,
          board,
          stageId: option,
          placement,
          assigneeId: assignment(board, record)?.id,
        },
  );
}
const cardDrag = useKanbanDrag(
  distribute,
  (option) =>
    option === backlogKey ? true : !!selected.value && canDrop(selected.value, option, true),
  {
    start(record) {
      drag.sourceTask = taskSource(record);
      drag.dragging = record.id;
    },
    end() {
      drag.sourceTask = undefined;
      drag.dragging = undefined;
      drag.target = undefined;
    },
    canDrop(element, record, clientY, deltaX) {
      drag.target = taskDropTarget(element, taskSource(record), clientY, deltaX);
      return !!drag.target;
    },
    drop(element, record, clientY, deltaX) {
      const source = taskSource(record);
      const target = taskDropTarget(element, source, clientY, deltaX);
      if (target) drag.dropped = { source, target };
    },
  },
);
function startCard(event: PointerEvent, record: RecordEnvelope, option: string | null) {
  if (option) cardDrag.start(event, record, option);
}
const optimistic = computed<OptimisticKanbanMove[]>(() =>
  pending.value
    .filter((move) => move.intent.listId === props.listId)
    .map((move) => ({
      ...move,
      targetOption:
        move.intent.board && move.intent.board.id !== selected.value?.id
          ? move.intent.board.id
          : move.targetOption,
    })),
);
const resources = inject(resourcePlanningPort, undefined);
const probes = computed(() => {
  const task = drag.sourceTask;
  if (!task || (task.sourceBoardOwnerId ?? task.sourceListId) !== props.listId) return [];
  return (available.value?.boards ?? []).flatMap((board) => {
    const resourceWip = (id: string) =>
      available.value?.types.find((type) => type.id === id)?.resourceModes.person === 'wip';
    // When the user must choose a type, the stage remains available if any allowed type can enter.
    const typeId =
      distributionType(board, task.record.values.typeId) ??
      board.allowedTypeIds.find((id) => !resourceWip(id)) ??
      board.allowedTypeIds[0];
    if (!typeId) return [];
    return targetStages(board, task.record.values)
      .filter(
        (stage) =>
          stage.wipLimit ||
          stage.wipLimitPerPerformer ||
          (stage.countsTowardBoardWip && (board.wipLimit || board.wipLimitPerPerformer)) ||
          (stage.countsTowardWip && resourceWip(typeId)),
      )
      .map((stage) => ({
        boardId: board.id,
        stageId: stage.id,
        typeId,
        assigneeId: assignment(board, task.record)?.id,
      }));
  });
});
const wip = useQuery({
  queryKey: computed(() => [
    'planning',
    'wip',
    drag.sourceTask?.record.id,
    drag.sourceTask?.record.version,
    probes.value,
  ]),
  enabled: computed(() => !!resources && !!probes.value.length),
  queryFn: async ({ signal }) =>
    Object.fromEntries(
      await Promise.all(
        probes.value.map(
          async (body) =>
            [
              JSON.stringify([body.boardId, body.stageId]),
              (await resources!.wip(drag.sourceTask!.record.id, body, signal)).allowed,
            ] as const,
        ),
      ),
    ),
  staleTime: 0,
});
watch([() => drag.sourceTask, wip.data, wip.isFetching, wip.error], () => cardDrag.refresh(), {
  flush: 'post',
});
function canDrop(board: TaskBoard, stageId?: string, reorder = false) {
  const task = drag.sourceTask;
  if (!task || (task.sourceBoardOwnerId ?? task.sourceListId) !== props.listId || !stageId)
    return false;
  if (reorder && task.record.values.boardId === board.id && task.record.values.stageId === stageId)
    return true;
  if (
    probes.value.some((p) => p.stageId === stageId && p.boardId === board.id) &&
    (wip.isFetching.value ||
      wip.error.value ||
      !wip.data.value?.[JSON.stringify([board.id, stageId])])
  )
    return false;
  return targetStages(board, task.record.values).some((s) => s.id === stageId);
}
async function keyboardMove(record: RecordEnvelope, option: string) {
  const board = selected.value;
  if (!board || !movable(record) || drag.sourceTask) return;
  const source = taskSource(record);
  drag.sourceTask = source;
  try {
    await nextTick();
    if (
      option !== backlogKey &&
      probes.value.some((p) => p.boardId === board.id && p.stageId === option)
    ) {
      if (!resources) return;
      await wip.refetch({ cancelRefetch: false });
    }
    if (drag.sourceTask !== source || selected.value?.id !== board.id) return;
    if (option === backlogKey ? !!record.values.boardId : canDrop(board, option))
      await distribute(option, { kind: 'end' }, record);
  } finally {
    if (drag.sourceTask === source) drag.sourceTask = undefined;
  }
}
watch(
  () => drag.dropped,
  (drop) => {
    if (!drop || (drop.source.sourceBoardOwnerId ?? drop.source.sourceListId) !== props.listId)
      return;
    const target = drop.target;
    if (target.kind !== 'board' && target.kind !== 'backlog') return;
    drag.dropped = undefined;
    if (target.kind === 'backlog') {
      if (drop.source.record.values['boardId'])
        void move({ source: drop.source, listId: props.listId });
      return;
    }
    const board = available.value?.boards.find((b) => b.id === target.id);
    if (!board) return;
    const stageId = target.stageId ?? board.defaultStageId;
    if (!targetStages(board, drop.source.record.values).some((s) => s.id === stageId)) return;
    void move({
      source: drop.source,
      listId: props.listId,
      board,
      stageId,
      assigneeId: assignment(board, drop.source.record)?.id,
    });
  },
);
</script>
<template>
  <div class="flex min-h-0 min-w-0 flex-1 gap-3">
    <CalendarBacklogPanel
      v-model:open="boardsOpen"
      :title="uiText('tasksBoards')"
      :label="uiText('tasksBoardsHelp')"
      :count="available?.boards.length"
    >
      <div class="min-h-0 overflow-auto px-1 pb-1">
        <UButton
          class="w-full justify-start"
          size="sm"
          color="neutral"
          :variant="!selected ? 'soft' : 'ghost'"
          icon="i-tabler-list"
          @click="boardId = ''"
          >{{ crmObject ? uiText('tasksAllObjectTasks') : uiText('tasksAllListTasks') }}</UButton
        >
        <ErrorState
          v-if="catalog.error.value"
          :error="catalog.error.value"
          @retry="catalog.refetch()"
        />
        <LoadingState v-else-if="catalog.isPending.value" />
        <div
          v-for="board in available?.boards"
          :key="board.id"
          class="group flex min-h-8 items-center gap-1 rounded-md pl-2 pr-1 text-[13px] hover:bg-[var(--surface-hover)]"
          :class="{ 'bg-[var(--brand-soft)]': board.id === selected?.id }"
        >
          <UButton
            type="button"
            variant="link"
            color="neutral"
            size="sm"
            class="min-h-8 min-w-0 flex-1 gap-2 px-0 text-left"
            :aria-current="board.id === selected?.id ? 'page' : undefined"
            :class="
              drag.target?.kind === 'board' &&
              drag.target.id === board.id &&
              !drag.target.stageId &&
              'ring-2 ring-primary'
            "
            :data-task-drop="canDrop(board, board.defaultStageId) ? board.id : undefined"
            data-task-drop-kind="board"
            :data-task-list="listId"
            @click="boardId = board.id"
          >
            <AppIcon name="columns-3" class="size-4 shrink-0" :size="16" />
            <span class="min-w-0 truncate text-left"
              >{{ board.name
              }}<small
                v-if="drag.sourceTask && canDrop(board, board.defaultStageId)"
                class="block"
                >{{
                  targetLabel(
                    board,
                    board.stages.find((s) => s.id === board.defaultStageId)?.label ?? '',
                  )
                }}</small
              ></span
            >
          </UButton>
          <UButton
            v-if="available?.canConfigure"
            icon="i-tabler-dots-vertical"
            color="neutral"
            variant="ghost"
            size="xs"
            :aria-label="uiText('tasksBoardSettingsLabel') + board.name"
            @click="settings = { boardId: board.id }"
          />
        </div>
        <UButton
          v-if="available?.canConfigure"
          icon="i-tabler-plus"
          color="neutral"
          variant="ghost"
          size="xs"
          @click="settings = { boardId: '' }"
          >{{ uiText('tasksAddBoard') }}</UButton
        >
      </div>
    </CalendarBacklogPanel>
    <div v-if="selected" class="flex min-h-0 min-w-0 flex-1 flex-col gap-2">
      <Teleport :to="toolbar ?? 'body'" :disabled="!toolbar">
        <div class="flex items-center gap-1">
          <UDropdownMenu
            v-if="boardCreation.length > 1"
            :items="boardCreation"
            :content="{ onCloseAutoFocus: afterCreationMenuClose }"
          >
            <UButton size="sm" icon="i-tabler-plus">{{ uiText('create') }}</UButton>
          </UDropdownMenu>
          <UButton
            v-else-if="boardCreation[0]"
            size="sm"
            icon="i-tabler-plus"
            @click="boardCreation[0].onSelect()"
            >{{ uiText('create') }}</UButton
          >
          <USelectMenu
            v-if="assignee && users.isEnabled.value"
            v-model="executor"
            v-model:search-term="search"
            :ignore-filter="true"
            :items="users.data.value?.items ?? []"
            label-key="label"
            :placeholder="uiText('tasksAllAssignees')"
            :aria-label="uiText('tasksFilterByAssignee')"
            class="min-w-44"
          />
          <UButton
            v-if="executor"
            color="neutral"
            variant="ghost"
            size="xs"
            icon="i-tabler-x"
            :aria-label="uiText('tasksClearAssignee')"
            @click="executor = undefined"
          />
          <UButton v-if="userOffset" size="xs" variant="link" @click="userOffset -= 20">{{
            uiText('tasksPreviousAssignees')
          }}</UButton>
          <UButton
            v-if="userOffset + 20 < (users.data.value?.total ?? 0)"
            size="xs"
            variant="link"
            @click="userOffset += 20"
            >{{ uiText('tasksMoreAssignees') }}</UButton
          >
          <ErrorState
            v-if="users.error.value"
            :error="users.error.value"
            @retry="users.refetch()"
          />
          <UDropdownMenu
            v-if="available?.canConfigure || sortItems?.length"
            :items="[
              ...(sortItems?.length
                ? [{ label: uiText('sort'), icon: 'i-tabler-arrows-sort', children: sortItems }]
                : []),
              ...(available?.canConfigure
                ? [
                    {
                      label: uiText('addColumn'),
                      icon: 'i-tabler-plus',
                      onSelect: () => (settings = { boardId: selected!.id, stageId: 'new' }),
                    },
                    {
                      label: uiText('settingsBoardWIPLimits'),
                      icon: 'i-tabler-gauge',
                      onSelect: () => (settings = { boardId: selected!.id, boardWip: true }),
                    },
                    {
                      label: uiText('tasksBoardSettings'),
                      icon: 'i-tabler-settings',
                      onSelect: () => (settings = { boardId: selected!.id }),
                    },
                  ]
                : []),
            ]"
          >
            <UButton
              :aria-label="uiText('tasksBoardActions')"
              icon="i-tabler-dots-vertical"
              color="neutral"
              variant="ghost"
              size="sm"
            />
          </UDropdownMenu>
        </div>
      </Teleport>
      <ErrorState
        v-if="layout.error.value || boardPage.error.value || backlogPage.error.value"
        :error="layout.error.value || boardPage.error.value || backlogPage.error.value"
        @retry="
          layout.refetch();
          boardPage.refetch();
          backlogPage.refetch();
        "
      />
      <div v-else-if="layout.data.value" class="kanban-board task-kanban flex-1">
        <KanbanSurface
          :columns="boardColumns"
          :can-reorder="available?.canConfigure"
          :reorder="reorderColumn"
        >
          <template #default="{ column, index, headerBindings }">
            <UButton
              v-if="!column.stage && !backlogOpen"
              type="button"
              variant="outline"
              color="neutral"
              size="sm"
              class="kanban-column w-9 shrink-0 flex-col gap-2 p-2"
              :data-task-drop="column.model.canDrop ? listId : undefined"
              data-task-drop-kind="backlog"
              :data-task-list="listId"
              :aria-expanded="false"
              :aria-label="uiText('tasksExpandNoBoard')"
              @click="backlogOpen = true"
            >
              <AppIcon name="layout-sidebar-right-expand" class="size-4" />
              <span class="[writing-mode:vertical-rl]">{{ uiText('tasksNoBoard') }}</span>
              <span class="text-xs text-muted">{{ column.model.count }}</span>
            </UButton>
            <KanbanColumn
              v-else
              :key="column.key"
              virtualize-horizontally
              :metadata="metadata"
              :layout="layout.data.value"
              :column="column.model"
              :allow-create="false"
              :board-updated-at="column.updatedAt"
              :task-workspace="column.taskWorkspace"
              :filters="column.stage ? boardFilters : []"
              :search="query"
              :sort="sort"
              :header-bindings="headerBindings"
              :can-move-record="movable"
              :previous-option="boardColumns[index - 1]?.key"
              :next-option="boardColumns[index + 1]?.key"
              @keyboard-move="keyboardMove"
              :optimistic-moves="optimistic"
              :drop-slot="
                cardDrag.slot.value?.option === column.key ? cardDrag.slot.value : undefined
              "
              :dragging="cardDrag.dragging.value?.record"
              :data-task-drop="
                column.model.canDrop ? (column.stage ? selected.id : listId) : undefined
              "
              :data-task-drop-kind="column.stage ? 'board' : 'backlog'"
              :data-task-list="listId"
              :data-task-stage="column.stage?.id"
              :class="
                (drag.target?.kind === 'board' &&
                  drag.target.id === selected.id &&
                  drag.target.stageId === column.key) ||
                (drag.target?.kind === 'backlog' && !column.stage)
                  ? 'ring-2 ring-primary'
                  : undefined
              "
              @drag="startCard"
              @open="emit('open', $event)"
            >
              <template v-if="column.stage" #quick-create>
                <TaskQuickEntry
                  v-if="column.model.canCreate"
                  :ref="quickEntryRef(selected.id, column.key)"
                  :key="selected.id + column.key"
                  :metadata="metadata"
                  :list-id="crmObject ? undefined : listId"
                  :crm-object="crmObject"
                  :board-entry="{
                    boardId: selected.id,
                    stageId: column.key,
                    types: (available?.types ?? []).filter((type) =>
                      selected?.allowedTypeIds.includes(type.id),
                    ),
                  }"
                  :assignee-id="executor?.id"
                  :filters="viewFilters"
                />
                <div
                  v-else
                  class="my-2 w-full cursor-default select-none rounded-md bg-elevated/50 px-2.5 py-1.5 text-sm text-muted opacity-60"
                >
                  {{ uiText('tasksCreationNotAllowed') }}
                </div>
              </template>
              <template #card-extra="{ record }"
                ><span
                  v-if="record.relationPreviews?.assignee?.items[0]"
                  class="block text-xs text-muted"
                  >{{ record.relationPreviews.assignee.items[0].referenceLabel }}</span
                ></template
              >
              <template #settings>
                <UButton
                  v-if="!column.stage"
                  size="xs"
                  variant="ghost"
                  color="neutral"
                  icon="i-tabler-chevron-left"
                  :aria-label="uiText('tasksCollapseNoBoard')"
                  :aria-expanded="true"
                  @click="backlogOpen = false"
                />
                <ColumnRuleMenu
                  v-else-if="available?.canConfigure && column.stage"
                  :configure="() => (settings = { boardId: selected!.id, stageId: column.key })"
                  :insert-column="
                    (side) =>
                      (settings = {
                        boardId: selected!.id,
                        stageId: 'new',
                        insertAt:
                          selected!.stages.findIndex((s) => s.id === column.key) +
                          Number(side === 'right'),
                      })
                  "
                  object-key="Task"
                  status-field="stageId"
                  :option-key="column.stage.key"
                  :label="column.label"
                  :load-rules="() => loadRules(selected!.id)"
                />
              </template>
            </KanbanColumn>
          </template>
        </KanbanSurface>
      </div>
      <LoadingState v-else />
    </div>
    <div v-else class="min-w-0 flex-1"><slot /></div>
    <TaskBoardSettings
      v-if="settings && available?.canConfigure"
      :list-id="listId"
      :catalog="available"
      :metadata="metadata"
      v-bind="settings"
      @created="boardId = $event"
      @close="settings = undefined"
    />
    <BoardSlotConflict
      v-if="slotConflict"
      :key="slotConflict.intent.source.record.id"
      :conflict="slotConflict"
      :busy="busy"
      @retry="retrySlot"
      @close="slotConflict = undefined"
    />
    <BoardBooking
      v-if="booking"
      :record="booking.intent.source.record"
      :apply="reserve"
      @close="booking = undefined"
    />
    <UModal
      :open="!!choice"
      :title="uiText('tasksSelectATaskType')"
      :dismissible="!busy"
      @update:open="!$event && !busy && (choice = undefined)"
    >
      <template #body
        ><div v-if="choice" class="flex flex-wrap gap-2">
          <UButton
            v-for="id in choice.ids"
            :key="id"
            :disabled="busy"
            @click="move(choice.intent, id)"
            >{{ available?.types.find((t) => t.id === id)?.name ?? id }}</UButton
          >
        </div></template
      >
    </UModal>
  </div>
</template>

<style scoped>
.task-kanban > :deep(.kanban-scroll) {
  scrollbar-width: thin;
}
.task-kanban > :deep(.kanban-scroll::-webkit-scrollbar) {
  display: block;
}
</style>
