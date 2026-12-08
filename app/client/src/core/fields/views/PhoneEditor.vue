<script setup lang="ts">
import FieldSegments from '@core/ui/FieldSegments.vue';
import { computed, nextTick, onBeforeUnmount, ref, useId, useTemplateRef, watch } from 'vue';
import UInput from '@nuxt/ui/components/Input.vue';
import USelectMenu from '@nuxt/ui/components/SelectMenu.vue';
import { FieldGroupReset, useFieldGroup } from '@nuxt/ui/composables/useFieldGroup';
import { useResizeObserver } from '@vueuse/core';
import { vMaska } from 'maska/vue';
import ClearValueButton from '@core/ui/ClearValueButton.vue';
import { useLabels } from '@core/i18n/use-labels';
import {
  formatPhone,
  formatPhoneInput,
  normalizePhone,
  phoneCountries,
  phoneCountry,
  phoneInputParts,
  phoneSettings,
  type PhoneInputParts,
} from '../contact-values';
import { getCountryCallingCode } from 'libphonenumber-js/max';
import { usePhoneDefaults } from '../phone-defaults';
import { phoneInputMask, resolvePhoneDraft } from '../phone-input';
import { fieldFocusClasses, settingsFieldAnchor } from '../field-theme';
import type { ControlProps } from './control-props';

defineOptions({ ownsFieldSegments: true });
const props = defineProps<ControlProps>();
// In a collection this wrapper occupies the UInput's position in the outer
// FieldGroup. Nuxt UI uses its "group" ancestor to join the input to the action.
const { orientation } = useFieldGroup({});
const emit = defineEmits<{ change: [value: string | boolean] }>();
const labels = useLabels();
const defaults = usePhoneDefaults();
const settings = computed(() => phoneSettings(props.field.config, defaults?.data.value));
const countries = computed(() =>
  phoneCountries(labels.locale.value).map(({ value, label }) => ({
    value,
    label: label.slice(label.indexOf(' ') + 1),
  })),
);
const selected = ref(settings.value.defaultCountry);
const control = useTemplateRef<{ inputRef?: HTMLInputElement }>('control');
const numberInput = computed(() => control.value?.inputRef);
const trailingSlot = computed(() =>
  numberInput.value?.parentElement?.querySelector<HTMLElement>(':scope > [data-slot="trailing"]'),
);
const trailingPadding = ref('2rem');
function measureTrailingSlot() {
  const width = trailingSlot.value?.getBoundingClientRect().width;
  if (width) trailingPadding.value = `${Math.ceil(width)}px`;
}
watch(trailingSlot, measureTrailingSlot, { flush: 'post' });
useResizeObserver(trailingSlot, measureTrailingSlot, { box: 'border-box' });
const root = ref<HTMLElement>();
const countryId = useId();
const focused = ref(false);
const countryOpen = ref(false);
const countrySettling = ref(false);
let restorePhoneFocus = false;
let countryCloseTimer: ReturnType<typeof setTimeout> | undefined;

const editing = computed(
  () =>
    !immutable.value &&
    (!props.disabled || countryOpen.value || countrySettling.value) &&
    (focused.value || countryOpen.value || countrySettling.value),
);
const immutable = computed(() => props.readOnly || props.variant === 'none');

function focusIn(event: FocusEvent) {
  if (!(event.target instanceof Element) || event.target.closest('a, [data-copy-value]')) return;
  const input = numberInput.value;
  if (!editing.value && input && event.target === input && !props.disabled && !immutable.value) {
    // Let the browser settle any selection that initiated focus, then switch to
    // the national input while preserving a whole-value selection for replacement.
    queueMicrotask(() => {
      if (document.activeElement !== input) return;
      const selectedAll = input.selectionStart === 0 && input.selectionEnd === input.value.length;
      input.setRangeText(display.value, 0, input.value.length, 'preserve');
      if (selectedAll) input.select();
      focused.value = true;
    });
    return;
  }
  focused.value = true;
}
function focusOut(event: FocusEvent) {
  if (event.relatedTarget instanceof Node && root.value?.contains(event.relatedTarget)) return;
  if (!countryOpen.value && !countrySettling.value) focused.value = false;
}

