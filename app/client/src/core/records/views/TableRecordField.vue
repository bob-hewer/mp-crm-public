<script setup lang="ts">
import UButton from '@nuxt/ui/components/Button.vue';
import { useUiText } from '@core/i18n/ui-text';
import { computed, inject, nextTick, onScopeDispose, provide, ref, watch } from 'vue';
import QuietButton from '@core/ui/QuietButton.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import type { FieldDescriptor, ObjectDescriptor } from '@core/metadata/contracts';
import type { RecordEnvelope } from '../contracts';
import { collectionPreviewContext } from '@core/ui/collection-preview-context';
import { useLabels } from '@core/i18n/use-labels';
import RecordField from './RecordField.vue';
import FieldValue from '@core/fields/FieldValue.vue';
import RecordFieldShell from '@core/ui/RecordFieldShell.vue';
import AppIcon from '@core/ui/AppIcon.vue';
import { recordValidationContext } from '@core/forms/record-validation';
import { inlineDraftContext } from '@core/forms/inline-draft-context';
import PreviewFieldValue from '@core/forms/PreviewFieldValue.vue';
import { recordFieldValue } from '@core/layouts/record-layout';
import { isAllDayCalendarField } from '@core/presentation/calendar/event-projection';
import { editableFieldControl } from '@core/ui/focus-field-control';
import { useInlineRecordField } from '../use-inline-record-field';
const uiText = useUiText();
const props = defineProps<{
  field: FieldDescriptor;
  metadata: ObjectDescriptor;
  record: RecordEnvelope;
  previewLimit?: number;
}>();
const labels = useLabels();
const { values, editable } = useInlineRecordField(props);
const validation = inject(recordValidationContext, undefined);
const draft = inject(inlineDraftContext, undefined);
const root = ref<HTMLElement>();
const trigger = ref<InstanceType<typeof UButton>>();
const editing = ref(false);
const handingOffFocus = ref(false);
const hasDraft = computed(() => Boolean(draft?.get?.(props.field.key)));
const workingHours = computed(
  () =>
    props.field.key === 'workingHours' &&
    ['PlanningResource', 'Performer'].includes(props.metadata.key),
);
const allDay = computed(() => isAllDayCalendarField(props.metadata, props.field.key, values.value));
const value = computed(() => recordFieldValue(props.field, props.record));
const copy = computed(
  () =>
    props.field.copyable &&
    !Array.isArray(value.value) &&
    !['enum', 'multi_enum'].includes(props.field.resultType),
);
let pendingFocus: MutationObserver | undefined;
let restoreFocus = false;
let restoringFocus = false;
function clearPendingFocus() {
  pendingFocus?.disconnect();
  pendingFocus = undefined;
  handingOffFocus.value = false;
}
onScopeDispose(clearPendingFocus);
async function startEdit(openControl: boolean) {
  if (!editable.value || editing.value || restoringFocus) return;
  const element = root.value;
  if (!element) return;
  const previous = element.ownerDocument.activeElement;
  // Keep the focused trigger attached until its replacement can receive focus.
  // Dialog focus scopes otherwise restore focus outside the cell on removal.
  handingOffFocus.value = true;
  editing.value = true;
  await nextTick();
  if (root.value !== element || !editing.value) return;
  const focusEditor = () => {
    const active = element.ownerDocument.activeElement;
    if (
      active &&
      active !== previous &&
      active !== element.ownerDocument.body &&
      !element.contains(active)
    ) {
      finishEdit();
      return true;
    }
    const control = editableFieldControl(element);
    if (!control) return false;
    clearPendingFocus();
    control.focus({ preventScroll: true });
    if (openControl && control.matches('button, input[type="checkbox"], input[type="radio"]'))
      control.click();
    return true;
  };
  // Async field registrations can finish loading after the first Vue patch.
  if (!focusEditor()) {
    pendingFocus = new MutationObserver(focusEditor);
    pendingFocus.observe(element, { childList: true, subtree: true, attributes: true });
  }
}
function clickPreview(event: MouseEvent) {
  if (event.target instanceof Element && event.target.closest('a, [data-copy-value]')) return;
  void startEdit(true);
}
function finishEdit() {
  clearPendingFocus();
  editing.value = false;
  if (!restoreFocus) return;
  restoreFocus = false;
  void nextTick(() => {
    restoringFocus = true;
    const element = trigger.value?.$el;
    if (element instanceof HTMLElement) element.focus({ preventScroll: true });
    restoringFocus = false;
  });
}
const expanded = ref(false);
const activated = ref(false);
watch(
  expanded,
  (open) => {
    if (open) activated.value = true;
  },
  { flush: 'sync' },
);
const destination = ref<HTMLElement>();
const expandable = computed(
  () =>
    Array.isArray(props.record.values[props.field.key]) ||
    [
      'string_array',
      'multi_url',
      'multi_email',
      'multi_phone',
      'multi_enum',
      'attachments',
      'long_text',
      'rich_text',
      'image',
      'json',
    ].includes(props.field.resultType),
);
const collection = computed(
  () =>
    Array.isArray(props.record.values[props.field.key]) ||
    [
      'string_array',
      'multi_url',
      'multi_email',
      'multi_phone',
      'multi_enum',
      'attachments',
    ].includes(props.field.resultType),
);
const previewed = computed(
  () => collection.value || ['rich_text', 'image'].includes(props.field.resultType),
);
const showEditor = computed(
  () =>
    expanded.value ||
    workingHours.value ||
    (!previewed.value ? editing.value || hasDraft.value : activated.value && hasDraft.value),
);
const previewValue = computed(() => {
  const value = props.record.values[props.field.key];
  return Array.isArray(value) ? value.slice(0, props.previewLimit ?? 2) : value;
});
provide(collectionPreviewContext, {
  limit: ref(),
  more: ref(0),
  fixedHeight: computed(() => !expanded.value),
});
</script>
<template>
  <div
    ref="root"
    class="table-record-field min-w-0"
    :class="{ 'table-record-field--expandable': expandable }"
  >
    <span
      v-if="record.pendingCalculations?.includes(field.key)"
      role="status"
      :aria-label="uiText('recordsRecalculationIncomplete')"
      :title="uiText('recordsRecalculationIncomplete')"
      class="table-record-field__pending text-muted"
      ><AppIcon name="refresh" :size="14"
    /></span>
    <RecordFieldShell
      v-if="previewed"
      compact
      :aria-invalid="validation?.issues[field.key] ? true : undefined"
      :address="{ objectKey: metadata.key, recordId: record.id, fieldKey: field.key }"
      :data-field-key="field.key"
      :data-field-type="field.resultType"
      class="table-value-preview min-w-0 grow"
      :class="{
        'table-collection-preview': collection,
        'ring ring-inset ring-error': validation?.issues[field.key],
      }"
    >
      <FieldValue :field="field" :value="previewValue" :object-key="metadata.key" />
    </RecordFieldShell>
    <RecordFieldShell
      v-if="!previewed && (!showEditor || handingOffFocus)"
      compact
      :address="{ objectKey: metadata.key, recordId: record.id, fieldKey: field.key }"
      :data-field-key="field.key"
      class="table-value-preview min-w-0 grow"
      :class="{ 'table-value-preview--focus-transfer': handingOffFocus }"
    >
      <div
        class="record-control table-value-preview__surface"
        :data-field-type="field.resultType"
        @click="clickPreview"
      >
        <UButton
          v-if="editable"
          ref="trigger"
          type="button"
          size="sm"
          color="neutral"
          variant="link"
          :ui="{ base: 'rounded-none focus-visible:outline-0' }"
          class="table-value-preview__edit"
          :aria-label="labels.field(metadata.key, field.key)"
          :aria-invalid="validation?.issues[field.key] ? true : undefined"
          :class="{ 'ring ring-inset ring-error': validation?.issues[field.key] }"
          @pointerdown.prevent
          @focus="startEdit(false)"
          @keydown.esc="if (handingOffFocus) finishEdit();"
        />
        <div
          class="table-value-preview__text"
          :class="{ 'table-value-preview__text--editable': editable }"
        >
          <PreviewFieldValue
            :field="field"
            :value="value"
            :object-key="metadata.key"
            :record-id="record.id"
            :all-day="allDay"
            :copy="copy"
            :control="false"
            display-only
          />
        </div>
      </div>
    </RecordFieldShell>
    <Teleport :to="destination ?? 'body'" :disabled="!expanded || !destination">
      <div
        v-if="showEditor"
        v-show="!previewed || expanded"
        class="table-record-field__body min-w-0 grow"
        @keydown.esc.capture="if (!expanded) restoreFocus = true;"
        :class="{ 'table-record-field__body--expanded': expanded }"
      >
        <RecordField
          :field="field"
          :metadata="metadata"
          :record="record"
          hide-label
          @settled="finishEdit"
        />
      </div>
    </Teleport>
    <QuietButton
      v-if="expandable"
      color="neutral"
      variant="link"
      size="xs"
      icon="i-tabler-arrows-diagonal"
      class="table-record-field__expand shrink-0"
      :class="{ 'table-record-field__expand--collection': collection }"
      :aria-label="uiText('recordsExpandValue1', labels.field(metadata.key, field.key))"
      @click="expanded = true"
    />
    <UModal
      v-if="expandable && activated"
      v-model:open="expanded"
      :title="labels.field(metadata.key, field.key)"
      :ui="{ content: 'sm:max-w-3xl' }"
    >
      <template #body><div ref="destination" /></template>
    </UModal>
  </div>
