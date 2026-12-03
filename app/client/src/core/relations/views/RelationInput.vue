<script setup lang="ts">
import { translateUi, useUiText } from '@core/i18n/ui-text';
import { computed, inject, nextTick, onBeforeUnmount, ref, useId, watch } from 'vue';
import { recordOpeningView } from '@core/records/record-card-view';
import { useQuery } from '@tanstack/vue-query';
import { useObjectDefinitions } from '@core/metadata/use-object-definitions';
import { RouterLink } from 'vue-router';
import { recordOpenRoute } from '@core/routing/routes';
import { useControlFocus } from '@core/ui/use-control-focus';
import { collectionPreviewContext } from '@core/ui/collection-preview-context';
import { recordCreationPanel } from '@core/records/record-creation-panel';
const preview = inject(collectionPreviewContext, undefined);
const creationPanel = inject(recordCreationPanel, undefined);
import ClearValueButton from '@core/ui/ClearValueButton.vue';
import CopyValueButton from '@core/ui/CopyValueButton.vue';
import { useRelationBaseline } from '@core/relations/use-relation-baseline';
import {
  useSelectedRelationLabels,
  RELATION_LABEL_PAGE_SIZE,
} from '@core/relations/use-selected-relation-labels';
import PaginationBar from '@core/ui/PaginationBar.vue';
import { blocksCachedData } from '@core/http/errors';
import type { RelationPreviewState } from '@core/relations/use-relation-previews';
import type { ControlDraft } from '@core/forms/record-draft';
import UButton from '@nuxt/ui/components/Button.vue';
import LocalSearch from '@core/ui/LocalSearch.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import UDrawer from '@nuxt/ui/components/Drawer.vue';
import UPopover from '@nuxt/ui/components/Popover.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import { useMobileLayout } from '@core/layouts/use-mobile-layout';

