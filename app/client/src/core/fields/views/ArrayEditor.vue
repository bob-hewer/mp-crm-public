<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { computed, inject, ref, watch } from 'vue';
import { FieldInputError } from '../contracts';
import { collectionPreviewContext } from '@core/ui/collection-preview-context';
import type { ControlDraft, DraftInput } from '@core/forms/record-draft';
import UButton from '@nuxt/ui/components/Button.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import CopyValueButton from '@core/ui/CopyValueButton.vue';
import ClearValueButton from '@core/ui/ClearValueButton.vue';
import { useControlFocus } from '@core/ui/use-control-focus';
import AppIcon from '@core/ui/AppIcon.vue';
import { useLabels } from '@core/i18n/use-labels';
import { fieldsPort } from '@core/runtime/ports';
import { requireInjection } from '@core/runtime/injection';
import type { FieldDescriptor } from '@core/metadata/contracts';
import type { ControlProps } from './control-props';
import TextSuggestions from './TextSuggestions.vue';
import FieldErrorTooltip from '@core/ui/FieldErrorTooltip.vue';
import FieldSegments from '@core/ui/FieldSegments.vue';

import { fieldPlacementContext } from '@core/layouts/field-placement-context';
const uiText = useUiText();
const placement = inject(fieldPlacementContext, undefined);
const props = defineProps<ControlProps & { elementField?: FieldDescriptor; segmented?: boolean }>();
const rowControl = computed(() => (props.segmented ? FieldSegments : 'div'));
const suggestions = computed(
  () =>
    props.field.resultType === 'string_array' &&
    (Boolean(props.field.config['optionSource']) ||
      (Array.isArray(props.field.config['options']) && props.field.config['options'].length > 0)),
);
const preview = inject(collectionPreviewContext, undefined);
const controls = useControlFocus(
  () => Boolean(props.quiet),
  () => props.variant,
);
const emit = defineEmits<{ change: [value: string | boolean]; pending: [value?: ControlDraft] }>();
const labels = useLabels();
const { t } = labels;
const runtime = requireInjection(fieldsPort);
const error = ref('');
const itemField = computed<FieldDescriptor | undefined>(() => {
  if (props.elementField) return props.elementField;
  const type = (
    { multi_url: 'url', multi_email: 'email', multi_phone: 'phone' } as Record<string, string>
  )[props.field.resultType];
  return type
    ? { ...props.field, type, resultType: type, computed: false, required: true }
    : undefined;
});
const element = computed(() => (itemField.value ? runtime.resolve(itemField.value) : undefined));
const context = computed(() => ({
  field: itemField.value!,
  timeZone: labels.timeZone.value,
  locale: labels.locale.value,
}));
function input(value: unknown): string | boolean {
  return element.value ? element.value.handler.toInput(value, context.value) : String(value);
}
function encodeInput(value: string | boolean): unknown {
  return element.value ? element.value.handler.fromInput(value, context.value) : value;
}
const draft = ref<DraftInput>(props.controlDraft?.addition ?? '');
const rows = ref<Record<string, DraftInput>>({ ...props.controlDraft?.rows });
watch(
  () => props.resetKey,
  () => {
    draft.value = '';
    rows.value = {};
    error.value = '';
  },
);

const values = computed<unknown[]>(() => {
  try {
    const raw: unknown = JSON.parse(String(props.input));
    return Array.isArray(raw)
      ? itemField.value
        ? raw
        : raw.filter((value: unknown): value is string => typeof value === 'string')
      : [];
  } catch {
    return [];
  }
});
let nextRowId = 0;
const rowIds = ref<number[]>([]);
watch(
  values,
  (next) => {
    rowIds.value = rowIds.value.slice(0, next.length);
    while (rowIds.value.length < next.length) rowIds.value.push(nextRowId++);
  },
  { immediate: true },
);
const controlKey = (index: number) => rowIds.value[index] ?? index;
function blurRow(index: number, event: FocusEvent) {
  const key = controlKey(index);
  controls.blur(key, event);
  if (
    event.relatedTarget instanceof Element &&
    event.relatedTarget.closest('[data-control-action]')?.getAttribute('data-control-action') ===
      String(key)
  )
    return;
  const value = Object.hasOwn(rows.value, index) ? rows.value[index]! : input(values.value[index]);
  if (!nonempty(value)) remove(index);
}

