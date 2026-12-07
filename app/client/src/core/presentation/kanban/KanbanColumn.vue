<script setup lang="ts">
import { blocksCachedData } from '@core/http/errors';
import { computed, onBeforeUnmount, onMounted, ref, watch, useTemplateRef } from 'vue';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/vue-query';
import UButton from '@nuxt/ui/components/Button.vue';
import type { TaskKanbanScope } from '../presentations-api';
import type { KanbanColumn } from '../contracts';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import type { RecordEnvelope, Filter } from '@core/records/contracts';
import type { LayoutDocument } from '@core/layouts/contracts';
import RelatedDisplayProjection from '@core/relations/views/RelatedDisplayProjection.vue';
import RelatedDisplayValue from '@core/relations/views/RelatedDisplayValue.vue';
import { layoutFields } from '@core/layouts/contracts';
import { presentationsPort } from '@core/runtime/ports';
import { requireInjection } from '@core/runtime/injection';
import { useLabels } from '@core/i18n/use-labels';
import { recordTitle } from '@core/records/record-title';
import PreviewFieldValue from '@core/forms/PreviewFieldValue.vue';
import { recordFieldValue } from '@core/layouts/record-layout';
import AggregateSummary from '../AggregateSummary.vue';
import LoadingState from '@core/ui/LoadingState.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import { optimisticKanbanRows, type OptimisticKanbanMove } from './optimistic-move';
import KanbanLane from './KanbanLane.vue';
import type { KanbanSlot } from './use-kanban-drag';
import { useLiveColorRecords } from '@core/filters/live-condition';
import { boardColumnPage, boardQueryOptions, movedBoardRows } from './board-query';
import RecordActionMenu from '@core/records/views/RecordActionMenu.vue';
import { useVirtualContent } from '@core/ui/use-virtual-content';
const props = withDefaults(
  defineProps<{
    metadata: ObjectDescriptor;
    column: KanbanColumn;
    layout: LayoutDocument;
    boardUpdatedAt: number;
    filters: Filter[];
    search?: string;
    active?: boolean;
    dragging?: RecordEnvelope;
    dropSlot?: KanbanSlot;
    optimisticMove?: OptimisticKanbanMove;
    optimisticMoves?: readonly OptimisticKanbanMove[];
    busy?: boolean;
    previousOption?: string;
    nextOption?: string;
    sort?: { field: string; direction: 'asc' | 'desc' };
    colors?: Record<string, string>;
    allowCreate?: boolean;
    virtualizeHorizontally?: boolean;
    headerBindings?: object;
    taskWorkspace?: TaskKanbanScope;
    canMoveRecord?: (record: RecordEnvelope) => boolean;
  }>(),
  { allowCreate: true },
);
const emit = defineEmits<{
  open: [id: string];
  create: [option: string];
  drag: [event: PointerEvent, record: RecordEnvelope, option: string | null];
  'keyboard-move': [record: RecordEnvelope, option: string];
}>();
const api = requireInjection(presentationsPort);
const cache = useQueryClient();
const labels = useLabels();
const lane = ref<InstanceType<typeof KanbanLane>>();
const cards = computed(() => lane.value?.cards);
const shell = computed(() => lane.value?.shell);
const horizontalVisible = ref(!props.virtualizeHorizontally);
const focused = ref(false);
function blurColumn(event: FocusEvent) {
  focused.value =
    event.relatedTarget instanceof Node && Boolean(shell.value?.contains(event.relatedTarget));
}
let horizontalObserver: IntersectionObserver | undefined;
const scrollbarWidth = ref(0);
let cardsResizeObserver: ResizeObserver | undefined;
function measureScrollbar() {
  if (cards.value) scrollbarWidth.value = cards.value.offsetWidth - cards.value.clientWidth;
}
onMounted(() => {
  if (props.virtualizeHorizontally && shell.value) {
    horizontalObserver = new IntersectionObserver(
      ([entry]) => {
        if (entry) horizontalVisible.value = entry.isIntersecting;
      },
      { root: shell.value.closest('.kanban-scroll'), rootMargin: '0px 336px' },
    );
    horizontalObserver.observe(shell.value);
  }
  cardsResizeObserver = new ResizeObserver(measureScrollbar);
  if (cards.value) cardsResizeObserver.observe(cards.value);
  measureScrollbar();
});
onBeforeUnmount(() => {
  cardsResizeObserver?.disconnect();
  horizontalObserver?.disconnect();
});
const renderCards = computed(
  () =>
    horizontalVisible.value ||
    focused.value ||
    Boolean(props.dropSlot) ||
    Boolean(
      props.dragging &&
      props.dragging.values[
        props.metadata.ui.recordViews.kanban.enabled
          ? props.metadata.ui.recordViews.kanban.statusField
          : ''
      ] === props.column.optionKey,
    ),
);
const page = useInfiniteQuery({
  // Retain visited columns, including loaded tails, while another presentation is visible.
  enabled: true,
  queryKey: computed(() => [
    'records',
    props.metadata.key,
    'kanban',
    props.column.optionKey,
    props.filters,
    props.search,
    props.sort,
    ...(props.taskWorkspace ? [props.taskWorkspace] : []),
  ]),
  staleTime: Infinity,
  initialPageParam: 0,
  initialData: () => {
    const options = boardQueryOptions(
      api,
      props.metadata.key,
      props.filters,
      props.search,
      props.sort,
      cache,
      props.taskWorkspace,
    );
    const state = cache.getQueryState(options.queryKey);
    if (state?.isInvalidated || blocksCachedData(state?.error)) return undefined;
    const first = cache
      .getQueryData(options.queryKey)
      ?.pages.find((page) => page.optionKey === props.column.optionKey);
    return first ? { pages: [first], pageParams: [0] } : undefined;
  },
  queryFn: ({ signal, pageParam }) =>
    boardColumnPage(
      cache,
      api,
      {
        objectKey: props.metadata.key,
        optionKey: props.column.optionKey,
        offset: pageParam,
        filters: props.filters,
        taskWorkspace: props.taskWorkspace,
        search: props.search,
        sort: props.sort,
      },
      signal,
    ),
  getNextPageParam: (last) => (last.hasMore ? last.offset + last.items.length : undefined),
});
watch(
  () => props.boardUpdatedAt,
  () => {
    void page.refetch({ cancelRefetch: false });
  },
);
const boardSelection = useQuery(
  computed(() => ({
    ...boardQueryOptions(
      api,
      props.metadata.key,
      props.filters,
      props.search,
      props.sort,
      cache,
      props.taskWorkspace,
    ),
    enabled: false,
  })),
);
const committedRows = computed(() => {
  if (blocksCachedData(page.error.value) || blocksCachedData(boardSelection.error.value)) return [];
  const spec = props.metadata.ui.recordViews.kanban;
  const own = page.data.value?.pages.flatMap((page) => page.items) ?? [];
  if (props.taskWorkspace || !spec.enabled) return own;
  const option = (record: RecordEnvelope) => record.values[spec.statusField] ?? null;
  const rows = own.filter((record) => option(record) === props.column.optionKey);
  const ids = new Set(rows.map((record) => record.id));
  // A commit projects values before the selection refresh completes. Display that
  // known move in its current column without claiming cursor/count completeness.
  const moved = boardSelection.data.value
    ? movedBoardRows(boardSelection.data.value, spec.statusField).get(props.column.optionKey)
    : undefined;
  for (const record of moved ?? []) {
    if (!ids.has(record.id)) {
      rows.push(record);
      ids.add(record.id);
    }
  }
  return rows;
});
const liveRows = useLiveColorRecords(() =>
  (props.optimisticMoves ?? []).reduce(
    (rows, move) => optimisticKanbanRows(rows, props.column.optionKey, move),
    optimisticKanbanRows(committedRows.value, props.column.optionKey, props.optimisticMove),
  ),
);
const rows = computed(() =>
  liveRows.value.map((record) =>
    props.colors
      ? {
          ...record,
          presentationColor: props.colors[props.column.optionKey ?? '__null'],
          presentationRules: undefined,
        }
      : record,
  ),
);
const configuredKeys = computed(() => layoutFields(props.layout));
const projection = useTemplateRef<InstanceType<typeof RelatedDisplayProjection>>('projection');
const relatedByKey = computed(
  () => new Map(projection.value?.fields.map((field) => [field.key, field])),
);
const fields = computed(() =>
  configuredKeys.value
    .map((key) => ({
      key,
      field: props.metadata.fields.find(
        (item) =>
          item.key === key &&
          item.api.read &&
          item.presentation.list &&
          !['relation', 'relation_many'].includes(item.type),
      ),
      related: relatedByKey.value.get(key),
    }))
    .filter((item) => item.field || item.related),
);
const virtual = useVirtualContent(cards, () => rows.value.map((record) => record.id), {
  estimate: () => 48 + fields.value.length * 24,
  gap: 8,
  scrollMargin: () => 8,
});
const visibleRows = computed(() => rows.value.filter((row) => virtual.visible.value.has(row.id)));
const movable = computed(() => {
  const spec = props.metadata.ui.recordViews.kanban;
  return (
    spec.enabled &&
    props.metadata.actions['update'] &&
    props.metadata.fields.find((field) => field.key === spec.statusField)?.uiEditable
  );
});
const color = computed(() =>
  props.column.color && /^#[a-f0-9]{6}$/i.test(props.column.color)
    ? props.column.color
    : 'var(--ui-primary)',
);
function movableRecord(record: RecordEnvelope) {
  return props.canMoveRecord?.(record) ?? movable.value;
}
function keydown(event: KeyboardEvent, record: RecordEnvelope) {
  if (!event.altKey || props.busy || !movableRecord(record)) return;
  const option =
    event.key === 'ArrowLeft'
      ? props.previousOption
      : event.key === 'ArrowRight'
        ? props.nextOption
        : undefined;
  if (!option) return;
  event.preventDefault();
  emit('keyboard-move', record, option);
}
</script>
<template>
  <KanbanLane
    ref="lane"
    :header-bindings="headerBindings"
    :drop-slot="dropSlot"
    :dragging-id="dragging?.id"
    :cards-attrs="{
      style: { '--kanban-scrollbar-width': scrollbarWidth + 'px' },
      'aria-busy': page.isFetching.value,
    }"
    @focusin="focused = true"
    @focusout="blurColumn"
    :aria-label="column.label"
    :data-kanban-option="column.optionKey ?? ''"
    :data-kanban-can-drop="column.canDrop && column.optionKey !== null && !busy"
    :style="{
      '--kanban-drop-height': `${dropSlot?.height ?? 0}px`,
      borderTopColor: column.color ? color : undefined,
    }"
  >
    <template #header>
      <div class="flex items-center gap-2">
        <h2 class="grow font-semibold truncate">{{ column.label }}</h2>
        <span class="text-xs text-muted">{{ column.count }}</span>
        <UButton
          v-if="allowCreate !== false && column.canCreate && column.optionKey !== null"
          variant="ghost"
          color="neutral"
          icon="i-tabler-plus"
          size="xs"
          square
          :aria-label="labels.t('create')"
          @click="emit('create', column.optionKey)"
        />
        <slot name="settings" />
      </div>
      <slot name="quick-create" />
      <AggregateSummary
        v-if="column.aggregate"
        class="mt-2"
        :metadata="metadata"
        :aggregates="[column.aggregate]"
      />
    </template>
    <ErrorState
      v-if="page.error.value"
      :error="page.error.value"
      @retry="page.refetch()"
    /><LoadingState v-else-if="page.isPending.value" />
    <RelatedDisplayProjection
      v-if="configuredKeys.some((key) => key.includes('.'))"
      ref="projection"
      :metadata="metadata"
      :keys="configuredKeys"
      :rows="visibleRows"
      :active="active !== false && renderCards"
    />
    <template v-for="(record, index) in rows" :key="record.id">
      <div
        v-if="dropSlot?.option === column.optionKey && dropSlot.before === record.id"
        class="kanban-drop-space"
      />
      <article
        v-if="renderCards && dragging?.id !== record.id && virtual.visible.value.has(record.id)"
        :ref="virtual.measure"
        :data-virtual-index="index"
        :data-virtual-item="record.id"
        :data-kanban-record="record.id"
        :style="
          record.presentationColor
            ? {
                backgroundColor: `color-mix(in srgb, ${record.presentationColor} 14%, var(--surface))`,
              }
            : undefined
        "
        :data-movable="Boolean(movableRecord(record) && !busy)"
        :tabindex="movableRecord(record) ? 0 : undefined"
        class="kanban-card rounded-md bg-default border border-default p-2 text-sm relative"
        @focusin="virtual.pin(record.id)"
        @pointerdown="
          movableRecord(record) && !busy && emit('drag', $event, record, column.optionKey)
        "
        @dragstart.prevent
        @keydown="keydown($event, record)"
      >
        <RecordActionMenu class="absolute right-1 top-1" :metadata="metadata" :record="record" />
        <button
          type="button"
          class="text-left font-medium w-full pr-7 text-primary hover:underline"
          @click="emit('open', record.id)"
        >
          {{ recordTitle(record, metadata.titleField) }}
        </button>
        <slot name="card-extra" :record="record" />
        <div v-if="fields.length" class="mt-2 grid gap-1.5 text-xs text-muted">
          <div v-for="field in fields" :key="field.key" class="kanban-card__field">
            <span class="kanban-card__field-label">{{
              field.related?.label ?? labels.field(metadata.key, field.key)
            }}</span>
            <span class="line-clamp-3"
              ><RelatedDisplayValue
                v-if="field.related"
                :option="field.related"
                :record="projection?.records.get(field.related.relation.field)?.get(record.id)" />
              <PreviewFieldValue
                v-else-if="field.field"
                :field="field.field"
                :value="recordFieldValue(field.field, record)"
                :object-key="metadata.key"
                :record-id="record.id"
                :control="false"
            /></span>
          </div>
        </div>
      </article>
      <div
        v-else-if="dragging?.id !== record.id"
        :data-kanban-record="record.id"
        class="kanban-card-placeholder"
        :style="{ height: `${virtual.height(record.id)}px`, flexShrink: 0 }"
        aria-hidden="true"
      />
    </template>
    <div
      v-if="dropSlot?.option === column.optionKey && !dropSlot.before"
      class="kanban-drop-space"
    />
    <UButton
      v-if="page.hasNextPage.value"
      variant="outline"
      color="neutral"
      block
      :loading="page.isFetchingNextPage.value"
      @click="page.fetchNextPage()"
      >{{ labels.t('loadMore') }}</UButton
    >
    <div
      v-if="
        !rows.length &&
        dropSlot?.option !== column.optionKey &&
        !page.isPending.value &&
        !page.error.value
      "
      class="py-6 text-center text-sm text-muted"
    >
      {{ labels.t('empty') }}
    </div>
  </KanbanLane>
</template>