import type {
  FieldDescriptor,
  ObjectDescriptor,
  RelationDescriptor,
} from '@core/metadata/contracts';
import type { Filter, RecordEnvelope, RecordValues } from '@core/records/contracts';
import type { RecordReference } from '@core/relations/contracts';
import {
  filterBuilderViewPort,
  recordsPort,
  relationsPort,
  recordCreationViewPort,
} from '@core/runtime/ports';
import { requireInjection } from '@core/runtime/injection';
import { useViewActivity } from '@core/runtime/view-activity';
import { useNotifications } from '@core/ui/use-notifications';
import { useLabels } from '@core/i18n/use-labels';
import { recordTitle } from '@core/records/record-title';
import { tagColor, tagObjectKey } from '@core/records/tags';
import OptionPill from '@core/ui/OptionPill.vue';
import { sameValue } from '@core/records/value-equality';
import ImageValue from '@core/fields/views/ImageValue.vue';
import {
  relationReferences,
  relationValue,
  relationFormContext,
  relatedCreatePreset,
  resolveRelationFilters,
  publishedReferenceRoute,
} from '@core/relations/relation-values';
const uiText = useUiText();
const FilterBuilder = requireInjection(filterBuilderViewPort);
const creation = requireInjection(recordCreationViewPort);
const RecordOpeningHost = inject(recordOpeningView, undefined);
const props = defineProps<{
  metadata: Pick<ObjectDescriptor, 'key' | 'fields' | 'relations'> &
    Partial<Pick<ObjectDescriptor, 'modelRevision' | 'policyRevision'>>;
  relation: RelationDescriptor;
  field: FieldDescriptor;
  record?: RecordEnvelope;
  modelValue?: unknown;
  originalValue?: unknown;
  disabled?: boolean;
  invalid?: boolean;
  describedBy?: string;
  quiet?: boolean;
  resetKey?: number;
  compact?: boolean;
  chips?: boolean;
  singleLine?: boolean;
  selectionOnly?: boolean;
  candidateSource?: 'labels';
  substitutionLabel?: string;
  controlDraft?: ControlDraft;
  currentPreview?: RelationPreviewState;
  editingActive?: boolean;
  minimumVersion?: number;
}>();
const emit = defineEmits<{
  'update:modelValue': [value: unknown];
  loaded: [value: unknown];
  'created-selection': [];
  pending: [value: ControlDraft];
  overlay: [open: boolean];
}>();
const api = requireInjection(relationsPort);
const active = useViewActivity();
const controls = useControlFocus(
  () => Boolean(props.quiet),
  () => undefined,
);
const records = requireInjection(recordsPort);
const context = inject(relationFormContext, undefined);
const labels = useLabels();
const fieldLabel = computed(() =>
  props.relation.sharedTags
    ? labels.entity(tagObjectKey, true)
    : labels.field(props.metadata.key, props.field.key),
);
const notices = useNotifications();
const createPreset = ref<RecordValues>({});
const target = ref(
  props.controlDraft?.target ??
    (props.chips && props.relation.relatedObjects.length > 1
      ? ''
      : props.relation.relatedObjects[0]) ??
    '',
);
const selected = ref<RecordReference[]>(relationReferences(props.modelValue, props.relation));
const canAppend = computed(
  () =>
    props.relation.cardinality === 'many' ||
    !(membershipComplete.value
      ? selected.value.length
      : (props.currentPreview?.page?.total ?? selected.value.length)),
);
const mobile = useMobileLayout();
const names = ref<Record<string, string>>({});
const selectedImages = ref<Record<string, unknown>>({});
const open = ref(false);
const rootElement = ref<HTMLElement>();
const listId = useId();
const highlighted = ref(-1);
const creating = ref(false);
const acceptingCreated = ref(false);
const pickerOpen = ref(false);
const pickerActivated = computed<boolean>((before) => before || pickerOpen.value);
const suggestionsActivated = computed<boolean>((before) => before || open.value);
watch(
  [open, pickerOpen, creating, acceptingCreated],
  () => emit('overlay', open.value || pickerOpen.value || creating.value || acceptingCreated.value),
  { flush: 'sync' },
);
const pickerFilters = ref<Filter[]>([]);
const text = ref(props.controlDraft?.search ?? '');
const editingRow = ref(props.controlDraft?.relationRow);
const queryEdited = ref(Boolean(props.controlDraft?.search));
const suggestionHost = ref<HTMLElement>();
const suggestionRoot = ref<HTMLElement>();
function suggestionOutside(event: CustomEvent<{ originalEvent: Event }>) {
  const target = event.detail.originalEvent.target;
  if (target instanceof Node && suggestionHost.value?.contains(target)) event.preventDefault();
}
const canEditSelected = computed(
  () =>
    membershipComplete.value && (Boolean(props.record) || props.relation.cardinality === 'many'),
);
const rowKey = (item: RecordReference) => `${item.objectKey}:${item.recordId}`;
let pendingActivation: { item: RecordReference | undefined; event: FocusEvent } | undefined;
function activate(item: RecordReference | undefined, event: FocusEvent) {
  pendingActivation = undefined;
  if (busy.value) {
    pendingActivation = { item, event };
    return;
  }
  if (item && !canEditSelected.value) {
    controls.focus(rowKey(item));
    return;
  }
  if (!item && !canAppend.value) return;
  if (editingRow.value !== (item ? rowKey(item) : undefined) && !text.value)
    queryEdited.value = false;
  editingRow.value = item ? rowKey(item) : undefined;
  if (item) target.value = item.objectKey;
  open.value = true;
  controls.focus(item ? rowKey(item) : 'search');
  if (event.target instanceof Element)
    suggestionHost.value =
      event.target.closest<HTMLElement>('.collection-editor__row') ?? undefined;
}
function editReference(item: RecordReference, value: string) {
  if (busy.value) return;
  queryEdited.value = value !== label(item);
  text.value = queryEdited.value ? value : '';
}
function pick(item?: RecordReference) {
  if (busy.value) return;
  editingRow.value = item ? rowKey(item) : undefined;
  if (item) target.value = item.objectKey;
  open.value = false;
  offset.value = 0;
  pickerOpen.value = true;
}
const search = ref('');
const changed = ref(false);
const offset = ref(0);
const selectedOffset = ref(0);
const selectedSearch = ref('');
watch(selectedSearch, () => {
  selectedOffset.value = 0;
});
watch(
  () => props.resetKey,
  () => {
    text.value = '';
    search.value = '';
    open.value = false;
    pickerOpen.value = false;
    changed.value = false;
    selectedOffset.value = 0;
    selectedSearch.value = '';
    editingRow.value = undefined;
    queryEdited.value = false;
    selected.value = relationReferences(props.modelValue, props.relation);
  },
);
watch(target, () => {
  offset.value = 0;
  text.value = '';
  search.value = '';
  pickerFilters.value = [];
});
function blur(event: FocusEvent) {
  if (
    !(event.relatedTarget instanceof Node) ||
    (!rootElement.value?.contains(event.relatedTarget) &&
      !suggestionRoot.value?.contains(event.relatedTarget))
  )
    open.value = false;
}
let timer: ReturnType<typeof setTimeout> | undefined;
watch([text, editingRow], ([value]) => {
  emit('pending', {
    input: JSON.stringify(relationValue(selected.value, props.relation)),
    invalid: Boolean(value.trim()),
    search: value,
    target: target.value,
    relationRow: editingRow.value,
  });
  clearTimeout(timer);
  timer = setTimeout(() => {
    search.value = value.trim();
    offset.value = 0;
  }, 180);
});
onBeforeUnmount(() => clearTimeout(timer));
watch(
  () => props.modelValue,
  (value) => {
    if (value !== undefined) selected.value = relationReferences(value, props.relation);
  },
);
const address = computed(() => ({
  descriptor: props.relation,
  anchor: { objectKey: props.metadata.key, recordId: props.record?.id ?? '' },
}));
const requireFull = computed(() =>
  Boolean(
    props.record &&
    !props.selectionOnly &&
    (props.chips ||
      preview?.expanded?.value ||
      !props.currentPreview?.hydrated ||
      props.editingActive ||
      open.value ||
      pickerOpen.value ||
      creating.value ||
      acceptingCreated.value),
  ),
);
const readProof = computed(() => ({
  expectedVersion: props.record?.version ?? 1,
  modelRevision: props.metadata.modelRevision ?? context?.metadata.modelRevision ?? '',
  policyRevision: props.metadata.policyRevision ?? context?.metadata.policyRevision ?? 0,
}));
const minimumVersion = computed(() =>
  Math.max(props.record?.version ?? 0, props.minimumVersion ?? 0),
);
const baseline = useRelationBaseline(
  () => address.value,
  () => readProof.value,
  () => active() && requireFull.value && (props.record?.version ?? 0) >= minimumVersion.value,
);
const fullSnapshot = computed(() => {
  const snapshot = baseline.data.value;
  return snapshot && snapshot.atVersion >= minimumVersion.value ? snapshot : undefined;
});
const savedReferences = computed(() =>
  props.record
    ? relationReferences(fullSnapshot.value?.value ?? props.originalValue, props.relation)
    : [],
);
watch(
  [fullSnapshot, () => props.resetKey],
  ([snapshot]) => {
    if (!snapshot) return;
    if (
      !changed.value &&
      (props.modelValue === undefined || sameValue(props.modelValue, props.originalValue))
    )
      selected.value = relationReferences(snapshot.value, props.relation);
    emit('loaded', snapshot.value);
  },
  { immediate: true },
);
const selectedObjects = computed(() => [...new Set(selected.value.map((item) => item.objectKey))]);
const definitions = useObjectDefinitions(
  () => [target.value, ...selectedObjects.value].filter(Boolean),
  () =>
    active() &&
    (!props.currentPreview?.hydrated ||
      preview?.expanded?.value ||
      props.chips ||
      props.editingActive ||
      open.value ||
      pickerOpen.value ||
      creating.value ||
      acceptingCreated.value),
);
const definition = { data: computed(() => definitions.value[target.value]) };
function presentationRow(item: RecordReference) {
  return presentationRows.value.find(
    (row) => row.objectKey === item.objectKey && row.id === item.recordId,
  );
}
function referenceRoute(item: RecordReference) {
  const row = presentationRow(item);
  if (!row && savedReferences.value.some((value) => rowKey(value) === rowKey(item)))
    return undefined;
  if (props.selectionOnly || row?.referenceReadable === false) return undefined;
  if (row?.referencePresentation) return publishedReferenceRoute(row);
  const metadata = definitions.value[item.objectKey];
  if (!metadata?.actions.read) return undefined;
  if (item.objectKey === 'User') return { name: 'user-detail', params: { userId: item.recordId } };
  return metadata.persistence === 'physical'
    ? recordOpenRoute(item.objectKey, item.recordId)
    : undefined;
}
const currentPage = computed(() => props.currentPreview?.page);
const selectedMatches = useQuery({
  queryKey: computed(() => [
    'records',
    'relation',
    address.value,
    'search',
    selectedSearch.value.trim(),
    selectedOffset.value,
    selected.value.map(rowKey),
    readProof.value,
  ]),
  enabled: computed(
    () =>
      active() &&
      (!props.record || Boolean(fullSnapshot.value)) &&
      Boolean(selectedSearch.value.trim()),
  ),
  queryFn: async ({ signal }) => {
    const pages = await Promise.all(
      props.relation.relatedObjects.map((relatedObject) => {
        const selectedIds = selected.value
          .filter((item) => item.objectKey === relatedObject)
          .map((item) => item.recordId);
        const query = {
          search: selectedSearch.value.trim(),
          limit: RELATION_LABEL_PAGE_SIZE,
          offset: selectedOffset.value,
        };
        return props.record
          ? api.query(
              {
                ...address.value,
                relatedObject,
                selectedIds,
                proof: readProof.value,
                query,
              },
              signal,
            )
          : api.draftQuery(
              {
                objectKey: props.metadata.key,
                fieldKey: props.relation.field,
                relatedObject,
                selectedIds,
                modelRevision: readProof.value.modelRevision,
                policyRevision: readProof.value.policyRevision,
                query,
              },
              signal,
            );
      }),
    );
    return {
      items: pages.flatMap((page) => page.items),
      total: pages.reduce((sum, page) => sum + page.total, 0),
    };
  },
});
const currentError = computed(
  () => baseline.error.value ?? selectedMatches.error.value ?? props.currentPreview?.error,
);
watch(
  () => selectedMatches.data.value?.total,
  (count) => {
    if (count !== undefined && selectedOffset.value >= count)
      selectedOffset.value =
        Math.max(0, Math.ceil(count / RELATION_LABEL_PAGE_SIZE) - 1) * RELATION_LABEL_PAGE_SIZE;
  },
);
const membershipComplete = computed(() =>
  Boolean(!props.record || props.selectionOnly || fullSnapshot.value),
);
watch(
  [currentPage, definition.data],
  ([page, targetDefinition]) => {
    if (!page || changed.value) return;
    for (const row of page.items) {
      if (row.referenceLabel || row.objectKey === targetDefinition?.key)
        names.value[row.id] = recordTitle(row, targetDefinition?.titleField);
    }
  },
  { immediate: true },
);
const displaySelected = computed(() =>
  props.currentPreview?.unavailable || blocksCachedData(currentError.value)
    ? []
    : selectedSearch.value.trim()
      ? (selectedMatches.data.value?.items ?? []).map((row) => ({
          objectKey: row.objectKey,
          recordId: row.id,
        }))
      : !membershipComplete.value
        ? (currentPage.value?.items ?? []).map((row) => ({
            objectKey: row.objectKey,
            recordId: row.id,
          }))
        : selected.value.slice(
            selectedOffset.value,
            selectedOffset.value + RELATION_LABEL_PAGE_SIZE,
          ),
);
const previewCount = computed(() =>
  selectedSearch.value.trim()
    ? (selectedMatches.data.value?.total ?? displaySelected.value.length)
    : membershipComplete.value
      ? selected.value.length
      : (currentPage.value?.total ?? displaySelected.value.length),
);
const titleLabels = useSelectedRelationLabels(
  () => address.value,
  () => displaySelected.value,
  () => savedReferences.value,
  () => active() && membershipComplete.value && !selectedSearch.value.trim(),
);
function retryCurrent() {
  if (baseline.error.value) void baseline.refetch();
  else if (selectedMatches.error.value) void selectedMatches.refetch();
  else if (props.currentPreview?.error) props.currentPreview.retry();
  else void titleLabels.refetch();
}
const presentationRows = computed(() => [
  ...(titleLabels.data.value?.rows ?? []),
  ...(selectedMatches.data.value?.items ?? []),
  ...(currentPage.value?.items ?? []),
]);
const filters = computed<Filter[]>(() => {
  const configured = props.field.config['filters'];
  if (!configured || typeof configured !== 'object' || Array.isArray(configured)) return [];
  const value = (configured as Record<string, unknown>)[target.value];
  return Array.isArray(value) ? (value as Filter[]) : [];
});
const sourceValues = computed(() => context?.values.value ?? props.record?.values ?? {});
const labelsOnly = computed(() => props.selectionOnly && props.candidateSource === 'labels');
type ReferenceCandidate =
  RecordEnvelope | { id: string; objectKey: string; referenceLabel: string };
