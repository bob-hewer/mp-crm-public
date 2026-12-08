<script setup lang="ts">
import { translateUi, useUiText } from '@core/i18n/ui-text';

import {
  computed,
  inject,
  nextTick,
  onBeforeUnmount,
  provide,
  ref,
  shallowReactive,
  useId,
  useSlots,
  watch,
  type ComponentPublicInstance,
} from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import UFormField from '@nuxt/ui/components/FormField.vue';
import UCheckbox from '@nuxt/ui/components/Checkbox.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import UDropdownMenu from '@nuxt/ui/components/DropdownMenu.vue';
import AppIcon from '@core/ui/AppIcon.vue';
import { createDragPreview } from '@core/ui/drag-preview';
import { usePointerDrag } from '@core/ui/use-pointer-drag';
import RecordSectionSummary from '@core/records/views/RecordSectionSummary.vue';
import ViewActivityScope from '@core/runtime/ViewActivityScope.vue';
import CollectionPreviewScope from '@core/ui/CollectionPreviewScope.vue';
import {
  collectionPreviews,
  createCollectionPreview,
  type CollectionPreviewContext,
} from '@core/ui/collection-preview-context';
import { useLabels } from '@core/i18n/use-labels';
import type { FieldDescriptor } from '@core/metadata/contracts';
import type { LayoutDocument } from './contracts';
import { layoutDescriptors } from './record-layout';
import {
  cardServiceKeys,
  relationWidgetTitleHidden,
  widgetFields,
  type LayoutWidget,
  type LayoutTab,
  type CardRow,
} from './widget-contracts';
import {
  selectCardVariant,
  updateCardVariant,
  updateCardSectionSettings,
  cardCapacity,
  cardWidgetUnits,
  appendCardRow,
  placeCardWidget,
  resizeCardWidget,
  authoredCardSection,
  swapCardRows,
  swapCardWidgets,
  type CardVariant,
} from './card-layout';
import { changeWidget, moveField } from './widget-authoring';
import {
  widgetAuthoringControls,
  widgetFieldDrag,
  type WidgetAuthoringControls,
} from './widget-drag-context';
import BoardTabs from './BoardTabs.vue';
import WidgetCanvas from './WidgetCanvas.vue';
import WidgetSurface from './WidgetSurface.vue';
import FieldPlacementScope from './FieldPlacementScope.vue';
import { relatedSectionToolbar } from './field-placement-context';
import './card-layout.css';
const uiText = useUiText();

const sectionPrefix = useId();
const props = withDefaults(
  defineProps<{
    layout: LayoutDocument;
    fields: readonly FieldDescriptor[];
    objectKey: string;
    variant?: CardVariant;
    presentation?: 'full' | 'compact' | 'mobile';
    customize?: boolean;
    collapsibleGroups?: boolean;
    sectionCounts?: Readonly<Record<string, number | undefined>>;
    selected?: string;
    hiddenFields?: ReadonlySet<string>;
    revealFields?: readonly string[];
    revealSection?: string;
  }>(),
  { variant: 'standard', presentation: 'compact' },
);
const emit = defineEmits<{
  change: [layout: LayoutDocument];
  select: [id: string];
  'section-open': [id: string];
  'visible-sections': [ids: string[]];
  'active-card-tab': [id: string];
}>();
const labels = useLabels();
const slots = useSlots();
const controls = inject(widgetAuthoringControls, undefined);
const root = ref<HTMLElement>();
const saved = computed(() => selectCardVariant(props.layout, props.variant));
const preview = ref<LayoutDocument>();
const source = computed(() => preview.value ?? saved.value);
const fields = computed(
  () => new Map(layoutDescriptors(props.fields).map((field) => [field.key, field])),
);
const capacity = computed(() => cardCapacity(props.variant));
const width = ref(640);
let observer: ResizeObserver | undefined;
let widthFrame = 0;
watch(root, (element) => {
  observer?.disconnect();
  if (!element || typeof ResizeObserver === 'undefined') return;
  observer = new ResizeObserver(([entry]) => {
    if (!entry) return;
    cancelAnimationFrame(widthFrame);
    widthFrame = requestAnimationFrame(() => {
      width.value = entry.contentRect.width;
    });
  });
  observer.observe(element);
});
const responsive = computed(() =>
  props.presentation === 'mobile' || width.value < 480
    ? 'one'
    : width.value < capacity.value * 160 - 1
      ? 'two'
      : 'authored',
);
const activeTab = ref('');
const visited = ref(new Set<string>());
const sectionOverrides = ref(new Map<string, boolean>());
watch([() => props.variant, () => props.customize], () => sectionOverrides.value.clear());
function isExpanded(id: string) {
  return (
    sectionOverrides.value.get(id) ??
    sections.value.find((section) => section.id === id)?.expandedOnOpen ??
    false
  );
}
const tabs = computed(() => source.value.cardTabs ?? []);
watch(
  [tabs, () => props.variant],
  ([items]) => {
    if (!items.some((tab) => tab.id === activeTab.value))
      activeTab.value = source.value.startCardTab ?? items[0]?.id ?? '';
    visited.value.add(activeTab.value);
  },
  { immediate: true },
);
function selectTab(id: string) {
  activeTab.value = id;
  visited.value.add(id);
  emit('active-card-tab', id);
}
const active = computed(() => tabs.value.find((tab) => tab.id === activeTab.value));
const sections = computed(() => source.value.tabs ?? []);
const relatedToolbars = shallowReactive(new Map<string, HTMLElement>());

function setRelatedToolbar(id: string, element: Element | ComponentPublicInstance | null) {
  if (element instanceof HTMLElement) relatedToolbars.set(id, element);
  else relatedToolbars.delete(id);
}

