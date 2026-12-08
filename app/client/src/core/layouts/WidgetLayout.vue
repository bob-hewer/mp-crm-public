<script setup lang="ts">
import { AutoScroller } from '@dnd-kit/dom';
import { translateUi, useUiText } from '@core/i18n/ui-text';

import RecordSectionSummary from '@core/records/views/RecordSectionSummary.vue';
import {
  computed,
  getCurrentScope,
  nextTick,
  provide,
  ref,
  shallowReactive,
  useId,
  watch,
  type ComponentPublicInstance,
} from 'vue';
import type { LayoutDocument } from './contracts';
import type { FieldDescriptor } from '@core/metadata/contracts';
import { layoutDescriptors } from './record-layout';
import { widgetFields, type LayoutTab, type LayoutWidget } from './widget-contracts';
import { moveField, findWidget, moveWidget, changeWidget } from './widget-authoring';
import { defaultWidgetHeight, migrateRecordLayout } from './widget-layout';
import { widgetFieldDrag } from './widget-drag-context';
import WidgetCanvas from './WidgetCanvas.vue';
import FieldPlacementScope from './FieldPlacementScope.vue';
import AppIcon from '@core/ui/AppIcon.vue';
import { usePointerDrag } from '@core/ui/use-pointer-drag';
import UButton from '@nuxt/ui/components/Button.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import UDropdownMenu from '@nuxt/ui/components/DropdownMenu.vue';
import { inject } from 'vue';
import { widgetAuthoringControls } from './widget-drag-context';
import BoardTabs from './BoardTabs.vue';
import ViewActivityScope from '@core/runtime/ViewActivityScope.vue';
import CollectionPreviewScope from '@core/ui/CollectionPreviewScope.vue';
import {
  collectionPreviews,
  createCollectionPreview,
  type CollectionPreviewContext,
} from '@core/ui/collection-preview-context';
import { useLabels } from '@core/i18n/use-labels';
const uiText = useUiText();
const props = withDefaults(
  defineProps<{
    layout: LayoutDocument;
    fields: readonly FieldDescriptor[];
    objectKey: string;
    presentation?: 'full' | 'compact' | 'mobile';
    /** Dashboard navigation only; record containers always render as sections. */
    activeTab?: string;
    revealSection?: string;
    customize?: boolean;
    collapsibleGroups?: boolean;
    sectionCounts?: Readonly<Record<string, number | undefined>>;
    selected?: string;
    hiddenFields?: ReadonlySet<string>;
    revealFields?: readonly string[];
    board?: boolean;
  }>(),
  { presentation: 'full' },
);
const emit = defineEmits<{
  'update:activeTab': [id: string];
  'section-open': [id: string];
  'visible-sections': [ids: string[]];
  change: [layout: LayoutDocument];
  select: [id: string];
}>();
const labels = useLabels();
const previews = new Map<string, CollectionPreviewContext>();
provide(collectionPreviews, (id) => {
  let preview = previews.get(id);
  if (!preview) {
    preview = createCollectionPreview();
    previews.set(id, preview);
  }
  return preview;
});
const fields = computed(
  () => new Map(layoutDescriptors(props.fields).map((field) => [field.key, field])),
);
const source = computed(() =>
  props.board ? props.layout : migrateRecordLayout(props.layout, [], props.fields),
);
const draft = ref<LayoutDocument>();
const visible = computed(() => draft.value ?? source.value);
const tabs = computed(() => visible.value.tabs ?? []);
const boardTab = ref('');
const visited = ref(new Set<string>());
const controls = inject(widgetAuthoringControls, undefined);
const pointerDrag = usePointerDrag();
const layoutScope = getCurrentScope();
let sectionDrag: ReturnType<typeof usePointerDrag> | undefined;
const editingSections = computed(() => Boolean(props.customize && !props.board));
const sectionPrefix = useId();
const expanded = ref(new Set<string>());
function expandSection(id: string) {
  if (props.board || !tabs.value.some((tab) => tab.id === id)) return;
  expanded.value.add(id);
  visited.value.add(id);
}
watch(
  () => tabs.value.find((tab) => tab.id === props.revealSection)?.id,
  (id) => {
    if (id) expandSection(id);
  },
  { immediate: true },
);
watch(
  [() => props.revealFields, tabs],
  ([fields, sections], [previousFields, previousSections = []]) => {
    if (!fields?.length) return;
    for (const section of sections) {
      if (!widgetFields(section.widgets, true).some((field) => fields.includes(field))) continue;
      const previouslyPresent = previousSections.some(
        (previous) =>
          previous.id === section.id &&
          widgetFields(previous.widgets, true).some((field) => fields.includes(field)),
      );
      if (fields !== previousFields || !previouslyPresent) expandSection(section.id);
    }
  },
  { immediate: true },
);
function toggleSection(id: string) {
  if (expanded.value.has(id)) expanded.value.delete(id);
  else {
    expandSection(id);
    emit('section-open', id);
  }
}
const projection = computed(() => props.presentation !== 'full');
watch(projection, (stacked) => {
  if (props.board && stacked) pointerDrag.cancel();
});
const inlineFields = computed(
  () =>
    new Set(
      props.presentation === 'mobile'
        ? []
        : [...fields.value.values()]
            .filter((field) => defaultWidgetHeight(field) === 1 || field.type === 'relation')
            .map((field) => field.key),
    ),
);
watch(
  [() => props.board, () => props.activeTab, tabs],
  ([board, selected, items]) => {
    if (!board) return;
    boardTab.value =
      items.find((tab) => tab.id === selected)?.id ??
      items.find((tab) => tab.id === boardTab.value)?.id ??
      items.find((tab) => tab.id === visible.value.startTab)?.id ??
      items[0]?.id ??
      '';
    visited.value.add(boardTab.value);
    if (selected !== boardTab.value) emit('update:activeTab', boardTab.value);
  },
  { immediate: true },
);
function visibleWidget(widget: LayoutWidget): boolean {
  if (widget.kind === 'group') return widget.children?.some(visibleWidget) ?? false;
  return (
    !widget.field || (fields.value.has(widget.field) && !props.hiddenFields?.has(widget.field))
  );
}
function sectionTitle(tab: LayoutTab, index: number): string {
  if (tab.titleKey) return labels.t(tab.titleKey);
  if (tab.title?.trim()) return tab.title;
  const only = tab.widgets.length === 1 ? tab.widgets[0] : undefined;
  if (only?.title) return only.title;
  if (only?.field) return labels.field(props.objectKey, only.field);
  return tabs.value.length === 1 || index === 0
    ? labels.t('details')
    : `${labels.t('details')} ${index + 1}`;
}
const boardTabs = computed(() =>
  tabs.value.map((tab, index) => ({
    id: tab.id,
    label: tab.titleKey
      ? labels.t(tab.titleKey)
      : tab.title || translateUi('layoutsTabValue1', index + 1),
  })),
);
const left = computed(() => [
  ...(visible.value.main ? [visible.value.main] : []),
  ...(visible.value.leftWidgets ?? []),
]);
const hosts = shallowReactive<Record<string, HTMLElement>>({});
function host(id: string, element: Element | ComponentPublicInstance | null) {
  if (element instanceof HTMLElement) hosts[id] = element;
  else delete hosts[id];
}
// Stable component pool: moving a placement changes its Teleport destination, not its editor.
const placements = computed(() => {
  function collect(
    widgets: readonly LayoutWidget[],
    column: boolean,
    tab?: string,
  ): { widget: LayoutWidget; column: boolean; tab?: string }[] {
    return widgets.flatMap((widget) =>
      widget.kind === 'field' && fields.value.has(widget.field!)
        ? [{ widget, column: column || widget.height === 0.5, tab }]
        : collect(widget.children ?? [], true, tab),
    );
  }
  return [
    ...collect(left.value, true),
    ...tabs.value
      .filter((tab) => editingSections.value || visited.value.has(tab.id))
      .flatMap((tab) => collect(tab.widgets, false, tab.id)),
  ];
});
function active(tab?: string) {
  return (
    !tab ||
    (props.board ? tab === boardTab.value : editingSections.value || expanded.value.has(tab))
  );
}
// The layout owns expansion; the record reader consumes its visibility projection.
watch(
  () => tabs.value.filter((tab) => active(tab.id)).map((tab) => tab.id),
  (ids) => {
    if (!props.board) emit('visible-sections', ids);
  },
  { immediate: true },
);
function fieldPresentation(column: boolean) {
  if (props.presentation === 'mobile') return 'stacked';
  return column ? 'column' : projection.value ? 'column' : 'grid';
}
function mainFieldPresentation(id: string) {
  return (
    props.presentation === 'full' && visible.value.main?.children?.some((item) => item.id === id)
  );
}
function update(tabId: string, widgets: LayoutWidget[]) {
  emit('change', {
    ...source.value,
    tabs: tabs.value.map((tab) => (tab.id === tabId ? { ...tab, widgets } : tab)),
  });
}
function labelWidth(id: string, width?: number) {
  const widget = findWidget(source.value, id);
  if (widget) emit('change', changeWidget(source.value, id, { ...widget, labelWidth: width }));
}
const ghost = ref<{ x: number; y: number; label: string }>();
const dragId = ref<string>();
const root = ref<HTMLElement>();
const frozenHeights = ref<ReadonlyMap<string, number>>(new Map());
const frozenGroups = ref<ReadonlyMap<string, LayoutWidget>>(new Map());
let animations: Animation[] = [];
type DropArea = { id: string; region: string; box: DOMRect; element: HTMLElement };
let groupAreas: DropArea[] = [];
let widgetAreas: DropArea[] = [];
function captureDropAreas() {
  const heights = new Map(frozenHeights.value);
  const groups = new Map(groupAreas.map((area) => [area.id, area]));
  const widgets = new Map(widgetAreas.map((area) => [area.id, area]));
  for (const element of root.value?.querySelectorAll<HTMLElement>(
    '[data-widget-id], [data-group-drop-id], [data-field-drop-id]',
  ) ?? []) {
    const region = element.closest<HTMLElement>('[data-widget-region]')?.dataset.widgetRegion;
    const box = element.getBoundingClientRect();
    if (!region || !box.width || !box.height) continue;
    const widgetId = element.dataset.widgetId;
    if (widgetId && !heights.has(widgetId)) {
      heights.set(widgetId, box.height);
      widgets.set(widgetId, { id: widgetId, region, box, element });
    }
    const groupId = element.dataset.groupDropId;
    if (groupId && !groups.has(groupId)) {
      const container = element.closest<HTMLElement>(`[data-widget-id="${groupId}"]`) ?? element;
      groups.set(groupId, {
        id: groupId,
        region,
        box: container.getBoundingClientRect(),
        element: container,
      });
      heights.set(`group:${groupId}`, box.height);
    }
  }
  groupAreas = [...groups.values()];
  widgetAreas = [...widgets.values()];
  frozenHeights.value = heights;
}
function containsGroup(area: DropArea, x: number, y: number) {
  // A temporary insertion can shift the surrounding rows before the pointer reaches its target.
  if (x >= area.box.left && x <= area.box.right && y >= area.box.top && y <= area.box.bottom)
    return true;
  const box = area.element.getBoundingClientRect();
  const handles = area.element.querySelectorAll<HTMLElement>('.field-move-handle');
  const left = Math.min(
    box.left,
    ...Array.from(handles, (handle) => handle.getBoundingClientRect().left),
  );
  return x >= left && x <= box.right && y >= box.top && y <= box.bottom;
}
let dragging:
  | {
      id: string;
      flow: boolean;
      region?: string;
      x: number;
      y: number;
      column: number;
      row: number;
      offsetX: number;
      offsetY: number;
      boardTab?: string;
      previewTab?: string;
      activated: boolean;
    }
  | undefined;