function candidateTitle(record: ReferenceCandidate) {
  return 'values' in record
    ? recordTitle(record, definition.data.value?.titleField)
    : record.referenceLabel;
}
const candidateFilters = computed(() => {
  try {
    return {
      filters: [
        ...(props.selectionOnly
          ? []
          : resolveRelationFilters(filters.value, sourceValues.value, props.metadata.relations)),
        ...(pickerOpen.value ? pickerFilters.value : []),
      ],
      error: undefined as unknown,
    };
  } catch (error) {
    return { filters: [] as Filter[], error };
  }
});
const candidateQuery = computed(() => ({
  limit: 20,
  offset: offset.value,
  search: search.value,
  filters: candidateFilters.value.filters,
}));
const candidateIds = computed(() =>
  selected.value.filter((item) => item.objectKey === target.value).map((item) => item.recordId),
);
const candidates = useQuery({
  queryKey: computed(() => [
    'records',
    'relation-candidates',
    {
      anchor: address.value.anchor,
      descriptor: {
        sourceObject: props.relation.sourceObject,
        key: props.relation.key,
        direction: props.relation.direction,
        relatedObjects: [target.value],
      },
    },
    props.metadata.key,
    props.relation.field,
    target.value,
    candidateQuery.value,
    candidateFilters.value.error instanceof Error ? candidateFilters.value.error.message : null,
    props.selectionOnly ? undefined : candidateIds.value,
    props.selectionOnly ? (props.candidateSource ?? 'relation') : 'relation',
  ]),
  enabled: computed(
    () =>
      active() &&
      (open.value || pickerOpen.value) &&
      Boolean(target.value) &&
      membershipComplete.value,
  ),
  queryFn: async ({ signal }) => {
    if (candidateFilters.value.error) throw candidateFilters.value.error;
    if (labelsOnly.value) {
      const page = await records.searchLabels(target.value, search.value, offset.value, signal);
      return {
        total: page.total,
        items: page.items.map((item) => ({
          id: item.id,
          objectKey: target.value,
          referenceLabel: item.label,
        })),
      };
    }
    return props.selectionOnly
      ? api.filterCandidates(
          props.metadata.key,
          props.relation.field,
          target.value,
          candidateQuery.value,
          signal,
        )
      : props.record
        ? api.candidates(
            {
              ...address.value,
              selectedIds: candidateIds.value,
              relatedObject: target.value,
              query: candidateQuery.value,
            },
            signal,
          )
        : api.draftCandidates(
            props.metadata.key,
            props.relation.field,
            target.value,
            candidateQuery.value,
            signal,
            selected.value,
            candidateIds.value,
          );
  },
});
const RecordCreate = computed(() =>
  definition.data.value ? creation.resolve(definition.data.value, 'relation') : undefined,
);
const canCreate = computed(
  () =>
    !props.selectionOnly &&
    props.field.config['allowCreate'] !== false &&
    Boolean(RecordCreate.value),
);
watch(
  () => candidates.data.value,
  () => {
    highlighted.value = -1;
  },
);
function navigate(direction: number) {
  if (busy.value) return;
  open.value = true;
  const count = candidates.data.value?.items.length ?? 0;
  if (count) highlighted.value = (highlighted.value + direction + count) % count;
}
function chooseHighlighted() {
  if (busy.value) return;
  const record = candidates.data.value?.items[highlighted.value];
  if (open.value && record) choose(record);
}
function keydown(event: KeyboardEvent) {
  if (event.isComposing || busy.value) return;
  if (event.key === 'Escape' && open.value) {
    event.preventDefault();
    event.stopPropagation();
    open.value = false;
  } else if (event.key === 'Enter' && open.value) {
    event.preventDefault();
    event.stopPropagation();
    chooseHighlighted();
  }
}