function commit(next: unknown[]) {
  rowIds.value = values.value.flatMap((value, index) =>
    nonempty(Object.hasOwn(rows.value, index) ? rows.value[index]! : input(value))
      ? [controlKey(index)]
      : [],
  );
  draft.value = '';
  rows.value = {};
  emit('pending', undefined);
  emit('change', JSON.stringify(next));
}
function update(index: number, value: string | boolean) {
  rows.value[index] = value;
  synchronize();
}
function remove(index: number) {
  rowIds.value.splice(index, 1);
  const remaining: Record<string, DraftInput> = {};
  for (const [position, raw] of Object.entries(rows.value)) {
    const before = Number(position);
    if (before !== index) remaining[before > index ? before - 1 : before] = raw;
  }
  rows.value = remaining;
  emit('change', JSON.stringify(values.value.filter((_, position) => position !== index)));
  // The unadded row and invalid edits belong to the session, even during removal.
  queueMicrotask(synchronize);
}
function nonempty(value: DraftInput) {
  return typeof value === 'boolean' || Boolean(value.trim());
}
function inputError(value: DraftInput): string | undefined {
  if (!nonempty(value)) return;
  try {
    encodeInput(value);
  } catch (reason) {
    return t(reason instanceof FieldInputError ? reason.key : 'invalidValue');
  }
}
const rowErrors = computed(() =>
  Object.fromEntries(
    Object.entries(rows.value).map(([index, value]) => [index, inputError(value)]),
  ),
);
const additionError = computed(() => inputError(draft.value));
const hasItemErrors = computed(
  () => Boolean(additionError.value) || Object.values(rowErrors.value).some(Boolean),
);
function materialize(includeAddition: boolean) {
  const next = values.value.flatMap((value, index) => {
    const raw = Object.hasOwn(rows.value, index) ? rows.value[index]! : input(value);
    return nonempty(raw) ? [Object.hasOwn(rows.value, index) ? encodeInput(raw) : value] : [];
  });
  if (includeAddition && nonempty(draft.value)) next.push(encodeInput(draft.value));
  // Use the same handler as the field's final Save, including element constraints.
  runtime.resolve(props.field).handler.fromInput(JSON.stringify(next), {
    field: props.field,
    timeZone: labels.timeZone.value,
    locale: labels.locale.value,
  });
  return next;
}
function synchronize() {
  let candidate = String(props.input);
  let invalid = false;
  error.value = '';
  try {
    candidate = JSON.stringify(materialize(true));
  } catch (reason) {
    invalid = true;
    error.value = t(reason instanceof FieldInputError ? reason.key : 'invalidValue');
  }
  emit('pending', { input: candidate, invalid, addition: draft.value, rows: { ...rows.value } });
}
function addition(value: DraftInput) {
  draft.value = value;
  synchronize();
}
function add() {
  if (!nonempty(draft.value)) return;
  try {
    commit(materialize(true));
    error.value = '';
  } catch (reason) {
    error.value = t(reason instanceof FieldInputError ? reason.key : 'invalidValue');
  }
}
function addOnEnter(event: KeyboardEvent) {
  if (
    event.defaultPrevented ||
    event.isComposing ||
    (event.target instanceof Element && event.target.closest('button,a'))
  )
    return;
  event.preventDefault();
  event.stopPropagation();
  add();
}
</script>