/** Nuxt's portalled FocusScope remains active until its exit transition ends. */
function settleCountryMenu() {
  clearTimeout(countryCloseTimer);
  countrySettling.value = true;
  const popupId = root.value
    ?.querySelector('[data-phone-country-selector]')
    ?.getAttribute('aria-controls');
  const started = Date.now();

  function finish() {
    if (countryOpen.value) return;
    if (popupId && document.getElementById(popupId) && Date.now() - started < 600) {
      countryCloseTimer = setTimeout(finish, 25);
      return;
    }
    countryCloseTimer = setTimeout(() => {
      if (countryOpen.value) return;
      if (restorePhoneFocus && !props.disabled && !immutable.value)
        numberInput.value?.focus({ preventScroll: true });
      restorePhoneFocus = false;
      focused.value = Boolean(root.value?.contains(document.activeElement));
      countrySettling.value = false;
    }, 0);
  }
  countryCloseTimer = setTimeout(finish, 180);
}

watch(
  countryOpen,
  (open) => {
    clearTimeout(countryCloseTimer);
    if (open) {
      restorePhoneFocus = false;
      countrySettling.value = false;
    } else settleCountryMenu();
  },
  { flush: 'sync' },
);
onBeforeUnmount(() => clearTimeout(countryCloseTimer));
const edited = ref(false);
let emittedValue: string | undefined;
const internationalDraft = ref<string>();
const parts = ref<PhoneInputParts>(phoneInputParts(String(props.input), selected.value));
const invalidLegacy = computed(() => {
  if (edited.value || !props.input) return false;
  try {
    normalizePhone(String(props.input), settings.value.defaultCountry);
    return false;
  } catch {
    return true;
  }
});
const display = computed(() => {
  if (internationalDraft.value !== undefined) return internationalDraft.value;
  if (invalidLegacy.value) return String(props.input);
  if (!parts.value.callingCode && parts.value.international.startsWith('+'))
    return parts.value.international;
  return formatPhoneInput(
    parts.value.national,
    parts.value.country,
    parts.value.callingCode,
    settings.value.displayFormat,
  );
});
const countryLabel = computed(() => {
  if (parts.value.international.startsWith('+') && !parts.value.callingCode) return '+';
  const country = parts.value.country ?? selected.value;
  return country
    ? `+${getCountryCallingCode(country)}`
    : parts.value.callingCode
      ? `+${parts.value.callingCode}`
      : '+';
});
const activeMask = phoneInputMask(
  () => settings.value.displayFormat,
  () => parts.value.country ?? selected.value,
  () => parts.value.callingCode,
  false,
);
const mask = computed(() => (editing.value && !invalidLegacy.value ? activeMask : undefined));
watch(
  () => [props.input, props.resetKey, settings.value.defaultCountry] as const,
  ([input, resetKey], previous) => {
    if (String(input) !== emittedValue || previous?.[1] !== resetKey) {
      edited.value = false;
      internationalDraft.value = undefined;
    }
    if (!input) selected.value ??= settings.value.defaultCountry;
    parts.value = phoneInputParts(String(input), selected.value ?? settings.value.defaultCountry);
    if (parts.value.country) selected.value = parts.value.country;
    else if (
      parts.value.callingCode &&
      selected.value &&
      getCountryCallingCode(selected.value) !== parts.value.callingCode
    )
      selected.value = undefined;
  },
  { immediate: true },
);

function emitValue(value: string) {
  edited.value = true;
  emittedValue = value;
  emit('change', value);
}