let fieldSlot: { group: string; before?: string } | undefined;
function positions() {
  return new Map(
    Array.from(
      root.value?.querySelectorAll<HTMLElement>(
        '[data-field-drop-id], [data-widget-region] > .widget-canvas > [data-widget-id]',
      ) ?? [],
    ).map((element) => [element, element.getBoundingClientRect()]),
  );
}
async function animate(before: ReturnType<typeof positions>) {
  await nextTick();
  for (const animation of animations) animation.cancel();
  animations = [];
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  for (const [element, box] of before) {
    if (!element.isConnected) continue;
    if (dragging && frozenGroups.value.has(element.dataset.widgetId ?? '')) continue;
    const after = element.getBoundingClientRect();
    if ((box.x !== after.x || box.y !== after.y) && element.animate)
      animations.push(
        element.animate(
          [
            { transform: `translate(${box.x - after.x}px,${box.y - after.y}px)` },
            { transform: 'translate(0,0)' },
          ],
          { duration: 160, easing: 'ease-out' },
        ),
      );
  }
}
function begin(event: PointerEvent, widget: LayoutWidget, flow = false) {
  const surface = root.value;
  const element = event.currentTarget;
  if (!props.customize || !surface || !(element instanceof HTMLElement)) return;
  pointerDrag.start(event, surface, () => {
    event.preventDefault();
    event.stopPropagation();
    for (const animation of animations) animation.cancel();
    animations = [];
    emit('select', widget.id);
    const region = element.closest<HTMLElement>('[data-widget-region]');
    const canvas = region?.querySelector<HTMLElement>(':scope > .widget-canvas');
    const styles = canvas && getComputedStyle(canvas);
    const gap = parseFloat(styles?.columnGap ?? '') || 0;
    const box = element.closest<HTMLElement>('[data-widget-id]')?.getBoundingClientRect();
    dragging = {
      id: widget.id,
      flow,
      region: region?.dataset.widgetRegion,
      x: event.clientX,
      y: event.clientY,
      column: ((canvas?.clientWidth ?? 12) + gap) / 12,
      row: 108,
      offsetX: box ? (event.clientX - box.left) / Math.max(1, box.width) : 0,
      offsetY: box ? event.clientY - box.top : 0,
      boardTab: props.board ? boardTab.value : undefined,
      activated: false,
    };
    return {
      move,
      accepts: props.board
        ? (release) => {
            const target = surface.ownerDocument.elementFromPoint(release.clientX, release.clientY);
            return Boolean(
              draft.value &&
              dragging?.previewTab === boardTab.value &&
              surface.contains(target) &&
              target?.closest<HTMLElement>('[data-widget-region]')?.dataset.widgetRegion ===
                boardTab.value,
            );
          }
        : undefined,
      finish: (release) => finish(Boolean(release)),
      stopEscapePropagation: true,
    };
  });
}
function activate(widget: LayoutWidget) {
  if (!dragging) return;
  dragging.activated = true;
  dragId.value = widget.id;
  if (widget.kind === 'field') {
    const groups = [
      source.value.main,
      ...(source.value.leftWidgets ?? []),
      ...tabs.value.flatMap((tab) => tab.widgets),
    ].filter((item): item is LayoutWidget => item?.kind === 'group');
    frozenGroups.value = new Map(groups.map((item) => [item.id, item]));
  }
  captureDropAreas();
  ghost.value = {
    x: dragging.x + 16,
    y: dragging.y + 16,
    label:
      widget.title ||
      (widget.field ? labels.field(props.objectKey, widget.field) : translateUi('analyticsWidget')),
  };
}
function move(event: PointerEvent) {
  if (!dragging) return;
  const widget = findWidget(source.value, dragging.id);
  if (!widget) return;
  if (!dragging.activated) activate(widget);
  const target = document.elementFromPoint(event.clientX, event.clientY);
  if (!target) return;
  if (ghost.value) ghost.value = { ...ghost.value, x: event.clientX + 16, y: event.clientY + 16 };
  const hoveredTab = props.board
    ? target.closest<HTMLElement>('[data-board-tab]')?.dataset.boardTab
    : undefined;
  if (
    hoveredTab &&
    hoveredTab !== boardTab.value &&
    tabs.value.some((tab) => tab.id === hoveredTab)
  ) {
    dragging.previewTab = undefined;
    boardTab.value = hoveredTab;
    visited.value = new Set([...visited.value, hoveredTab]);
    emit('update:activeTab', hoveredTab);
    void nextTick().then(() => {
      if (dragging) captureDropAreas();
    });
    return;
  }
  let next: LayoutDocument | undefined;
  const groupTarget = groupAreas
    .filter(
      (area) =>
        (!props.board || area.region === boardTab.value) &&
        containsGroup(area, event.clientX, event.clientY),
    )
    .sort((a, b) => a.box.width * a.box.height - b.box.width * b.box.height)[0];
  if (widget?.kind === 'field' && groupTarget) {
    const canvas = groupTarget.element.querySelector<HTMLElement>(
      `.widget-canvas--fields[data-group-drop-id="${groupTarget.id}"]`,
    );
    const rows = Array.from(canvas?.children ?? []).filter(
      (row): row is HTMLElement =>
        row instanceof HTMLElement &&
        Boolean(row.offsetHeight) &&
        row.dataset.fieldDropId !== dragging?.id &&
        Boolean(row.dataset.fieldDropId),
    );
    // Like kanban, keep one insertion slot and compare layout offsets, never animated boxes.
    const middle = (index: number) =>
      (canvas?.getBoundingClientRect().top ?? 0) +
      rows[index]!.offsetTop -
      (canvas?.scrollTop ?? 0) +
      rows[index]!.offsetHeight / 2;
    let index =
      fieldSlot?.group === groupTarget.id
        ? fieldSlot.before
          ? rows.findIndex((row) => row.dataset.fieldDropId === fieldSlot?.before)
          : rows.length
        : -1;
    if (index < 0) {
      index = rows.findIndex((_, i) => event.clientY < middle(i));
      if (index < 0) index = rows.length;
    } else {
      while (index > 0 && event.clientY < middle(index - 1)) index--;
      while (index < rows.length && event.clientY > middle(index)) index++;
    }
    const before = rows[index]?.dataset.fieldDropId;
    fieldSlot = { group: groupTarget.id, before };
    next = moveField(source.value, dragging.id, groupTarget.id, before);
  } else if (widget) {
    fieldSlot = undefined;
    const regionElement = target.closest<HTMLElement>('[data-widget-region]');
    const region = regionElement?.dataset.widgetRegion;
    const canvas = regionElement?.querySelector<HTMLElement>(':scope > .widget-canvas');
    if (region && canvas) {
      const box = canvas.getBoundingClientRect(),
        styles = getComputedStyle(canvas);
      const column = (canvas.clientWidth + (parseFloat(styles.columnGap) || 0)) / 12;
      const row = 108;
      const sameGrid =
        dragging.flow && region !== 'left' && region === dragging.region && !projection.value;
      const x = Math.max(
        0,
        Math.min(
          12 - widget.width,
          Math.round(
            sameGrid
              ? widget.x + (event.clientX - dragging.x) / dragging.column
              : (event.clientX - box.left - dragging.offsetX * widget.width * column) / column,
          ),
        ),
      );
      const y = Math.max(
        0,
        Math.min(
          9999,
          Math.round(
            2 *
              (sameGrid
                ? widget.y + (event.clientY - dragging.y) / dragging.row
                : (event.clientY - box.top - dragging.offsetY) / row),
          ) / 2,
        ),
      );
      const before =
        region === 'left'
          ? widgetAreas
              .filter(
                (area) =>
                  area.region === 'left' &&
                  area.id !== dragging?.id &&
                  area.id !== source.value.main?.id,
              )
              .sort((a, b) => a.box.top - b.box.top)
              .find((area) => event.clientY < area.box.top + area.box.height / 2)?.id
          : undefined;
      next = moveWidget(source.value, widget.id, region, { x, y }, before, controls?.placeWidget);
      if (next && props.board) dragging.previewTab = region;
    }
  }
  if (JSON.stringify(next) !== JSON.stringify(draft.value)) {
    const before = positions();
    draft.value = next;
    void animate(before);
  }
}
function finish(commit: boolean) {
  const before = positions();
  if (commit && draft.value) emit('change', draft.value);
  if (!commit && dragging?.boardTab !== undefined) emit('update:activeTab', dragging.boardTab);
  dragging = undefined;
  draft.value = undefined;
  ghost.value = undefined;
  dragId.value = undefined;
  frozenHeights.value = new Map();
  frozenGroups.value = new Map();
  groupAreas = [];
  widgetAreas = [];
  fieldSlot = undefined;
  void animate(before);
}
function beginSection(event: PointerEvent, tab: LayoutTab, index: number) {
  const surface = root.value;
  const handle = event.currentTarget;
  if (!surface || !controls || !editingSections.value || !(handle instanceof HTMLElement)) return;
  const list = handle.closest('[data-card-section]')?.parentElement;
  if (!list) return;
  sectionDrag ??= layoutScope?.run(() =>
    usePointerDrag(undefined, 'any', {
      plugins: [AutoScroller.configure({ threshold: { x: 0, y: 0.05 } })],
    }),
  );
  sectionDrag?.start(event, surface, () => {
    event.preventDefault();
    event.stopPropagation();
    const label = sectionTitle(tab, index);
    let destination: string | undefined;
    return {
      move(event) {
        ghost.value = { x: event.clientX + 16, y: event.clientY + 16, label };
      },
      accepts(event) {
        const header = surface.ownerDocument
          .elementFromPoint(event.clientX, event.clientY)
          ?.closest<HTMLElement>('[data-card-section]');
        destination = header?.parentElement === list ? header.dataset.cardSection : undefined;
        return Boolean(destination && editingSections.value);
      },
      finish(release) {
        ghost.value = undefined;
        if (release && destination && destination !== tab.id)
          controls.reorderTab(tab.id, destination);
      },
      stopEscapePropagation: true,
    };
  });
}
provide(widgetFieldDrag, {
  start: (event, field) => begin(event, field),
  startFlow: (event, widget) => begin(event, widget, true),
  keyboard: (event, field, group) => {
    const delta = event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : 0;
    if (!delta) return;
    event.preventDefault();
    event.stopPropagation();
    const children = group.children ?? [],
      index = children.findIndex((item) => item.id === field.id),
      beforeId = delta < 0 ? children[index - 1]?.id : children[index + 2]?.id;
    if ((delta < 0 && index === 0) || (delta > 0 && index === children.length - 1)) return;
    const next = moveField(source.value, field.id, group.id, beforeId);
    if (next) emit('change', next);
  },
});
</script>
<template>
  <div
    ref="root"
    class="widget-layout"
    :data-presentation="presentation"
    :class="{ 'widget-layout--customize': customize, 'widget-layout--dragging': ghost }"
  >
    <div class="record-card-columns">
      <aside v-if="!board" class="record-card-left" data-widget-region="left">
        <WidgetCanvas
          :collapsible-groups="collapsibleGroups"
          :widgets="left"
          natural-rows
          projection
          :inline-fields="inlineFields"
          :customize="customize"
          :selected="selected"
          :hidden-fields="hiddenFields"
          :reveal-fields="revealFields"
          :fixed-id="visible.main?.id"
          :full-main="presentation === 'full' && objectKey !== 'Task'"
          :dragging-id="dragId"
          :frozen-heights="frozenHeights"
          :frozen-groups="frozenGroups"
          @change="
            emit('change', {
              ...source,
              leftWidgets: $event.filter((widget) => widget.id !== visible.main?.id),
            })
          "
          @select="emit('select', $event)"
          @label-width="labelWidth"
        >
          <template #default="{ widget }"
            ><div
              v-if="widget.kind === 'field' && fields.has(widget.field!)"
              :ref="(element) => host(widget.id, element)"
              :class="
                mainFieldPresentation(widget.id) ? 'record-widget-field' : 'record-flow-field'
              "
              :data-presentation="
                presentation === 'mobile'
                  ? 'stacked'
                  : mainFieldPresentation(widget.id)
                    ? 'grid'
                    : fieldPresentation(true)
              " />
            <slot v-else-if="widget.kind === 'actions'" name="actions" /><slot
              v-else-if="widget.kind === 'analytics'"
              name="analytics"
              :widget="widget"
          /></template>
          <template #schedule><slot name="schedule" /></template>
          <template #image><slot name="image" /></template>
          <template #title><slot name="title" /></template>
          <template #main-footer><slot name="main-footer" /></template>
        </WidgetCanvas>
      </aside>
      <main class="record-card-center">
        <BoardTabs
          v-if="board && (boardTabs.length || customize)"
          :items="boardTabs"
          :model-value="boardTab"
          :customize="customize"
          :editable-ids="tabs.map((tab) => tab.id)"
          @update:model-value="emit('update:activeTab', $event)"
        >
          <template v-if="$slots['tab-actions']" #actions><slot name="tab-actions" /></template>
        </BoardTabs>
        <template v-for="(tab, index) in tabs" :key="tab.id">
          <div
            v-if="editingSections"
            class="flex items-center gap-2 border-t border-default py-2"
            :data-card-section="tab.id"
          >
            <UButton
              color="neutral"
              variant="link"
              size="sm"
              :ui="{ base: 'p-0 focus-visible:outline-1' }"
              type="button"
              class="cursor-grab! touch-none text-muted"
              :title="uiText('layoutsMoveSection')"
              :aria-label="uiText('layoutsMoveSectionValue1', sectionTitle(tab, index))"
              @pointerdown="beginSection($event, tab, index)"
            >
              <AppIcon name="grip-vertical" :size="16" />
            </UButton>
            <UInput
              :key="sectionTitle(tab, index)"
              :default-value="sectionTitle(tab, index)"
              :aria-label="uiText('layoutsSectionName')"
              class="flex-1"
              @change="controls?.renameTab?.(tab.id, ($event.target as HTMLInputElement).value)"
            />
            <UDropdownMenu
              :items="[
                {
                  label: uiText('addField'),
                  icon: 'i-tabler-plus',
                  onSelect: () => controls?.addWidget(tab.id, 'field'),
                },
                {
                  label: uiText('layoutsAddFieldGroup'),
                  icon: 'i-tabler-folders',
                  onSelect: () => controls?.addWidget(tab.id, 'group'),
                },
                {
                  label: uiText('settingsAddToManyRelation'),
                  icon: 'i-tabler-link',
                  onSelect: () => controls?.addWidget(tab.id, 'relation'),
                },
                {
                  label: uiText('layoutsAddAnalytics'),
                  icon: 'i-tabler-chart-bar',
                  onSelect: () => controls?.addWidget(tab.id, 'analytics'),
                },
                ...(tab.widgets.length === 1 && tab.widgets[0]?.kind === 'relation'
                  ? [
                      {
                        label: labels.t('widgetSettings'),
                        icon: 'i-tabler-adjustments-horizontal',
                        onSelect: () => controls?.addFields?.(tab.widgets[0]!.id),
                      },
                      {
                        label: labels.t('fieldSelectionSettings'),
                        icon: 'i-tabler-list-check',
                        onSelect: () => controls?.addFields?.(tab.widgets[0]!.id, true),
                      },
                      {
                        label: uiText('recordsRelationSettings'),
                        icon: 'i-tabler-link',
                        onSelect: () => controls?.configureRelation?.(tab.widgets[0]!.field),
                      },
                    ]
                  : []),
                {
                  label: uiText('layoutsDeleteSection'),
                  icon: 'i-tabler-trash',
                  disabled: tabs.length === 1,
                  onSelect: () => controls?.removeTab?.(tab.id),
                },
              ]"
            >
              <UButton
                icon="i-tabler-dots"
                variant="ghost"
                color="neutral"
                :aria-label="uiText('layoutsMenuForSectionValue1', sectionTitle(tab, index))"
              />
            </UDropdownMenu>
          </div>
          <RecordSectionSummary
            v-else-if="!board && ($slots[`section-${tab.id}`] || tab.widgets.some(visibleWidget))"
            :data-card-section="tab.id"
            :aria-controls="`${sectionPrefix}-${tab.id}`"
            :count="sectionCounts?.[tab.id]"
            class="border-t border-default"
            :expanded="expanded.has(tab.id)"
            @click="toggleSection(tab.id)"
          >
            {{ sectionTitle(tab, index) }}
          </RecordSectionSummary>
          <div
            v-if="editingSections || visited.has(tab.id)"
            v-show="active(tab.id)"
            :id="`${sectionPrefix}-${tab.id}`"
            :role="board ? 'tabpanel' : 'region'"
            tabindex="0"
            :aria-label="sectionTitle(tab, index)"
            :class="board ? 'board-tab-panel' : 'record-card-section'"
            :data-widget-region="tab.id"
          >
            <slot
              v-if="$slots[`section-${tab.id}`]"
              :name="`section-${tab.id}`"
              :active="active(tab.id)"
            />
            <WidgetCanvas
              :collapsible-groups="collapsibleGroups"
              v-else
              :board="board"
              :natural-rows="!board"
              :widgets="tab.widgets.filter((widget) => !widget.field || fields.has(widget.field))"
              :projection="projection"
              :inline-fields="inlineFields"
              :customize="customize"
              :selected="selected"
              :hidden-fields="hiddenFields"
              :reveal-fields="revealFields"
              :dragging-id="dragId"
              :frozen-heights="frozenHeights"
              :frozen-groups="frozenGroups"
              @select="emit('select', $event)"
              @label-width="labelWidth"
              @change="update(tab.id, $event)"
            >
              <template #default="{ widget, inline }"
                ><div
                  v-if="widget.kind === 'field' && fields.has(widget.field!)"
                  :ref="(element) => host(widget.id, element)"
                  class="record-widget-field"
                  :data-presentation="fieldPresentation(Boolean(inline))" />
                <slot v-else-if="widget.kind === 'actions'" name="actions" /><ViewActivityScope
                  v-else-if="widget.kind === 'analytics' || widget.kind === 'relation'"
                  :active="active(tab.id)"
                  ><slot
                    v-if="widget.kind === 'relation' || active(tab.id)"
                    :name="widget.kind"
                    :widget="widget" /></ViewActivityScope
              ></template>
            </WidgetCanvas>
            <p v-if="customize && !tab.widgets.length" class="record-field-group--empty">
              {{ uiText('layoutsEmptySection') }}
            </p>
          </div>
        </template>
        <UButton
          v-if="editingSections"
          variant="outline"
          icon="i-tabler-plus"
          @click="controls?.addTab()"
          >{{ uiText('layoutsAddSection') }}</UButton
        >
      </main>
    </div>
    <div hidden>
      <template v-for="placement in placements" :key="placement.widget.id">
        <Teleport
          :disabled="!hosts[placement.widget.id]"
          :to="hosts[placement.widget.id] ?? 'body'"
        >
          <FieldPlacementScope
            :widget="
              presentation === 'mobile'
                ? { ...placement.widget, labelPosition: 'top' }
                : placement.widget
            "
            ><CollectionPreviewScope :widget-id="placement.widget.id"
              ><ViewActivityScope
                :active="active(placement.tab) && !hiddenFields?.has(placement.widget.field!)"
                ><slot
                  :field="fields.get(placement.widget.field!)!"
                  :widget="placement.widget"
                  :presentation="
                    presentation === 'mobile'
                      ? 'stacked'
                      : mainFieldPresentation(placement.widget.id)
                        ? 'grid'
                        : fieldPresentation(placement.column)
                  " /></ViewActivityScope></CollectionPreviewScope
          ></FieldPlacementScope>
        </Teleport>
      </template>
    </div>
    <Teleport to="body"
      ><div
        v-if="ghost"
        class="widget-drag-ghost"
        :style="{ left: `${ghost.x}px`, top: `${ghost.y}px` }"
        aria-hidden="true"
      >
        {{ ghost.label }}
      </div></Teleport
    >
  </div>
</template>