provide(relatedSectionToolbar, (widget) => {
  if (props.customize || widget.kind !== 'relation' || !relationWidgetTitleHidden(widget))
    return undefined;
  const section = sections.value.find(
    (item) => item.widgets.length === 1 && item.widgets[0]?.id === widget.id,
  );
  return section ? relatedToolbars.get(section.id) : undefined;
});
const visibleSections = computed(() => active.value?.sectionIds ?? []);
function sectionActive(id: string) {
  return visibleSections.value.includes(id) && (props.customize || isExpanded(id));
}
watch(
  () => sections.value.filter((section) => sectionActive(section.id)).map((section) => section.id),
  (ids) => emit('visible-sections', ids),
  { immediate: true },
);
function openSection(id: string) {
  const tab = tabs.value.find((item) => item.sectionIds.includes(id));
  if (tab) selectTab(tab.id);
  sectionOverrides.value.set(id, true);
}
watch(
  () => props.revealSection,
  (id) => {
    if (id) openSection(id);
  },
  { immediate: true },
);
watch(
  () => props.revealFields,
  (keys) => {
    if (!keys?.length) return;
    const affected = sections.value.filter((section) =>
      widgetFields(section.widgets, true).some((key) => keys.includes(key)),
    );
    for (const section of affected) sectionOverrides.value.set(section.id, true);
    if (affected[0]) openSection(affected[0].id);
  },
  { immediate: true },
);
function toggleSection(id: string) {
  if (isExpanded(id)) sectionOverrides.value.set(id, false);
  else {
    sectionOverrides.value.set(id, true);
    emit('section-open', id);
  }
}
function change(next: LayoutDocument) {
  emit('change', updateCardVariant(props.layout, next, props.variant));
}
const cardControls: WidgetAuthoringControls = {
  addWidget: (id, kind) => {
    const open = (section: string) => {
      if (!kind || kind === 'field') controls?.chooseSectionFields?.(section);
      else controls?.addWidget(section, kind);
    };
    const section = tabs.value.find((tab) => tab.id === id)?.sectionIds[0];
    if (section) open(section);
    else {
      const created = addSection(id);
      void nextTick(() => open(created));
    }
  },
  addTab: () => {
    const id = `card-${crypto.randomUUID()}`;
    change({
      ...source.value,
      cardTabs: [...tabs.value, { id, titleKey: 'layoutsNewTab', sectionIds: [], services: [] }],
    });
    selectTab(id);
  },
  renameTab: (id, title) =>
    change({
      ...source.value,
      cardTabs: tabs.value.map((tab) =>
        tab.id === id
          ? {
              ...tab,
              title: title.trim() || undefined,
              titleKey: title.trim() ? undefined : 'layoutsTab',
            }
          : tab,
      ),
    }),
  startTab: (id) => change({ ...source.value, startCardTab: id }),
  reorderTab: (id, before) => {
    if (id === before) return;
    const moved = tabs.value.find((tab) => tab.id === id);
    if (!moved) return;
    const items = tabs.value.filter((tab) => tab.id !== id);
    const at = before ? items.findIndex((tab) => tab.id === before) : -1;
    items.splice(at < 0 ? items.length : at, 0, moved);
    change({ ...source.value, cardTabs: items });
  },
  removeTab: (id) => {
    if (tabs.value.length < 2) return;
    const removed = tabs.value.find((tab) => tab.id === id);
    const rest = tabs.value
      .filter((tab) => tab.id !== id)
      .map((tab) => ({
        ...tab,
        sectionIds: [...tab.sectionIds],
        services: [...(tab.services ?? [])],
      }));
    rest[0]!.sectionIds.push(...(removed?.sectionIds ?? []));
    rest[0]!.services.push(...(removed?.services ?? []));
    change({
      ...source.value,
      cardTabs: rest,
      startCardTab: source.value.startCardTab === id ? rest[0]!.id : source.value.startCardTab,
    });
    selectTab(rest[0]!.id);
  },
};
function title(section: LayoutTab, index: number) {
  return section.titleKey
    ? labels.t(section.titleKey)
    : section.title ||
        (index === 0 ? labels.t('details') : translateUi('layoutsSectionValue1', index + 1));
}
function showSection(section: LayoutTab) {
  return Boolean(
    slots[`section-${section.id}`] ||
    (props.customize ? authoredCardSection(section) : section.widgets.some(visible)),
  );
}
function visible(widget: LayoutWidget): boolean {
  if (widget.kind === 'group') return props.customize || Boolean(widget.children?.some(visible));
  return (
    !widget.field || (fields.value.has(widget.field) && !props.hiddenFields?.has(widget.field))
  );
}
function widgets(section: LayoutTab, row: CardRow) {
  return row.widgetIds.flatMap((id) =>
    section.widgets.filter((widget) => widget.id === id && visible(widget)),
  );
}
const sectionSettings = ref<{
  id: string;
  name: string;
  initialName: string;
  independentFields: boolean;
  expandedOnOpen: boolean;
}>();
function openSectionSettings(section: LayoutTab) {
  const name = title(section, sections.value.indexOf(section));
  sectionSettings.value = {
    id: section.id,
    name,
    initialName: name,
    independentFields: section.independentFields === true,
    expandedOnOpen: section.expandedOnOpen === true,
  };
}
function applySectionSettings() {
  const draft = sectionSettings.value;
  if (!draft || !draft.name.trim()) return;
  const name = draft.name.trim();
  emit(
    'change',
    updateCardSectionSettings(props.layout, draft.id, {
      ...(name === draft.initialName ? {} : { title: name, titleKey: undefined }),
      expandedOnOpen: draft.expandedOnOpen,
      ...(draft.independentFields ===
      Boolean(sections.value.find((section) => section.id === draft.id)?.independentFields)
        ? {}
        : { independentFields: draft.independentFields }),
    }),
  );
  sectionSettings.value = undefined;
}
function renameSection(id: string, value: string) {
  emit(
    'change',
    updateCardSectionSettings(props.layout, id, { title: value, titleKey: undefined }),
  );
}
const renamingSection = ref<string>();
const sectionName = ref('');
const pendingRename = ref<LayoutTab>();
function beginSectionRename(event: Event) {
  if (!pendingRename.value) return;
  event.preventDefault();
  sectionName.value = title(pendingRename.value, sections.value.indexOf(pendingRename.value));
  renamingSection.value = pendingRename.value.id;
  pendingRename.value = undefined;
}
function finishSectionRename() {
  if (renamingSection.value) renameSection(renamingSection.value, sectionName.value.trim());
  renamingSection.value = undefined;
}
function addSection(tabId = activeTab.value) {
  const implicit = sections.value.find((section) => !showSection(section));
  if (implicit) {
    change(
      appendCardRow(
        {
          ...source.value,
          tabs: sections.value.map((section) =>
            section.id === implicit.id
              ? { ...section, title: undefined, titleKey: 'layoutsNewSection' }
              : section,
          ),
          cardTabs: tabs.value.map((tab) => ({
            ...tab,
            sectionIds: [
              ...tab.sectionIds.filter((id) => id !== implicit.id),
              ...(tab.id === tabId ? [implicit.id] : []),
            ],
          })),
        },
        implicit.id,
      ),
    );
    return implicit.id;
  }
  const id = `section-${crypto.randomUUID()}`;
  const next = appendCardRow(
    {
      ...source.value,
      tabs: [...sections.value, { id, titleKey: 'layoutsNewSection', widgets: [], rows: [] }],
      cardTabs: tabs.value.map((tab) =>
        tab.id === tabId ? { ...tab, sectionIds: [...tab.sectionIds, id] } : tab,
      ),
    },
    id,
  );
  change(next);
  return id;
}
const serviceTitles: Record<(typeof cardServiceKeys)[number], string> = {
  get tasks() {
    return translateUi('tasksWorkspace');
  },
  get subtasks() {
    return translateUi('recordsSubtasks');
  },
  get dependencies() {
    return translateUi('layoutsDependencies');
  },
  get bookingAccess() {
    return translateUi('layoutsBookingAccess');
  },
  get resourceLoad() {
    return translateUi('layoutsResourceUtilization');
  },
  get resources() {
    return translateUi('recordsResources');
  },
  get files() {
    return translateUi('recordsFiles');
  },
  get history() {
    return translateUi('collaborationHistory');
  },
};
const serviceMenu = computed(() =>
  cardServiceKeys.map((key) => ({
    label: serviceTitles[key],
    type: 'checkbox' as const,
    checked: active.value?.services?.includes(key) ?? false,
    onSelect: (event: Event) => event.preventDefault(),
    onUpdateChecked: (checked: boolean) =>
      change({
        ...source.value,
        cardTabs: tabs.value.map((tab) => ({
          ...tab,
          services: [
            ...(tab.services ?? []).filter((service) => service !== key),
            ...(checked && tab.id === activeTab.value ? [key] : []),
          ],
        })),
      }),
  })),
);
function sectionPlacements(section: LayoutTab) {
  const emptyRow = section.rows?.find((row) => row.widgetIds.length === 0);
  const destination = emptyRow ? `${section.id}:${emptyRow.id}` : section.id;
  return [
    {
      label: translateUi('settingsCreateField'),
      icon: 'i-tabler-square-plus',
      disabled: !controls?.createField,
      onSelect: () => controls?.createField?.(section.id),
    },
    {
      label: translateUi('layoutsAddFieldGroup'),
      icon: 'i-tabler-layout-rows',
      onSelect: () => controls?.addWidget(destination, 'group'),
    },
    {
      label: translateUi('settingsAddToManyRelation'),
      icon: 'i-tabler-table',
      onSelect: () => controls?.addWidget(destination, 'relation'),
    },
    {
      label: translateUi('layoutsAddAnalytics'),
      icon: 'i-tabler-chart-bar',
      onSelect: () => controls?.addWidget(destination, 'analytics'),
    },
  ];
}
function removeEmptyRow(section: LayoutTab, row: CardRow) {
  change({
    ...source.value,
    tabs: sections.value.map((item) =>
      item.id === section.id
        ? {
            ...item,
            rows: item.rows?.filter((item) => item.id !== row.id || item.widgetIds.length > 0),
          }
        : item,
    ),
  });
}
function emptyRowActions(section: LayoutTab) {
  const rows = (section.rows ?? []).flatMap((row, index) =>
    row.widgetIds.length === 0
      ? [
          {
            label: translateUi('layoutsRowValue1', index + 1),
            onSelect: () => removeEmptyRow(section, row),
          },
        ]
      : [],
  );
  if (!rows.length) return [];
  return [
    {
      label: translateUi('layoutsDeleteEmptyRow'),
      icon: 'i-tabler-trash',
      ...(rows.length === 1 ? { onSelect: rows[0]!.onSelect } : { children: rows }),
    },
  ];
}
type DragKind = 'widget' | 'row' | 'section' | 'tab';
const dragging = ref<{ kind: DragKind; id: string }>();
const dragPointer = usePointerDrag();
let drag:
  | {
      kind: DragKind;
      id: string;
      x: number;
      y: number;
      element: HTMLElement;
      origin: DOMRect;
      ghost?: HTMLElement;
      target?: { key: string; box: DOMRect; x: number; y: number };
      valid?: boolean;
    }
  | undefined;
