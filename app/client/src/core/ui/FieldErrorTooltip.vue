<script setup lang="ts">
import {
  computed,
  inject,
  nextTick,
  onBeforeUnmount,
  provide,
  ref,
  shallowRef,
  useId,
  watch,
} from 'vue';
import { formFieldInjectionKey } from '@nuxt/ui/composables/useFormField';
import { TooltipProvider } from 'reka-ui';
import UTooltip from '@nuxt/ui/components/Tooltip.vue';
import UPopover from '@nuxt/ui/components/Popover.vue';

const props = defineProps<{
  error?: string;
  errorId?: string;
  target?: HTMLElement;
  interactive?: boolean;
}>();
const generatedId = useId();
const descriptionId = computed(() => props.errorId ?? `field-error-${generatedId}`);
const formField = inject(formFieldInjectionKey, undefined);
const formErrorId = computed(() =>
  formField && !formField.value.error ? `${descriptionId.value}-error` : undefined,
);
if (formField) {
  // Keep the floating validation message and give native Nuxt inputs its error state.
  provide(
    formFieldInjectionKey,
    computed(() => ({
      ...formField.value,
      ariaId: props.error && formErrorId.value ? descriptionId.value : formField.value.ariaId,
      error: formField.value.error || Boolean(props.error),
    })),
  );
}
const root = ref<HTMLElement>();
const owner = computed(() => props.target ?? root.value);
const anchor = shallowRef<HTMLElement>();
const focused = ref(false);
const hovered = ref(false);
const focusedChild = ref(false);
const popup = ref<HTMLElement>();
const popupFocused = ref(false);
const popupHovered = ref(false);
let hoverTimer: ReturnType<typeof setTimeout> | undefined;
let pointerControl: HTMLElement | undefined;
let anchorControl: HTMLElement | undefined;
const visible = computed(
  () =>
    Boolean(props.error) &&
    !focusedChild.value &&
    (focused.value || hovered.value || popupFocused.value || popupHovered.value),
);
function keepFocus(event: Event) {
  event.preventDefault();
}
const controlSelector =
  '[data-field-error-anchor],input:not([type="hidden"]),textarea,select,[role="combobox"],[role="spinbutton"],[role="checkbox"],[role="switch"],[contenteditable="true"],button';

