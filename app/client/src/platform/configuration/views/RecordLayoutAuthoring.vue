<script setup lang="ts">
import UFormField from '@nuxt/ui/components/FormField.vue';
import { LocalizedError } from '@core/i18n/localized-error';
import { schedulePlacementLayout } from '@core/records/record-detail-layout';
import { groupedScheduleField, scheduleColumn } from '@core/records/record-schedule';
import { translateUi, useUiText } from '@core/i18n/ui-text';

import { computed, onMounted, ref, shallowRef, watch } from 'vue';
import SearchableFieldChecklist from '@core/records/views/SearchableFieldChecklist.vue';
import { useRelatedDisplayFields } from '@core/relations/related-display-fields';
import UModal from '@nuxt/ui/components/Modal.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import LocalSearch from '@core/ui/LocalSearch.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import UCheckbox from '@nuxt/ui/components/Checkbox.vue';
import { useConfigurationDraft } from '../application/use-configuration-draft';
import { cloneJson, type ConfigurationBundle, type FieldSource } from '../application/contracts';
import { setEntityImage, type ImageMode } from '../application/source-operations';
import ContextConfigurationDialog from './ContextConfigurationDialog.vue';
import type { ContextConfigurationRequest } from '../application/context-configuration';
import FieldDialog from './FieldDialog.vue';
import RelatedViewSettings from './RelatedViewSettings.vue';
import MiniTableSettings from './MiniTableSettings.vue';
import AnalyticsWidgetSettings from '@core/analytics/AnalyticsWidgetSettings.vue';
import { relationWidgetTitleHidden, type RelationView } from '@core/layouts/widget-contracts';
import { saveTaskTemplateLayout } from '@core/layouts/task-field-scopes';
import { layoutSchema, type LayoutDocument } from '@core/layouts/contracts';
import {
  selectCardVariant,
  updateCardVariant,
  updateSectionFields,
  cardCapacity,
  cardWidgetUnits,
  cardWidgetMinimum,
  appendCardRow,
  type CardVariant,
} from '@core/layouts/card-layout';
import {
  cardTitleLayout,
  migrateRecordLayout,
  defaultWidgetHeight,
} from '@core/layouts/widget-layout';
import { auditProperty, layoutDescriptors } from '@core/layouts/record-layout';
import { type LayoutWidget, widgetFields } from '@core/layouts/widget-contracts';
import { findWidget, changeWidget, moveField, moveWidget } from '@core/layouts/widget-authoring';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import { useLabels } from '@core/i18n/use-labels';
import ConfirmDialog from '@core/ui/ConfirmDialog.vue';
import ErrorState from '@core/ui/ErrorState.vue';
const uiText = useUiText();
const props = defineProps<{
  metadata: ObjectDescriptor;
  layout: LayoutDocument;
  selected?: string;
  activeSection?: string;
  compact?: boolean;
  variant?: CardVariant;
  taskTemplate?: string;
  taskBoardId?: string;
  baseLayout?: LayoutDocument;
  fixedFields?: ReadonlySet<string>;
}>();
const emit = defineEmits<{
  'update:layout': [layout: LayoutDocument];
  'update:activeSection': [id: string];
  close: [];
}>();
const placementLayout = computed(() => schedulePlacementLayout(props.layout, props.metadata));
const editorLayout = computed(() =>
  selectCardVariant(placementLayout.value, props.variant ?? 'standard'),
);
function emitLayout(next: LayoutDocument) {
  emit(
    'update:layout',
    updateCardVariant(placementLayout.value, next, props.variant ?? 'standard'),
  );
}
const labels = useLabels();
const headerTarget = ref<HTMLElement | null>(null);
onMounted(() => {
  headerTarget.value = document.getElementById('app-header-actions');
});
const configuration = useConfigurationDraft();
const baseline = computed(() => {
  const bundle = configuration.bundle.value;
  const revision = configuration.revision.value;
  return bundle && revision ? { bundle, revision } : undefined;
});
void configuration.beginLayoutEditing();
const fieldSettingsOpen = ref(false);
const fieldSaving = ref(false);
const newFieldScope = ref('all');
const scopeChoices = computed(() => [
  { label: translateUi('settingsAllTasks'), value: 'all' },
  ...(props.taskTemplate
    ? [{ label: translateUi('settingsThisList'), value: props.taskTemplate }]
    : []),
  ...(props.taskBoardId
    ? [{ label: translateUi('settingsThisBoard'), value: `board:${props.taskBoardId}` }]
    : []),
]);
const entity = computed(() =>
  baseline.value?.bundle.entities.find((item) => item.key === props.metadata.key),
);
function scopeFor(key: string): string | undefined {
  if (
    !props.taskTemplate ||
    props.fixedFields?.has(key) ||
    !props.metadata.fields.some((field) => field.key === key)
  )
    return;
  const explicit = editorLayout.value.taskFieldScopes?.[key];
  if (explicit) return explicit;
  const detail = baseline.value?.bundle.layouts.find(
    (item) => item.entity === 'Task' && item.kind === 'detail',
  );
  const template =
    detail &&
    selectCardVariant(detail, props.variant ?? 'standard').taskListTemplates?.[props.taskTemplate];
  return template?.some((item) => item.field === key) ? props.taskTemplate : 'all';
}
const contextRequest = ref<ContextConfigurationRequest>();
function configureObject() {
  contextRequest.value = { kind: 'object', objectKey: props.metadata.key };
}
function configureRelation(key?: string) {
  contextRequest.value = { kind: 'relation', objectKey: props.metadata.key, key, create: !key };
}
function editField(key: string) {
  contextRequest.value = { kind: 'field', objectKey: props.metadata.key, key, layoutField: true };
}
function createField() {
  if (!entity.value || !baseline.value || fieldSaving.value) return;
  newFieldScope.value = 'all';
  fieldSettingsOpen.value = true;
}
async function saveField(
  key: string,
  field: FieldSource,
  label: string,
  options?: { unique?: boolean },
): Promise<void> {
  if (
    !configuration.layoutEditing.value ||
    !baseline.value ||
    busy.value ||
    configuration.busy.value
  )
    throw new LocalizedError('settingsConfigurationIsNotReadyToSave');
  if (
    props.taskTemplate &&
    newFieldScope.value !== 'all' &&
    (field.required || field.rules?.required)
  )
    throw new LocalizedError('settingsARequiredFieldMustBeAvailableOn');
  const { bundle, revision } = baseline.value;
  const exact = labels.locale.value;
  const base = exact.split('-')[0] ?? exact;
  const locale = bundle.translations[exact] ? exact : bundle.translations[base] ? base : exact;
  fieldSaving.value = true;
  const pendingGroup = panelMode.value === 'create' && pickerKind.value === 'group';
  try {
    const placement = pendingGroup ? editorLayout.value : layoutWithWidget(key);
    if (!placement) throw new LocalizedError('settingsSelectTheBlockWhereTheFieldShould');
    const next = props.taskTemplate
      ? {
          ...placement,
          taskFieldScopes: { ...placement.taskFieldScopes, [key]: newFieldScope.value },
        }
      : placement;
    layoutSchema.parse(updateCardVariant(placementLayout.value, next, props.variant ?? 'standard'));
    await configuration.saveField(props.metadata.key, key, field, label, locale, {
      ...options,
      revision,
      layoutField: true,
    });
    fieldSaving.value = false;
    if (next !== editorLayout.value) emitLayout(next);
    if (pendingGroup) pickField(key, true);
  } finally {
    fieldSaving.value = false;
  }
}
async function setImageMode(mode: ImageMode) {
  if (!baseline.value || busy.value || fieldSaving.value) return;
  busy.value = true;
  error.value = undefined;
  try {
    const next = setEntityImage(baseline.value.bundle, props.metadata.key, mode);
    if (!(await configuration.save(next, baseline.value.revision, { restoreOnFailure: true }))) {
      error.value =
        configuration.saveError.value || new LocalizedError('settingsCouldNotChangeImage');
      return;
    }
  } catch (cause) {
    error.value = cause;
  } finally {
    busy.value = false;
  }
}
const busy = ref(false);
const error = shallowRef<unknown>();
const removeTab = ref<string>();
const query = ref('');
function layoutSource(layout: LayoutDocument): LayoutDocument {
  const source = cloneJson(
    cardTitleLayout(schedulePlacementLayout(layout, props.metadata), props.metadata.titleField),
  );
  // Projection revisions belong to the read envelope, not the authoring source.
  for (const document of [source, ...(source.legacyLayouts ?? [])]) {
    delete document.revision;
    delete document.policyRevision;
  }
  return source;
}
type PickerKind = 'field' | 'group' | 'relation' | 'analytics';
const pickerTitles: Record<PickerKind, string> = {
  get field() {
    return translateUi('addField');
  },
  get group() {
    return translateUi('layoutsAddFieldGroup');
  },
  get relation() {
    return translateUi('settingsAddToManyRelation');
  },
  get analytics() {
    return translateUi('layoutsAddAnalytics');
  },
};
const pickerKind = ref<PickerKind>('field');
const panelMode = ref<'create' | 'settings'>('create');
const groupTitle = ref('');
const relatedField = ref('');
const relatedSpec = ref<RelationView>({ views: ['table'], allowAdd: true });
const relatedChoices = computed(() =>
  props.metadata.relations
    .filter(
      (item) =>
        item.cardinality === 'many' &&
        !item.sharedTags &&
        !item.relatedObjects.includes('Tag') &&
        !tabs.value.some((tab) =>
          tab.widgets.some((widget) => widget.kind === 'relation' && widget.field === item.field),
        ),
    )
    .map((item) => ({ value: item.field, label: labels.field(props.metadata.key, item.field) })),
);
function relatedTarget(field?: string) {
  return props.metadata.relations.find((item) => item.field === field)?.relatedObjects[0] ?? '';
}
function addRelated() {
  if (!relatedField.value || !currentSection.value) return;
  const widget: LayoutWidget = {
    id: `widget-${crypto.randomUUID()}`,
    kind: 'relation',
    field: relatedField.value,
    x: 0,
    y: 0,
    width: 12,
    height: 4,
    widthUnits: 4,
    view: relatedSpec.value,
  };
  emitLayout(placeNewWidget(editorLayout.value, widget, currentSection.value.id));
  emit('update:activeSection', currentSection.value.id);
  pickerOpen.value = false;
}
const pickedFields = ref<string[]>([]);
const destination = ref('left');
const pickerOpen = defineModel<boolean>('panelOpen', { default: false });
function openWidgetPicker(region: string, kind: PickerKind = 'field') {
  panelMode.value = 'create';
  pickerKind.value = kind;
  groupTitle.value = '';
  relatedField.value = '';
  relatedSpec.value = { views: ['table'], allowAdd: true };
  pickedFields.value = [];
  query.value = '';
  destination.value = region;
  const section = region.split(':')[0]!;
  if (section !== 'left') emit('update:activeSection', section);
  pickerOpen.value = true;
}
function openFieldPicker(choose = false) {
  panelMode.value = 'settings';
  query.value = '';
  pickerKind.value = 'field';
  if (choose && selected.value?.kind === 'relation') {
    relationFieldArea.value = relationAreas.value[0]?.value ?? 'tableFields';
    fieldDialog.value = true;
  } else if (choose) chooseFields();
  else pickerOpen.value = true;
}
if (props.taskTemplate && pickerOpen.value) panelMode.value = 'settings';
const tabs = computed(() => editorLayout.value.tabs ?? []);
const selected = computed(() => findWidget(editorLayout.value, props.selected));
const selectedInRow = computed(() =>
  tabs.value.some((section) => section.widgets.some((widget) => widget.id === selected.value?.id)),
);
const currentSection = computed(
  () =>
    tabs.value.find(
      (tab) =>
        tab.id ===
        (panelMode.value === 'create' ? destination.value.split(':')[0] : props.activeSection),
    ) ?? tabs.value[0],
);
const groups = computed(() => {
  function collect(items: readonly LayoutWidget[]): LayoutWidget[] {
    return items.flatMap((item) =>
      item.kind === 'group' ? [item, ...collect(item.children ?? [])] : [],
    );
  }
  return collect([
    ...(editorLayout.value.main ? [editorLayout.value.main] : []),
    ...(editorLayout.value.leftWidgets ?? []),
    ...tabs.value.flatMap((tab) => tab.widgets),
  ]);
});
const transferTargets = computed(() => [
  { value: 'left', label: translateUi('settingsMainPanel') },
  ...tabs.value.map((tab, index) => ({
    value: tab.id,
    label: tab.titleKey
      ? labels.t(tab.titleKey)
      : tab.title || translateUi('layoutsSectionValue1', index + 1),
  })),
  ...(selected.value?.kind === 'field'
    ? groups.value.map((group) => ({
        value: group.id,
        label:
          group.id === editorLayout.value.main?.id
            ? translateUi('settingsMainBlock')
            : group.title || translateUi('settingsFieldGroup'),
      }))
    : []),
]);
const sectionWidgets = computed(() => {
  if (panelMode.value === 'settings' && selected.value) {
    const contains = (items: readonly LayoutWidget[]): boolean =>
      items.some((item) => item.id === selected.value!.id || contains(item.children ?? []));
    if (editorLayout.value.main && contains([editorLayout.value.main]))
      return [editorLayout.value.main];
    const section = tabs.value.find((item) => contains(item.widgets));
    if (section) return section.widgets;
    if (contains(editorLayout.value.leftWidgets ?? [])) return editorLayout.value.leftWidgets ?? [];
  }
  return destination.value === 'left'
    ? (editorLayout.value.leftWidgets ?? [])
    : (currentSection.value?.widgets ?? []);
});
const placedFields = computed(
  () => new Set(widgetFields(sectionWidgets.value).map((key) => auditProperty(key) ?? key)),
);
const placeableFields = computed(() =>
  layoutDescriptors(
    props.metadata.fields.filter(
      (field) =>
        (field.key !== props.metadata.titleField ||
          (editorLayout.value.formatVersion === 5 &&
            (fieldSectionId.value ||
              !sectionWidgets.value.some(
                (widget) => widget.id === editorLayout.value.main?.id,
              )))) &&
        (field.key === scheduleColumn(props.metadata) ||
          !(field.schedulePart && groupedScheduleField(props.metadata, field.key))) &&
        !props.fixedFields?.has(field.key) &&
        !['status', 'model'].includes(String(field.config.pipelineRole)) &&
        !props.metadata.relations.some(
          (relation) => relation.field === field.key && relation.sharedTags,
        ),
    ),
  ).filter(
    (field) =>
      !field.key.startsWith('$') &&
      (field.presentation.layoutEditor || field.key === scheduleColumn(props.metadata)),
  ),
);
const palette = computed(() =>
  placeableFields.value.filter(
    (field) =>
      (!placedFields.value.has(field.key) ||
        (panelMode.value === 'settings' &&
          selected.value?.children?.some((item) => item.field === field.key))) &&
      (pickerKind.value !== 'relation' || ['relation', 'relation_many'].includes(field.type)) &&
      labels
        .field(props.metadata.key, field.key)
        .toLocaleLowerCase()
        .includes(query.value.toLocaleLowerCase()),
  ),
);
function update(patch: Partial<LayoutDocument>) {
  emitLayout({ ...editorLayout.value, ...patch });
}
function fieldPlacement(key: string): LayoutWidget | undefined {
  function find(items: readonly LayoutWidget[]): LayoutWidget | undefined {
    for (const item of items) {
      if (item.field === key) return item;
      const child = find(item.children ?? []);
      if (child) return child;
    }
  }
  return find(sectionWidgets.value);
}
function replace(widget: LayoutWidget) {
  emitLayout(changeWidget(editorLayout.value, widget.id, widget));
}
function updateMiniTable(bundle: ConfigurationBundle, widget: LayoutWidget) {
  let layout = updateCardVariant(
    placementLayout.value,
    changeWidget(editorLayout.value, widget.id, widget),
    props.variant ?? 'standard',
  );
  const own = bundle.layouts.find(
    (item) => item.entity === props.metadata.key && item.kind === 'detail',
  );
  if (own)
    layout = {
      ...layout,
      ...(own.miniTableDefaults ? { miniTableDefaults: own.miniTableDefaults } : {}),
      ...(own.miniTablePresets ? { miniTablePresets: own.miniTablePresets } : {}),
    };
  configuration.change(withLayout(bundle, layoutSource(layout)));
  emit('update:layout', layout);
}
function acceptAnalytics(widget: LayoutWidget) {
  if (panelMode.value === 'settings') replace(widget);
  else if (currentSection.value)
    emitLayout(
      placeNewWidget(editorLayout.value, { ...widget, widthUnits: 4 }, currentSection.value.id),
    );
  pickerOpen.value = false;
}
function placeNewWidget(
  layout: LayoutDocument,
  widget: LayoutWidget,
  sectionId: string,
): LayoutDocument {
  let next = layout;
  const rowId = destination.value.split(':')[1];
  const section = next.tabs?.find((item) => item.id === sectionId);
  let row = section?.rows?.find((item) => item.id === rowId);
  const capacity = cardCapacity(props.variant ?? 'standard');
  const occupied = (row?.widgetIds ?? []).reduce(
    (sum, id) => sum + cardWidgetUnits(section!.widgets.find((item) => item.id === id)!),
    0,
  );
  if (!row || row.widgetIds.length >= 4 || capacity - occupied < cardWidgetMinimum(widget)) {
    next = appendCardRow(next, sectionId);
    row = next.tabs?.find((item) => item.id === sectionId)?.rows?.at(-1);
  }
  if (!row) return layout;
  const used = row === section?.rows?.find((item) => item.id === rowId) ? occupied : 0;
  const placed = { ...widget, widthUnits: Math.min(cardWidgetUnits(widget), capacity - used) };
  return {
    ...next,
    tabs: next.tabs?.map((item) =>
      item.id === sectionId
        ? {
            ...item,
            widgets: [...item.widgets, placed],
            rows: item.rows?.map((item) =>
              item.id === row!.id ? { ...item, widgetIds: [...item.widgetIds, widget.id] } : item,
            ),
          }
        : item,
    ),
  };
}
function pickField(key: string, checked: boolean | 'indeterminate') {
  pickedFields.value =
    checked === true
      ? [...pickedFields.value, key]
      : pickedFields.value.filter((item) => item !== key);
}
const relatedOptions = useRelatedDisplayFields(() => props.metadata);
const fieldDialog = ref(false);
const fieldSectionId = ref<string>();
const fieldSection = computed(() =>
  tabs.value.find((section) => section.id === fieldSectionId.value),
);
function chooseSectionFields(id: string) {
  const section = tabs.value.find((item) => item.id === id);
  if (!section) return;
  fieldSectionId.value = id;
  chosen.value = section.widgets.flatMap((widget) =>
    widget.kind === 'field' && widget.field ? [widget.field] : [],
  );
  fieldDialog.value = true;
}
watch(fieldDialog, (open) => {
  if (!open) fieldSectionId.value = undefined;
});