let animations: Animation[] = [];
const dragSelector = '[data-card-row], [data-card-section], [data-card-tab], [data-widget-id]';
function dragKey(element: HTMLElement) {
  return element.dataset.cardRow
    ? `row:${element.dataset.cardRow}`
    : element.dataset.cardSection
      ? `section:${element.dataset.cardSection}`
      : element.dataset.cardTab
        ? `tab:${element.dataset.cardTab}`
        : `widget:${element.dataset.widgetId}`;
}
function positions() {
  const boxes = new Map<string, DOMRect>();
  const selector =
    drag && drag.kind !== 'widget'
      ? `[data-card-${drag.kind}]`
      : '[data-field-drop-id], .card-row-widget';
  for (const element of root.value?.querySelectorAll<HTMLElement>(selector) ?? []) {
    const box = element.getBoundingClientRect();
    if (box.width && box.height && !boxes.has(dragKey(element))) boxes.set(dragKey(element), box);
  }
  return boxes;
}
async function animate(before: ReturnType<typeof positions>) {
  await nextTick();
  animations.forEach((animation) => animation.cancel());
  animations = [];
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const handled = new Set<string>();
  const moved = new Set<HTMLElement>();
  for (const element of root.value?.querySelectorAll<HTMLElement>(dragSelector) ?? []) {
    const key = dragKey(element);
    if (handled.has(key) || key === `${dragging.value?.kind}:${dragging.value?.id}`) continue;
    handled.add(key);
    const box = before.get(key);
    const after = element.getBoundingClientRect();
    let parent = element.parentElement;
    while (parent && !moved.has(parent)) parent = parent.parentElement;
    if (
      !parent &&
      !element.closest('.card-layout-drag-placeholder, .widget-drop-placeholder') &&
      box &&
      (box.x !== after.x || box.y !== after.y) &&
      element.animate
    ) {
      moved.add(element);
      animations.push(
        element.animate(
          [
            { transform: `translate(${box.x - after.x}px, ${box.y - after.y}px)` },
            { transform: 'translate(0, 0)' },
          ],
          { duration: 160, easing: 'ease-out' },
        ),
      );
    }
  }
}
function suppressDragClick(event: MouseEvent) {
  event.preventDefault();
  event.stopPropagation();
}
function beginDrag(event: PointerEvent, kind: DragKind, id: string) {
  const card = root.value;
  if (!props.customize || !card || !(event.currentTarget instanceof HTMLElement)) return;
  const selector = kind === 'widget' ? '[data-widget-id]' : `[data-card-${kind}]`;
  const element = event.currentTarget.closest<HTMLElement>(selector);
  if (!element || !card.contains(element)) return;
  dragPointer.start(event, card, () => {
    animations.forEach((animation) => animation.cancel());
    animations = [];
    event.stopPropagation();
    drag = {
      kind,
      id,
      x: event.clientX,
      y: event.clientY,
      element,
      origin: element.getBoundingClientRect(),
    };
    if (kind === 'widget') emit('select', id);
    return { move: moveDrag, finish: finishDrag, stopEscapePropagation: true };
  });
}
function beginWidgetFromSpace(event: PointerEvent, widget: LayoutWidget) {
  if (
    event.target instanceof Element &&
    event.target.closest(
      'button, a, input, textarea, select, [contenteditable="true"], [role="button"], [role="combobox"], [role="spinbutton"], [role="checkbox"], [role="switch"]',
    )
  )
    return;
  beginDrag(event, 'widget', widget.id);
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
function swapIds(items: readonly string[], from: string, to: string) {
  return items.map((id) => (id === from ? to : id === to ? from : id));
}
function containsPoint(box: DOMRect, x: number, y: number) {
  return x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;
}
function dropTarget(selector: string, x: number, y: number) {
  const candidates = Array.from(root.value?.querySelectorAll<HTMLElement>(selector) ?? []);
  return (
    candidates
      // Hidden contents keep their geometry; only the placeholder itself is a target.
      .filter(
        (element) =>
          !element.parentElement?.closest(
            '.card-layout-drag-placeholder, .widget-drop-placeholder',
          ),
      )
      .map((element) => {
        const box = element.getBoundingClientRect();
        let dx = 0;
        let dy = 0;
        for (const animation of animations) {
          const target =
            animation.effect instanceof KeyframeEffect ? animation.effect.target : null;
          if (!(target instanceof Element) || !target.contains(element)) continue;
          const value = getComputedStyle(target).transform;
          if (value === 'none') continue;
          const transform = new DOMMatrixReadOnly(value);
          dx += transform.m41;
          dy += transform.m42;
        }
        return { element, box: new DOMRect(box.x - dx, box.y - dy, box.width, box.height) };
      })
      .filter(({ box }) => box.width && box.height && containsPoint(box, x, y))
      .sort((a, b) => a.box.width * a.box.height - b.box.width * b.box.height)[0]
  );
}
function moveDrag(event: PointerEvent) {
  const current = drag;
  if (!current) return;
  if (!current.ghost) {
    current.ghost = createDragPreview(
      current.element,
      current.origin,
      `data-card-${current.kind}`,
      true,
    );
    current.ghost.classList.add('card-layout-v5', 'card-layout-drag-ghost');
    current.ghost.dataset.responsive = responsive.value;
    dragging.value = { kind: current.kind, id: current.id };
    window.addEventListener('click', suppressDragClick, true);
  }
  current.ghost.style.transform = `translate3d(${event.clientX - current.x}px, ${event.clientY - current.y}px, 0)`;
  const hit = document.elementFromPoint(event.clientX, event.clientY);
  if (!hit || !root.value?.contains(hit)) {
    current.valid = false;
    document.documentElement.dataset['dragCursor'] = 'not-allowed';
    return;
  }
  const target = dropTarget(
    current.kind === 'widget'
      ? '[data-field-drop-id], .card-row-widget'
      : `[data-card-${current.kind}]`,
    event.clientX,
    event.clientY,
  );
  const key = target && dragKey(target.element);
  if (key === `${current.kind}:${current.id}`) {
    current.valid = true;
    document.documentElement.dataset['dragCursor'] = 'grabbing';
    return;
  }
  if (target && current.target && current.target.key === key) {
    const { box } = target;
    const previous = current.target;
    const dx = box.x - previous.box.x;
    const dy = box.y - previous.box.y;
    const horizontal = Math.abs(dx) >= Math.abs(dy);
    const displacement = horizontal ? dx : dy;
    const direction = Math.sign(displacement);
    const midpoint = horizontal ? box.x + box.width / 2 : box.y + box.height / 2;
    const pointer = horizontal ? event.clientX : event.clientY;
    const previousPointer = horizontal ? previous.x : previous.y;
    // A tall item can cover the previous hit even beyond its new midpoint.
    // Continuing through that overlap must not reverse the swap.
    const previousHitPassedMidpoint =
      containsPoint(box, previous.x, previous.y) && direction * (previousPointer - midpoint) >= 0;
    if (
      Math.abs(displacement) < 0.5 ||
      direction * (pointer - midpoint) < -0.5 ||
      (previousHitPassedMidpoint && direction * (pointer - previousPointer) <= 0.5)
    ) {
      current.valid = true;
      document.documentElement.dataset['dragCursor'] = 'grabbing';
      return;
    }
  }
  // Targets describe the visible preview. A displaced widget keeps its ID when
  // it takes the origin slot, so every further exchange uses that live layout.
  const currentLayout = source.value;
  let next: LayoutDocument | undefined;
  if (current.kind === 'widget') {
    const node = target?.element;
    const widgetId = node?.dataset.widgetId;
    if (widgetId && widgetId !== currentLayout.main?.id) {
      next = swapCardWidgets(currentLayout, current.id, widgetId, capacity.value);
    }
    if (!next) {
      const group = dropTarget('[data-group-drop-id]', event.clientX, event.clientY)?.element
        .dataset.groupDropId;
      const row = dropTarget('[data-card-row]', event.clientX, event.clientY)?.element;
      if (group) {
        next = moveField(currentLayout, current.id, group);
      } else if (row?.dataset.cardRow && row.dataset.sectionId) {
        next = placeCardWidget(
          currentLayout,
          current.id,
          row.dataset.sectionId,
          row.dataset.cardRow,
          capacity.value,
        );
      }
    }
  } else {
    const node = target?.element;
    const id = node?.getAttribute(`data-card-${current.kind}`);
    if (id) {
      if (current.kind === 'row') next = swapCardRows(currentLayout, current.id, id);
      else if (current.kind === 'section') {
        const first = currentLayout.tabs?.find((section) => section.id === current.id);
        const second = currentLayout.tabs?.find((section) => section.id === id);
        if (first && second)
          next = {
            ...currentLayout,
            tabs: currentLayout.tabs?.map((section) =>
              section.id === first.id ? second : section.id === second.id ? first : section,
            ),
            cardTabs: currentLayout.cardTabs?.map((tab) => ({
              ...tab,
              sectionIds: swapIds(tab.sectionIds, first.id, second.id),
            })),
          };
      } else {
        const first = currentLayout.cardTabs?.find((tab) => tab.id === current.id);
        const second = currentLayout.cardTabs?.find((tab) => tab.id === id);
        if (first && second)
          next = {
            ...currentLayout,
            cardTabs: currentLayout.cardTabs?.map((tab) =>
              tab.id === first.id ? second : tab.id === second.id ? first : tab,
            ),
          };
      }
    }
  }
  document.documentElement.dataset['dragCursor'] = next ? 'grabbing' : 'not-allowed';
  current.valid = Boolean(next);
  if (next && next !== currentLayout) {
    const before = positions();
    if (target && key)
      current.target = { key, box: target.box, x: event.clientX, y: event.clientY };
    preview.value = next;
    void animate(before);
  }
}
function finishDrag(event?: PointerEvent) {
  const current = drag;
  if (!current) return;
  const before = positions();
  const card = root.value;
  const hit = event && card?.ownerDocument.elementFromPoint(event.clientX, event.clientY);
  if (hit && card?.contains(hit) && current.valid && current.ghost && preview.value)
    change(preview.value);
  drag = undefined;
  current.ghost?.remove();
  preview.value = undefined;
  dragging.value = undefined;
  delete document.documentElement.dataset['dragCursor'];
  setTimeout(() => window.removeEventListener('click', suppressDragClick, true), 0);
  void animate(before);
}
const previews = new Map<string, CollectionPreviewContext>();
provide(collectionPreviews, (id) => {
  let preview = previews.get(id);
  if (!preview) {
    preview = createCollectionPreview();
    previews.set(id, preview);
  }
  return preview;
});
const hosts = shallowReactive<Record<string, HTMLElement>>({});
function host(id: string, element: Element | ComponentPublicInstance | null) {
  if (element instanceof HTMLElement) hosts[id] = element;
  else delete hosts[id];
}
const placements = computed(() => {
  function collect(
    items: LayoutWidget[],
    section?: string,
    linear = false,
  ): { widget: LayoutWidget; section?: string; linear: boolean }[] {
    return items.flatMap((widget) =>
      widget.kind === 'field' && fields.value.has(widget.field!)
        ? [{ widget, section, linear }]
        : collect(widget.children ?? [], section, true),
    );
  }
  return [
    ...collect(source.value.main ? [source.value.main] : [], undefined, true),
    ...sections.value.flatMap((section) => collect(section.widgets, section.id)),
  ];
});
const companionHeights = shallowReactive<Record<string, number>>({});
const companions = new Map<string, { element: HTMLElement; observer: ResizeObserver }>();
let companionFrame = 0;
function measureCompanions() {
  cancelAnimationFrame(companionFrame);
  companionFrame = requestAnimationFrame(() => {
    const heights: Record<string, number> = {};
    for (const { element } of companions.values()) {
      const rowId = element.dataset.rowCompanion!;
      heights[rowId] = Math.max(heights[rowId] ?? 0, element.getBoundingClientRect().height);
    }
    for (const rowId of new Set([...Object.keys(companionHeights), ...Object.keys(heights)]))
      companionHeights[rowId] = heights[rowId] ?? 0;
  });
}
function companion(rowId: string, id: string, element: Element | ComponentPublicInstance | null) {
  if (companions.get(id)?.element === element) return;
  companions.get(id)?.observer.disconnect();
  companions.delete(id);
  if (!(element instanceof HTMLElement) || typeof ResizeObserver === 'undefined') {
    measureCompanions();
    return;
  }
  const observer = new ResizeObserver(measureCompanions);
  element.dataset.rowCompanion = rowId;
  companions.set(id, { element, observer });
  observer.observe(element);
}
let resizing:
  { id: string; start: number; last: number; units: number; original: LayoutDocument } | undefined;
let resizeFrame = 0;
function beginResize(event: PointerEvent, widget: LayoutWidget) {
  if (event.button !== 0) return;
  event.preventDefault();
  event.stopPropagation();
  resizing = {
    id: widget.id,
    start: event.clientX,
    last: event.clientX,
    units: cardWidgetUnits(widget),
    original: saved.value,
  };
  window.addEventListener('pointermove', resize);
  window.addEventListener('pointerup', endResize, { once: true });
  window.addEventListener('pointercancel', cancelResize, { once: true });
  window.addEventListener('blur', cancelResize);
  window.addEventListener('keydown', escapeResize, true);
}
function resize(event: PointerEvent) {
  if (!resizing) return;
  resizing.last = event.clientX;
  cancelAnimationFrame(resizeFrame);
  const current = resizing;
  resizeFrame = requestAnimationFrame(() => {
    if (resizing !== current) return;
    preview.value = resizeCardWidget(
      current.original,
      current.id,
      current.units + (event.clientX - current.start) / 160,
      capacity.value,
    );
  });
}
function endResize() {
  if (resizing && resizing.last !== resizing.start)
    change(
      resizeCardWidget(
        resizing.original,
        resizing.id,
        resizing.units + (resizing.last - resizing.start) / 160,
        capacity.value,
      ),
    );
  cancelAnimationFrame(resizeFrame);
  resizing = undefined;
  preview.value = undefined;
  window.removeEventListener('pointermove', resize);
  window.removeEventListener('pointerup', endResize);
  window.removeEventListener('pointercancel', cancelResize);
  window.removeEventListener('blur', cancelResize);
  window.removeEventListener('keydown', escapeResize, true);
}
function cancelResize() {
  resizing = undefined;
  preview.value = undefined;
  endResize();
}
function escapeResize(event: KeyboardEvent) {
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    cancelResize();
  }
}
function resizeKey(event: KeyboardEvent, widget: LayoutWidget) {
  const delta = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
  if (delta) {
    event.preventDefault();
    change(
      resizeCardWidget(source.value, widget.id, cardWidgetUnits(widget) + delta, capacity.value),
    );
  }
}
function labelWidth(id: string, width?: number) {
  const placement = placements.value.find((item) => item.widget.id === id)?.widget;
  const group =
    source.value.main?.id === id
      ? source.value.main
      : sections.value.flatMap((section) => section.widgets).find((item) => item.id === id);
  const widget = placement ?? group;
  if (widget) change(changeWidget(source.value, id, { ...widget, labelWidth: width }));
}
provide(widgetFieldDrag, {
  start(event, field) {
    beginDrag(event, 'widget', field.id);
  },
  startFlow(event, field) {
    beginDrag(event, 'widget', field.id);
  },
  keyboard(event, field, group) {
    const delta = event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : 0;
    if (!delta) return;
    const index = group.children?.findIndex((child) => child.id === field.id) ?? -1;
    if (index < 0 || index + delta < 0 || index + delta >= (group.children?.length ?? 0)) return;
    event.preventDefault();
    const next = moveField(
      source.value,
      field.id,
      group.id,
      group.children?.[index + (delta < 0 ? -1 : 2)]?.id,
    );
    if (next) change(next);
  },
});
onBeforeUnmount(() => {
  observer?.disconnect();
  companions.forEach((entry) => entry.observer.disconnect());
  cancelAnimationFrame(widthFrame);
  cancelAnimationFrame(companionFrame);
  cancelResize();
  dragPointer.cancel();
  animations.forEach((animation) => animation.cancel());
});
</script>

