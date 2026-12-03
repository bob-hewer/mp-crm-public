<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import USelectMenu from '@nuxt/ui/components/SelectMenu.vue';
import ClearValueButton from '@core/ui/ClearValueButton.vue';
import { useLabels } from '@core/i18n/use-labels';
import {
  countryFlag,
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
import type { ControlProps } from './control-props';
import '../phone-flags.css';

const props = withDefaults(defineProps<ControlProps>(), { dormant: true });
const emit = defineEmits<{ change: [value: string | boolean] }>();
const labels = useLabels();
const defaults = usePhoneDefaults();
const settings = computed(() => phoneSettings(props.field.config, defaults?.data.value));
const countries = computed(() => phoneCountries(labels.locale.value));
const selected = ref(settings.value.defaultCountry);
const numberInput = ref<HTMLInputElement>();
const root = ref<HTMLElement>();
const focused = ref(false);
const countryOpen = ref(false);
const countrySettling = ref(false);
let restorePhoneFocus = false;
let countryCloseTimer: ReturnType<typeof setTimeout> | undefined;

const editing = computed(
  () =>
    !props.readOnly &&
    (!props.disabled || countryOpen.value || countrySettling.value) &&
    (!props.quiet ||
      props.dormant === false ||
      focused.value ||
      countryOpen.value ||
      countrySettling.value),
);

function focusIn(event: FocusEvent) {
  if (event.target instanceof Element && !event.target.closest('[data-copy-value]'))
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
    ?.querySelector('.phone-control__country')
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
      if (restorePhoneFocus && !props.disabled && !props.readOnly)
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
    ? `${countryFlag(country)} +${getCountryCallingCode(country)}`
    : parts.value.callingCode
      ? `+${parts.value.callingCode}`
      : '+';
});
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
function edit(event: Event) {
  const input = event.target as HTMLInputElement;
  const raw = input.value;
  const offset = input.selectionStart ?? raw.length;
  const digitsBeforeCaret = raw.slice(0, offset).replace(/[^0-9]/g, '').length;
  const national = raw.replace(/[^0-9]/g, '');
  const international = raw.trimStart().startsWith('+');
  let source = international
    ? `+${national}`
    : !parts.value.country && parts.value.callingCode
      ? `+${parts.value.callingCode}${national}`
      : national;
  const country = parts.value.country ?? selected.value;
  let complete = false;
  try {
    source = normalizePhone(source, country);
    complete = true;
  } catch {
    // Keep an incomplete international prefix in the input, including its plus.
  }
  const partial = international && !complete ? `+${national}` : undefined;
  internationalDraft.value = partial;
  const next = phoneInputParts(source, country);
  if (next.country) selected.value = next.country;
  else if (
    next.callingCode &&
    selected.value &&
    getCountryCallingCode(selected.value) !== next.callingCode
  )
    selected.value = undefined;
  parts.value = next;
  const value = !national && !international ? '' : next.international;
  emitValue(value);
  // Keep edits in the middle of a mask at the same digit, not at the end of the input.
  void nextTick(() => {
    if (!numberInput.value || emittedValue !== value || (props.quiet && !editing.value)) return;
    const formatted = formatPhoneInput(
      next.national,
      next.country,
      next.callingCode,
      settings.value.displayFormat,
    );
    const visible = partial ?? (!next.callingCode && international ? source : formatted);
    numberInput.value.value = visible;
    const containsPrefix = visible.startsWith('+');
    let remaining =
      digitsBeforeCaret - (international && !containsPrefix ? (next.callingCode?.length ?? 0) : 0);
    let caret = containsPrefix && offset > 0 ? 1 : 0;
    while (caret < visible.length && remaining > 0) {
      if (/[0-9]/.test(visible[caret]!)) remaining--;
      caret++;
    }
    numberInput.value.setSelectionRange(caret, caret);
  });
}
function beforeInput(event: InputEvent) {
  if (event.data && !/^[0-9+\s().-]+$/.test(event.data) && event.inputType === 'insertText')
    event.preventDefault();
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
    class="phone-control"
    @focusin="focusIn"
    @focusout="focusOut"
    :class="{
      'phone-control--quiet': quiet,
      'phone-control--view': !editing,
      'phone-control--focused': focused,
      'phone-control--invalid': invalid,
    }"
    :data-field-overlay-active="countryOpen || countrySettling ? 'true' : undefined"
    :data-phone-country="parts.country"
    :data-phone-code="parts.callingCode"
    :data-quiet="quiet ? 'true' : undefined"
  >
    <USelectMenu
      v-if="editing"
      v-model:open="countryOpen"
      :model-value="parts.country ?? selected"
      :items="countries"
      value-key="value"
      :aria-label="labels.t('phoneCountry')"
      :search-input="{ placeholder: labels.t('search'), icon: 'i-tabler-search' }"
      :disabled="disabled || readOnly"
      :content="{ align: 'start' }"
      :ui="{
        content: 'min-w-72',
        base: 'h-full min-h-0 rounded-none ring-0 shadow-none border-e border-default',
        itemLabel: 'phone-country-label',
      }"
      class="phone-control__country"
      variant="ghost"
      @update:model-value="chooseCountry"
      ><span class="phone-country-label whitespace-nowrap">{{ countryLabel }}</span></USelectMenu
    >
    <input
      ref="numberInput"
      :id="id"
      :value="editing ? display : formatPhone(String(input), settings.displayFormat)"
      type="tel"
      inputmode="tel"
      :autocomplete="editing ? 'tel-national' : 'tel'"
      :aria-label="label ?? field.key"
      :aria-required="field.required"
      :aria-invalid="invalid || undefined"
      :aria-describedby="describedBy"
      :disabled="disabled"
      :readonly="readOnly"
      class="phone-control__number"
      data-slot="base"
      @beforeinput="beforeInput"
      @input="edit"
      @focus="focused = true"
    />
    <span class="phone-control__actions">
      <ClearValueButton v-if="editing && focused && input" :disabled="disabled" @clear="clear" />
      <slot v-else name="trailing" />
    </span>
  </div>
</template>

<style scoped>
.phone-control {
  position: relative;
  display: inline-grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  align-items: center;
  width: 100%;
  min-width: 0;
  max-width: 100%;
  height: var(--field-control-height, 28px);
  border: 0;
  border-radius: var(--radius-sm);
  background: var(--surface);
  box-shadow: none;
}
.phone-control--quiet {
  background: transparent;
  box-shadow: none;
}
.phone-control--quiet:hover,
.phone-control:focus-within {
  background: var(--field-hover-background, var(--surface));
}
.phone-control--view {
  grid-template-columns: 0 minmax(0, 1fr) auto;
}
.phone-control__country {
  height: 100%;
  min-height: 0;
  max-width: 6.25rem;
  padding-block: 0;
  padding-inline: 5px;
  box-shadow: none;
}
.phone-control__number {
  grid-area: 1 / 2;
  field-sizing: content;
  width: auto;
  min-width: calc(var(--field-text-min-width, 160px) + 10px);
  height: 100%;
  min-height: 0;
  padding: 0 5px;
  border: 0;
  outline: none;
  box-shadow: none;
  background: transparent;
  color: inherit;
  font: inherit;
  line-height: 20px;
  font-variant-numeric: tabular-nums;
}
.phone-control__actions {
  grid-area: 1 / 3;
  display: flex;
  align-items: center;
  align-self: stretch;
  min-width: 29px;
  padding-inline-end: 5px;
}
</style>