</template>
<style>
.table-record-field {
  --table-value-inset: var(--record-field-inset, 0.625rem);
}
.table-value-preview--focus-transfer {
  position: absolute;
  inset: 0;
  z-index: 3;
}
.table-value-preview__surface {
  position: relative;
  width: 100%;
  height: 100%;
}
.table-value-preview__edit {
  position: absolute;
  inset: 0;
  cursor: text;
}
.table-value-preview__text {
  position: relative;
  display: flex;
  align-items: center;
  gap: 0.25rem;
  height: 100%;
  min-width: 0;
  width: 100%;
  overflow: clip;
  padding-inline: var(--table-value-inset);
}
.table-value-preview__text > [data-copy-value] {
  margin-inline-start: auto;
  flex-shrink: 0;
}
.table-value-preview__surface[data-field-type='long_text']
  .table-value-preview__text
  > span:first-child {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: var(--table-lines);
  overflow: hidden;
  line-height: 20px;
}
.record-field-shell .table-value-preview__surface:hover [data-copy-value] {
  opacity: 1;
}
.table-value-preview__text--editable {
  pointer-events: none;
}
.table-value-preview__text--editable :is(a, button) {
  pointer-events: auto;
}
.table-record-field__body:not(.table-record-field__body--expanded) {
  height: 100%;
  width: 100%;
  overflow: clip;
}
.table-record-field__body:not(.table-record-field__body--expanded) .record-field-heading {
  display: none;
}
.table-record-field__body:not(.table-record-field__body--expanded) .record-field-shell {
  padding: 0;
  display: block;
}
.table-record-field__body:not(.table-record-field__body--expanded)
  .record-field-shell
  > :not(.record-field-heading) {
  height: 100%;
}
.table-record-field__body:not(.table-record-field__body--expanded)
  :is([data-field-type='enum'], [data-field-type='boolean'])
  button[aria-expanded] {
  height: 100%;
  border-radius: 0;
}
.record-table-cell
  .table-record-field__body:not(.table-record-field__body--expanded)
  :is(.field-input-control > input[data-slot='base'], .pill-menu-trigger) {
  padding-inline-start: var(--table-value-inset);
}
.record-table-cell
  .table-record-field__body:not(.table-record-field__body--expanded)
  :is(.field-input-control, [data-phone-control])
  input[data-slot='base'] {
  height: 100%;
  border-radius: 0;
}
.record-table-cell
  .table-record-field__body:not(.table-record-field__body--expanded)
  .field-input-control.font-mono {
  font-family: inherit;
}
.record-table-cell .table-record-field__body:not(.table-record-field__body--expanded) textarea {
  /* The frame fills the cell; its centered text block shows only complete lines. */
  height: calc(var(--table-lines) * 20px) !important;
  min-height: 0;
  max-height: calc(var(--table-lines) * 20px);
  align-self: center;
  padding-block: 0;
  field-sizing: fixed;
  overflow: hidden;
  resize: none;
}
.table-record-field__body:not(.table-record-field__body--expanded) .collection-editor {
  align-self: flex-start;
}
.table-record-field__body:not(.table-record-field__body--expanded)
  .collection-editor:has(> [data-collection-row])
  > [data-collection-addition] {
  display: none;
}
.table-record-field__body:not(.table-record-field__body--expanded) .pill-menu-trigger {
  flex-wrap: nowrap;
}
.table-value-preview {
  height: 100%;
  display: flex;
  align-items: center;
  overflow: clip;
  padding: 0;
  white-space: nowrap;
}
.table-collection-preview :is(.array-value, .enum-control) {
  display: flex;
  flex-flow: column nowrap;
  gap: 0;
  overflow: clip;
  width: 100%;
}
.table-collection-preview .array-editor__row {
  flex-shrink: 0;
  height: 24px;
  min-height: 24px;
  line-height: 24px;
  margin: 0;
  padding: 0 28px 0 5px;
  border: 0;
  white-space: nowrap;
}
.table-collection-preview .array-editor__row > :first-child {
  overflow: hidden;
  text-overflow: ellipsis;
}
.table-collection-preview [data-copy-value] {
  display: none;
}
.table-collection-preview[data-field-type='multi_enum'] > [data-collection-preview],
.table-collection-preview[data-field-type='attachments'] > div {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  grid-auto-rows: 24px;
  align-content: center;
  gap: 0;
  width: 100%;
  min-width: 0;
  padding: 0 28px 0 5px;
}
.table-collection-preview[data-field-type='multi_enum'] [data-collection-row] {
  align-self: center;
  justify-self: start;
  height: 22px;
  min-height: 0;
  max-width: 100%;
}
.table-collection-preview[data-field-type='attachments'] > div > div {
  display: flex;
  align-items: center;
  gap: 0;
  min-width: 0;
  height: 24px;
}
.table-collection-preview[data-field-type='attachments'] [data-attachment-row] > [data-variant] {
  max-height: 100%;
  padding-block: 0;
  border: 0;
  background: transparent;
}
.table-collection-preview[data-field-type='attachments'] [data-slot='description'] {
  display: none;
}
.table-collection-preview[data-field-type='attachments'] [data-variant] [data-slot='leading'] {
  width: 1rem;
  height: 1rem;
}
.table-collection-preview[data-field-type='attachments'] button {
  height: 24px;
  min-height: 0;
  max-width: 100%;
  margin: 0;
  padding: 0 5px;
  border-radius: 0;
  overflow: hidden;
  white-space: nowrap;
}
.table-value-preview[data-field-type='rich_text'] > .rich-text-document {
  width: 100%;
  min-width: 0;
  padding: 0 28px 0 5px;
}
.table-value-preview[data-field-type='rich_text'] .tiptap {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: var(--table-lines);
  min-height: 0;
  max-height: calc(var(--table-lines) * 20px);
  padding: 0;
  overflow: hidden;
  font-size: 14px;
  line-height: 20px;
}
.table-value-preview[data-field-type='rich_text']
  .tiptap
  :is(p, h1, h2, h3, h4, h5, h6, ul, ol, li, blockquote, pre) {
  margin-block: 0;
  font-size: inherit;
  line-height: 20px;
}
.record-table-cell .table-value-preview[data-field-type='image'] {
  padding-inline: 5px 28px;
}
</style>
<style scoped>
.table-record-field {
  position: relative;
  height: 100%;
  width: 100%;
}
.table-record-field__pending {
  position: absolute;
  inset-inline-start: 4px;
  top: 50%;
  transform: translateY(-50%);
  z-index: 1;
}
.table-record-field > .table-record-field__expand {
  position: absolute;
  inset-inline-end: 4px;
  top: 50%;
  transform: translateY(-50%);
  z-index: 1;
  padding: 0;
  width: 20px;
  height: 24px;
  color: var(--muted);
  opacity: 0;
  pointer-events: none;
  transition: opacity 140ms ease;
}
.table-record-field:hover > .table-record-field__expand,
.table-record-field > .table-record-field__expand:focus-visible {
  opacity: 1;
  pointer-events: auto;
}
</style>