<template>
  <div
    ref="root"
    class="card-layout-v5"
    :data-variant="variant"
    :data-responsive="responsive"
    :data-presentation="presentation"
    :class="{ 'card-layout-v5--customize': customize }"
  >
    <WidgetCanvas
      v-if="source.main"
      class="card-layout-v5__main"
      :widgets="[source.main]"
      card
      natural-rows
      projection
      :fixed-id="source.main.id"
      :customize="customize"
      :dragging-id="dragging?.kind === 'widget' ? dragging.id : undefined"
      :selected="selected"
      :hidden-fields="hiddenFields"
      :reveal-fields="revealFields"
      @select="emit('select', $event)"
      @label-width="labelWidth"
      @change="change({ ...source, main: $event[0] })"
    >
      <template #default="{ widget }"
        ><div
          v-if="widget.kind === 'field'"
          :ref="(element) => host(widget.id, element)"
          class="record-flow-field"
          :data-presentation="presentation === 'mobile' ? 'stacked' : 'column'"
      /></template>
      <template #schedule><slot name="schedule" /></template
      ><template #image><slot name="image" /></template
      ><template #title><slot name="title" /></template
      ><template #main-footer><slot name="main-footer" /></template>
    </WidgetCanvas>
    <BoardTabs
      :items="
        tabs.map((tab, index) => ({
          id: tab.id,
          label: tab.titleKey
            ? labels.t(tab.titleKey)
            : tab.title || uiText('layoutsTabValue1', index + 1),
        }))
      "
      :model-value="activeTab"
      :label="uiText('layoutsRecordCardTabs')"
      :customize="customize"
      :editable-ids="tabs.map((tab) => tab.id)"
      :authoring-controls="cardControls"
      :start-drag="customize ? (event, id) => beginDrag(event, 'tab', id) : undefined"
      :dragging-id="dragging?.kind === 'tab' ? dragging.id : undefined"
      @update:model-value="selectTab"
    >
      <template v-if="customize" #actions
        ><UDropdownMenu :items="serviceMenu"
          ><UButton
            icon="i-tabler-list-details"
            variant="ghost"
            color="neutral"
            :aria-label="uiText('layoutsCardSectionsOnThisTab')" /></UDropdownMenu
        ><UButton
          icon="i-tabler-plus"
          variant="ghost"
          color="neutral"
          :aria-label="uiText('layoutsAddTab')"
          @click="cardControls.addTab"
      /></template>
    </BoardTabs>
    <template v-for="(section, index) in sections" :key="section.id">
      <section
        v-show="visibleSections.includes(section.id) && showSection(section)"
        class="card-layout-v5__section"
        :class="{
          'card-layout-drag-placeholder':
            dragging?.kind === 'section' && dragging.id === section.id,
        }"
        :data-card-section="section.id"
      >
        <div class="card-layout-v5__section-heading">
          <UInput
            v-if="renamingSection === section.id"
            v-model="sectionName"
            autofocus
            :aria-label="uiText('layoutsSectionName')"
            @keydown.enter.prevent="finishSectionRename"
            @keydown.esc.prevent="renamingSection = undefined"
            @blur="finishSectionRename"
          />
          <RecordSectionSummary
            v-else
            :expanded="customize || isExpanded(section.id)"
            :aria-controls="`${sectionPrefix}-${section.id}`"
            :count="sectionCounts?.[section.id]"
            @click="!customize && toggleSection(section.id)"
            >{{ title(section, index) }}</RecordSectionSummary
          >
          <div
            v-show="sectionActive(section.id) && !customize"
            :ref="(element) => setRelatedToolbar(section.id, element)"
            class="card-layout-v5__related-toolbar"
          />
          <UButton
            color="neutral"
            variant="link"
            size="sm"
            :ui="{ base: 'p-0 focus-visible:outline-1' }"
            v-if="customize"
            type="button"
            class="card-layout-v5__section-drag"
            :aria-label="uiText('layoutsMoveSectionValue1', title(section, index))"
            @pointerdown="beginDrag($event, 'section', section.id)"
          >
            <AppIcon name="grip-vertical" :size="14" />
          </UButton>
          <UDropdownMenu
            v-if="customize"
            :content="{ onCloseAutoFocus: beginSectionRename }"
            :items="[
              {
                label: labels.t('sectionSettings'),
                icon: 'i-tabler-settings',
                onSelect: () => openSectionSettings(section),
              },
              {
                label: uiText('layoutsRename'),
                icon: 'i-tabler-pencil',
                onSelect: () => {
                  pendingRename = section;
                },
              },
              ...(controls?.chooseSectionFields
                ? [
                    {
                      label: labels.t('fieldPickerChoose'),
                      icon: 'i-tabler-list-check',
                      onSelect: () => controls?.chooseSectionFields?.(section.id),
                    },
                  ]
                : []),
              ...sectionPlacements(section),
              {
                label: uiText('layoutsAddEmptyRow'),
                icon: 'i-tabler-row-insert-bottom',
                onSelect: () => change(appendCardRow(source, section.id)),
              },
              ...emptyRowActions(section),
              ...tabs
                .filter((tab) => !tab.sectionIds.includes(section.id))
                .map((tab) => ({
                  label: uiText(
                    'layoutsToTabValue1',
                    tab.titleKey ? labels.t(tab.titleKey) : tab.title,
                  ),
                  icon: 'i-tabler-arrow-right',
                  onSelect: () =>
                    change({
                      ...source,
                      cardTabs: tabs.map((item) => ({
                        ...item,
                        sectionIds:
                          item.id === tab.id
                            ? [...item.sectionIds, section.id]
                            : item.sectionIds.filter((id) => id !== section.id),
                      })),
                    }),
                })),
              {
                label: uiText('layoutsDeleteSection'),
                icon: 'i-tabler-trash',
                disabled: sections.length < 2,
                onSelect: () => controls?.removeTab?.(section.id),
              },
            ]"
          >
            <UButton
              class="card-layout-v5__section-menu"
              icon="i-tabler-dots"
              variant="ghost"
              color="neutral"
              :aria-label="uiText('layoutsMenuForSectionValue1', title(section, index))"
            />
          </UDropdownMenu>
        </div>
        <div
          v-show="sectionActive(section.id)"
          :id="`${sectionPrefix}-${section.id}`"
          :aria-label="title(section, index)"
          role="region"
        >
          <slot
            v-if="$slots[`section-${section.id}`]"
            :name="`section-${section.id}`"
            :active="sectionActive(section.id)"
          />
          <template v-else>
            <div
              v-for="(row, rowIndex) in section.rows"
              :key="row.id"
              v-show="customize || widgets(section, row).length"
              class="card-layout-row-v5"
              :class="{
                'card-layout-row-v5--empty': !row.widgetIds.length,
                'card-layout-drag-placeholder': dragging?.kind === 'row' && dragging.id === row.id,
              }"
              :data-card-row="row.id"
              :data-section-id="section.id"
            >
              <div v-if="customize" class="card-layout-row-v5__tools">
                <UButton
                  color="neutral"
                  variant="link"
                  size="sm"
                  :ui="{ base: 'p-0 focus-visible:outline-1' }"
                  type="button"
                  class="card-layout-row-v5__drag"
                  :aria-label="uiText('layoutsMoveRowValue1', rowIndex + 1)"
                  @pointerdown="beginDrag($event, 'row', row.id)"
                >
                  <AppIcon name="grip-vertical" :size="16" />
                </UButton>
              </div>
              <div v-if="customize && !row.widgetIds.length" class="card-layout-row-v5__empty">
                {{ uiText('layoutsDragAFieldHereOrAddOne') }}
              </div>
              <div
                v-for="widget in widgets(section, row)"
                :key="widget.id"
                class="card-row-widget"
                :class="{
                  'card-row-widget--selected': customize && selected === widget.id,
                  'card-layout-drag-placeholder':
                    dragging?.kind === 'widget' && dragging.id === widget.id,
                }"
                :data-widget-id="widget.id"
                :data-widget-kind="widget.kind"
                :style="{ '--card-widget-width': `${cardWidgetUnits(widget) * 160}px` }"
                @click="customize && emit('select', widget.id)"
                @pointerdown="beginWidgetFromSpace($event, widget)"
                @dblclick="configureField($event, widget)"
              >
                <div
                  v-if="widget.kind === 'group' || widget.kind === 'analytics'"
                  :ref="(element) => companion(row.id, widget.id, element)"
                >
                  <WidgetCanvas
                    v-if="widget.kind === 'group'"
                    :widgets="[widget]"
                    card
                    natural-rows
                    projection
                    :customize="customize"
                    :dragging-id="dragging?.kind === 'widget' ? dragging.id : undefined"
                    :selected="selected"
                    :hidden-fields="hiddenFields"
                    :reveal-fields="revealFields"
                    @select="emit('select', $event)"
                    @label-width="labelWidth"
                    @change="change(changeWidget(source, widget.id, $event[0]))"
                  >
                    <template #default="{ widget: child }"
                      ><div
                        v-if="child.kind === 'field'"
                        :ref="(element) => host(child.id, element)"
                        class="record-flow-field"
                        :data-presentation="presentation === 'mobile' ? 'stacked' : 'column'"
                    /></template>
                  </WidgetCanvas>
                  <div
                    v-else
                    class="card-row-analytics"
                    :style="{ height: `${Math.max(1, widget.height) * 68}px` }"
                  >
                    <ViewActivityScope :active="sectionActive(section.id)"
                      ><slot name="analytics" :widget="widget"
                    /></ViewActivityScope>
                  </div>
                </div>
                <WidgetSurface
                  v-else-if="widget.kind === 'field'"
                  :widget-id="widget.id"
                  :max-rows="5"
                  :match-height="responsive === 'authored' ? companionHeights[row.id] : undefined"
                  :customize="customize"
                  ><div
                    :ref="(element) => host(widget.id, element)"
                    class="record-widget-field"
                    :data-presentation="presentation === 'mobile' ? 'stacked' : 'grid'"
                /></WidgetSurface>
                <ViewActivityScope
                  v-else-if="widget.kind === 'relation'"
                  :active="sectionActive(section.id)"
                  ><slot
                    name="relation"
                    :widget="widget"
                    :height="responsive === 'authored' ? companionHeights[row.id] : undefined"
                /></ViewActivityScope>
                <slot v-else name="actions" />
                <template v-if="customize">
                  <UButton
                    color="neutral"
                    variant="link"
                    size="sm"
                    :ui="{ base: 'p-0 focus-visible:outline-1' }"
                    v-if="widget.kind !== 'field'"
                    type="button"
                    class="card-row-widget__drag"
                    :aria-label="
                      uiText('layoutsMoveWidgetValue1', widget.field ?? widget.title ?? '')
                    "
                    @pointerdown="beginDrag($event, 'widget', widget.id)"
                  >
                    <AppIcon name="grip-vertical" :size="14" />
                  </UButton>
                  <UDropdownMenu
                    v-if="widget.kind !== 'group'"
                    :items="[
                      {
                        label: labels.t('widgetSettings'),
                        icon: 'i-tabler-settings',
                        onSelect: () => {
                          emit('select', widget.id);
                          controls?.addFields?.(widget.id);
                        },
                      },
                      ...(widget.kind === 'relation' && controls?.addFields
                        ? [
                            {
                              label: labels.t('fieldSelectionSettings'),
                              icon: 'i-tabler-list-check',
                              onSelect: () => controls?.addFields?.(widget.id, true),
                            },
                          ]
                        : []),
                      {
                        label: uiText('layoutsDeleteWidget'),
                        icon: 'i-tabler-trash',
                        onSelect: () => controls?.removeWidget?.(widget.id),
                      },
                    ]"
                    ><UButton
                      class="card-row-widget__menu"
                      icon="i-tabler-dots"
                      variant="ghost"
                      color="neutral"
                      size="xs"
                      :aria-label="
                        uiText('layoutsMenuForWidgetValue1', widget.field ?? widget.title ?? '')
                      "
                  /></UDropdownMenu>
                  <UButton
                    color="neutral"
                    variant="link"
                    size="sm"
                    :ui="{ base: 'p-0 focus-visible:outline-1' }"
                    type="button"
                    class="card-row-widget__resize"
                    :aria-label="
                      widget.field || widget.title
                        ? uiText('layoutsChangeWidthOfValue1', widget.field ?? widget.title)
                        : uiText('layoutsChangeWidgetWidth')
                    "
                    :title="`${cardWidgetUnits(widget) * 160} px`"
                    @pointerdown="beginResize($event, widget)"
                    @keydown="resizeKey($event, widget)"
                  />
                </template>
              </div>
            </div>
          </template>
        </div>
      </section>
    </template>
    <UButton
      v-if="customize"
      icon="i-tabler-plus"
      color="neutral"
      variant="outline"
      @click="addSection()"
      >{{ uiText('layoutsAddSection') }}</UButton
    >
    <slot name="body-footer" :services="active?.services ?? []" />
    <div hidden>
      <template v-for="placement in placements" :key="`${variant}:${placement.widget.id}`"
        ><Teleport
          :disabled="!hosts[placement.widget.id]"
          :to="hosts[placement.widget.id] ?? 'body'"
          ><FieldPlacementScope
            :widget="{
              ...placement.widget,
              labelPosition:
                placement.linear && presentation !== 'mobile'
                  ? (placement.widget.labelPosition ?? 'left')
                  : 'top',
            }"
            ><CollectionPreviewScope :widget-id="placement.widget.id"
              ><ViewActivityScope
                :active="
                  (!placement.section || sectionActive(placement.section)) &&
                  !hiddenFields?.has(placement.widget.field!)
                "
                ><slot
                  :field="fields.get(placement.widget.field!)!"
                  :widget="placement.widget"
                  :presentation="
                    presentation === 'mobile' ? 'stacked' : placement.linear ? 'column' : 'grid'
                  " /></ViewActivityScope></CollectionPreviewScope></FieldPlacementScope></Teleport
      ></template>
    </div>
    <UModal
      v-if="sectionSettings"
      open
      :title="labels.t('sectionSettings')"
      @update:open="!$event && (sectionSettings = undefined)"
    >
      <template #body
        ><div class="space-y-4">
          <UFormField :label="labels.t('name')"
            ><UInput
              v-model="sectionSettings.name"
              class="w-full"
              :maxlength="200"
              autofocus
              @keydown.enter.prevent="applySectionSettings"
          /></UFormField>
          <UCheckbox
            v-model="sectionSettings.independentFields"
            :label="labels.t('sectionIndependentFields')"
          />
          <UCheckbox
            v-model="sectionSettings.expandedOnOpen"
            :label="labels.t('sectionExpandedOnOpen')"
          /></div
      ></template>
      <template #footer
        ><UButton color="neutral" variant="outline" @click="sectionSettings = undefined">{{
          labels.t('cancel')
        }}</UButton
        ><UButton :disabled="!sectionSettings.name.trim()" @click="applySectionSettings">{{
          labels.t('apply')
        }}</UButton></template
      >
    </UModal>
  </div>
</template>
