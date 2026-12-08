<script setup lang="ts">
import { computed, ref, useId } from 'vue';
import UBadge from '@nuxt/ui/components/Badge.vue';
import UFormField from '@nuxt/ui/components/FormField.vue';
import type { FieldDescriptor } from '@core/metadata/contracts';
import type { ControlDraft, DraftEntry } from '@core/forms/record-draft';
import { useLabels } from '@core/i18n/use-labels';
import { focusFieldControl } from '@core/ui/focus-field-control';
import FieldControl from './FieldControl.vue';
import FieldErrorTooltip from '@core/ui/FieldErrorTooltip.vue';
import CopyValueButton from '@core/ui/CopyValueButton.vue';
import FieldTheme from './FieldTheme.vue';
import type { FieldSize } from './field-theme';
defineOptions({ inheritAttrs: false });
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
  size?: FieldSize;
  orientation?: 'vertical' | 'horizontal';
}>();
const emit = defineEmits<{
  change: [entry: DraftEntry];
}>();
const { t } = useLabels();
const id = useId();
const controlRoot = ref<HTMLElement>();
const errorId = `${id}-error`;
const focused = ref(false);
function focusout(event: FocusEvent) {
  if (
    !(event.currentTarget instanceof HTMLElement) ||
    !(event.relatedTarget instanceof Node) ||
    !event.currentTarget.contains(event.relatedTarget)
  )
    focused.value = false;
}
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
  <FieldTheme :size="size">
    <UFormField
      v-bind="$attrs"
      :class="compactActions ? 'record-field-editor' : 'min-w-0'"
      :label="hideLabel ? undefined : label"
      :required="field.required"
      :orientation="orientation"
      :size="size"
      :error="error && !itemError ? t(error) : undefined"
      :ui="
        compactActions
          ? { wrapper: 'record-field-heading', container: 'mt-0 min-w-0', error: 'sr-only' }
          : undefined
      "
      @focusin="focused = true"
      @focusout="focusout"
    >
      <template v-if="error && !itemError" #error="{ error: message }">
        <FieldErrorTooltip
          v-if="compactActions"
          :target="controlRoot"
          :error="String(message)"
          :error-id="errorId"
        />
        <span v-else :id="errorId" role="alert" data-field-error>{{ message }}</span>
      </template>
      <template
        v-if="
          !hideLabel &&
          (field.computed || !['editable', 'read_only_after_create'].includes(field.editability))
        "
        #hint
      >
        <UBadge v-if="field.computed" color="neutral" variant="subtle" :size="size">{{
          t('computed')
        }}</UBadge
        ><UBadge
          v-else-if="!['editable', 'read_only_after_create'].includes(field.editability)"
          color="neutral"
          variant="subtle"
          :size="size"
          >{{ t(field.editability === 'api_only' ? 'apiOnly' : 'readOnly') }}</UBadge
        >
      </template>
      <div
        ref="controlRoot"
        :class="heading ? 'record-heading-editor' : compactActions ? 'record-control' : 'contents'"
        :data-field-type="field.resultType"
        :role="error && !itemError ? 'group' : undefined"
        :aria-describedby="error && !itemError ? errorId : undefined"
        @click="focusFieldControl"
      >
        <FieldControl
          :id="id"
          :label="label"
          :size="size"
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
          :described-by="error && !itemError ? errorId : undefined"
          :invalid="Boolean(error) && !itemError"
          :object-key="objectKey"
          :record-id="recordId"
          :model-revision="modelRevision"
          :record-version="recordVersion"
          :options-purpose="optionsPurpose"
          :control-draft="entry.controls"
          @change="change"
          @pending="pending"
        >
          <template v-for="(_, name) in $slots" #[name]="slotProps">
            <slot :name="name" v-bind="slotProps ?? {}" />
          </template>
        </FieldControl>
        <CopyValueButton
          v-if="heading && field.copyable && entry.state === 'value' && entry.input"
          :size="size"
          :value="String(entry.input)"
          always-visible
        />
      </div>
    </UFormField>
  </FieldTheme>
</template>