const relationFieldArea = ref<'mini' | 'tableFields' | 'cardFields'>('mini');
const selectedView = computed<RelationView>(
  () => selected.value?.view ?? { views: ['table', 'kanban', 'calendar'] },
);
const relationAreas = computed(() => {
  const view = selectedView.value;
  return [
    ...((selected.value?.miniTable?.display ?? 'table') === 'table'
      ? [{ value: 'mini' as const, label: labels.t('relationMiniTableColumns') }]
      : []),
    { value: 'tableFields' as const, label: labels.t('relationPopupTableFields') },
    ...(view.views.includes('kanban')
      ? [{ value: 'cardFields' as const, label: labels.t('relationPopupCardFields') }]
      : []),
  ];
});
const chosen = ref<string[]>([]);
const currentGroup = computed(() =>
  panelMode.value === 'settings' && selected.value?.kind === 'group' ? selected.value : undefined,
);
const choices = computed(() => [
  ...palette.value.map((field) => ({
    key: field.key,
    label:
      field.key === scheduleColumn(props.metadata)
        ? labels.t('recordSchedule')
        : labels.field(props.metadata.key, field.key),
  })),
  ...relatedOptions.value.filter(
    (option) =>
      !placedFields.value.has(option.key) ||
      currentGroup.value?.children?.some((child) => child.field === option.key),
  ),
]);
const sectionChoices = computed(() => {
  const nested = new Set(
    widgetFields((fieldSection.value?.widgets ?? []).filter((widget) => widget.kind !== 'field')),
  );
  return [
    ...placeableFields.value
      .filter((field) => field.api.read && !field.hidden)
      .map((field) => ({
        key: field.key,
        label:
          field.key === scheduleColumn(props.metadata)
            ? labels.t('recordSchedule')
            : labels.field(props.metadata.key, field.key),
      })),
    ...relatedOptions.value,
  ].filter((field) => !nested.has(field.key));
});
function chooseFields() {
  if (currentGroup.value && !props.taskTemplate) pickerOpen.value = false;
  chosen.value = currentGroup.value
    ? (currentGroup.value.children ?? []).flatMap((widget) =>
        widget.kind === 'field' && widget.field ? [widget.field] : [],
      )
    : [...pickedFields.value];
  fieldDialog.value = true;
}
function previewFields(keys: string[]) {
  chosen.value = keys;
  if (fieldSectionId.value) {
    emit(
      'update:layout',
      updateSectionFields(
        placementLayout.value,
        fieldSectionId.value,
        props.variant ?? 'standard',
        keys,
      ),
    );
    return;
  }
  const group = currentGroup.value;
  if (group) {
    const available = new Set(choices.value.map((option) => option.key));
    const selectedKeys = new Set(chosen.value);
    const children = (group.children ?? []).filter(
      (item) => !item.field || !available.has(item.field) || selectedKeys.has(item.field),
    );
    let y = Math.max(0, ...children.map((item) => item.y + item.height));
    for (const key of chosen.value) {
      if (!available.has(key) || children.some((item) => item.field === key)) continue;
      children.push({
        id: `widget-${crypto.randomUUID()}`,
        kind: 'field',
        field: key,
        x: 0,
        y,
        width: 12,
        height: 0.5,
      });
      y += 0.5;
    }
    replace({ ...group, children });
  } else pickedFields.value = [...chosen.value];
}
function reorderField(group: LayoutWidget, id: string, delta: number) {
  const items = group.children ?? [];
  const index = items.findIndex((item) => item.id === id);
  if (index < 0 || index + delta < 0 || index + delta >= items.length) return;
  const result = moveField(
    editorLayout.value,
    id,
    group.id,
    delta < 0 ? items[index - 1]?.id : items[index + 2]?.id,
  );
  if (result) emitLayout(result);
}
function add(field?: string, kind: LayoutWidget['kind'] = 'field') {
  const layout = layoutWithWidget(field, kind);
  if (layout) {
    emitLayout(layout);
    pickerOpen.value = false;
  }
}
function layoutWithWidget(field?: string, kind: LayoutWidget['kind'] = 'field') {
  const group =
    panelMode.value === 'settings' && kind === 'field' && selected.value?.kind === 'group'
      ? selected.value
      : undefined;
  if (!group && !currentSection.value) return;
  const items =
    group?.children ??
    (destination.value === 'left'
      ? (editorLayout.value.leftWidgets ?? [])
      : (currentSection.value?.widgets ?? []));
  const y = Math.max(0, ...items.map((widget) => widget.y + widget.height));
  const descriptor = props.metadata.fields.find((item) => item.key === field);
  const existing = field ? fieldPlacement(field) : undefined;
  if (existing && group) return moveField(editorLayout.value, existing.id, group.id);
  if (existing) return;
  const widget: LayoutWidget = {
    id: `widget-${crypto.randomUUID()}`,
    kind,
    x: 0,
    y,
    width: group ? 12 : 6,
    height: group ? 0.5 : kind === 'group' ? 3 : defaultWidgetHeight(descriptor),
    widthUnits: kind === 'group' ? 4 : 2,
    ...(field ? { field } : {}),
    ...(kind === 'group' ? { children: [] } : {}),
  };
  if (group) {
    const layout = changeWidget(editorLayout.value, group.id, {
      ...group,
      children: [...items, widget],
    });
    if (props.taskTemplate && field && descriptor && !layout.taskFieldScopes?.[field])
      layout.taskFieldScopes = { ...layout.taskFieldScopes, [field]: 'all' };
    return layout;
  }
  if (destination.value === 'left')
    return { ...editorLayout.value, leftWidgets: [...items, { ...widget, width: 12 }] };
  return placeNewWidget(editorLayout.value, widget, currentSection.value!.id);
}
function addGroup() {
  if (!currentSection.value) return;
  let next = editorLayout.value;
  let y = 0;
  const children = pickedFields.value.map((key) => {
    const existing = fieldPlacement(key);
    if (existing) next = changeWidget(next, existing.id);
    const item: LayoutWidget = {
      ...(existing ?? {
        id: `widget-${crypto.randomUUID()}`,
        kind: 'field',
        field: key,
        x: 0,
        y: 0,
        width: 12,
        height: 0.5,
      }),
      x: 0,
      y,
      width: 12,
      height: 0.5,
      labelPosition: 'left',
    };
    y += item.height;
    return item;
  });
  const group: LayoutWidget = {
    id: `widget-${crypto.randomUUID()}`,
    kind: 'group',
    ...(groupTitle.value.trim() ? { title: groupTitle.value.trim() } : {}),
    children,
    x: 0,
    y: 0,
    width: destination.value === 'left' ? 12 : 6,
    height: Math.min(100, Math.max(2, Math.ceil(y + 1))),
    widthUnits: 4,
  };
  if (destination.value === 'left')
    next = {
      ...next,
      leftWidgets: [
        ...(next.leftWidgets ?? []),
        {
          ...group,
          y: Math.max(0, ...(next.leftWidgets ?? []).map((item) => item.y + item.height)),
        },
      ],
    };
  else next = placeNewWidget(next, group, currentSection.value.id);
  pickedFields.value = [];
  emitLayout(next);
  emit('update:activeSection', currentSection.value.id);
  pickerOpen.value = false;
}
function addTab() {
  const id = `section-${crypto.randomUUID()}`;
  update({ tabs: [...tabs.value, { id, titleKey: 'layoutsNewSection', widgets: [] }] });
  emit('update:activeSection', id);
}
function deleteTab(id: string) {
  if (tabs.value.length <= 1) return;
  const remaining = tabs.value.filter((tab) => tab.id !== id);
  update({
    tabs: remaining,
    startTab: editorLayout.value.startTab === id ? remaining[0]!.id : editorLayout.value.startTab,
  });
  emit('update:activeSection', remaining[0]!.id);
  removeTab.value = undefined;
}
function sectionRemovedFromBoth(id: string) {
  return (
    props.layout.formatVersion === 5 &&
    tabs.value.some((section) => section.id === id && !section.independentFields)
  );
}
function requestRemoveTab(id: string) {
  const tab = tabs.value.find((item) => item.id === id);
  if (!tab || tabs.value.length <= 1) return;
  if (sectionRemovedFromBoth(id) || tab.widgets.length) removeTab.value = id;
  else deleteTab(id);
}
function reorderTab(id: string, before?: string) {
  if (id === before) return;
  const moved = tabs.value.find((tab) => tab.id === id);
  if (!moved) return;
  const rest = tabs.value.filter((tab) => tab.id !== id);
  rest.splice(
    before
      ? Math.max(
          0,
          rest.findIndex((tab) => tab.id === before),
        )
      : rest.length,
    0,
    moved,
  );
  update({ tabs: rest });
}
function removeWidget(id = selected.value?.id) {
  if (id && id !== editorLayout.value.main?.id) emitLayout(changeWidget(editorLayout.value, id));
}
function transfer(destination: string) {
  const widget = selected.value;
  if (!widget || widget.id === editorLayout.value.main?.id) return;
  const group = findWidget(editorLayout.value, destination);
  if (group?.kind === 'group' && widget.kind === 'field') {
    const result = moveField(editorLayout.value, widget.id, group.id);
    if (result) emitLayout(result);
    return;
  }
  const items =
    destination === 'left'
      ? editorLayout.value.leftWidgets
      : tabs.value.find((tab) => tab.id === destination)?.widgets;
  const next = moveWidget(editorLayout.value, widget.id, destination, {
    x: 0,
    y: Math.max(
      0,
      ...(items ?? []).filter((item) => item.id !== widget.id).map((item) => item.y + item.height),
    ),
  });
  if (next) {
    emitLayout(next);
    if (destination !== 'left') emit('update:activeSection', destination);
  }
}
function withLayout(source: ConfigurationBundle, layout: LayoutDocument): ConfigurationBundle {
  const bundle = { ...source };
  let published = layout;
  if (props.taskTemplate) {
    const sources = bundle.layouts.filter((item) => item.entity === props.metadata.key);
    const original = sources.find((item) => item.kind === 'detail') ?? props.baseLayout;
    const base = original
      ? migrateRecordLayout(original, sources, props.metadata.fields)
      : { ...layout, main: { ...layout.main!, children: [] } };
    const readable = new Set(
      layoutDescriptors(props.metadata.fields)
        .filter((item) => item.api.read)
        .map((item) => item.key),
    );
    relatedOptions.value.forEach((option) => readable.add(option.key));
    const variant = props.variant ?? 'standard';
    const edited = saveTaskTemplateLayout(
      selectCardVariant(layoutSource(base), variant),
      selectCardVariant(layout, variant),
      props.taskTemplate,
      props.taskBoardId,
      readable,
    );
    published = updateCardVariant(layoutSource(base), edited, variant);
  }
  bundle.layouts = [
    ...bundle.layouts.filter(
      (layout) => layout.entity !== props.metadata.key || layout.kind !== 'detail',
    ),
    published,
  ];
  return bundle;
}
watch(
  () => props.layout,
  (layout) => {
    if (!configuration.layoutEditing.value || !baseline.value || fieldSaving.value) return;
    configuration.change(withLayout(baseline.value.bundle, layoutSource(layout)));
  },
  { flush: 'sync' },
);
defineExpose({
  setRelatedView(id: string, view: RelationView) {
    const widget = findWidget(editorLayout.value, id);
    if (widget) replace({ ...widget, view });
  },
  configureObject,
  configureRelation,
  addWidget: openWidgetPicker,
  openFieldPicker,
  chooseSectionFields,
  addFields: (_id: string, choose = false) => openFieldPicker(choose),
  createField: (id: string) => {
    const section = tabs.value.find((item) => item.id === id);
    if (section) {
      panelMode.value = 'create';
      pickerKind.value = 'field';
      const row = section.rows?.find((item) => item.widgetIds.length === 0);
      destination.value = row ? `${id}:${row.id}` : id;
      emit('update:activeSection', id);
    } else panelMode.value = 'settings';
    createField();
  },
  addTab,
  renameTab: (id: string, title: string) =>
    update({
      tabs: tabs.value.map((tab) =>
        tab.id === id && title.trim() ? { ...tab, title: title.trim(), titleKey: undefined } : tab,
      ),
    }),
  reorderTab,
  removeWidget,
  removeTab: requestRemoveTab,
  hasField: (key: string) => Boolean(entity.value?.fields[key]),
  editField,
  setImageMode,
  imageMode: () => String(entity.value?.fields['recordImage']?.config?.['mode'] ?? 'none'),
});
</script>
<template>
  <Teleport :to="headerTarget ?? 'body'" :disabled="!headerTarget">
    <div class="record-layout-authoring">
      <UModal
        v-model:open="fieldDialog"
        :title="
          labels.t(
            fieldSectionId || panelMode === 'create'
              ? 'fieldPickerChoose'
              : 'fieldSelectionSettings',
          )
        "
        :ui="{
          content: 'sm:max-w-[min(46rem,calc(100vw-2rem))] max-h-[calc(100dvh-2rem)]',
          body: 'min-h-0 overflow-y-auto',
        }"
      >
        <template #body>
          <div
            v-if="!fieldSectionId && selected?.kind === 'relation' && panelMode === 'settings'"
            class="grid gap-3"
          >
            <USelect
              v-if="relationAreas.length > 1"
              v-model="relationFieldArea"
              :items="relationAreas"
              :aria-label="labels.t('fieldSelectionSettings')"
            />
            <MiniTableSettings
              v-if="relationFieldArea === 'mini' && baseline"
              fields-only
              :widget="selected"
              :targets="
                metadata.relations.find((relation) => relation.field === selected?.field)
                  ?.relatedObjects ?? []
              "
              :variant="variant ?? 'standard'"
              :bundle="baseline.bundle"
              @change="updateMiniTable"
            />
            <RelatedViewSettings
              v-else-if="relationFieldArea !== 'mini'"
              :mode="relationFieldArea"
              :object-key="relatedTarget(selected.field)"
              :model-value="selectedView"
              @update:model-value="replace({ ...selected!, view: $event })"
            />
          </div>
          <SearchableFieldChecklist
            v-else
            :fields="fieldSectionId ? sectionChoices : choices"
            :selected="chosen"
            :current-object="labels.entity(metadata.key)"
            @select="previewFields"
            @toggle="
              (key) =>
                previewFields(
                  chosen.includes(key) ? chosen.filter((item) => item !== key) : [...chosen, key],
                )
            "
          />
        </template>
        <template #footer
          ><UButton @click="fieldDialog = false">{{ labels.t('apply') }}</UButton></template
        >
      </UModal>
      <ContextConfigurationDialog v-if="contextRequest" v-model:request="contextRequest" />
      <FieldDialog
        v-if="entity && baseline"
        v-model:open="fieldSettingsOpen"
        :entity="entity"
        :bundle="baseline.bundle"
        :envelope-fields="configuration.capabilities.data.value?.envelopeFields"
        :types="[
          ...(configuration.capabilities.data.value?.types ?? []),
          ...(configuration.capabilities.data.value?.derivedTypes ?? []).map((key) => ({ key })),
        ]"
        :persist="saveField"
      >
        <template v-if="taskTemplate" #placement>
          <UFormField :label="uiText('settingsVisibility')">
            <USelect
              v-model="newFieldScope"
              :items="scopeChoices"
              :aria-label="uiText('settingsFieldVisibility')"
            />
          </UFormField>
        </template>
      </FieldDialog>
      <UModal
        v-if="!fieldDialog && !fieldSettingsOpen && !contextRequest"
        v-model:open="pickerOpen"
        :title="
          panelMode === 'create'
            ? pickerTitles[pickerKind]
            : labels.t(taskTemplate ? 'fieldSelectionSettings' : 'widgetSettings')
        "
        :ui="{
          content: 'sm:max-w-[min(46rem,calc(100vw-2rem))] max-h-[calc(100dvh-2rem)]',
          body: 'min-h-0 overflow-y-auto',
        }"
      >
        <template #body>
          <p v-if="!baseline" class="text-sm text-muted">
            {{ uiText('settingsLoadingConfiguration') }}
          </p>
          <ErrorState
            v-if="configuration.loaded.error.value"
            :error="configuration.loaded.error.value"
            @retry="configuration.reload"
          />
          <div class="grid gap-2 mt-3">
            <template v-if="panelMode === 'create'">
              <LocalSearch
                v-if="pickerKind === 'field'"
                v-model="query"
                :placeholder="uiText('settingsFindField')"
                :aria-label="uiText('settingsFindField')"
              />
              <template v-if="pickerKind === 'relation'">
                <UButton icon="i-tabler-link-plus" @click="configureRelation()">{{
                  uiText('settingsCreateRelation')
                }}</UButton>
                <USelect
                  v-model="relatedField"
                  :items="relatedChoices"
                  :placeholder="uiText('settingsSelectAToManyRelation')"
                  :aria-label="uiText('settingsToManyRelation')"
                />
                <RelatedViewSettings
                  v-if="relatedField"
                  mode="settings"
                  :object-key="relatedTarget(relatedField)"
                  v-model="relatedSpec"
                />
                <UButton :disabled="!relatedField" @click="addRelated">{{
                  uiText('settingsAddToManyRelation')
                }}</UButton>
              </template>
              <AnalyticsWidgetSettings
                v-if="pickerKind === 'analytics'"
                :scope-object="metadata.key"
                @save="acceptAnalytics"
                @cancel="pickerOpen = false"
              />
              <template v-if="pickerKind === 'group'">
                <UInput
                  v-model="groupTitle"
                  :aria-label="uiText('settingsNewGroupName')"
                  :placeholder="uiText('group')"
                />
                <UButton icon="i-tabler-square-plus" @click="createField">{{
                  uiText('settingsCreateField')
                }}</UButton>
                <UButton icon="i-tabler-list-check" @click="chooseFields">{{
                  labels.t('fieldPickerChoose')
                }}</UButton>
                <UButton color="neutral" variant="outline" @click="addGroup">
                  {{
                    pickedFields.length
                      ? uiText('settingsAddGroupOfValue1Fields', pickedFields.length)
                      : uiText('settingsAddEmptyGroup')
                  }}
                </UButton>
              </template>
              <UButton
                v-if="pickerKind === 'field'"
                icon="i-tabler-square-plus"
                @click="createField"
                >{{ uiText('settingsCreateField') }}</UButton
              >
              <UButton
                v-for="field in pickerKind === 'field' ? palette : []"
                :key="field.key"
                color="neutral"
                variant="ghost"
                @click="add(field.key)"
                >{{ labels.field(metadata.key, field.key) }}</UButton
              >
            </template>
            <template v-if="panelMode === 'settings' && selected">
              <AnalyticsWidgetSettings
                v-if="selected.kind === 'analytics'"
                :key="selected.id"
                :scope-object="metadata.key"
                :model-value="selected"
                @save="acceptAnalytics"
                @cancel="pickerOpen = false"
              />
              <MiniTableSettings
                v-if="selected.kind === 'relation' && baseline"
                :widget="selected"
                :targets="
                  metadata.relations.find((relation) => relation.field === selected?.field)
                    ?.relatedObjects ?? []
                "
                :variant="variant ?? 'standard'"
                :bundle="baseline.bundle"
                @change="updateMiniTable"
              />
              <section
                v-if="selected.kind === 'relation'"
                class="grid gap-3 border-t border-default pt-3"
              >
                <h3 class="text-sm font-semibold">{{ labels.t('relationPopupSettings') }}</h3>
                <RelatedViewSettings
                  :object-key="relatedTarget(selected.field)"
                  :model-value="selectedView"
                  :show-filters="false"
                  mode="settings"
                  @update:model-value="replace({ ...selected!, view: $event })"
                />
              </section>
              <UInput
                v-if="
                  selected.id !== editorLayout.main?.id &&
                  ['field', 'group'].includes(selected.kind)
                "
                :model-value="selected.title ?? ''"
                :aria-label="uiText('settingsNameInThisLayout')"
                :placeholder="uiText('settingsDefaultName')"
                :disabled="selected.id === editorLayout.main?.id"
                @update:model-value="replace({ ...selected!, title: String($event) })"
              />
              <UCheckbox
                v-if="
                  selected.id !== editorLayout.main?.id &&
                  ['field', 'group', 'relation'].includes(selected.kind)
                "
                :model-value="relationWidgetTitleHidden(selected)"
                :label="uiText('analyticsHideHeading')"
                @update:model-value="replace({ ...selected!, hideTitle: Boolean($event) })"
              />
              <UCheckbox
                v-if="
                  selected.kind !== 'relation' &&
                  selected.field &&
                  [
                    'relation_many',
                    'multi_enum',
                    'string_array',
                    'multi_url',
                    'multi_email',
                    'multi_phone',
                  ].includes(entity?.fields[selected.field]?.type ?? '')
                "
                :model-value="selected.collectionStyle === 'chips'"
                :label="uiText('relationDisplayTags')"
                @update:model-value="
                  replace({ ...selected!, collectionStyle: $event ? 'chips' : undefined })
                "
              />
              <UFormField
                v-if="taskTemplate && selected.field && scopeFor(selected.field)"
                :label="uiText('settingsVisibility')"
              >
                <USelect
                  :items="scopeChoices"
                  :model-value="scopeFor(selected.field)"
                  :aria-label="uiText('settingsFieldVisibility')"
                  @update:model-value="
                    update({
                      taskFieldScopes: {
                        ...editorLayout.taskFieldScopes,
                        [selected!.field!]: String($event),
                      },
                    })
                  "
                />
              </UFormField>
              <UFormField
                v-if="selected.kind === 'field' && !selectedInRow"
                :label="uiText('settingsHeadingPlacement')"
              >
                <USelect
                  :model-value="
                    metadata.fields.find((field) => field.key === selected?.field)?.type ===
                    'rich_text'
                      ? 'top'
                      : (selected.labelPosition ?? 'left')
                  "
                  :disabled="
                    metadata.fields.find((field) => field.key === selected?.field)?.type ===
                    'rich_text'
                  "
                  :items="[
                    { value: 'left', label: uiText('settingsLeft') },
                    { value: 'top', label: uiText('settingsTop') },
                  ]"
                  :aria-label="uiText('settingsHeadingPlacement')"
                  @update:model-value="
                    replace({ ...selected!, labelPosition: $event as 'left' | 'top' })
                  "
                />
              </UFormField>
              <template v-if="selected.kind === 'group' && taskTemplate">
                <UButton icon="i-tabler-square-plus" @click="createField">{{
                  uiText('settingsCreateField')
                }}</UButton>
                <UButton icon="i-tabler-list-check" @click="chooseFields">{{
                  labels.t('fieldPickerChoose')
                }}</UButton>
              </template>
              <div v-if="selected.kind === 'group' && taskTemplate" class="grid gap-1">
                <div
                  v-for="(field, index) in selected.children ?? []"
                  :key="field.id"
                  class="flex flex-wrap items-center gap-1"
                >
                  <span class="grow text-sm">{{
                    field.field ? labels.field(metadata.key, field.field) : field.title
                  }}</span>
                  <USelect
                    v-if="taskTemplate && field.field && scopeFor(field.field)"
                    :model-value="scopeFor(field.field)"
                    :items="scopeChoices"
                    :aria-label="
                      uiText('settingsVisibilityValue1', labels.field(metadata.key, field.field))
                    "
                    @update:model-value="
                      update({
                        taskFieldScopes: {
                          ...editorLayout.taskFieldScopes,
                          [field.field!]: String($event),
                        },
                      })
                    "
                  />
                  <UButton
                    icon="i-tabler-arrow-up"
                    variant="ghost"
                    color="neutral"
                    :aria-label="uiText('settingsMoveFieldUp')"
                    :disabled="index === 0"
                    @click="reorderField(selected!, field.id, -1)"
                  />
                  <UButton
                    icon="i-tabler-arrow-down"
                    variant="ghost"
                    color="neutral"
                    :aria-label="uiText('settingsMoveFieldDown')"
                    :disabled="index === (selected.children?.length ?? 0) - 1"
                    @click="reorderField(selected!, field.id, 1)"
                  />
                </div>
              </div>
              <template v-if="selected.id !== editorLayout.main?.id">
                <USelect
                  :model-value="''"
                  v-if="!taskTemplate && transferTargets.length"
                  :items="transferTargets"
                  :placeholder="uiText('settingsMoveWidget')"
                  :aria-label="uiText('settingsMoveWidgetHelp')"
                  @update:model-value="transfer(String($event))"
                />
                <UButton
                  icon="i-tabler-trash"
                  color="neutral"
                  variant="ghost"
                  @click="removeWidget()"
                  >{{ uiText('settingsRemovePlacement') }}</UButton
                >
              </template>
            </template>
          </div>
        </template>
      </UModal>
      <ErrorState v-if="error" :error="error" />
      <ConfirmDialog
        :open="Boolean(removeTab)"
        :title="labels.t('sectionDeleteTitle')"
        :description="
          labels.t(
            removeTab && sectionRemovedFromBoth(removeTab)
              ? 'sectionDeleteBoth'
              : 'sectionDeleteCurrent',
          )
        "
        :confirm-label="labels.t('delete')"
        destructive
        @confirm="removeTab && deleteTab(removeTab)"
        @update:open="!$event && (removeTab = undefined)"
      />
    </div>
  </Teleport>
</template>
