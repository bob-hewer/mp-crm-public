<script setup lang="ts">
import { useRelationFieldRules } from '@core/forms/field-rule-context';
import UButton from '@nuxt/ui/components/Button.vue';
import { translateUi, useUiText } from '@core/i18n/ui-text';
import { computed, inject, provide, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { cloneJson } from '@core/value/clone-json';
import { collectionPreviewContext } from '@core/ui/collection-preview-context';
import { inlineDraftContext } from '@core/forms/inline-draft-context';
import { draftFieldType } from '@core/forms/record-draft';
import { fieldActivation } from '@core/records/field-activation';
import type { ControlDraft, DraftEntry } from '@core/forms/record-draft';
import { useViewActivity } from '@core/runtime/view-activity';
import { useObjectDefinitions } from '@core/metadata/use-object-definitions';
import QuietButton from '@core/ui/QuietButton.vue';
import type { ObjectDescriptor, RelationDescriptor } from '@core/metadata/contracts';
import type { RecordEnvelope } from '@core/records/contracts';
import { useRelationPage } from '@core/relations/use-relation-page';
import { relationDelta } from '@core/relations/relation-delta';
import { fieldPlacementContext } from '@core/layouts/field-placement-context';
import { useLabels } from '@core/i18n/use-labels';
import RelationInput from '@core/relations/views/RelationInput.vue';
import RelationLinks from '@core/relations/views/RelationLinks.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import LocalSearch from '@core/ui/LocalSearch.vue';
import { useRelationPreviews } from '@core/relations/use-relation-previews';
import FieldEditingNotice from '@core/fields/FieldEditingNotice.vue';
import { useFieldEditing } from '@core/fields/use-field-editing';
import { fieldAddressKey } from '@core/fields/field-highlight';
import { sameValue } from '@core/records/value-equality';
import { relationValue } from '@core/relations/relation-values';
import { useRecordActions } from '@core/records/use-record-actions';
import PaginationBar from '@core/ui/PaginationBar.vue';
import LoadingState from '@core/ui/LoadingState.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import RecordFieldShell from '@core/ui/RecordFieldShell.vue';
import { relationPanelPosition } from '@core/relations/relation-panel-position';
import { blocksCachedData } from '@core/http/errors';
import FieldErrorTooltip from '@core/ui/FieldErrorTooltip.vue';
import { useInlineRecordValidation } from '@core/forms/record-validation';
import { publicErrorDescription } from '@core/ui/notification-diagnostics';
const uiText = useUiText();

const props = defineProps<{
  record: RecordEnvelope;
  metadata: ObjectDescriptor;
  relation: RelationDescriptor;
  compact?: boolean;
  lazy?: boolean;
  previewLimit?: number;
  disabled?: boolean;
  chips?: boolean;
  hideLabel?: boolean;
  triggerOnly?: boolean;
}>();
const labels = useLabels();
const placement = inject(fieldPlacementContext, undefined);
const showChips = computed(() => props.chips || placement?.value.collectionStyle === 'chips');
const fieldLabel = computed(
  () =>
    placement?.value.title ||
    (props.relation.sharedTags
      ? translateUi('relationDisplayTags')
      : labels.field(props.metadata.key, props.relation.field)),
);
const active = useViewActivity();
const draft = inject(inlineDraftContext, undefined);
const restored = draft?.get?.(props.relation.field);
const editing = ref(Boolean(restored));
const coordination = useFieldEditing(
  () => ({
    objectKey: props.metadata.key,
    recordId: props.record.id,
    fieldKey: props.relation.field,
  }),
  () => cancelEdit(),
);
watch(
  editing,
  (value) => {
    if (value) coordination.begin();
  },
  { flush: 'sync' },
);
const resetKey = ref(0);
const overlayOpen = ref(false);
async function finishFocus(event?: FocusEvent) {
  const element = root.value?.$el as HTMLElement | undefined;
  const inside = (target: EventTarget | null) =>
    target instanceof Node &&
    (element?.contains(target) ||
      modalBody.value?.contains(target) ||
      (target instanceof Element &&
        target.closest('[data-field-editing-owner]')?.getAttribute('data-field-editing-owner') ===
          fieldAddressKey({
            objectKey: props.metadata.key,
            recordId: props.record.id,
            fieldKey: props.relation.field,
          })));
  // Native focusout can run a microtask before focusin sets activeElement.
  // Preserve transitions within this composite field (including its portal).
  if (inside(event?.relatedTarget ?? null)) return;
  await nextTick();
  if (!editing.value || overlayOpen.value || inside(document.activeElement)) return;
  if (pendingSave) {
    await pendingSave;
    return;
  }
  if (inputError.value || validation.issues[props.relation.field]) return;
  if (controls.value?.invalid) await save();
  else if (pending.value === undefined || sameValue(pending.value, original.value)) cancelEdit();
  else await save();
}
watch(overlayOpen, (open) => {
  if (!open) void finishFocus();
});
const root = ref<InstanceType<typeof RecordFieldShell>>();
const expanded = ref(false);
const lazySingle = computed(
  () => props.lazy && props.compact && props.relation.cardinality === 'one',
);
const passiveSingle = computed(() => lazySingle.value && !editing.value && !expanded.value);
const panelActivated = computed<boolean>((before) => before || expanded.value);
const parentPreview = inject(collectionPreviewContext, undefined);
const collectionExpanded = computed(
  () => expanded.value || parentPreview?.expanded?.value === true,
);
provide(collectionPreviewContext, {
  limit: computed(() =>
    props.compact ? (expanded.value ? undefined : 1) : parentPreview?.limit.value,
  ),
  more: parentPreview?.more ?? ref(0),
  expanded: collectionExpanded,
});
const panelStyle = ref<ReturnType<typeof relationPanelPosition>>();
let panelTrigger: HTMLElement | undefined;
const panelContent = computed(() => ({
  style: panelStyle.value,
  onCloseAutoFocus: (event: Event) => {
    event.preventDefault();
    panelTrigger?.focus();
  },
}));
function expand(event: MouseEvent) {
  const button = event.currentTarget;
  if (button instanceof HTMLElement) {
    panelTrigger = button;
    const cell = button.closest('td') ?? button.parentElement;
    if (cell)
      panelStyle.value = relationPanelPosition(cell.getBoundingClientRect(), {
        width: window.innerWidth,
        height: window.innerHeight,
      });
  }
  expanded.value = true;
}
const modalBody = ref<HTMLElement>();
const previews = useRelationPreviews();
const summary = computed(() => {
  const value = previews?.(props.record.id, props.relation.field);
  return props.compact || value?.hydrated ? value : undefined;
});
async function beginEdit() {
  if (editing.value || !writable.value || actions.busy.value) return;
  if (props.compact) {
    original.value = undefined;
    pending.value = undefined;
  }
  editing.value = true;
  inputError.value = '';
  validation.clear(props.relation.field);
  await nextTick();
  const element: HTMLElement | undefined = root.value?.$el;
  const editor = expanded.value ? modalBody.value : element;
  (
    editor?.querySelector<HTMLElement>('input:not([readonly]):not([disabled]),[role="combobox"]') ??
    editor?.querySelector<HTMLElement>('input[readonly]:not([disabled]),button:not([disabled])')
  )?.focus();
}
function cancelEdit() {
  const current = coordination.state.value;
  if (current?.record && current.record.version >= props.record.version)
    original.value = current.value === undefined ? undefined : cloneJson(current.value);
  coordination.end();
  draft?.clear(props.relation.field);
  controls.value = undefined;
  inputError.value = '';
  validation.clear(props.relation.field);
  editing.value = false;
  pending.value = undefined;
  resetKey.value++;
  blurEditor();
}
function blurEditor() {
  const element = document.activeElement;
  if (
    element instanceof HTMLElement &&
    ((root.value?.$el as HTMLElement | undefined)?.contains(element) ||
      modalBody.value?.contains(element))
  )
    element.blur();
}

const pending = ref<unknown>(restored?.value);
const original = ref<unknown>(restored?.original);
watch(
  () => summary.value?.page,
  (page) => {
    if (
      !page ||
      page.total !== page.items.length ||
      page.complete === false ||
      editing.value ||
      actions.busy.value ||
      pending.value !== undefined
    )
      return;
    const state = coordination.state.value;
    if (state?.record && state.record.version >= props.record.version) return;
    const value = relationValue(
      page.items.map((record) => ({ objectKey: record.objectKey, recordId: record.id })),
      props.relation,
    );
    if (!sameValue(original.value, value)) {
      original.value = value;
      resetKey.value++;
    }
  },
  { flush: 'post' },
);
watch(
  () => coordination.state.value,
  (state) => {
    if (
      !state?.record ||
      state.record.version < props.record.version ||
      editing.value ||
      actions.busy.value
    )
      return;
    if (sameValue(original.value, state.value)) return;
    original.value = state.value === undefined ? undefined : cloneJson(state.value);
    resetKey.value++;
  },
  { flush: 'post' },
);
const controls = ref<ControlDraft | undefined>(restored?.entry?.controls);
let inputRevision = 0;
const validation = useInlineRecordValidation(() => props.metadata.key);
const inputError = ref('');
function pendingControl(value: ControlDraft) {
  if (!editing.value || !writable.value) return;
  inputRevision++;
  // Focusing a selected row emits a control draft as well. Keep a rejected
  // membership change visible until the user actually edits or cancels it.
  if ((value.search ?? '') !== (controls.value?.search ?? '')) inputError.value = '';
  controls.value = value;
  const entry: DraftEntry = {
    input: JSON.stringify(pending.value ?? original.value),
    state: 'value',
    controls: value,
  };
  draft?.change(
    props.relation.field,
    pending.value ?? original.value,
    !value.invalid,
    entry,
    original.value,
  );
}
function loaded(value: unknown) {
  // Presence may advance before the card's committed projection catches up.
  if ((coordination.state.value?.record?.version ?? 0) > props.record.version) return;
  const unchanged = pending.value === undefined || sameValue(pending.value, original.value);
  if (unchanged || original.value === undefined) {
    original.value = value === undefined ? undefined : cloneJson(value);
    // A typed picker search is a control draft, not an edited membership list.
    if (unchanged) {
      pending.value = undefined;
      if (controls.value) pendingControl(controls.value);
    }
  }
}
function keydown(event: KeyboardEvent) {
  if (!editing.value || event.defaultPrevented || event.isComposing || actions.busy.value) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    cancelEdit();
  }
  if (
    event.key === 'Enter' &&
    !(event.target instanceof Element && event.target.closest('button,a'))
  ) {
    event.preventDefault();
    event.stopPropagation();
    void save();
  }
}
watch(
  pending,
  (value) => {
    if (value === undefined) draft?.clear(props.relation.field);
    else draft?.change(props.relation.field, value, true, undefined, original.value);
  },
  { flush: 'sync' },
);
const actions = useRecordActions();
const saving = ref(false);
watch(
  [actions.busy, saving],
  ([busy, queued]) => draft?.setBusy?.(props.relation.field, busy || queued),
  { flush: 'sync' },
);
const unregisterAutosave = draft?.registerAutosave?.(async () => {
  if (pendingSave) await pendingSave;
});
onBeforeUnmount(() => {
  unregisterAutosave?.();
  draft?.setBusy?.(props.relation.field, false);
});
const { field, state } = useRelationFieldRules(props, () => props.relation.field);
const incompatible = computed(() => {
  const sourceType = draft?.get?.(props.relation.field)?.entry?.sourceType;
  return (
    sourceType !== undefined &&
    (!field.value?.uiEditable || sourceType !== draftFieldType(field.value))
  );
});
let pendingSave: Promise<boolean> | undefined;
function save(): Promise<boolean> {
  if (pendingSave) return pendingSave;
  saving.value = true;
  pendingSave = Promise.resolve()
    .then(performSave)
    .catch((reason: unknown) => {
      if (!validation.report(reason, props.relation.field))
        inputError.value = publicErrorDescription(reason);
      return false;
    })
    .finally(() => {
      pendingSave = undefined;
      saving.value = false;
    });
  return pendingSave;
}
function saveCreatedSelection() {
  if (!writable.value) return;
  editing.value = true;
  coordination.begin();
  void save();
}
async function performSave() {
  if (actions.busy.value) return false;
  if (!writable.value || incompatible.value) return false;
  if (controls.value?.invalid) {
    inputError.value = translateUi('relationsSelectARecordOrClearTheSearch');
    validation.show(
      [{ field: props.relation.field, text: inputError.value }],
      props.relation.field,
    );
    return false;
  }
  if (pending.value === undefined || sameValue(pending.value, original.value)) {
    cancelEdit();
    return true;
  }
  const baseline = props.record.values[props.relation.field];
  const submitted = cloneJson(pending.value);
  const revision = inputRevision;
  const intent =
    props.relation.cardinality === 'many' ? relationDelta(original.value, submitted) : submitted;
  if (intent === undefined) {
    inputError.value = labels.t('invalidValue');
    validation.show(
      [{ field: props.relation.field, text: inputError.value }],
      props.relation.field,
    );
    return false;
  }
  const result = await actions.updateQueued(
    () => props.record,
    { [props.relation.field]: intent },
    props.metadata.modelRevision,
    (latest) => sameValue(latest.values[props.relation.field], baseline),
    original.value === undefined ? undefined : { [props.relation.field]: original.value },
    { errorMode: 'throw' },
  );
  if (result) {
    inputError.value = '';
    validation.accepted(props.relation.field);
    original.value = Object.hasOwn(result.values, props.relation.field)
      ? cloneJson(result.values[props.relation.field])
      : submitted;
    if (
      revision !== inputRevision &&
      editing.value &&
      pending.value !== undefined &&
      (!sameValue(pending.value, submitted) || controls.value?.invalid)
    ) {
      if (controls.value) pendingControl(controls.value);
      else draft?.change(props.relation.field, pending.value, true, undefined, original.value);
      return false;
    }
    coordination.end();
    editing.value = false;
    controls.value = undefined;
    pending.value = undefined;
    blurEditor();
  } else {
    inputError.value = translateUi('relationsCouldNotSaveTheRelationTryAgain');
  }
  return Boolean(result);
}
async function closeExpanded(open: boolean) {
  if (open) {
    expanded.value = true;
    return;
  }
  if (actions.busy.value) return;
  if (writable.value && !(await save())) return;
  expanded.value = false;
}
watch(
  () => Boolean(draft?.get?.(props.relation.field)),
  (exists, before) => {
    if (!exists && before) {
      original.value = pending.value ?? original.value;
      pending.value = undefined;
      controls.value = undefined;
      editing.value = false;
    }
  },
);
const offset = ref(0);
const relationSearch = ref('');
watch(relationSearch, () => {
  offset.value = 0;
});
const address = computed(() => ({
  descriptor: props.relation,
  anchor: { objectKey: props.record.objectKey, recordId: props.record.id },
}));
const writable = computed(
  () =>
    state.value?.editable === true &&
    field.value?.uiEditable === true &&
    field.value.inlineEditable === true &&
    props.metadata.actions['update'] === true &&
    !props.disabled &&
    !summary.value?.unavailable &&
    props.relation.relatedObjects.length > 0,
);
// A hydrated prefix is enough for the bounded list. Native tags render the whole
// current page, so read that page when hydration supplied only its first few records.
const displaySummary = computed(() => {
  const snapshot = summary.value;
  if (collectionExpanded.value || offset.value || relationSearch.value) return undefined;
  if (
    showChips.value &&
    !props.compact &&
    !snapshot?.error &&
    snapshot?.page &&
    snapshot.page.items.length < Math.min(50, snapshot.page.total)
  )
    return undefined;
  return snapshot;
});
const query = useRelationPage(
  () => address.value,
  () => offset.value,
  () =>
    active() &&
    (!writable.value ||
      (props.compact &&
        (props.relation.cardinality === 'many' || passiveSingle.value) &&
        !expanded.value &&
        !summary.value)) &&
    !summary.value?.unavailable &&
    !displaySummary.value,
  () => relationSearch.value.trim(),
);
const targetMetadata = useObjectDefinitions(
  () => props.relation.relatedObjects,
  () =>
    active() &&
    (!summary.value?.hydrated ||
      editing.value ||
      collectionExpanded.value ||
      (showChips.value && !writable.value)),
);
const displayed = computed(() =>
  displaySummary.value ? displaySummary.value.page : query.data.value,
);
const displayError = computed(() =>
  displaySummary.value ? displaySummary.value.error : query.error.value,
);
const displayPending = computed(() =>
  displaySummary.value ? displaySummary.value.pending : query.isPending.value,
);
</script>

