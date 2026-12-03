<script setup lang="ts">
import { computed, ref, useId } from 'vue';
import UBadge from '@nuxt/ui/components/Badge.vue';
import type { FieldDescriptor } from '@core/metadata/contracts';
import type { ControlDraft, DraftEntry } from '@core/forms/record-draft';
import { fieldsPort } from '@core/runtime/ports';
import { requireInjection } from '@core/runtime/injection';
import { useLabels } from '@core/i18n/use-labels';
import { focusFieldControl } from '@core/ui/focus-field-control';
import FieldErrorTooltip from '@core/ui/FieldErrorTooltip.vue';
const props = defineProps<{
  field: FieldDescriptor;
  label: string;
  entry: DraftEntry;
  disabled?: boolean;
  error?: string;
  errorRevision?: number;
  objectKey?: string;
  recordId?: string;
  modelRevision?: string;
  recordVersion?: number;
  optionsPurpose?: 'select' | 'filter' | 'authoring' | 'default';
  compactActions?: boolean;
  quiet?: boolean;
  heading?: boolean;
  pills?: boolean;
  allDay?: boolean;
  hideLabel?: boolean;
  placeholder?: string;
}>();
const emit = defineEmits<{
  change: [entry: DraftEntry];
}>();
const registry = requireInjection(fieldsPort);
const { t } = useLabels();
const id = useId();
const focused = ref(false);
function focusout(event: FocusEvent) {
  if (
    !(event.currentTarget instanceof HTMLElement) ||
    !(event.relatedTarget instanceof Node) ||
    !event.currentTarget.contains(event.relatedTarget)
  )
    focused.value = false;
}
const registration = computed(() => registry.resolve(props.field));
const itemError = computed(() =>
  Boolean(
    props.entry.controls?.invalid &&
    (props.entry.controls.rows || props.entry.controls.addition !== undefined),
  ),
);
function change(input: string | boolean) {
  emit('change', { state: 'value', input });
}
function pending(controls?: ControlDraft) {
  emit('change', { ...props.entry, controls });
}
</script>
<template>
  <div
    :class="compactActions ? 'record-field-editor' : 'grid gap-2'"
    @focusin="focused = true"
    @focusout="focusout"
  >
    <div
      v-if="!hideLabel"
      :class="compactActions ? 'record-field-heading' : 'flex items-center gap-2'"
    >
      <label :for="id" class="text-sm font-medium" :title="label" @click.prevent
        >{{ label }}<span v-if="field.required" class="text-error"> *</span></label
      ><UBadge v-if="field.computed" color="neutral" variant="subtle" size="xs">{{
        t('computed')
      }}</UBadge
      ><UBadge
        v-else-if="!['editable', 'read_only_after_create'].includes(field.editability)"
        color="neutral"
        variant="subtle"
        size="xs"
        >{{ t(field.editability === 'api_only' ? 'apiOnly' : 'readOnly') }}</UBadge
      >
    </div>
    <div
      :class="compactActions ? 'record-control' : 'contents'"
      :data-field-type="field.resultType"
      @click="focusFieldControl"
    >
      <FieldErrorTooltip
        :error="error && !itemError ? t(error) : undefined"
        :error-id="`${id}-error`"
      >
        <component
          :is="registration.edit"
          :id="id"
          :label="label"
          :field="field"
          :quiet="quiet"
          :dormant="false"
          :heading="heading"
          :placeholder="placeholder"
          :pills="pills"
          :all-day="allDay"
          :variant="quiet ? (focused || error ? 'outline' : 'ghost') : undefined"
          :input="entry.state === 'null' ? '' : entry.input"
          :disabled="disabled"
          :aria-invalid="error && !itemError ? true : undefined"
          :invalid="Boolean(error) && !itemError"
          :described-by="error && !itemError ? `${id}-error` : undefined"
          :object-key="objectKey"
          :record-id="recordId"
          :model-revision="modelRevision"
          :record-version="recordVersion"
          :options-purpose="optionsPurpose"
          :control-draft="entry.controls"
          @change="change"
          @pending="pending"
        />
      </FieldErrorTooltip>
    </div>
  </div>
</template>