const busy = computed(
  () =>
    props.disabled ||
    Boolean(currentError.value) ||
    (requireFull.value && !membershipComplete.value),
);
watch(
  busy,
  (loading) => {
    if (loading || !pendingActivation) return;
    const pending = pendingActivation;
    pendingActivation = undefined;
    if (pending.event.target === document.activeElement) activate(pending.item, pending.event);
  },
  { flush: 'post' },
);
watch(
  () => selected.value.length,
  (count) => {
    if (selectedOffset.value >= count)
      selectedOffset.value =
        Math.max(0, Math.ceil(count / RELATION_LABEL_PAGE_SIZE) - 1) * RELATION_LABEL_PAGE_SIZE;
  },
);
function label(item: RecordReference) {
  const record = presentationRows.value.find(
    (row) => row.objectKey === item.objectKey && row.id === item.recordId,
  );
  const metadata = definitions.value[item.objectKey];
  if (record && (record.referenceLabel || metadata))
    return recordTitle(record, metadata?.titleField);
  return (
    titleLabels.data.value?.labels[item.recordId] ?? names.value[item.recordId] ?? item.recordId
  );
}
function hasImage(item: RecordReference) {
  const row = presentationRows.value.find(
    (row) => row.objectKey === item.objectKey && row.id === item.recordId,
  );
  if (row?.referencePresentation)
    return item.objectKey === 'User' || row.referencePresentation.hasImage;
  const metadata = definitions.value[item.objectKey];
  return item.objectKey === 'User' || metadata?.fields.some((field) => field.type === 'image');
}
function referenceColor(item: RecordReference) {
  const row = presentationRows.value.find(
    (record) => record.objectKey === item.objectKey && record.id === item.recordId,
  );
  return row ? tagColor(row) : undefined;
}
function imageValue(item: RecordReference) {
  const row = presentationRows.value.find(
    (row) => row.objectKey === item.objectKey && row.id === item.recordId,
  );
  return row?.referencePresentation
    ? row.values['recordImage']
    : (selectedImages.value[rowKey(item)] ?? row?.values['recordImage']);
}
function commit(items: RecordReference[]) {
  if (busy.value || !membershipComplete.value) return;
  changed.value = true;
  selected.value = items;
  emit(
    'update:modelValue',
    props.selectionOnly
      ? props.relation.cardinality === 'many'
        ? items
        : (items[0] ?? null)
      : relationValue(items, props.relation),
  );
}
function choose(record: ReferenceCandidate) {
  if (busy.value) return;
  const reference = { objectKey: record.objectKey, recordId: record.id };
  if ('values' in record) selectedImages.value[rowKey(reference)] = record.values['recordImage'];
  names.value[record.id] = candidateTitle(record);
  const replacing = selected.value.findIndex((item) => rowKey(item) === editingRow.value);
  if (replacing >= 0) {
    const next = selected.value.map((item, index) => (index === replacing ? reference : item));
    commit(
      next.filter(
        (item, index) => next.findIndex((value) => rowKey(value) === rowKey(item)) === index,
      ),
    );
  } else if (
    !selected.value.some(
      (item) => item.recordId === record.id && item.objectKey === record.objectKey,
    )
  )
    commit(props.relation.cardinality === 'many' ? [...selected.value, reference] : [reference]);
  text.value = '';
  editingRow.value = undefined;
  queryEdited.value = false;
  if (props.relation.cardinality === 'one') {
    pickerOpen.value = false;
    open.value = false;
  }
  creating.value = false;
}
async function acceptCreated(record: RecordEnvelope) {
  acceptingCreated.value = true;
  try {
    if (props.record && !membershipComplete.value) {
      const result = await baseline.refetch();
      if (result.error) throw result.error;
      await nextTick();
    }
    if (busy.value || !membershipComplete.value)
      throw new Error(translateUi('relationsCouldNotRefreshTheRelationLinkThe'));
    choose(record);
    await nextTick();
    // Persisted inline fields own their writes. Unsaved parent forms retain
    // the selected child in their existing draft.
    if (props.record) emit('created-selection');
  } catch (error) {
    notices.error(error);
  } finally {
    acceptingCreated.value = false;
    creating.value = false;
  }
}
async function create() {
  const targetDefinition = definition.data.value;
  if (!targetDefinition || !canCreate.value || creating.value || acceptingCreated.value) return;
  creating.value = true;
  try {
    if (props.record && !membershipComplete.value) {
      const result = await baseline.refetch();
      if (result.error) throw result.error;
    }
    const source = context?.metadata ?? props.metadata;
    const values: RecordValues = { ...props.record?.values, ...context?.values.value };
    if (props.record)
      for (const relation of source.relations) {
        if (Object.hasOwn(values, relation.field)) continue;
        if (
          !targetDefinition.relations.some((destination) =>
            destination.relatedObjects.some((key) => relation.relatedObjects.includes(key)),
          )
        )
          continue;
        const snapshot = await records.fieldValue({
          ...address.value.anchor,
          fieldKey: relation.field,
          expectedVersion: props.record.version,
          modelRevision: props.metadata.modelRevision ?? context?.metadata.modelRevision ?? '',
          policyRevision: props.metadata.policyRevision ?? context?.metadata.policyRevision ?? 0,
        });
        values[relation.field] = snapshot.value;
      }
    createPreset.value = relatedCreatePreset(source, values, targetDefinition);
    open.value = false;
    pickerOpen.value = false;
    if (creationPanel) {
      const record = await creationPanel.open(
        target.value,
        createPreset.value,
        undefined,
        'relation',
      );
      if (record) await acceptCreated(record);
      else creating.value = false;
    }
  } catch (error) {
    creating.value = false;
    notices.error(error);
  }
}
</script>
<template>
  <div
    ref="rootElement"
    class="min-w-0 gap-2"
    :class="chips ? 'relation-chip-input' : compact ? 'flex items-center' : 'grid'"
    @focusout="blur"
    @keydown="keydown"
  >
    <ErrorState
      v-if="currentError || titleLabels.error.value"
      :error="currentError || titleLabels.error.value || labels.t('invalidValue')"
      @retry="retryCurrent"
    />
    <USelect
      size="md"
      :variant="disabled ? 'none' : controls.variant('target')"
      @focusin="controls.focus('target')"
      @focusout="controls.blur('target')"
      v-if="
        relation.relatedObjects.length > 1 && (relation.cardinality === 'many' || !selected.length)
      "
      v-model="target"
      :placeholder="labels.t('chooseRecordType')"
      :items="relation.relatedObjects.map((value) => ({ value, label: labels.entity(value) }))"
      :aria-invalid="invalid || undefined"
      :aria-describedby="describedBy"
      :class="chips ? 'relation-chip-type' : 'w-full'"
    />
    <LocalSearch
      v-if="
        !compact &&
        !selectionOnly &&
        relation.cardinality === 'many' &&
        (selected.length > RELATION_LABEL_PAGE_SIZE || selectedSearch)
      "
      v-model="selectedSearch"
      :placeholder="labels.t('search')"
      :aria-label="uiText('relationsSearchRelatedRecords')"
    />
    <div v-if="compact" :class="chips ? 'contents' : 'flex min-w-0 grow items-center gap-1'">
      <div
        :class="{ 'collection-chips': chips }"
        class="relation-inline-items flex min-w-0 items-center gap-3 overflow-x-auto whitespace-nowrap"
        :data-collection-preview="chips ? '' : undefined"
        :data-collection-total="previewCount"
        :data-collection-wrap="chips ? '' : undefined"
      >
        <span
          v-for="(item, index) in displaySelected"
          :key="`${item.objectKey}:${item.recordId}`"
          class="inline-flex shrink-0 items-center gap-1"
          :class="{ 'relation-token': chips }"
          :data-collection-row="chips ? '' : undefined"
          v-show="!chips || preview?.limit.value === undefined || index < preview.limit.value"
          :style="chips ? { '--relation-color': definitions[item.objectKey]?.ui.color } : undefined"
        >
          <ImageValue
            v-if="!chips && hasImage(item)"
            :object-key="item.objectKey"
            :value="imageValue(item)"
            :title="label(item)"
          />
          <RouterLink
            v-if="referenceRoute(item)"
            :to="referenceRoute(item)!"
            class="field-link font-semibold text-primary"
            >{{ label(item) }}</RouterLink
          >
          <span v-else class="font-semibold">{{ label(item) }}</span>
          <UButton
            v-if="!disabled && presentationRow(item)?.referenceReadable !== false"
            color="neutral"
            variant="link"
            size="xs"
            icon="i-tabler-x"
            :disabled="busy"
            :aria-label="`${labels.t('unlink')}: ${label(item)}`"
            @click="commit(selected.filter((value) => rowKey(value) !== rowKey(item)))"
          />
        </span>
      </div>
      <div
        v-if="chips && !disabled && canAppend && target"
        class="collection-editor__row relation-chip-search"
      >
        <UInput
          class="field-input-control"
          :ui="{ base: 'outline-none ring-0 focus-visible:outline-none focus-visible:ring-0' }"
          :data-quiet="quiet ? 'true' : undefined"
          v-model="text"
          variant="none"
          size="xs"
          :aria-label="fieldLabel"
          :aria-invalid="invalid || undefined"
          :aria-describedby="describedBy"
          :placeholder="labels.t('findRecord')"
          :disabled="busy"
          role="combobox"
          :aria-expanded="open"
          :aria-controls="listId"
          @focus="activate(undefined, $event)"
          @keydown.down.prevent="navigate(1)"
          @keydown.up.prevent="navigate(-1)"
        />
      </div>
      <UButton
        v-if="!chips && canAppend"
        class="shrink-0"
        color="neutral"
        variant="link"
        size="xs"
        icon="i-tabler-plus"
        :disabled="busy"
        :aria-label="labels.t('choose')"
        :aria-invalid="invalid || undefined"
        :aria-describedby="describedBy"
        @click="pickerOpen = true"
      />
    </div>
    <div
      v-else
      class="collection-editor"
      :data-collection-preview="relation.cardinality === 'many' ? '' : undefined"
      :data-collection-total="previewCount"
      :data-quiet="quiet"
    >
      <div v-if="substitutionLabel" class="collection-editor__row">
        <UInput
          size="md"
          :variant="quiet ? 'ghost' : undefined"
          :model-value="substitutionLabel"
          disabled
          class="field-input-control min-w-0 grow"
          :data-quiet="quiet ? 'true' : undefined"
        />
        <slot name="actions-start" />
        <UButton
          color="neutral"
          variant="link"
          icon="i-tabler-x"
          disabled
          :aria-label="labels.t('unlink')"
        />
        <UButton
          color="neutral"
          variant="link"
          icon="i-tabler-chevron-down"
          disabled
          :aria-label="labels.t('choose')"
        />
      </div>
      <template v-else>
        <div
          v-for="(item, index) in displaySelected"
          :key="`${item.objectKey}:${item.recordId}`"
          data-collection-row
          v-show="preview?.limit.value === undefined || index < preview.limit.value"
          class="relative w-full collection-editor__row"
        >
          <UInput
            size="md"
            :variant="disabled ? 'none' : controls.variant(rowKey(item))"
            :data-quiet="quiet ? 'true' : undefined"
            :model-value="editingRow === rowKey(item) && queryEdited ? text : label(item)"
            :ui="{
              base:
                !controls.isActive(rowKey(item)) && !(editingRow === rowKey(item) && text)
                  ? 'text-transparent'
                  : relation.cardinality === 'one'
                    ? 'pe-14'
                    : undefined,
            }"
            class="field-input-control min-w-0 grow"
            :readonly="busy || !canEditSelected"
            :aria-busy="busy"
            :aria-label="`${fieldLabel} ${index + 1}`"
            :aria-invalid="invalid || undefined"
            :aria-describedby="describedBy"
            :role="canEditSelected ? 'combobox' : undefined"
            :aria-expanded="open && editingRow === rowKey(item)"
            :aria-controls="listId"
            :aria-activedescendant="
              open && editingRow === rowKey(item) && highlighted >= 0
                ? `${listId}-${highlighted}`
                : undefined
            "
            @update:model-value="editReference(item, String($event))"
            @focus="activate(item, $event)"
            @blur="controls.blur(rowKey(item), $event)"
            @keydown.down.prevent="navigate(1)"
            @keydown.up.prevent="navigate(-1)"
          >
            <template #default>
              <span
                v-if="!controls.isActive(rowKey(item)) && !(editingRow === rowKey(item) && text)"
                class="relation-reference-label pointer-events-none gap-1.5 text-sm"
              >
                <ImageValue
                  v-if="hasImage(item)"
                  :object-key="item.objectKey"
                  :value="imageValue(item)"
                  :title="label(item)"
                />
                <OptionPill
                  v-if="item.objectKey === tagObjectKey"
                  :label="label(item)"
                  :color="referenceColor(item)"
                />
                <RouterLink
                  v-else-if="referenceRoute(item)"
                  :to="referenceRoute(item)!"
                  class="field-link pointer-events-auto truncate font-semibold text-primary"
                  >{{ label(item) }}</RouterLink
                >
                <span v-else class="truncate">{{ label(item) }}</span>
              </span>
            </template>
            <template #trailing>
              <CopyValueButton
                v-if="field.copyable && !singleLine && !controls.isActive(rowKey(item))"
                :value="label(item)"
                :disabled="busy"
              />
              <ClearValueButton
                v-if="controls.isActive(rowKey(item))"
                :label="labels.t('unlink')"
                :disabled="busy"
                :data-control-action="rowKey(item)"
                @blur="controls.blur(rowKey(item), $event)"
                @clear="
                  text = '';
                  commit(selected.filter((value) => rowKey(value) !== rowKey(item)));
                "
              />
              <UButton
                v-if="
                  singleLine && relation.cardinality === 'many' && controls.isActive(rowKey(item))
                "
                type="button"
                color="neutral"
                variant="link"
                size="xs"
                icon="i-tabler-plus"
                :disabled="busy"
                :aria-label="labels.t('choose')"
                :data-control-action="rowKey(item)"
                @click="
                  editingRow = undefined;
                  pickerOpen = true;
                "
              />
              <slot v-if="index === 0" name="trailing" :active="controls.isActive(rowKey(item))" />
            </template>
          </UInput>
          <slot v-if="index === 0" name="actions-start" />
        </div>
        <div v-if="canAppend" class="relative" data-collection-addition>
          <div class="relative w-full collection-editor__row">
            <UInput
              size="md"
              :variant="disabled ? 'none' : controls.variant('search')"
              :data-quiet="quiet ? 'true' : undefined"
              :model-value="editingRow ? '' : text"
              @update:model-value="text = String($event)"
              class="field-input-control min-w-0 grow"
              :readonly="busy"
              :aria-busy="busy"
              :placeholder="labels.t('choose')"
              :aria-label="fieldLabel"
              :aria-invalid="invalid || undefined"
              :aria-describedby="describedBy"
              role="combobox"
              :aria-expanded="open && !editingRow"
              :aria-controls="listId"
              :aria-activedescendant="highlighted >= 0 ? `${listId}-${highlighted}` : undefined"
              @focus="activate(undefined, $event)"
              @blur="controls.blur('search', $event)"
              @keydown.down.prevent="navigate(1)"
              @keydown.up.prevent="navigate(-1)"
              ><template #trailing
                ><ClearValueButton
                  v-if="controls.isActive('search')"
                  data-control-action="search"
                  :disabled="busy"
                  @blur="controls.blur('search', $event)"
                  @clear="text = ''"
                />
                <UButton
                  v-if="singleLine && controls.isActive('search') && canCreate"
                  color="neutral"
                  variant="link"
                  size="xs"
                  icon="i-tabler-plus"
                  :disabled="busy"
                  :aria-label="labels.t('create')"
                  data-control-action="search"
                  @click="create"
                />
                <UButton
                  v-if="singleLine && controls.isActive('search')"
                  color="neutral"
                  variant="link"
                  size="xs"
                  icon="i-tabler-chevron-down"
                  :disabled="busy"
                  :aria-label="labels.t('choose')"
                  data-control-action="search"
                  @click="pickerOpen = true"
                />
                <slot
                  v-if="!selected.length"
                  name="trailing"
                  :active="controls.isActive('search')"
                /> </template
            ></UInput>
            <slot v-if="!selected.length" name="actions-start" />
            <UButton
              v-if="canCreate && !singleLine"
              color="neutral"
              variant="link"
              icon="i-tabler-plus"
              :disabled="busy"
              :aria-label="labels.t('create')"
              @click="create"
            />
            <UButton
              v-if="!singleLine"
              color="neutral"
              variant="link"
              icon="i-tabler-chevron-down"
              :disabled="busy"
              :aria-label="labels.t('choose')"
              :aria-expanded="pickerOpen"
              @click="pick()"
            />
          </div>
        </div>
      </template>
    </div>
    <UPopover
      v-if="suggestionsActivated"
      :open="open && !pickerOpen && Boolean(suggestionHost)"
      :reference="suggestionHost"
      :content="{
        align: 'start',
        sideOffset: 4,
        onOpenAutoFocus: (event: Event) => event.preventDefault(),
        onCloseAutoFocus: (event: Event) => event.preventDefault(),
        onInteractOutside: suggestionOutside,
      }"
      :ui="{ content: 'w-[var(--reka-popper-anchor-width)] z-50' }"
      @update:open="open = $event"
    >
      <template #content>
        <div
          v-if="open && !pickerOpen && suggestionHost"
          ref="suggestionRoot"
          @focusout="blur"
          :id="listId"
          class="grid max-h-72 gap-1 overflow-auto p-2"
          role="listbox"
        >
          <UButton
            v-if="canCreate"
            color="neutral"
            variant="ghost"
            icon="i-tabler-plus"
            @click="create"
            >{{ labels.t('create') }}</UButton
          >
          <p v-if="candidates.isPending.value" class="p-2 text-sm text-muted">
            {{ labels.t('loading') }}
          </p>
          <ErrorState
            v-else-if="candidates.error.value"
            :error="candidates.error.value"
            @retry="candidates.refetch()"
          />
          <UButton
            v-for="(item, index) in candidates.data.value?.items ?? []"
            :key="item.id"
            :id="`${listId}-${index}`"
            role="option"
            :aria-selected="index === highlighted"
            :class="{ 'bg-elevated': index === highlighted }"
            color="neutral"
            variant="ghost"
            class="justify-start"
            @click="choose(item)"
            >{{ candidateTitle(item) }}</UButton
          >
          <div class="flex justify-between">
            <UButton
              v-if="offset"
              color="neutral"
              variant="ghost"
              @click="offset = Math.max(0, offset - 20)"
              icon="i-tabler-arrow-left"
              :aria-label="uiText('relationsPreviousPage')"
            />
            <UButton
              v-if="(candidates.data.value?.total ?? 0) > offset + 20"
              color="neutral"
              variant="ghost"
              @click="offset += 20"
              icon="i-tabler-arrow-right"
              :aria-label="uiText('relationsNextPage')"
            />
            <UButton color="neutral" variant="ghost" @click="open = false">{{
              labels.t('close')
            }}</UButton>
          </div>
        </div>
      </template>
    </UPopover>
    <PaginationBar
      v-if="
        membershipComplete &&
        (selectedSearch ? (selectedMatches.data.value?.total ?? 0) : selected.length) >
          RELATION_LABEL_PAGE_SIZE
      "
      :offset="selectedOffset"
      :limit="RELATION_LABEL_PAGE_SIZE"
      :total="selectedSearch ? (selectedMatches.data.value?.total ?? 0) : selected.length"
      :busy="busy"
      @change="selectedOffset = $event"
    />
    <component
      :is="mobile ? UDrawer : UModal"
      v-if="pickerActivated"
      v-model:open="pickerOpen"
      :title="`${labels.t('choose')}: ${labels.entity(target)}`"
      :ui="mobile ? { content: 'max-h-[90dvh]' } : { content: 'sm:max-w-3xl' }"
    >
      <template #body>
        <div class="grid gap-4">
          <div class="flex flex-wrap items-center gap-2">
            <USelect
              v-if="relation.relatedObjects.length > 1"
              v-model="target"
              :placeholder="labels.t('chooseRecordType')"
              :items="
                relation.relatedObjects.map((value) => ({ value, label: labels.entity(value) }))
              "
              :aria-label="labels.t('object')"
            />
            <LocalSearch
              size="md"
              v-model="text"
              :placeholder="labels.t('search')"
              :aria-label="uiText('relationsSearchRecords')"
            />
            <FilterBuilder
              v-if="definition.data.value && !labelsOnly"
              :metadata="definition.data.value"
              :model-value="pickerFilters"
              @update:model-value="
                pickerFilters = $event;
                offset = 0;
              "
            />
            <UButton v-if="canCreate" icon="i-tabler-plus" @click="create">{{
              labels.t('create')
            }}</UButton>
          </div>
          <p v-if="candidates.isPending.value" class="text-muted">{{ labels.t('loading') }}</p>
          <ErrorState
            v-else-if="candidates.error.value"
            :error="candidates.error.value"
            @retry="candidates.refetch()"
          />
          <div v-else class="grid max-h-96 gap-1 overflow-auto">
            <p v-if="!candidates.data.value?.items.length" class="p-3 text-muted">
              {{ uiText('collaborationNoAvailableRecords') }}
            </p>
            <UButton
              v-for="item in candidates.data.value?.items ?? []"
              :key="item.id"
              color="neutral"
              variant="ghost"
              class="justify-start"
              @click="choose(item)"
            >
              {{ candidateTitle(item) }}
            </UButton>
          </div>
          <div class="flex justify-between">
            <UButton
              color="neutral"
              :variant="quiet ? 'ghost' : 'outline'"
              :disabled="!offset"
              @click="offset = Math.max(0, offset - 20)"
              >{{ uiText('back') }}</UButton
            >
            <span class="text-sm text-muted"
              >{{ candidates.data.value?.total ?? 0 }} {{ uiText('relationsRecords') }}</span
            >
            <UButton
              color="neutral"
              :variant="quiet ? 'ghost' : 'outline'"
              :disabled="(candidates.data.value?.total ?? 0) <= offset + 20"
              @click="offset += 20"
              >{{ uiText('next') }}</UButton
            >
          </div>
        </div>
      </template>
    </component>
    <RecordOpeningHost
      v-if="creating && !creationPanel"
      :object-key="target"
      :values="createPreset"
      context="relation"
      related
      @created="acceptCreated"
      @close="creating = false"
    />
  </div>
</template>