<template>
  <RecordFieldShell
    v-if="state?.visible !== false"
    :data-label-position="placement?.labelPosition"
    :data-hide-title="placement?.hideTitle || undefined"
    :address="{ objectKey: metadata.key, recordId: record.id, fieldKey: relation.field }"
    :data-field-key="relation.field"
    ref="root"
    :compact="compact"
    :class="[
      compact ? 'relation-table-field flex items-center gap-1 w-full' : '',
      { 'relation-table-field--trigger': triggerOnly },
      'record-field--quiet',
      {
        'record-field--interactive': writable,
        'record-field--relation-chips': showChips && !compact,
      },
      { 'relation-table-field--many': compact && relation.cardinality === 'many' },
    ]"
    @keydown="keydown"
    @click="
      if (compact && relation.cardinality !== 'many' && writable && fieldActivation($event))
        beginEdit();
    "
    @focusin="
      if (writable && (!compact || expanded || (relation.cardinality !== 'many' && !passiveSingle)))
        editing = true;
    "
    @focusout="finishFocus"
  >
    <div v-if="!compact && !hideLabel" class="record-field-heading">
      <span class="text-sm font-medium" :title="fieldLabel">{{ fieldLabel }}</span>
    </div>
    <div
      v-if="
        !triggerOnly &&
        compact &&
        (!writable || expanded || passiveSingle || relation.cardinality === 'many')
      "
      class="relation-table-field__preview min-w-0 grow"
    >
      <UButton
        color="neutral"
        variant="link"
        size="sm"
        :ui="{ base: 'p-0 focus-visible:outline-1' }"
        v-if="passiveSingle && writable"
        type="button"
        class="table-value-preview__edit"
        :aria-label="fieldLabel"
        @pointerdown.prevent
        @focus="beginEdit"
        @click.stop="beginEdit"
      />
      <ErrorState
        v-if="summary?.error && (!summary.page || blocksCachedData(summary.error))"
        :error="summary.error"
        @retry="summary.retry()"
      />
      <RelationLinks
        v-else-if="(summary?.page ?? query.data.value)?.items.length"
        :items="(summary?.page ?? query.data.value)!.items"
        inline
        :lines="previewLimit ?? 2"
        :metadata="targetMetadata"
        class="relation-table-preview"
      />
      <span v-else class="text-muted"></span>
    </div>
    <Teleport :to="modalBody ?? 'body'" :disabled="!expanded || !modalBody">
      <div
        v-if="
          !compact || (writable && relation.cardinality !== 'many' && !passiveSingle) || expanded
        "
        class="min-w-0 grow"
        :class="compact && !expanded ? 'flex items-center gap-1' : 'grid gap-2'"
        @focusin="if (writable) editing = true;"
        @focusout.stop="finishFocus"
      >
        <div v-if="editing && incompatible">
          <FieldErrorTooltip v-slot="{ describedBy }" :error="labels.t('draftFieldChanged')">
            <pre
              class="whitespace-pre-wrap"
              data-field-error-anchor
              tabindex="0"
              aria-invalid="true"
              :aria-describedby="describedBy"
              >{{ draft?.get?.(relation.field)?.entry?.input }}</pre>
          </FieldErrorTooltip>
        </div>
        <FieldErrorTooltip
          v-else-if="field && writable"
          v-slot="{ invalid, describedBy }"
          :error="validation.issues[relation.field] || inputError"
        >
          <RelationInput
            size="sm"
            class="record-control min-w-0 grow"
            :metadata="metadata"
            :record="record"
            :relation="relation"
            :field="{ ...field, required: state?.required ?? field.required }"
            :compact="showChips"
            :chips="showChips"
            quiet
            :model-value="pending === undefined ? original : pending"
            :original-value="original"
            :disabled="actions.busy.value"
            :invalid="invalid"
            :described-by="describedBy"
            :control-draft="controls"
            :current-preview="!collectionExpanded ? summary : undefined"
            :editing-active="editing"
            :minimum-version="coordination.state.value?.record?.version"
            :reset-key="resetKey"
            :single-line="compact && !expanded"
            @update:model-value="
              inputRevision++;
              inputError = '';
              validation.clear(relation.field);
              controls = undefined;
              pending = $event;
            "
            @created-selection="saveCreatedSelection"
            @pending="pendingControl"
            @overlay="overlayOpen = $event"
            @loaded="loaded"
          >
          </RelationInput>
        </FieldErrorTooltip>
        <div
          v-else-if="!writable && (!compact || expanded)"
          class="record-control min-w-0 grow"
          :data-field-type="field?.type"
        >
          <LocalSearch
            v-if="
              relation.cardinality === 'many' && ((displayed?.total ?? 0) > 50 || relationSearch)
            "
            v-model="relationSearch"
            :aria-label="uiText('relationsSearchRelatedRecords')"
            :placeholder="labels.t('search')"
          />
          <p v-if="!relation.relatedObjects.length" class="field-value"></p>
          <ErrorState
            v-else-if="displayError && (!displayed || blocksCachedData(displayError))"
            :error="displayError"
            @retry="displaySummary ? displaySummary.retry() : query.refetch()"
          />
          <LoadingState v-else-if="displayPending && !displayed" />
          <template v-else-if="displayed">
            <RelationLinks
              :control="!showChips"
              :chips="showChips"
              :items="displayed.items"
              :total="displayed.total"
              :metadata="targetMetadata"
            />
            <PaginationBar
              v-if="displayed.total > 50"
              :offset="offset"
              :limit="50"
              :total="displayed.total"
              @change="offset = $event"
            />
          </template>
        </div>
        <FieldEditingNotice
          :participant="coordination.participant.value"
          :state="coordination.state.value"
          :message="coordination.message.value"
          :field="field"
          @accept="
            original = $event;
            cancelEdit();
          "
        />
      </div>
    </Teleport>
    <QuietButton
      v-if="compact && relation.cardinality === 'many' && !summary?.unavailable"
      color="neutral"
      variant="link"
      size="xs"
      :icon="triggerOnly ? 'i-tabler-link' : 'i-tabler-arrows-diagonal'"
      class="relation-table-field__expand shrink-0"
      :aria-label="
        triggerOnly
          ? uiText(writable ? 'relationsEditValue' : 'relationsViewValue', fieldLabel)
          : uiText('relationsExpandValue1', fieldLabel)
      "
      @click="expand"
    />
    <UModal
      v-if="compact && panelActivated"
      :open="expanded"
      @update:open="closeExpanded"
      :content="panelContent"
      :ui="{ content: 'relation-cell-panel', body: 'overflow-y-auto min-h-0' }"
      :transition="false"
      :title="fieldLabel"
    >
      <template #body><div ref="modalBody" /></template>
    </UModal>
  </RecordFieldShell>
