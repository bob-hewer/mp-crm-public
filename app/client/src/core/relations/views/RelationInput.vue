<script setup lang="ts">
import { fieldFocusClasses } from '@core/fields/field-theme';
import FieldTheme from '@core/fields/FieldTheme.vue';
import { translateUi, useUiText } from '@core/i18n/ui-text';
import { computed, inject, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { recordOpeningView } from '@core/records/record-card-view';
import { useQuery } from '@tanstack/vue-query';
import { useObjectDefinitions } from '@core/metadata/use-object-definitions';
import { recordOpenRoute } from '@core/routing/routes';
import { collectionPreviewContext } from '@core/ui/collection-preview-context';
import { relatedDraftContext } from '@core/forms/related-drafts';
import { recordCreationPanel } from '@core/records/record-creation-panel';
const preview = inject(collectionPreviewContext, undefined);
const creationPanel = inject(recordCreationPanel, undefined);
import type { RecordSearchOption } from '@core/ui/record-picker';
import RecordSearchMenu from '@core/ui/RecordSearchMenu.vue';
import RecordSearchPopover from '@core/ui/RecordSearchPopover.vue';
import UFieldGroup from '@nuxt/ui/components/FieldGroup.vue';
import USelectMenu from '@nuxt/ui/components/SelectMenu.vue';
import ULink from '@nuxt/ui/components/Link.vue';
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
import ErrorState from '@core/ui/ErrorState.vue';

import type {
  FieldDescriptor,
  ObjectDescriptor,
  RelationDescriptor,
} from '@core/metadata/contracts';
import type { Filter, RecordEnvelope, RecordValues } from '@core/records/contracts';
import type { RecordReference } from '@core/relations/contracts';
import {
  filterBuilderViewPort,
  metadataPort,
  recordsPort,
  relationsPort,
  recordCreationViewPort,
} from '@core/runtime/ports';
import { requireInjection } from '@core/runtime/injection';
import { useViewActivity } from '@core/runtime/view-activity';
import { useNotifications } from '@core/ui/use-notifications';
import { useLabels } from '@core/i18n/use-labels';
import { recordTitle } from '@core/records/record-title';
import { tagObjectKey } from '@core/records/tags';
import { sameValue } from '@core/records/value-equality';
import ImageValue from '@core/fields/views/ImageValue.vue';
import {
  relationReferences,
  relationValue,
  relationFormContext,
  relatedCreatePreset,
  inverseCreateRelation,
  linkedRelationFilterSources,
  resolveRelationFilters,
  publishedReferenceRoute,
  referenceTagColor,
} from '@core/relations/relation-values';
const uiText = useUiText();
const FilterBuilder = requireInjection(filterBuilderViewPort);
const creation = requireInjection(recordCreationViewPort);
const RecordOpeningHost = inject(recordOpeningView, undefined);
defineOptions({ inheritAttrs: false });
const props = defineProps<{
  metadata: Pick<ObjectDescriptor, 'key' | 'fields' | 'relations'> &
    Partial<Pick<ObjectDescriptor, 'modelRevision' | 'policyRevision' | 'uniqueFieldSets'>>;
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
  inlinePicker?: boolean;
  selectionOnly?: boolean;
  candidateSource?: 'labels';
  substitutionLabel?: string;
  controlDraft?: ControlDraft;
  currentPreview?: RelationPreviewState;
  editingActive?: boolean;
  minimumVersion?: number;
  size?: 'sm' | 'md';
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
const records = requireInjection(recordsPort);
const context = inject(relationFormContext, undefined);
const draftContext = inject(relatedDraftContext, undefined);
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
    (props.chips && !props.inlinePicker && props.relation.relatedObjects.length > 1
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
const showTarget = computed(() => props.relation.relatedObjects.length > 1 && !props.disabled);
const size = computed(() => props.size ?? 'md');
const pills = computed(() => props.chips && props.relation.cardinality === 'many');
const targetOptions = computed(() =>
  props.relation.relatedObjects.map((value) => ({ value, label: labels.entity(value) })),
);
const names = ref<Record<string, string>>({});
const selectedImages = ref<Record<string, unknown>>({});
const open = ref(false);
const rootElement = ref<HTMLElement>();
const creating = ref(false);
const acceptingCreated = ref(false);
const pickerOpen = ref(false);
const pickerReference = ref<HTMLElement>();
const focusedRow = ref<string>();
let skipQuickOpen = false;
let transferringFocus = false;
watch(
  [open, pickerOpen, creating, acceptingCreated],
  () => emit('overlay', open.value || pickerOpen.value || creating.value || acceptingCreated.value),
  { flush: 'sync' },
);
const pickerFilters = ref<Filter[]>([]);
const text = ref(props.controlDraft?.search ?? '');
const editingRow = ref(props.controlDraft?.relationRow);
const rowKey = (item: RecordReference) => `${item.objectKey}:${item.recordId}`;
const rowId = (item?: RecordReference) => (item ? rowKey(item) : 'search');

function enterRow(item?: RecordReference) {
  const identity = item ? rowKey(item) : undefined;
  if (editingRow.value !== identity) text.value = '';
  editingRow.value = identity;
  if (item && props.relation.cardinality === 'many') target.value = item.objectKey;
}
function toggleQuick(value: boolean, item?: RecordReference) {
  if (!value) {
    if (editingRow.value === (item ? rowKey(item) : undefined)) open.value = false;
    return;
  }
  if (skipQuickOpen || pickerOpen.value || pickerDisabled.value) return;
  enterRow(item);
  open.value = true;
}
function editSearch(value: string, item?: RecordReference) {
  if (pickerOpen.value || editingRow.value !== (item ? rowKey(item) : undefined)) return;
  text.value = item && value === label(item) ? '' : value;
}
function rowVariant(item?: RecordReference) {
  if (props.disabled || props.substitutionLabel) return 'none';
  if (!props.quiet || props.invalid || focusedRow.value === rowId(item)) return 'outline';
  return 'ghost';
}
function focusout(event: FocusEvent, item?: RecordReference) {
  if (transferringFocus) return;
  if (
    event.relatedTarget instanceof Node &&
    event.currentTarget instanceof Node &&
    event.currentTarget.contains(event.relatedTarget)
  )
    return;
  if (!pickerOpen.value && focusedRow.value === rowId(item)) focusedRow.value = undefined;
}
function focusInput(id: string, activate = false) {
  focusedRow.value = id;
  transferringFocus = true;
  skipQuickOpen = !activate;
  void nextTick(() => {
    const rows = rootElement.value?.querySelectorAll<HTMLElement>('[data-relation-row]');
    const row =
      Array.from(rows ?? []).find((element) => element.dataset.relationRow === id) ?? rows?.[0];
    row?.querySelector<HTMLInputElement>('input:not(:disabled)')?.focus();
    skipQuickOpen = false;
    transferringFocus = false;
  });
}
function focusRow(event: FocusEvent, item?: RecordReference) {
  if (event.target instanceof HTMLInputElement) focusedRow.value = rowId(item);
}
function pick(event: MouseEvent, item?: RecordReference) {
  if (pickerDisabled.value || !(event.currentTarget instanceof HTMLElement)) return;
  if (pickerOpen.value && focusedRow.value === rowId(item)) {
    pickerOpen.value = false;
    focusInput(rowId(item));
    return;
  }
  pickerReference.value =
    event.currentTarget.closest<HTMLElement>('[data-relation-row]') ?? undefined;
  enterRow(item);
  focusedRow.value = rowId(item);
  offset.value = 0;
  pickerFilters.value = [];
  pickerOpen.value = true;
  open.value = false;
}
const search = ref(text.value.trim());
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
    selected.value = relationReferences(props.modelValue, props.relation);
  },
);
watch(target, () => {
  offset.value = 0;
  text.value = '';
  search.value = '';
  pickerFilters.value = [];
});
let timer: ReturnType<typeof setTimeout> | undefined;
watch([text, editingRow, target], ([value]) => {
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
  if (draftContext?.resolve(item)) return;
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
const storedSelected = computed(() =>
  selected.value.filter((item) => !draftContext?.resolve(item)),
);
const localSearchMatches = computed(() => {
  const search = selectedSearch.value.trim().toLocaleLowerCase();
  if (!search) return [];
  return selected.value.filter((item) =>
    draftContext?.resolve(item)?.label.toLocaleLowerCase().includes(search),
  );
});
const selectedMatches = useQuery({
  queryKey: computed(() => [
    'records',
    'relation',
    address.value,
    'search',
    selectedSearch.value.trim(),
    selectedOffset.value,
    storedSelected.value.map(rowKey),
    localSearchMatches.value.map(rowKey),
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
        const selectedIds = storedSelected.value
          .filter((item) => item.objectKey === relatedObject)
          .map((item) => item.recordId);
        if (!selectedIds.length) return { items: [], total: 0 };
        const query = {
          search: selectedSearch.value.trim(),
          limit: RELATION_LABEL_PAGE_SIZE,
          offset: Math.max(0, selectedOffset.value - localSearchMatches.value.length),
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
  () =>
    selectedMatches.data.value &&
    selectedMatches.data.value.total + localSearchMatches.value.length,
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
        names.value[rowKey({ objectKey: row.objectKey, recordId: row.id })] = recordTitle(
          row,
          targetDefinition?.titleField,
        );
    }
  },
  { immediate: true },
);
const displaySelected = computed(() =>
  props.currentPreview?.unavailable || blocksCachedData(currentError.value)
    ? []
    : selectedSearch.value.trim()
      ? [
          ...localSearchMatches.value.slice(selectedOffset.value),
          ...(selectedMatches.data.value?.items ?? []).map((row) => ({
            objectKey: row.objectKey,
            recordId: row.id,
          })),
        ].slice(0, RELATION_LABEL_PAGE_SIZE)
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
    ? (selectedMatches.data.value?.total ?? 0) + localSearchMatches.value.length
    : membershipComplete.value
      ? selected.value.length
      : (currentPage.value?.total ?? displaySelected.value.length),
);
const titleLabels = useSelectedRelationLabels(
  () => address.value,
  () => displaySelected.value.filter((item) => !draftContext?.resolve(item)),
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
const metadataApi = requireInjection(metadataPort);
const linkedSources = computed(() =>
  props.selectionOnly ? [] : [...new Set(linkedRelationFilterSources(filters.value))],
);
const linkedOperands = computed(() =>
  linkedSources.value.map((path) => {
    const [field, key] = path.split('.');
    const relation = props.metadata.relations.find((item) => item.field === field);
    const reference =
      relation?.cardinality === 'one'
        ? relationReferences(sourceValues.value[relation.field], relation)[0]
        : undefined;
    return { path, key: key!, reference };
  }),
);
function draftOperand(reference: RecordReference | undefined, key: string) {
  const snapshot = reference && draftContext?.resolve(reference);
  if (!snapshot) return;
  const relation = snapshot.metadata.relations.find((entry) => entry.field === key);
  const raw = snapshot.values[key];
  return { value: relation ? relationReferences(raw, relation)[0] : raw };
}
async function persistedOperand(reference: RecordReference, key: string, signal: AbortSignal) {
  const descriptor = await metadataApi.object(reference.objectKey, signal);
  const relation = descriptor.relations.find((item) => item.field === key);
  if (relation && relation.cardinality !== 'one') return;
  const row = await records.get(
    reference.objectKey,
    reference.recordId,
    signal,
    relation ? { fields: [key], limit: 1 } : undefined,
  );
  if (!relation) return row.values[key];
  const related = row.relationPreviews?.[key]?.items?.[0];
  return related ? { objectKey: related.objectKey, recordId: related.id } : undefined;
}
const linkedValues = useQuery({
  queryKey: computed(() => [
    'records',
    'relation-filter-operands',
    linkedOperands.value.map(({ path, key, reference }) => [
      path,
      reference,
      draftOperand(reference, key),
    ]),
  ]),
  enabled: computed(
    () => active() && (open.value || pickerOpen.value) && linkedSources.value.length > 0,
  ),
  queryFn: async ({ signal }) =>
    Object.fromEntries(
      await Promise.all(
        linkedOperands.value.map(async ({ path, key, reference }) => {
          const draft = draftOperand(reference, key);
          const value = draft
            ? draft.value
            : reference
              ? await persistedOperand(reference, key, signal)
              : undefined;
          return [path, value];
        }),
      ),
    ),
});
const uniqueSets = computed(() =>
  (props.metadata.uniqueFieldSets ?? []).filter((fields) => fields.includes(props.field.key)),
);
const uniqueValues = computed(() =>
  Object.fromEntries(
    uniqueSets.value
      .flatMap((fields) => fields.filter((field) => field !== props.field.key))
      .filter(
        (field) =>
          sourceValues.value[field] != null && typeof sourceValues.value[field] !== 'symbol',
      )
      .map((field) => [field, sourceValues.value[field]]),
  ),
);
function matchesDraftValue(field: string, value: unknown) {
  const relation = props.metadata.relations.find((item) => item.field === field);
  return relation
    ? sameValue(
        relationReferences(value, relation),
        relationReferences(sourceValues.value[field], relation),
      )
    : sameValue(value, sourceValues.value[field]);
}
const occupiedDraftIds = computed(() => {
  const current = draftContext?.self()?.recordId;
  return [
    ...new Set(
      (draftContext?.children() ?? []).flatMap((draft) => {
        if (
          draft.recordId === current ||
          draft.objectKey !== props.metadata.key ||
          !uniqueSets.value.some((group) =>
            group.every(
              (field) =>
                field === props.field.key ||
                (Object.hasOwn(uniqueValues.value, field) &&
                  matchesDraftValue(field, draft.values[field])),
            ),
          )
        )
          return [];
        return relationReferences(draft.values[props.field.key], props.relation)
          .filter((reference) => reference.objectKey === target.value)
          .map((reference) => reference.recordId);
      }),
    ),
  ];
});
const candidateFilters = computed(() => {
  try {
    return {
      filters: [
        ...(props.selectionOnly
          ? []
          : resolveRelationFilters(
              filters.value,
              sourceValues.value,
              props.metadata.relations,
              (path) => linkedValues.data.value?.[path],
            )),
        ...(pickerOpen.value ? pickerFilters.value : []),
        ...(!props.selectionOnly && occupiedDraftIds.value.length
          ? [{ field: 'recordId', op: 'not_in', value: occupiedDraftIds.value } as const]
          : []),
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
  storedSelected.value
    .filter((item) => item.objectKey === target.value)
    .map((item) => item.recordId),
);
const waitingForSearch = computed(() => text.value.trim() !== search.value);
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
    props.selectionOnly || props.record ? undefined : uniqueValues.value,
    props.selectionOnly ? (props.candidateSource ?? 'relation') : 'relation',
  ]),
  enabled: computed(
    () =>
      active() &&
      (open.value || pickerOpen.value) &&
      Boolean(target.value) &&
      membershipComplete.value &&
      (!linkedSources.value.length || linkedValues.isSuccess.value || linkedValues.isError.value),
  ),
  queryFn: async ({ signal }) => {
    if (linkedValues.isError.value) throw linkedValues.error.value;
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
            undefined,
            uniqueValues.value,
          );
  },
});
const RecordCreate = computed(() =>
  definition.data.value ? creation.resolve(definition.data.value, 'relation') : undefined,
);
const draftOwner = computed(() => {
  const snapshot = !props.record && !props.selectionOnly && draftContext?.self();
  return snapshot && snapshot.objectKey === props.metadata.key ? snapshot : undefined;
});
const inverse = computed(
  () =>
    definition.data.value &&
    inverseCreateRelation(props.relation, definition.data.value, props.metadata.key),
);
function editableStaged(reference: RecordReference) {
  return (
    !!draftOwner.value &&
    !props.disabled &&
    !draftContext?.parent() &&
    draftContext
      ?.children()
      .some(
        (child) =>
          child.fieldKey === props.field.key &&
          child.objectKey === reference.objectKey &&
          child.recordId === reference.recordId,
      )
  );
}
const canCreate = computed(
  () =>
    !props.selectionOnly &&
    !props.disabled &&
    !(draftOwner.value && inverse.value && draftContext?.parent()) &&
    props.field.config['allowCreate'] !== false &&
    Boolean(RecordCreate.value),
);
const pickerDisabled = computed(() => props.disabled || Boolean(currentError.value));
// A click on the picker can itself start a membership read when the field gains focus.
const busy = computed(
  () => pickerDisabled.value || (requireFull.value && !membershipComplete.value),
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
  const draft = draftContext?.resolve(item);
  if (draft) return draft.label;
  const record = presentationRows.value.find(
    (row) => row.objectKey === item.objectKey && row.id === item.recordId,
  );
  const metadata = definitions.value[item.objectKey];
  if (record && (record.referenceLabel || metadata))
    return recordTitle(record, metadata?.titleField);
  return titleLabels.data.value?.labels[rowKey(item)] ?? names.value[rowKey(item)] ?? item.recordId;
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
  if (draftOwner.value) draftContext?.prune(props.field.key, items);
  emit(
    'update:modelValue',
    props.selectionOnly
      ? props.relation.cardinality === 'many'
        ? items
        : (items[0] ?? null)
      : relationValue(items, props.relation),
  );
}
function isProtected(item: RecordReference) {
  const row = presentationRow(item);
  return row
    ? row.referenceReadable === false
    : savedReferences.value.some((entry) => rowKey(entry) === rowKey(item));
}
function canRemove(item: RecordReference) {
  return (
    !pickerDisabled.value &&
    !isProtected(item) &&
    (props.selectionOnly || !props.field.required || selected.value.length > 1)
  );
}
function remove(item: RecordReference) {
  if (!canRemove(item)) return;
  text.value = '';
  commit(selected.value.filter((value) => rowKey(value) !== rowKey(item)));
}
const rows = computed(() =>
  props.substitutionLabel || pills.value
    ? [undefined]
    : [...displaySelected.value, ...(canAppend.value ? [undefined] : [])],
);
const candidateById = computed(
  () =>
    new Map(
      (candidates.data.value?.items ?? []).map((record) => [
        rowKey({ objectKey: record.objectKey, recordId: record.id }),
        record,
      ]),
    ),
);
function option(item: RecordReference): RecordSearchOption {
  return {
    id: rowKey(item),
    label: label(item),
    removable: canRemove(item),
    color: referenceTagColor(presentationRow(item), definitions.value[item.objectKey]?.ui.color),
  };
}
const candidateOptions = computed<RecordSearchOption[]>(() =>
  [...candidateById.value].map(([id, record]) => ({
    id,
    label: candidateTitle(record),
    disabled:
      busy.value ||
      waitingForSearch.value ||
      selected.value.some(
        (item) => rowKey(item) === id && (pills.value || editingRow.value !== id),
      ),
  })),
);
function updatePills(value: RecordSearchOption | RecordSearchOption[] | undefined) {
  if (busy.value || !Array.isArray(value)) return;
  const next = new Set(value.map(({ id }) => id));
  const rendered = new Set(displaySelected.value.map(rowKey));
  const previous = new Set(selected.value.map(rowKey));
  const addition = value.find(({ id }) => !previous.has(id));
  if (addition) {
    chooseCandidate(addition.id);
    return;
  }
  const retained = selected.value.filter(
    (item) => !rendered.has(rowKey(item)) || next.has(rowKey(item)) || !canRemove(item),
  );
  if (retained.length !== selected.value.length) {
    text.value = '';
    commit(retained);
  }
}
function chooseCandidate(id: string) {
  const candidate = candidateById.value.get(id);
  if (!candidate || candidateOptions.value.find((item) => item.id === id)?.disabled) return;
  choose(candidate);
}
function choose(record: ReferenceCandidate) {
  if (busy.value) return;
  const reference = { objectKey: record.objectKey, recordId: record.id };
  const id = rowKey(reference);
  if ('values' in record) selectedImages.value[id] = record.values['recordImage'];
  names.value[id] = candidateTitle(record);
  const replacing = selected.value.findIndex((item) => rowKey(item) === editingRow.value);
  if (replacing >= 0) {
    if (isProtected(selected.value[replacing]!)) return;
    if (selected.value.some((item, index) => index !== replacing && rowKey(item) === id)) return;
    commit(selected.value.map((item, index) => (index === replacing ? reference : item)));
  } else if (!selected.value.some((item) => rowKey(item) === id)) {
    commit(props.relation.cardinality === 'many' ? [...selected.value, reference] : [reference]);
  }
  const restoringFocus =
    props.relation.cardinality === 'one' || (pickerOpen.value && replacing >= 0);
  const focusRow =
    pills.value || (props.relation.cardinality === 'many' && replacing < 0) ? 'search' : id;
  text.value = '';
  editingRow.value = undefined;
  if (restoringFocus) {
    pickerOpen.value = false;
    open.value = false;
    focusInput(focusRow);
  }
  creating.value = false;
}
function menuUpdate(value: RecordSearchOption | RecordSearchOption[] | undefined) {
  if (pills.value) updatePills(value);
  else if (value && !Array.isArray(value)) chooseCandidate(value.id);
}
function canSearch(item?: RecordReference) {
  return !props.disabled && !props.substitutionLabel && (!item || !isProtected(item));
}
function reference(id: string) {
  return selected.value.find((item) => rowKey(item) === id);
}
function candidateReference(id: string) {
  const candidate = candidateById.value.get(id);
  return candidate ? { objectKey: candidate.objectKey, recordId: candidate.id } : undefined;
}
function candidateImage(id: string) {
  const candidate = candidateById.value.get(id);
  return candidate && 'values' in candidate ? candidate.values['recordImage'] : undefined;
}
function searchFor(item?: RecordReference) {
  return editingRow.value === (item ? rowKey(item) : undefined) ? text.value : '';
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
    const parent = props.record
      ? { objectKey: props.record.objectKey, recordId: props.record.id }
      : draftOwner.value;
    createPreset.value = relatedCreatePreset(
      source,
      values,
      targetDefinition,
      props.relation,
      parent,
    );
    if (
      draftOwner.value &&
      inverse.value &&
      draftContext &&
      !creation.command?.(targetDefinition)
    ) {
      open.value = false;
      pickerOpen.value = false;
      const child = await draftContext.open(
        props.field.key,
        inverse.value.field,
        target.value,
        createPreset.value,
      );
      if (child)
        choose({ id: child.recordId, objectKey: child.objectKey, referenceLabel: child.label });
      creating.value = false;
      return;
    }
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
  <FieldTheme :size="size">
    <div v-bind="$attrs" ref="rootElement" class="grid min-w-0 gap-2">
      <ErrorState
        v-if="currentError || titleLabels.error.value"
        :error="currentError || titleLabels.error.value || labels.t('invalidValue')"
        @retry="retryCurrent"
      />
      <LocalSearch
        v-if="
          !compact &&
          !selectionOnly &&
          relation.cardinality === 'many' &&
          (selected.length > RELATION_LABEL_PAGE_SIZE || selectedSearch)
        "
        v-model="selectedSearch"
        :size="size"
        :placeholder="labels.t('search')"
        :aria-label="uiText('relationsSearchRelatedRecords')"
      />
      <div
        class="grid min-w-0 gap-2"
        :data-collection-preview="relation.cardinality === 'many' && !pills ? '' : undefined"
        :data-collection-total="pills ? undefined : previewCount"
        :data-collection-wrap="pills ? '' : undefined"
      >
        <UFieldGroup
          v-for="(item, index) in rows"
          v-show="!item || preview?.limit.value === undefined || index < preview.limit.value"
          :key="rowId(item)"
          :size="size"
          :data-relation-row="rowId(item)"
          :data-collection-row="item ? '' : undefined"
          :data-collection-addition="!item && !pills ? '' : undefined"
          class="collection-editor__row relation-input__row w-full items-stretch"
          :class="{ 'relation-chip-input': pills }"
          @focusin="focusRow($event, item)"
          @focusout="focusout($event, item)"
        >
          <USelectMenu
            v-if="showTarget && (!item || relation.cardinality === 'one') && !substitutionLabel"
            v-model="target"
            :items="targetOptions"
            value-key="value"
            :size="size"
            :variant="rowVariant(item)"
            :search-input="false"
            :placeholder="labels.t('chooseRecordType')"
            :aria-label="labels.t('object')"
          />
          <RecordSearchMenu
            v-if="canSearch(item) || (pills && !substitutionLabel)"
            :key="resetKey"
            :disabled="disabled"
            :open="open && editingRow === (item ? rowKey(item) : undefined) && !pickerOpen"
            :search-term="searchFor(item)"
            :model-value="pills ? displaySelected.map(option) : item ? option(item) : undefined"
            :items="candidateOptions"
            :multiple="pills"
            :size="size"
            :variant="rowVariant(item)"
            :invalid="invalid"
            :loading="
              open &&
              !pickerOpen &&
              (waitingForSearch || candidates.isFetching.value || !membershipComplete)
            "
            :readonly="busy || undefined"
            :aria-busy="busy || undefined"
            :placeholder="labels.t('choose')"
            :aria-label="
              item && relation.cardinality === 'many' ? `${fieldLabel} ${index + 1}` : fieldLabel
            "
            :aria-invalid="invalid || undefined"
            :aria-describedby="describedBy"
            class="min-w-0 flex-1"
            @update:open="toggleQuick($event, item)"
            @update:search-term="editSearch($event, item)"
            @update:model-value="menuUpdate"
          >
            <template v-if="item && hasImage(item)" #leading>
              <ImageValue
                :reference-size="size"
                :object-key="item.objectKey"
                :value="imageValue(item)"
                :title="label(item)"
              />
            </template>
            <template #item-leading="{ item: entry }">
              <ImageValue
                :reference-size="size"
                v-if="candidateReference(entry.id) && hasImage(candidateReference(entry.id)!)"
                :object-key="candidateReference(entry.id)!.objectKey"
                :value="candidateImage(entry.id)"
                :title="entry.label"
              />
            </template>
            <template v-if="pills" #tags-item-text="{ item: entry }">
              <ULink
                raw
                v-if="reference(entry.id) && referenceRoute(reference(entry.id)!)"
                :to="referenceRoute(reference(entry.id)!)!"
                @click.stop
                >{{ entry.label }}</ULink
              >
              <ULink
                v-else-if="reference(entry.id) && editableStaged(reference(entry.id)!)"
                as="button"
                type="button"
                raw
                @click.stop="draftContext?.edit(reference(entry.id)!)"
                >{{ entry.label }}</ULink
              >
              <template v-else>{{ entry.label }}</template>
            </template>
            <template v-if="canCreate || candidates.error.value" #content-top>
              <ErrorState
                v-if="candidates.error.value"
                :error="candidates.error.value"
                @retry="candidates.refetch()"
              />
              <UButton
                v-if="canCreate"
                type="button"
                color="neutral"
                variant="ghost"
                :size="size"
                icon="i-tabler-plus"
                :disabled="busy"
                @click="create"
                >{{ labels.t('create') }}</UButton
              >
            </template>
          </RecordSearchMenu>
          <UInput
            v-else
            :size="size"
            variant="none"
            :model-value="substitutionLabel ?? (item ? label(item) : '')"
            :placeholder="labels.t('choose')"
            :aria-label="
              item && relation.cardinality === 'many' ? `${fieldLabel} ${index + 1}` : fieldLabel
            "
            :aria-invalid="invalid || undefined"
            :aria-describedby="describedBy"
            disabled
            readonly
            class="min-w-0 flex-1"
            :ui="{
              base: [fieldFocusClasses.dormant, fieldFocusClasses.input].filter(Boolean).join(' '),
            }"
          >
            <template v-if="item && hasImage(item)" #leading>
              <ImageValue
                :reference-size="size"
                :object-key="item.objectKey"
                :value="imageValue(item)"
                :title="label(item)"
              />
            </template>
          </UInput>
          <UButton
            v-if="item && (editableStaged(item) || referenceRoute(item))"
            type="button"
            color="neutral"
            :variant="rowVariant(item) === 'outline' ? 'outline' : 'ghost'"
            :size="size"
            square
            class="shrink-0 self-stretch"
            :to="referenceRoute(item)"
            @click="editableStaged(item) && draftContext?.edit(item)"
            icon="i-tabler-external-link"
            :aria-label="label(item)"
          />
          <UButton
            v-if="canCreate && (!item || relation.cardinality === 'one') && !substitutionLabel"
            type="button"
            color="neutral"
            :variant="rowVariant(item) === 'outline' ? 'outline' : 'ghost'"
            :size="size"
            square
            class="shrink-0 self-stretch"
            icon="i-tabler-plus"
            :disabled="busy"
            :aria-label="labels.t('create')"
            @click="create"
          />
          <UButton
            v-if="
              (!disabled || substitutionLabel) &&
              (!item ||
                relation.cardinality === 'one' ||
                (index === 0 && (singleLine || $slots.fx)))
            "
            type="button"
            :color="invalid ? 'error' : 'neutral'"
            :variant="rowVariant(item) === 'outline' ? 'outline' : 'ghost'"
            :size="size"
            square
            class="shrink-0 self-stretch"
            icon="i-tabler-list-search"
            :aria-label="labels.t('choose')"
            aria-haspopup="dialog"
            :aria-expanded="pickerOpen && focusedRow === rowId(item)"
            :disabled="pickerDisabled || Boolean(substitutionLabel) || (item && isProtected(item))"
            :aria-describedby="describedBy"
            @click="pick($event, item)"
          />
          <UButton
            v-if="item && canRemove(item)"
            type="button"
            color="neutral"
            :variant="rowVariant(item) === 'outline' ? 'outline' : 'ghost'"
            :size="size"
            square
            class="shrink-0 self-stretch"
            icon="i-tabler-x"
            :aria-label="`${labels.t('unlink')}: ${label(item)}`"
            :disabled="busy"
            @click="remove(item)"
          />
          <slot v-if="index === 0" name="fx" />
        </UFieldGroup>
      </div>
      <RecordSearchPopover
        v-model:open="pickerOpen"
        v-model:search-term="text"
        :reference="pickerReference"
        :size="size"
        :label="`${labels.t('choose')}: ${labels.entity(target)}`"
        :items="candidateOptions"
        :loading="waitingForSearch || candidates.isFetching.value || !membershipComplete"
        :disabled="busy"
        :error="currentError ?? candidates.error.value"
        :offset="offset"
        :limit="20"
        :total="candidates.data.value?.total ?? 0"
        @choose="chooseCandidate"
        @restore="focusInput(focusedRow ?? 'search')"
        @retry="currentError ? retryCurrent() : candidates.refetch()"
        @page="offset = $event"
      >
        <template v-if="showTarget || (definition.data.value && !labelsOnly) || canCreate" #tools>
          <USelectMenu
            v-if="showTarget"
            v-model="target"
            :items="targetOptions"
            value-key="value"
            :size="size"
            :placeholder="labels.t('chooseRecordType')"
            :aria-label="labels.t('object')"
            :search-input="false"
            :ui="{ content: 'z-60' }"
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
          <UButton
            v-if="canCreate"
            type="button"
            color="neutral"
            variant="outline"
            :size="size"
            icon="i-tabler-plus"
            :disabled="busy"
            @click="create"
            >{{ labels.t('create') }}</UButton
          >
        </template>
        <template #item-leading="{ item }">
          <ImageValue
            :reference-size="size"
            v-if="candidateReference(item.id) && hasImage(candidateReference(item.id)!)"
            :object-key="candidateReference(item.id)!.objectKey"
            :value="candidateImage(item.id)"
            :title="item.label"
          />
        </template>
      </RecordSearchPopover>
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
      <RecordOpeningHost
        v-if="creating && !creationPanel && !(draftOwner && inverse)"
        :object-key="target"
        :values="createPreset"
        context="relation"
        related
        @created="acceptCreated"
        @close="creating = false"
      />
    </div>
  </FieldTheme>
</template>