function chooseCountry(value: unknown) {
  const country = phoneCountry(value);
  if (!country) return;
  restorePhoneFocus = true;
  countrySettling.value = true;
  focused.value = true;
  internationalDraft.value = undefined;
  selected.value = country;
  const national = parts.value.national;
  const callingCode = getCountryCallingCode(country);
  parts.value = {
    country,
    callingCode,
    national,
    international: national ? `+${callingCode}${national}` : '',
  };
  if (national) emitValue(parts.value.international);
  if (!countryOpen.value) settleCountryMenu();
}
let rawInput: string | undefined;
let composing = false;
function captureInput(event: Event) {
  if (!(event.target instanceof HTMLInputElement) || event instanceof CustomEvent) return;
  if (composing || ('isComposing' in event && event.isComposing)) {
    event.stopImmediatePropagation();
    return;
  }
  // Maska can remove an international prefix from the editable national display.
  rawInput = event.target.value;
}
function finishComposition(event: CompositionEvent) {
  composing = false;
  event.target?.dispatchEvent(new Event('input', { bubbles: true }));
}
function edit(event: Event) {
  if (!(event.target instanceof HTMLInputElement) || event instanceof CustomEvent) return;
  const raw = rawInput ?? event.target.value;
  rawInput = undefined;
  const {
    parts: next,
    canonical,
    partial,
  } = resolvePhoneDraft(
    raw,
    settings.value.displayFormat,
    parts.value.country ?? selected.value,
    parts.value.callingCode,
  );
  internationalDraft.value = partial;
  if (next.country) selected.value = next.country;
  else if (
    next.callingCode &&
    selected.value &&
    getCountryCallingCode(selected.value) !== next.callingCode
  )
    selected.value = undefined;
  parts.value = next;
  emitValue(canonical);
}
function clear() {
  internationalDraft.value = undefined;
  parts.value = phoneInputParts('', selected.value);
  emitValue('');
  void nextTick(() => numberInput.value?.focus());
}
</script>

<template>
  <div
    ref="root"
    class="min-w-0"
    :class="{ group: orientation && !$slots.fx }"
    data-phone-control
    :style="{
      '--phone-leading-width': '4.5rem',
      '--phone-end-padding': trailingPadding,
    }"
    @focusin="focusIn"
    @focusout="focusOut"
    :data-field-overlay-active="countryOpen || countrySettling ? 'true' : undefined"
    :data-phone-country="parts.country"
    :data-phone-code="parts.callingCode"
  >
    <FieldSegments :ungrouped="!$slots.fx" :size="size" :invalid="invalid">
      <UInput
        ref="control"
        v-maska="mask"
        :id="id"
        :model-value="editing ? display : formatPhone(String(input), settings.displayFormat)"
        type="tel"
        inputmode="tel"
        :size="size"
        :variant="
          immutable
            ? 'none'
            : editing || invalid
              ? 'outline'
              : (variant ?? (quiet ? 'ghost' : 'outline'))
        "
        :color="invalid ? 'error' : undefined"
        :highlight="editing || invalid"
        :autocomplete="editing ? 'tel-national' : 'tel'"
        :placeholder="placeholder"
        :aria-label="label ?? field.key"
        :aria-required="field.required"
        :aria-invalid="invalid || undefined"
        :aria-describedby="describedBy"
        :disabled="disabled || immutable"
        class="w-full min-w-0"
        :ui="{
          base: [
            'min-w-0 tabular-nums',
            editing && 'ps-[var(--phone-leading-width)]',
            fieldFocusClasses.input,
            immutable && fieldFocusClasses.dormant,
          ]
            .filter(Boolean)
            .join(' '),
          leading: 'pointer-events-auto start-0 w-[var(--phone-leading-width)]',
          trailing: 'pointer-events-auto',
        }"
        @compositionstart="composing = true"
        @compositionend="finishComposition"
        @input.capture="captureInput"
        @input="edit"
      >
        <template v-if="editing" #leading>
          <FieldGroupReset>
            <USelectMenu
              :id="countryId"
              v-model:open="countryOpen"
              :model-value="parts.country ?? selected"
              :items="countries"
              value-key="value"
              :size="size"
              variant="none"
              data-phone-country-selector
              :aria-label="labels.t('phoneCountry')"
              :search-input="{ placeholder: labels.t('search'), icon: 'i-tabler-search' }"
              :disabled="disabled"
              :content="{ align: 'start', reference: settingsFieldAnchor(numberInput) }"
              :ui="{
                content: settingsFieldAnchor(numberInput) ? undefined : 'min-w-64',
                base: fieldFocusClasses.input,
              }"
              @update:model-value="chooseCountry"
              >{{ countryLabel }}</USelectMenu
            >
          </FieldGroupReset>
        </template>
        <template #trailing>
          <ClearValueButton
            v-if="editing && input && !field.required"
            :size="size"
            :disabled="disabled"
            @clear="clear"
          />
          <slot v-else-if="!editing" name="trailing" />
        </template>
      </UInput>
      <template v-if="$slots.fx" #fx><slot name="fx" /></template>
    </FieldSegments>
  </div>
</template>