</template>

<style>
.relation-table-field__preview:has(> .table-value-preview__edit) {
  position: relative;
}
.relation-table-field__preview:has(> .table-value-preview__edit)
  :is(.field-link, [data-relation-link]) {
  position: relative;
}
.record-table-cell
  .relation-table-field:not(.relation-table-field--many)
  [data-collection-row]
  .field-input-control
  > input[data-slot='base'] {
  font-weight: 600;
}
.relation-cell-panel {
  position: fixed;
  translate: none;
  transform: none;
  max-width: calc(100vw - 24px);
  margin: 0;
}
.relation-cell-panel[data-state='open'] {
  animation: relation-cell-expand 180ms ease-out;
}
.relation-cell-panel[data-state='closed'] {
  animation: relation-cell-expand 140ms ease-in reverse;
}
@keyframes relation-cell-expand {
  from {
    opacity: 0;
    transform: scale(var(--relation-panel-scale-x, 0.7), 0.15);
  }
  to {
    opacity: 1;
    transform: scale(1);
  }
}
@media (prefers-reduced-motion: reduce) {
  .relation-cell-panel[data-state] {
    animation: none;
  }
}
</style>
<style scoped>
.relation-table-field--many > .relation-table-field__preview {
  padding-inline-end: 28px;
}
.relation-table-field--many > .relation-table-field__expand {
  position: absolute;
  inset-inline-end: 4px;
  top: 50%;
  transform: translateY(-50%);
  padding: 0;
  width: 20px;
  height: 24px;
  color: var(--muted);
  opacity: 0;
  pointer-events: none;
  transition: opacity 140ms ease;
}
.relation-table-field--trigger {
  width: 28px;
  min-width: 28px;
  padding: 0;
}
.relation-table-field--trigger > .relation-table-field__expand {
  position: static;
  transform: none;
  opacity: 1;
  pointer-events: auto;
}
.relation-table-field--many:hover > .relation-table-field__expand,
.relation-table-field--many > .relation-table-field__expand:focus-visible {
  opacity: 1;
  pointer-events: auto;
}
</style>
