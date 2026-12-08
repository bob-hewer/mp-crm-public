<script setup lang="ts">
import { translateUi, useUiText } from '@core/i18n/ui-text';
import { useLabels } from '@core/i18n/use-labels';
import RecordSectionSummary from '@core/records/views/RecordSectionSummary.vue';
import { computed, getCurrentScope, inject, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import AppIcon from '@core/ui/AppIcon.vue';
import { usePointerDrag } from '@core/ui/use-pointer-drag';
import type { LayoutWidget } from './widget-contracts';
import { orderedWidgets, widgetFields } from './widget-contracts';
import { widgetStyle } from './widget-layout';
import { snapWidgetHeight, stepWidgetHeight, widgetHeight } from './widget-geometry';
import {
  DEFAULT_LABEL_WIDTH,
  clampWidgetLabelWidth,
  widgetLabelWidthBounds,
} from './widget-label-width';
import { placeWidget } from './widget-authoring';
import { widgetFieldDrag } from './widget-drag-context';
import WidgetSurface from './WidgetSurface.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import UDropdownMenu from '@nuxt/ui/components/DropdownMenu.vue';
import { widgetAuthoringControls } from './widget-drag-context';
const uiText = useUiText();
defineSlots<{
  default(props: { widget: LayoutWidget; inline?: boolean }): unknown;
  title(): unknown;
  image(): unknown;
  schedule?(): unknown;
  'main-footer'(): unknown;
}>();
const { t } = useLabels();
const props = defineProps<{
  widgets: readonly LayoutWidget[];
  projection?: boolean;
  naturalRows?: boolean;
  board?: boolean;
  card?: boolean;
  inlineFields?: ReadonlySet<string>;
  customize?: boolean;
  collapsibleGroups?: boolean;
  selected?: string;
  fixedId?: string;
  fullMain?: boolean;
  fieldGroup?: LayoutWidget;
  group?: LayoutWidget;
  rowLimit?: number;
  groupExpanded?: boolean;
  hiddenFields?: ReadonlySet<string>;
  revealFields?: readonly string[];
  draggingId?: string;
  frozenHeights?: ReadonlyMap<string, number>;
  frozenGroups?: ReadonlyMap<string, LayoutWidget>;
}>();
const emit = defineEmits<{
  change: [widgets: LayoutWidget[]];
  select: [id: string];
  'label-width': [id: string, width?: number];
}>();
const fieldDrag = inject(widgetFieldDrag, undefined);
const controls = inject(widgetAuthoringControls, undefined);
const canvasScope = getCurrentScope();
let geometryDrag: ReturnType<typeof usePointerDrag> | undefined;
const placement = controls?.placeWidget ?? placeWidget;
const stackedBoard = computed(() => props.board && props.projection);
watch(stackedBoard, (stacked) => {
  if (stacked) geometryDrag?.cancel();
});
function inlineWidget(widget: LayoutWidget) {
  return (
    !props.group &&
    (widget.height === 0.5 || (props.projection && props.inlineFields?.has(widget.field ?? '')))
  );
}
function canInline(widget: LayoutWidget) {
  return (
    widget.kind === 'field' &&
    (widget.height === 0.5 || props.inlineFields?.has(widget.field ?? '') === true)
  );
}
const root = ref<HTMLElement>();
const groupLabelWidth = ref<number>();
let labelSize: ResizeObserver | undefined;
function measureGroupLabelWidth() {
  if (!props.card || !props.group || !root.value) {
    groupLabelWidth.value = undefined;
    return;
  }
  // Keep the preferred width in the document while fitting the current frame.
  // Narrowing a group or changing a phone prefix must not crowd input actions.
  groupLabelWidth.value = Math.min(
    clampWidgetLabelWidth(props.group.labelWidth ?? DEFAULT_LABEL_WIDTH),
    widgetLabelWidthBounds(root.value).maximum,
  );
}
watch(
  [root, () => props.group, () => props.card],
  ([element]) => {
    labelSize?.disconnect();
    measureGroupLabelWidth();
    if (!element || !props.card || !props.group || typeof ResizeObserver === 'undefined') return;
    labelSize = new ResizeObserver(measureGroupLabelWidth);
    labelSize.observe(element);
    for (const control of element.querySelectorAll(
      '[data-slot="root"] > [data-slot="leading"], [data-slot="root"] > [data-slot="trailing"]',
    ))
      labelSize.observe(control);
  },
  { flush: 'post' },
);
const folded = ref(new Set<string>());
watch(
  () => props.revealFields,
  (fields) => {
    if (!fields?.length) return;
    for (const widget of props.widgets) {
      if (widget.children && widgetFields(widget.children).some((key) => fields.includes(key)))
        folded.value.delete(widget.id);
    }
  },
);
function collapsed(widget: LayoutWidget) {
  return (
    props.collapsibleGroups &&
    !props.customize &&
    !widget.hideTitle &&
    widget.id !== props.fixedId &&
    folded.value.has(widget.id)
  );
}
function children(widget: LayoutWidget): LayoutWidget[] {
  const items = widget.children ?? [];
  if (!props.fullMain || widget.id !== props.fixedId) return items;
  const count = Math.max(1, Math.min(6, Math.ceil(items.length / 2)));
  const columns = count === 5 ? 6 : count;
  return items.map((item, index) => ({
    ...item,
    height: 1,
    width: 12 / columns,
    x: (index % columns) * (12 / columns),
    y: Math.floor(index / columns),
  }));
}
const mainDetails = ref<HTMLElement>();
let mainSize: ResizeObserver | undefined;
watch(mainDetails, (element) => {
  mainSize?.disconnect();
  if (!element || typeof ResizeObserver === 'undefined') return;
  mainSize = new ResizeObserver(([entry]) => {
    if (
      !entry ||
      !element.closest(':is(.widget-layout, .card-layout-v5)[data-presentation="full"]')
    )
      return;
    const size = entry.contentRect.height;
    if (size > 0) element.parentElement?.style.setProperty('--summary-image-size', `${size}px`);
  });
  mainSize.observe(element);
});
const preview = ref<LayoutWidget[]>();
const invalid = ref(false);
const movingId = ref<string>();
const ghost = ref<{ x: number; y: number; label: string }>();
const rendered = computed(() =>
  props.group
    ? props.widgets.filter((widget) => !widget.field || !props.hiddenFields?.has(widget.field))
    : props.projection
      ? orderedWidgets(preview.value ?? props.widgets)
      : (preview.value ?? props.widgets),
);
// Persisted y coordinates retain row order without reserving legacy height units.
const naturalRowNumbers = computed(() => {
  const coordinates = rendered.value
    .filter((widget) => !widget.field || !props.hiddenFields?.has(widget.field))
    .map((widget) => widget.y);
  return new Map([...new Set(coordinates)].sort((a, b) => a - b).map((y, i) => [y, i + 1]));
});
function sizeStyle(widget: LayoutWidget) {
  const grid = props.projection || props.group ? {} : widgetStyle(widget);
  if (!props.naturalRows)
    return props.projection && !props.group && widget.id !== props.fixedId
      ? { ...grid, height: widgetHeight(inlineWidget(widget) ? 0.5 : widget.height) + 'px' }
      : grid;
  return {
    ...grid,
    ...(!props.projection && !props.group
      ? { gridRow: naturalRowNumbers.value.get(widget.y) }
      : {}),
    ...(widget.kind === 'analytics' ? { height: widgetHeight(widget.height) + 'px' } : {}),
  };
}
let drag:
  | {
      source: LayoutWidget;
      x: number;
      y: number;
      column: number;
      row: number;
      resize?: 'both' | 'right' | 'bottom';
    }
  | undefined;
let labelDrag:
  | {
      pointer: number;
      element: HTMLElement;
      id: string;
      original?: number;
      width: number;
      min: number;
      max: number;
      x: number;
    }
  | undefined;
function startLabelWidth(event: PointerEvent, widget: LayoutWidget) {
  if (!props.customize || event.button !== 0 || !(event.currentTarget instanceof HTMLElement))
    return;
  event.preventDefault();
  event.stopPropagation();
  const element = event.currentTarget;
  const section = element.closest<HTMLElement>('[data-widget-id]');
  const owner = props.group ?? widget;
  const bounds = widgetLabelWidthBounds(props.group ? root.value : (section ?? undefined));
  labelDrag = {
    pointer: event.pointerId,
    element,
    id: owner.id,
    original: owner.labelWidth,
    width: clampWidgetLabelWidth(owner.labelWidth ?? DEFAULT_LABEL_WIDTH, bounds),
    min: bounds.minimum,
    max: bounds.maximum,
    x: event.clientX,
  };
  ghost.value = { x: event.clientX + 16, y: event.clientY + 16, label: `${labelDrag.width} px` };
  element.setPointerCapture(event.pointerId);
  window.addEventListener('keydown', escapeLabelWidth, true);
  window.addEventListener('blur', cancelLabelWidth);
}
function moveLabelWidth(event: PointerEvent) {
  if (!labelDrag || event.pointerId !== labelDrag.pointer) return;
  event.preventDefault();
  const width = Math.max(
    labelDrag.min,
    Math.min(labelDrag.max, Math.round(labelDrag.width + event.clientX - labelDrag.x)),
  );
  emit('label-width', labelDrag.id, width);
  ghost.value = { x: event.clientX + 16, y: event.clientY + 16, label: `${width} px` };
}
function endLabelWidth(commit: boolean) {
  const current = labelDrag;
  if (!current) return;
  labelDrag = undefined;
  if (!commit) emit('label-width', current.id, current.original);
  ghost.value = undefined;
  if (current.element.hasPointerCapture(current.pointer))
    current.element.releasePointerCapture(current.pointer);
  window.removeEventListener('keydown', escapeLabelWidth, true);
  window.removeEventListener('blur', cancelLabelWidth);
}
function cancelLabelWidth() {
  endLabelWidth(false);
}
function labelWidthKey(event: KeyboardEvent, widget: LayoutWidget) {
  const delta = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0;
  if (!delta) return;
  event.preventDefault();
  event.stopPropagation();
  const owner = props.group ?? widget;
  const element =
    event.currentTarget instanceof HTMLElement
      ? event.currentTarget.closest<HTMLElement>('[data-widget-id]')
      : undefined;
  const bounds = widgetLabelWidthBounds(props.group ? root.value : (element ?? undefined));
  emit(
    'label-width',
    owner.id,
    clampWidgetLabelWidth(
      clampWidgetLabelWidth(owner.labelWidth ?? DEFAULT_LABEL_WIDTH, bounds) +
        delta * (event.shiftKey ? 10 : 1),
      bounds,
    ),
  );
}
function positions() {
  return new Map(
    Array.from(root.value?.querySelectorAll<HTMLElement>('[data-widget-id]') ?? []).map(
      (element) => [element.dataset.widgetId!, { element, box: element.getBoundingClientRect() }],
    ),
  );
}
function startFromSpace(event: PointerEvent, widget: LayoutWidget) {
  if (
    !props.customize ||
    widget.kind === 'actions' ||
    !(event.currentTarget instanceof HTMLElement)
  )
    return;
  if (
    event.target instanceof Element &&
    event.target.closest(
      'button, a, input, textarea, select, summary, [contenteditable="true"], [role="button"], [role="combobox"], [role="spinbutton"], [role="checkbox"], [role="switch"], .record-control',
    )
  )
    return;
  start(event, widget);
}
function configureField(event: MouseEvent, widget: LayoutWidget) {
  if (!widget.field || !controls?.editField) return;
  if (
    event.target instanceof Element &&
    event.target.closest(
      'input, textarea, button, select, a, [role="combobox"], [contenteditable="true"]',
    )
  )
    return;
  event.preventDefault();
  event.stopPropagation();
  controls.editField(widget.field);
}
async function animate(before: ReturnType<typeof positions>) {
  await nextTick();
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  for (const { element, box } of before.values()) {
    const after = element.getBoundingClientRect();
    const x = box.x - after.x,
      y = box.y - after.y;
    if ((x || y) && element.animate)
      element.animate(
        [{ transform: `translate(${x}px,${y}px)` }, { transform: 'translate(0,0)' }],
        { duration: 160, easing: 'ease-out' },
      );
  }
}
function start(event: PointerEvent, widget: LayoutWidget, resize?: 'both' | 'right' | 'bottom') {
  const canvas = root.value;
  if (
    !props.customize ||
    stackedBoard.value ||
    event.button !== 0 ||
    !canvas ||
    widget.id === props.fixedId
  )
    return;
  emit('select', widget.id);
  if ((props.group || props.fieldGroup) && widget.kind === 'field') {
    fieldDrag?.start(event, widget);
    return;
  }
  if (!resize && fieldDrag) {
    fieldDrag.startFlow(event, widget);
    return;
  }
  // Read-only and nested canvases can render without ever starting a geometry drag.
  geometryDrag ??= canvasScope?.run(() => usePointerDrag(undefined, 'any', { threshold: 0 }));
  geometryDrag?.start(event, canvas, () => {
    event.preventDefault();
    event.stopPropagation();
    const gap = parseFloat(getComputedStyle(canvas).columnGap) || 0;
    drag = {
      source: widget,
      x: event.clientX,
      y: event.clientY,
      column: (canvas.clientWidth + gap) / 12,
      row: 108,
      resize,
    };
    movingId.value = widget.id;
    ghost.value = {
      x: event.clientX + 16,
      y: event.clientY + 16,
      label: resize
        ? translateUi('layoutsResize')
        : widget.title || widget.field || translateUi('analyticsWidget'),
    };
    return {
      move,
      accepts: props.board
        ? (release) => {
            const { clientX: x, clientY: y } = release;
            const hit = canvas.ownerDocument.elementFromPoint(x, y);
            if (canvas.contains(hit)) return true;
            if (!hit || !drag || resize === 'right') return false;
            // A rounded height can leave the pointer up to half a grid track below the last row.
            const box = canvas.getBoundingClientRect();
            return (
              x >= box.left && x < box.right && y >= box.bottom && y < box.bottom + drag.row / 4
            );
          }
        : undefined,
      finish: (release) => end(Boolean(release)),
      stopEscapePropagation: true,
    };
  });
}
function move(event: PointerEvent) {
  if (!drag) return;
  const dx = Math.round((event.clientX - drag.x) / drag.column),
    dy = (event.clientY - drag.y) / drag.row,
    source = drag.source;
  const moved = drag.resize
    ? {
        ...source,
        width:
          drag.resize === 'bottom'
            ? source.width
            : Math.max(1, Math.min(12 - source.x, source.width + dx)),
        height:
          drag.resize === 'right'
            ? source.height
            : snapWidgetHeight(source.height + dy, canInline(source), source.kind === 'analytics'),
      }
    : {
        ...source,
        x: Math.max(0, Math.min(12 - source.width, source.x + dx)),
        y: Math.max(0, Math.min(9999, Math.round((source.y + dy) * 2) / 2)),
      };
  const result = placement(props.widgets, moved, Boolean(drag.resize));
  invalid.value = !result;
  if (result && JSON.stringify(result) !== JSON.stringify(preview.value)) {
    const before = positions();
    preview.value = result;
    void animate(before);
  }
  ghost.value = {
    x: event.clientX + 16,
    y: event.clientY + 16,
    label:
      props.naturalRows && moved.kind !== 'analytics'
        ? translateUi('layoutsValue1Columns', moved.width)
        : translateUi('layoutsValue1ColumnsValue2U', moved.width, moved.height),
  };
}
function end(commit: boolean) {
  const before = positions();
  if (commit && preview.value && !invalid.value) emit('change', preview.value);
  drag = undefined;
  preview.value = undefined;
  invalid.value = false;
  movingId.value = undefined;
  ghost.value = undefined;
  void animate(before);
}
function escapeLabelWidth(event: KeyboardEvent) {
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    endLabelWidth(false);
  }
}
function keydown(event: KeyboardEvent, widget: LayoutWidget) {
  if (!props.customize || stackedBoard.value || widget.id === props.fixedId) return;
  if (props.group || props.fieldGroup) {
    fieldDrag?.keyboard(event, widget, (props.group ?? props.fieldGroup)!);
    return;
  }
  if (props.projection && !(event.shiftKey && widget.kind === 'analytics')) return;
  const dx = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0,
    dy = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
  if ((!dx && !dy) || (event.shiftKey && dy && props.naturalRows && widget.kind !== 'analytics'))
    return;
  if (props.projection && dx) return;
  event.preventDefault();
  event.stopPropagation();
  const moved = event.shiftKey
    ? {
        ...widget,
        width: Math.max(1, Math.min(12 - widget.x, widget.width + dx)),
        height: stepWidgetHeight(widget.height, dy, canInline(widget), widget.kind === 'analytics'),
      }
    : {
        ...widget,
        x: Math.max(0, Math.min(12 - widget.width, widget.x + dx)),
        y: Math.max(0, Math.min(9999, widget.y + dy)),
      };
  const result = placement(props.widgets, moved, event.shiftKey);
  if (result) {
    const before = positions();
    emit('change', result);
    void animate(before);
  }
}
onBeforeUnmount(() => {
  mainSize?.disconnect();
  labelSize?.disconnect();
  endLabelWidth(false);
});
</script>
<template>
  <div
    ref="root"
    class="widget-canvas"
    :class="{
      'widget-canvas--projection': projection || group,
      'widget-canvas--fields': group,
      'widget-canvas--natural': naturalRows,
      'widget-canvas--dragging': movingId || draggingId,
    }"
    :data-group-drop-id="group?.id"
    :data-collection-preview="group && !groupExpanded ? '' : undefined"
    :style="
      groupLabelWidth === undefined ? undefined : { '--record-label-width': `${groupLabelWidth}px` }
    "
  >
    <section
      v-for="(widget, index) in rendered"
      :key="widget.id"
      v-show="
        (!widget.field || !hiddenFields?.has(widget.field)) &&
        (rowLimit === undefined || index < rowLimit)
      "
      :class="[
        group ? 'record-field-placement' : 'record-widget',
        {
          'record-widget--fixed': widget.id === fixedId,
          'record-widget--selected': customize && selected === widget.id,
          'widget-drop-placeholder': movingId === widget.id || draggingId === widget.id,
          'record-widget--collision': movingId === widget.id && invalid,
          'record-widget--inline': inlineWidget(widget),
        },
      ]"
      :data-widget-id="widget.id"
      :data-field-key="widget.field"
      :data-field-drop-id="(group || fieldGroup) && widget.kind === 'field' ? widget.id : undefined"
      :data-group-id="(group ?? fieldGroup)?.id"
      :data-collection-row="group ? '' : undefined"
      @pointerdown="startFromSpace($event, widget)"
      @dblclick="configureField($event, widget)"
      :style="{
        ...sizeStyle(frozenGroups?.get(widget.id) ?? widget),
        ...(!group && widget.labelWidth
          ? { '--record-label-width': `${clampWidgetLabelWidth(widget.labelWidth)}px` }
          : {}),
        ...(collapsed(widget) && projection ? { height: 'auto' } : {}),
        ...(frozenHeights?.has(widget.id)
          ? { height: `${frozenHeights.get(widget.id)}px`, overflow: 'hidden' }
          : {}),
      }"
    >
      <WidgetSurface
        v-slot="{ limit, expanded }"
        :widget-id="widget.id"
        :projection="
          Boolean(group) || widget.id === fixedId || (naturalRows && widget.kind !== 'analytics')
        "
        :customize="customize"
        :max-rows="card && widget.kind === 'field' ? 5 : undefined"
      >
        <div
          class="record-widget__content"
          :class="{ 'record-widget__content--group': widget.kind === 'group' }"
        >
          <template v-if="widget.kind === 'group'">
            <slot v-if="widget.id === fixedId" name="schedule" />
            <div v-if="widget.id === fixedId" class="record-main-image"><slot name="image" /></div>
            <div
              :ref="
                (element) => {
                  if (widget.id === fixedId) mainDetails = element as HTMLElement;
                }
              "
              :class="widget.id === fixedId ? 'record-main-details' : 'record-group-body'"
            >
              <slot v-if="widget.id === fixedId" name="title" />
              <h3
                v-if="!card && widget.id !== fixedId && !widget.hideTitle"
                class="record-group-title"
              >
                <RecordSectionSummary
                  v-if="collapsibleGroups && !customize"
                  :expanded="!collapsed(widget)"
                  @click="folded.has(widget.id) ? folded.delete(widget.id) : folded.add(widget.id)"
                >
                  {{ widget.title || uiText('group') }}
                </RecordSectionSummary>
                <template v-else>{{ widget.title || uiText('group') }}</template>
              </h3>
              <div
                v-show="!collapsed(widget)"
                class="record-field-group"
                :class="{ 'record-field-group--empty': customize && !widget.children?.length }"
                :data-group-drop-id="widget.id"
                :style="
                  frozenHeights?.has(`group:${widget.id}`)
                    ? { height: `${frozenHeights.get(`group:${widget.id}`)}px`, overflow: 'clip' }
                    : undefined
                "
                @click.self="customize && emit('select', widget.id)"
              >
                <span v-if="customize && !widget.children?.length">{{
                  uiText('layoutsDragAFieldHereOrAddOnefromthelist')
                }}</span>
                <WidgetCanvas
                  :widgets="children(widget)"
                  :natural-rows="naturalRows"
                  :card="card"
                  :group="fullMain && widget.id === fixedId ? undefined : widget"
                  :field-group="fullMain && widget.id === fixedId ? widget : undefined"
                  :row-limit="widget.id === fixedId ? undefined : limit"
                  :group-expanded="expanded || widget.id === fixedId"
                  :projection="fullMain && widget.id === fixedId ? false : projection"
                  :inline-fields="inlineFields"
                  :customize="customize"
                  :selected="selected"
                  :hidden-fields="hiddenFields"
                  :reveal-fields="revealFields"
                  :dragging-id="draggingId"
                  :frozen-heights="frozenHeights"
                  :frozen-groups="frozenGroups"
                  @select="emit('select', $event)"
                  @label-width="(id, width) => emit('label-width', id, width)"
                  @change="
                    emit(
                      'change',
                      widgets.map((item) =>
                        item.id === widget.id ? { ...item, children: $event } : item,
                      ),
                    )
                  "
                >
                  <template #default="scope: { widget: LayoutWidget; inline?: boolean }"
                    ><slot v-bind="scope"
                  /></template>
                </WidgetCanvas>
              </div>
            </div>
            <div
              v-if="widget.id === fixedId && $slots['main-footer']"
              class="record-main-footer"
              style="grid-column: 1 / -1; width: 100%; min-width: 0"
            >
              <slot name="main-footer" />
            </div>
          </template>
          <slot v-else :widget="widget" :inline="Boolean(group) || inlineWidget(widget)" />
        </div>
      </WidgetSurface>
      <UButton
        color="neutral"
        variant="link"
        size="sm"
        :ui="{ base: 'p-0 focus-visible:outline-1' }"
        v-if="customize && widget.kind === 'field' && (group || inlineWidget(widget))"
        type="button"
        class="widget-label-resize"
        :aria-label="uiText('layoutsChangeHeadingWidthOfValue1', widget.field)"
        :title="`${groupLabelWidth ?? clampWidgetLabelWidth((group ?? widget).labelWidth ?? DEFAULT_LABEL_WIDTH)} px`"
        @click.stop
        @pointerdown="startLabelWidth($event, widget)"
        @pointermove="moveLabelWidth"
        @pointerup="endLabelWidth(true)"
        @pointercancel="endLabelWidth(false)"
        @lostpointercapture="endLabelWidth(false)"
        @keydown="labelWidthKey($event, widget)"
      />
      <UDropdownMenu
        v-if="customize && controls?.removeWidget && widget.id !== fixedId"
        :items="[
          {
            label: t('widgetSettings'),
            icon: 'i-tabler-settings',
            onSelect: () => controls?.addFields?.(widget.id),
          },
          ...((widget.kind === 'group' || widget.kind === 'relation') && controls?.addFields
            ? [
                {
                  label: t('fieldSelectionSettings'),
                  icon: 'i-tabler-list-check',
                  onSelect: () => controls?.addFields?.(widget.id, true),
                },
              ]
            : []),
          ...(widget.kind === 'group' && controls?.createField
            ? [
                {
                  label: uiText('settingsCreateField'),
                  icon: 'i-tabler-square-plus',
                  onSelect: () => controls?.createField?.(widget.id),
                },
              ]
            : []),
          ...(widget.field && controls?.hasRelation?.(widget.field)
            ? [
                {
                  label: uiText('recordsRelationSettings'),
                  icon: 'i-tabler-link',
                  onSelect: () => controls?.configureRelation?.(widget.field),
                },
              ]
            : []),
          ...(widget.field && controls?.editField && controls.hasField?.(widget.field) !== false
            ? [
                {
                  label: uiText('layoutsFieldSettings'),
                  icon: 'i-tabler-settings',
                  onSelect: () => widget.field && controls?.editField?.(widget.field),
                },
              ]
            : []),
          {
            label: uiText('layoutsDeleteWidget'),
            icon: 'i-tabler-trash',
            color: 'error',
            onSelect: () => controls?.removeWidget?.(widget.id),
          },
        ]"
      >
        <UButton
          class="widget-menu-trigger"
          color="neutral"
          variant="link"
          size="xs"
          icon="i-tabler-dots-vertical"
          :aria-label="
            uiText('layoutsMenuForWidgetValue1', widget.field ?? widget.title ?? widget.kind)
          "
        />
      </UDropdownMenu>
      <UButton
        color="neutral"
        variant="link"
        size="sm"
        :ui="{ base: 'p-0 focus-visible:outline-1' }"
        v-if="
          customize && !stackedBoard && !card && widget.kind !== 'field' && widget.id !== fixedId
        "
        type="button"
        :class="group ? 'field-move-handle' : 'widget-move-handle'"
        :aria-label="
          uiText(
            group ? 'layoutsMoveFieldValue1' : 'layoutsMoveWidgetValue1',
            widget.field ?? widget.title ?? widget.kind,
          )
        "
        @click="emit('select', widget.id)"
        @pointerdown="start($event, widget)"
        @keydown="keydown($event, widget)"
      >
        <AppIcon name="grip-vertical" :size="14" class="size-3.5 shrink-0" />
      </UButton>
      <UDropdownMenu
        v-if="customize && widget.id === fixedId"
        :items="[
          {
            label: uiText('relationMiniTableDefault'),
            icon: 'i-tabler-settings',
            onSelect: () => controls?.configureObject?.(),
          },
          {
            label: uiText('settingsCreateRelation'),
            icon: 'i-tabler-link-plus',
            onSelect: () => controls?.configureRelation?.(),
          },
          ...(controls?.imageMode
            ? [
                {
                  label: uiText('fieldType_image'),
                  icon: 'i-tabler-photo',
                  children: [
                    {
                      label: uiText('disabledMode'),
                      class: controls?.imageMode?.() === 'none' ? 'bg-accent' : undefined,
                      onSelect: () => controls?.setImageMode?.('none'),
                    },
                    {
                      label: uiText('avatar'),
                      class: controls?.imageMode?.() === 'avatar' ? 'bg-accent' : undefined,
                      onSelect: () => controls?.setImageMode?.('avatar'),
                    },
                    {
                      label: uiText('cover'),
                      class: controls?.imageMode?.() === 'cover' ? 'bg-accent' : undefined,
                      onSelect: () => controls?.setImageMode?.('cover'),
                    },
                  ],
                },
              ]
            : []),
          {
            label: t('widgetSettings'),
            icon: 'i-tabler-settings',
            onSelect: () => controls?.addFields?.(widget.id),
          },
          {
            label: t('fieldSelectionSettings'),
            icon: 'i-tabler-list-check',
            onSelect: () => controls?.addFields?.(widget.id, true),
          },
          {
            label: uiText('settingsCreateField'),
            icon: 'i-tabler-square-plus',
            disabled: !controls?.createField,
            onSelect: () => controls?.createField?.(widget.id),
          },
        ]"
      >
        <UButton
          class="widget-main-settings"
          icon="i-tabler-dots"
          size="sm"
          variant="ghost"
          color="neutral"
          :aria-label="uiText('layoutsMainBlockSettings')"
        />
      </UDropdownMenu>
      <template
        v-if="
          customize &&
          !stackedBoard &&
          !group &&
          !fieldGroup &&
          widget.id !== fixedId &&
          (!naturalRows || widget.kind === 'analytics')
        "
      >
        <span
          v-if="!projection"
          class="widget-resize-edge widget-resize-edge--left"
          aria-hidden="true"
          @pointerdown.stop.prevent
        />
        <span
          v-if="!naturalRows || widget.kind === 'analytics'"
          class="widget-resize-edge widget-resize-edge--top"
          aria-hidden="true"
          @pointerdown.stop.prevent
        />
        <UButton
          color="neutral"
          variant="link"
          size="sm"
          :ui="{ base: 'p-0 focus-visible:outline-1' }"
          type="button"
          v-if="!projection"
          class="widget-resize-edge widget-resize-edge--right"
          :aria-label="uiText('layoutsChangeWidgetWidth')"
          @pointerdown="start($event, widget, 'right')"
          @keydown="keydown($event, widget)"
        />
        <UButton
          color="neutral"
          variant="link"
          size="sm"
          :ui="{ base: 'p-0 focus-visible:outline-1' }"
          type="button"
          v-if="!naturalRows || widget.kind === 'analytics'"
          class="widget-resize-edge widget-resize-edge--bottom"
          :aria-label="uiText('layoutsChangeWidgetHeight')"
          @pointerdown="start($event, widget, 'bottom')"
          @keydown="keydown($event, widget)"
        />
        <UButton
          color="neutral"
          variant="link"
          size="sm"
          :ui="{ base: 'p-0 focus-visible:outline-1' }"
          type="button"
          v-if="!projection && (!naturalRows || widget.kind === 'analytics')"
          class="widget-resize-handle"
          :aria-label="uiText('layoutsResizeWidget')"
          @pointerdown="start($event, widget, 'both')"
          @keydown="keydown($event, widget)"
        />
      </template>
    </section>
    <span class="sr-only" aria-live="polite">{{
      invalid ? uiText('layoutsCannotPlaceTheWidgetWithoutOverlap') : ghost?.label
    }}</span>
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