function ownedByChild(target?: EventTarget | null) {
  if (!(target instanceof Element) || !owner.value?.contains(target)) return false;
  const errorOwner = target.closest('[data-field-invalid="true"]');
  return Boolean(errorOwner && errorOwner !== root.value);
}
function ownedControl(target?: EventTarget | null) {
  if (!(target instanceof Element)) return;
  const control = target.closest<HTMLElement>(controlSelector);
  if (!control?.isConnected || !owner.value?.contains(control)) return;
  // A collection item owns its own error. Its containing field must not open a
  // second tooltip over the more precise message.
  if (props.error && ownedByChild(control)) return;
  return control;
}
function setAnchor(control: HTMLElement) {
  anchorControl = control;
  anchor.value =
    control.closest<HTMLElement>('.field-input-control,.phone-control,.field-temporal-control') ??
    control;
}
function targetControl(target?: EventTarget | null) {
  const control = ownedControl(target);
  if (control) setAnchor(control);
  return control;
}
function refreshTargets() {
  focusedChild.value = ownedByChild(document.activeElement);
  const focusControl = ownedControl(document.activeElement);
  const hoverControl = ownedControl(pointerControl);
  focused.value = Boolean(focusControl);
  hovered.value = Boolean(hoverControl);
  const activeControl = focusControl ?? hoverControl;
  if (activeControl) setAnchor(activeControl);
  else if (!ownedControl(anchorControl)) {
    anchorControl = undefined;
    anchor.value = undefined;
    popupFocused.value = false;
    popupHovered.value = false;
  }
}
function focusin() {
  refreshTargets();
}
async function focusout() {
  await nextTick();
  refreshTargets();
}
function pointerover(event: PointerEvent) {
  clearTimeout(hoverTimer);
  pointerControl =
    event.target instanceof Element
      ? (event.target.closest<HTMLElement>(controlSelector) ?? undefined)
      : undefined;
  hovered.value = Boolean(targetControl(pointerControl));
}
function clearHover() {
  pointerControl = undefined;
  hovered.value = false;
}
function pointerleave() {
  clearTimeout(hoverTimer);
  if (props.interactive) hoverTimer = setTimeout(clearHover, 120);
  else clearHover();
}
function enterPopup() {
  clearTimeout(hoverTimer);
  clearHover();
  popupHovered.value = true;
}
async function leavePopupFocus() {
  await nextTick();
  popupFocused.value = Boolean(popup.value?.contains(document.activeElement));
}
onBeforeUnmount(() => clearTimeout(hoverTimer));
watch(
  owner,
  (target, _, cleanup) => {
    refreshTargets();
    if (!target) return;
    // Validation can transfer to a nested field without a new pointer event or
    // a change to the parent's error. Recheck ownership when that field changes.
    const observer = new MutationObserver(refreshTargets);
    observer.observe(target, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-field-invalid'],
    });
    cleanup(() => observer.disconnect());
  },
  { immediate: true, flush: 'post' },
);
watch(
  () => props.target,
  (target, _, cleanup) => {
    if (!target) return;
    target.addEventListener('focusin', focusin);
    target.addEventListener('focusout', focusout);
    target.addEventListener('pointerover', pointerover);
    target.addEventListener('pointerleave', pointerleave);
    cleanup(() => {
      target.removeEventListener('focusin', focusin);
      target.removeEventListener('focusout', focusout);
      target.removeEventListener('pointerover', pointerover);
      target.removeEventListener('pointerleave', pointerleave);
    });
  },
  { immediate: true },
);
watch(
  () => props.error,
  async () => {
    await nextTick();
    refreshTargets();
    if (!props.error) {
      popupFocused.value = false;
      popupHovered.value = false;
    }
  },
  { immediate: true, flush: 'post' },
);
</script>

<template>
  <TooltipProvider :delay-duration="0">
    <component
      :is="interactive ? UPopover : UTooltip"
      :open="visible"
      v-bind="interactive ? {} : { disabled: !error, text: error, disableClosingTrigger: true }"
      :reference="anchor"
      :content="{
        side: 'top',
        align: 'start',
        sideOffset: 6,
        collisionPadding: 8,
        onOpenAutoFocus: keepFocus,
        onCloseAutoFocus: keepFocus,
      }"
      :ui="{
        content: 'field-error-tooltip h-auto',
        text: 'whitespace-pre-line',
      }"
    >
      <div
        ref="root"
        class="field-error-control field-error-anchor contents"
        role="group"
        :aria-describedby="error ? descriptionId : undefined"
        :data-field-invalid="error ? true : undefined"
        @focusin="focusin"
        @focusout="focusout"
        @pointerover="pointerover"
        @pointerleave="pointerleave"
      >
        <slot :invalid="Boolean(error)" :described-by="error ? descriptionId : undefined" />
        <span v-if="error" :id="descriptionId" class="sr-only" role="alert" data-field-error>
          {{ error }}
        </span>
        <span v-if="error && formErrorId" :id="formErrorId" class="sr-only" hidden>{{
          error
        }}</span>
      </div>
      <template #content>
        <div
          ref="popup"
          class="grid max-w-sm gap-1 p-1"
          @pointerenter="enterPopup"
          @pointerleave="popupHovered = false"
          @focusin="popupFocused = true"
          @focusout="leavePopupFocus"
        >
          <span data-field-error-tooltip class="whitespace-pre-line">{{ error }}</span>
          <slot name="actions" />
        </div>
      </template>
    </component>
  </TooltipProvider>
</template>
