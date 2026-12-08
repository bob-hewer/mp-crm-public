<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { computed, inject, nextTick, ref, useId, watch } from 'vue';
import { FieldInputError } from '../contracts';
import { collectionPreviewContext } from '@core/ui/collection-preview-context';
import type { ControlDraft, DraftInput } from '@core/forms/record-draft';
import UButton from '@nuxt/ui/components/Button.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import UInputTags from '@nuxt/ui/components/InputTags.vue';
import USelectMenu from '@nuxt/ui/components/SelectMenu.vue';
import UPopover from '@nuxt/ui/components/Popover.vue';
import UFormField from '@nuxt/ui/components/FormField.vue';
import { FieldGroupReset } from '@nuxt/ui/composables/useFieldGroup';
import { vMaska } from 'maska/vue';
import { getCountryCallingCode, type CountryCode } from 'libphonenumber-js/max';
import FieldControl from '../FieldControl.vue';
import { vTagRows } from '../native-tag-rows';
import ULink from '@nuxt/ui/components/Link.vue';
import { formatPhone, phoneCountries, phoneSettings } from '../contact-values';
import { phoneInputMask, resolvePhoneDraft } from '../phone-input';
import { usePhoneDefaults } from '../phone-defaults';
import { useAvailableOptions } from '../use-available-options';
import CopyValueButton from '@core/ui/CopyValueButton.vue';
import ClearValueButton from '@core/ui/ClearValueButton.vue';
import { useControlFocus } from '@core/ui/use-control-focus';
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
defineOptions({ ownsFieldSegments: true });
const props = defineProps<ControlProps & { elementField?: FieldDescriptor; segmented?: boolean }>();
const useTags = computed(
  () =>
    !props.elementField &&
    (placement?.value.collectionStyle === 'chips' ||
      (props.segmented && props.field.resultType === 'string_array')),
);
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
const phone = computed(() => props.field.resultType === 'multi_phone');
const defaults = usePhoneDefaults(() => phone.value);
const phoneFormat = computed(() => phoneSettings(props.field.config, defaults?.data.value));
const phoneCountry = ref<CountryCode>();
const tagCountryId = useId();
const selectedCountry = computed(() => phoneCountry.value ?? phoneFormat.value.defaultCountry);
const countryItems = computed(() =>
  phoneCountries(labels.locale.value).map(({ label, value }) => ({
    label: label.slice(label.indexOf(' ') + 1),
    value,
  })),
);
const phoneMask = phoneInputMask(
  () => phoneFormat.value.displayFormat,
  () => selectedCountry.value,
);
const tagOptions = useAvailableOptions(props, [], 'suggest');
const catalogItems = computed(() =>
  tagOptions.available.value.map((item) => ({ label: item.label, value: item.label })),
);
const { t } = labels;
const runtime = requireInjection(fieldsPort);
const error = ref('');
const itemField = computed<FieldDescriptor | undefined>(() => {
  if (props.elementField) return props.elementField;
  const type = (
    { multi_url: 'url', multi_email: 'email', multi_phone: 'phone' } as Record<string, string>
  )[props.field.resultType];
  // An empty row is omitted, even when the collection itself is required.
  return type
    ? { ...props.field, type, resultType: type, computed: false, required: false }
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
function encodeAddition(value: DraftInput) {
  const text =
    useTags.value && phone.value && typeof value === 'string'
      ? resolvePhoneDraft(value, phoneFormat.value.displayFormat, selectedCountry.value).canonical
      : value;
  return encodeInput(text);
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
const tagField = computed<FieldDescriptor>(
  () =>
    itemField.value ?? {
      ...props.field,
      type: 'short_text',
      resultType: 'short_text',
      computed: false,
      required: true,
    },
);
interface Tag {
  id: number;
  text: string;
}
const tags = computed<Tag[]>(() =>
  values.value.map((value, index) => ({ id: controlKey(index), text: String(value) })),
);
const tagInput = ref<{ inputRef?: HTMLInputElement }>();
function tagText(tag: Tag) {
  return phone.value ? formatPhone(tag.text, phoneFormat.value.displayFormat) : tag.text;
}
function tagDraftInput(event: Event) {
  if (event.target instanceof HTMLInputElement) addition(event.target.value);
}
function chooseTagCountry(country?: CountryCode) {
  phoneCountry.value = country;
  if (nonempty(draft.value)) synchronize();
}
function newTag(text: string) {
  return { id: nextRowId++, text };
}
function updateTags(next: Tag[]) {
  const positions = new Map(tags.value.map((tag, index) => [tag.id, index]));
  const added = next.filter((tag) => !positions.has(tag.id));
  try {
    const updated = next.map((tag) =>
      positions.has(tag.id) ? tag.text : encodeAddition(tag.text),
    );
    validate(updated);
    rows.value = Object.fromEntries(
      next.flatMap((tag, index) => {
        const previous = positions.get(tag.id);
        return previous !== undefined && Object.hasOwn(rows.value, previous)
          ? [[index, rows.value[previous]!]]
          : [];
      }),
    );
    rowIds.value = next.map((tag) => tag.id);
    if (added.length) {
      draft.value = '';
      if (tagInput.value?.inputRef) tagInput.value.inputRef.value = '';
    }
    publish(updated);
  } catch (reason) {
    error.value = t(reason instanceof FieldInputError ? reason.key : 'invalidValue');
    const rejected = added[0];
    if (rejected) {
      draft.value = rejected.text;
      emit('pending', {
        input: props.input,
        invalid: true,
        addition: draft.value,
        rows: { ...rows.value },
      });
      void nextTick(() => {
        if (tagInput.value?.inputRef) tagInput.value.inputRef.value = rejected.text;
      });
    }
  }
}
function closeTag() {
  if (!Object.keys(rows.value).length || hasItemErrors.value) return;
  try {
    commit(materialize(false), true);
  } catch (reason) {
    error.value = t(reason instanceof FieldInputError ? reason.key : 'invalidValue');
  }
}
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

function commit(next: unknown[], retainAddition = false) {
  rowIds.value = values.value.flatMap((value, index) =>
    nonempty(Object.hasOwn(rows.value, index) ? rows.value[index]! : input(value))
      ? [controlKey(index)]
      : [],
  );
  if (!retainAddition) draft.value = '';
  rows.value = {};
  publish(next);
}
function publish(next: unknown[]) {
  const retained = nonempty(draft.value) || Object.keys(rows.value).length > 0;
  if (!retained) emit('pending', undefined);
  emit('change', JSON.stringify(next));
  if (retained) queueMicrotask(() => synchronize(next));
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
function inputError(value: DraftInput, encode = encodeInput): string | undefined {
  if (!nonempty(value)) return;
  try {
    encode(value);
  } catch (reason) {
    return t(reason instanceof FieldInputError ? reason.key : 'invalidValue');
  }
}
const rowErrors = computed(() =>
  Object.fromEntries(
    Object.entries(rows.value).map(([index, value]) => [index, inputError(value)]),
  ),
);
const additionError = computed(() => inputError(draft.value, encodeAddition));
const hasItemErrors = computed(
  () => Boolean(additionError.value) || Object.values(rowErrors.value).some(Boolean),
);
function materialize(includeAddition: boolean, source = values.value) {
  const next = source.flatMap((value, index) => {
    const raw = Object.hasOwn(rows.value, index) ? rows.value[index]! : input(value);
    return nonempty(raw) ? [Object.hasOwn(rows.value, index) ? encodeInput(raw) : value] : [];
  });
  if (includeAddition && nonempty(draft.value)) next.push(encodeAddition(draft.value));
  validate(next);
  return next;
}
function validate(next: unknown[]) {
  // Typed filter lists are encoded through their element handler. Their outer
  // string_array descriptor describes the editor and cannot validate typed values.
  if (props.elementField) return;
  // Use the same handler as the field's final Save, including element constraints.
  runtime.resolve(props.field).handler.fromInput(JSON.stringify(next), {
    field: props.field,
    timeZone: labels.timeZone.value,
    locale: labels.locale.value,
  });
}
function synchronize(source = values.value) {
  let candidate = JSON.stringify(source);
  let invalid = false;
  error.value = '';
  try {
    candidate = JSON.stringify(materialize(true, source));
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
    :class="useTags ? 'min-w-0' : 'collection-editor'"
    :data-collection-preview="useTags ? undefined : ''"
    :data-quiet="quiet"
  >
    <FieldSegments
      v-if="substitutionLabel"
      :size="size"
      class="collection-editor__row"
      :invalid="invalid"
    >
      <UInput :model-value="substitutionLabel" disabled class="min-w-0 grow" />
      <UButton
        type="button"
        color="neutral"
        variant="link"
        disabled
        :aria-label="t('add')"
        icon="i-tabler-plus"
        square
      />
      <template v-if="$slots.fx" #fx><slot name="fx" /></template>
    </FieldSegments>
    <UFormField v-else-if="useTags" :error="error || undefined" :size="size">
      <FieldSegments :size="size" :invalid="invalid || !!error">
        <UInputTags
          ref="tagInput"
          v-tag-rows="{
            total: tags.length,
            limit: preview?.limit.value,
            disabled: !!(disabled || readOnly || variant === 'none'),
          }"
          v-maska="phone ? phoneMask : undefined"
          :id="id"
          :model-value="tags"
          :convert-value="newTag"
          :display-value="tagText"
          :aria-label="label ?? field.key"
          :placeholder="uiText('fieldsNewItem')"
          :variant="variant"
          :disabled="disabled || readOnly || variant === 'none'"
          :aria-invalid="invalid || !!error || undefined"
          :aria-describedby="describedBy"
          :ui="
            disabled || readOnly || variant === 'none'
              ? { input: 'hidden', itemDelete: 'hidden' }
              : undefined
          "
          duplicate
          add-on-paste
          @update:model-value="updateTags"
          @input="tagDraftInput"
        >
          <template v-if="phone" #leading>
            <FieldGroupReset>
              <USelectMenu
                :id="tagCountryId"
                :model-value="selectedCountry"
                :items="countryItems"
                value-key="value"
                :size="size"
                variant="none"
                :disabled="disabled || readOnly || variant === 'none'"
                :portal="!preview?.expanded?.value"
                :aria-label="t('phoneCountry')"
                @update:model-value="chooseTagCountry"
                >{{
                  selectedCountry ? `+${getCountryCallingCode(selectedCountry)}` : '+'
                }}</USelectMenu
              >
            </FieldGroupReset>
          </template>
          <template #item-text="{ item, index }">
            <UPopover :portal="!preview?.expanded?.value" @update:open="!$event && closeTag()">
              <ULink
                as="button"
                type="button"
                raw
                :disabled="disabled || readOnly || variant === 'none'"
                >{{ tagText(item) }}</ULink
              >
              <template #content>
                <UFormField class="min-w-52 p-2" :error="rowErrors[index]" :size="size">
                  <FieldControl
                    :field="tagField"
                    :size="size"
                    :input="rows[index] ?? input(item.text)"
                    :label="`${label ?? field.key} ${index + 1}`"
                    @change="update(index, $event)"
                  >
                    <template v-if="field.copyable" #trailing
                      ><CopyValueButton :value="tagText(item)" :size="size"
                    /></template>
                  </FieldControl>
                </UFormField>
              </template>
            </UPopover>
          </template>
        </UInputTags>
        <template #actions v-if="suggestions">
          <USelectMenu
            :items="catalogItems"
            model-value=""
            :aria-label="t('choose')"
            :placeholder="t('choose')"
            value-key="value"
            @update:model-value="updateTags([...tags, newTag($event)])"
          />
        </template>
        <template v-if="$slots.fx" #fx><slot name="fx" /></template>
      </FieldSegments>
    </UFormField>
    <template v-else>
      <div
        v-for="(value, index) in values"
        :key="controlKey(index)"
        data-collection-row
        v-show="preview?.limit.value === undefined || index < preview.limit.value"
      >
        <FieldErrorTooltip
          v-slot="{ invalid: itemInvalid, describedBy: itemDescription }"
          :error="rowErrors[index]"
        >
          <FieldSegments
            class="collection-editor__row"
            :size="size"
            :invalid="itemInvalid || invalid"
          >
            <FieldControl
              v-if="itemField"
              :field="itemField"
              :size="size"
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
            </FieldControl>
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
              :size="size"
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
            <UButton
              v-if="!disabled"
              type="button"
              color="neutral"
              variant="outline"
              :aria-label="t('remove')"
              :disabled="disabled"
              @click="remove(index)"
              icon="i-tabler-x"
              square
            />
            <template v-if="index === 0 && $slots.fx" #fx><slot name="fx" /></template>
          </FieldSegments>
        </FieldErrorTooltip>
      </div>

      <div data-collection-addition>
        <FieldErrorTooltip
          v-slot="{ invalid: itemInvalid, describedBy: itemDescription }"
          :error="additionError || (!hasItemErrors ? error : undefined)"
        >
          <FieldSegments
            class="collection-editor__row"
            :size="size"
            :invalid="itemInvalid || invalid"
            @keydown.enter="addOnEnter"
          >
            <FieldControl
              v-if="itemField"
              :field="itemField"
              :size="size"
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
            </FieldControl>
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
              :size="size"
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
            <UButton
              type="button"
              color="neutral"
              variant="outline"
              :disabled="disabled || draft === ''"
              :aria-label="t('add')"
              @click="add"
              icon="i-tabler-plus"
              square
            />
            <template v-if="!values.length && $slots.fx" #fx><slot name="fx" /></template>
          </FieldSegments>
        </FieldErrorTooltip>
      </div>
    </template>
  </div>
</template>