<template>
  <div
    class="collection-editor"
    :class="{ 'collection-chips': placement?.collectionStyle === 'chips' }"
    data-collection-preview
    :data-collection-wrap="placement?.collectionStyle === 'chips' ? '' : undefined"
    :data-quiet="quiet"
  >
    <component
      :is="rowControl"
      v-if="substitutionLabel"
      class="collection-editor__row"
      v-bind="segmented ? { input: true, invalid } : {}"
    >
      <UInput :model-value="substitutionLabel" disabled class="min-w-0 grow" />
      <UButton type="button" color="neutral" variant="link" disabled :aria-label="t('add')"
        ><AppIcon name="plus" :size="16"
      /></UButton>
      <template v-if="$slots.fx" #fx><slot name="fx" /></template>
    </component>
    <template v-else>
      <component
        :is="rowControl"
        v-for="(value, index) in values"
        :key="controlKey(index)"
        class="collection-editor__row"
        data-collection-row
        v-bind="segmented ? { input: true } : {}"
        v-show="preview?.limit.value === undefined || index < preview.limit.value"
      >
        <FieldErrorTooltip
          v-slot="{ invalid: itemInvalid, describedBy: itemDescription }"
          :error="rowErrors[index]"
        >
          <component
            v-if="itemField"
            :is="element!.edit"
            :field="itemField"
            :label="`${label ?? field.key} ${index + 1}`"
            :quiet="quiet"
            :variant="controls.variant(controlKey(index))"
            :input="rows[index] ?? input(value)"
            :dormant="
              itemField.resultType === 'phone'
                ? !controls.isActive(controlKey(index)) && !Object.hasOwn(rows, index)
                : Object.hasOwn(rows, index)
                  ? false
                  : dormant
            "
            :disabled="disabled"
            :invalid="itemInvalid || (props.invalid && !hasItemErrors)"
            :described-by="itemDescription ?? props.describedBy"
            class="min-w-0 grow"
            @focusin="controls.focus(controlKey(index))"
            @focusout="blurRow(index, $event)"
            @change="update(index, $event)"
          >
            <template #trailing
              ><CopyValueButton
                v-if="field.copyable"
                :always-visible="itemField.resultType === 'phone'"
                :value="
                  itemField.resultType === 'phone'
                    ? element!.handler.format(value, context)
                    : String(value)
                "
            /></template>
          </component>
          <TextSuggestions
            v-else-if="suggestions"
            v-bind="props"
            :id="undefined"
            :input="String(rows[index] ?? value)"
            :label="`${field.key} ${index + 1}`"
            :invalid="itemInvalid || (props.invalid && !hasItemErrors)"
            :described-by="itemDescription ?? props.describedBy"
            class="min-w-0 grow"
            @change="update(index, $event)"
            @focusin="controls.focus(controlKey(index))"
            @focusout="blurRow(index, $event)"
          />
          <UInput
            size="md"
            :variant="controls.variant(controlKey(index))"
            v-else
            class="min-w-0 grow"
            :model-value="String(rows[index] ?? value)"
            :disabled="disabled"
            :type="field.type === 'multi_url' ? 'url' : 'text'"
            :aria-label="`${field.key} ${index + 1}`"
            :aria-invalid="itemInvalid || (props.invalid && !hasItemErrors) || undefined"
            :aria-describedby="itemDescription ?? props.describedBy"
            @focus="controls.focus(controlKey(index))"
            @blur="blurRow(index, $event)"
            @update:model-value="update(index, String($event))"
            ><template #trailing
              ><CopyValueButton
                v-if="field.copyable && !controls.isActive(controlKey(index))"
                :value="String(value)"
              />
              <ClearValueButton
                v-if="controls.isActive(controlKey(index))"
                :disabled="disabled"
                :data-control-action="controlKey(index)"
                @blur="blurRow(index, $event)"
                @clear="update(index, '')"
              /> </template
          ></UInput>
        </FieldErrorTooltip>
        <UButton
          v-if="!quiet || placement?.collectionStyle === 'chips'"
          type="button"
          color="neutral"
          variant="link"
          :aria-label="t('remove')"
          :disabled="disabled"
          @click="remove(index)"
        >
          <AppIcon name="x" :size="16" />
        </UButton>
        <template v-if="index === 0 && $slots.fx" #fx><slot name="fx" /></template>
      </component>

      <component
        :is="rowControl"
        class="collection-editor__row"
        data-collection-addition
        v-bind="segmented ? { input: true } : {}"
        @keydown.enter="addOnEnter"
      >
        <FieldErrorTooltip
          v-slot="{ invalid: itemInvalid, describedBy: itemDescription }"
          :error="additionError || (!hasItemErrors ? error : undefined)"
        >
          <component
            v-if="itemField"
            :is="element!.edit"
            :field="itemField"
            :label="`${t('add')} ${label ?? field.key}`"
            :quiet="quiet"
            :variant="controls.variant('addition')"
            :input="draft"
            :dormant="false"
            :disabled="disabled"
            :invalid="itemInvalid || (props.invalid && !hasItemErrors)"
            :described-by="itemDescription ?? props.describedBy"
            class="min-w-0 grow"
            @focusin="controls.focus('addition')"
            @focusout="controls.blur('addition')"
            @change="addition"
          >
          </component>
          <TextSuggestions
            v-else-if="suggestions"
            v-bind="props"
            :input="String(draft)"
            :label="uiText('fieldsAddValue1', field.key)"
            :invalid="itemInvalid || (props.invalid && !hasItemErrors)"
            :described-by="itemDescription ?? props.describedBy"
            :placeholder="uiText('fieldsNewItem')"
            class="min-w-0 grow"
            @change="addition"
          />
          <UInput
            size="md"
            :variant="controls.variant('addition')"
            v-else
            class="min-w-0 grow"
            :id="id"
            :model-value="String(draft)"
            @update:model-value="addition(String($event))"
            :disabled="disabled"
            :type="field.type === 'multi_url' ? 'url' : 'text'"
            :placeholder="field.type === 'multi_url' ? 'https://…' : uiText('fieldsNewItem')"
            :aria-label="uiText('fieldsAddValue1', field.key)"
            :aria-invalid="itemInvalid || (props.invalid && !hasItemErrors) || undefined"
            :aria-describedby="itemDescription ?? props.describedBy"
            @focus="controls.focus('addition')"
            @blur="controls.blur('addition', $event)"
            ><template #trailing
              ><ClearValueButton
                v-if="controls.isActive('addition')"
                data-control-action="addition"
                :disabled="disabled"
                @blur="controls.blur('addition', $event)"
                @clear="addition('')" /></template
          ></UInput>
        </FieldErrorTooltip>
        <UButton
          type="button"
          color="neutral"
          variant="link"
          :disabled="disabled || draft === ''"
          :aria-label="t('add')"
          @click="add"
        >
          <AppIcon name="plus" :size="16" />
        </UButton>
        <template v-if="!values.length && $slots.fx" #fx><slot name="fx" /></template>
      </component>
    </template>
  </div>
</template>

<style scoped>
.collection-editor__row.field-segments {
  gap: 0;
  align-items: stretch;
}
.collection-editor__row.field-segments :deep(.field-segments__value) {
  display: flex;
  align-items: center;
  min-width: 0;
}
</style>
