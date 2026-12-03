<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { computed, provide, ref, watch } from 'vue';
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
const uiText = useUiText();
const props = defineProps<{
  field: FieldDescriptor;
  metadata: ObjectDescriptor;
  record: RecordEnvelope;
  previewLimit?: number;
}>();
const labels = useLabels();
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
  <div class="table-record-field min-w-0" :class="{ 'table-record-field--expandable': expandable }">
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
      :address="{ objectKey: metadata.key, recordId: record.id, fieldKey: field.key }"
      :data-field-key="field.key"
      :data-field-type="field.resultType"
      class="table-value-preview min-w-0 grow"
      :class="{ 'table-collection-preview': collection }"
    >
      <FieldValue :field="field" :value="previewValue" :object-key="metadata.key" />
    </RecordFieldShell>
    <Teleport :to="destination ?? 'body'" :disabled="!expanded || !destination">
      <div
        v-if="!previewed || activated"
        v-show="!previewed || expanded"
        class="table-record-field__body min-w-0 grow"
        :class="{ 'table-record-field__body--expanded': expanded }"
      >
        <RecordField :field="field" :metadata="metadata" :record="record" />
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
.table-collection-preview[data-field-type='multi_enum'] .pill-list,
.table-collection-preview[data-field-type='attachments'] > div {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  grid-auto-rows: 24px;
  gap: 0;
  width: 100%;
  min-width: 0;
  padding: 0 28px 0 5px;
}
.table-collection-preview[data-field-type='multi_enum'] .option-pill {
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
