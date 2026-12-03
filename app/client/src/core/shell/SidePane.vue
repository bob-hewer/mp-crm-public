<script lang="ts">
// Independent chat/create panes retain the host-width contract. Stack-owned panes
// receive an explicit reservation and never compete for this shared measurement.
const externalWidthOwners = new WeakMap<HTMLElement, symbol>();
</script>
<script setup lang="ts">
import { translateUi, useUiText } from '@core/i18n/ui-text';
import { computed, inject, nextTick, onMounted, onBeforeUnmount, ref, watch } from 'vue';
import { recordDimensions } from '@core/layouts/record-dimensions';
import { cardPaneGeometry } from '@core/layouts/card-presentation';
import { useMobileLayout } from '@core/layouts/use-mobile-layout';
import { cardShellSettings } from './card-shell-settings';
const uiText = useUiText();
const props = withDefaults(
  defineProps<{
    width?: number;
    reservedWidth?: number;
    full?: boolean;
    label?: string;
    half?: boolean;
    empty?: boolean;
    recordCard?: boolean;
    active?: boolean;
  }>(),
  { label: translateUi('side_panel'), active: true },
);
const emit = defineEmits<{
  resize: [width: number];
  measure: [size: { available: number; width: number }];
}>();
const root = ref<HTMLElement>();
const available = ref(1200);
const local = ref<number>();
const settings = inject(cardShellSettings, undefined);
const expansionToken = Symbol('Expanded card');
watch(
  () => [props.recordCard, props.full, props.active],
  () => {
    settings?.expanded(expansionToken, !!props.recordCard && !!props.full && props.active);
  },
  { immediate: true },
);
const mobile = useMobileLayout();
const geometry = computed(() =>
  cardPaneGeometry({
    available: Math.max(0, available.value - (props.reservedWidth ?? 0)),
    full: !!props.full,
    mobile: mobile.value,
    width:
      local.value ??
      (props.recordCard ? settings?.widths.value[props.full ? 'full' : 'standard'] : undefined) ??
      props.width,
  }),
);
const stacked = computed(() => geometry.value.stacked);
const min = computed(() => geometry.value.min);
const max = computed(() => geometry.value.max);
const contentWidth = computed(() => geometry.value.width);
function resized(value: number) {
  if (props.recordCard) settings?.resize(!!props.full, value);
  emit('resize', value);
}
function unpin() {
  resized(props.full ? recordDimensions.fullDefault : recordDimensions.compactDefault);
}
let projections: Animation[] = [];
let projectionGeneration = 0;
function cancelProjections() {
  for (const animation of projections) {
    // Cancellation is expected when another projection supersedes this one.
    void animation.finished.catch(() => undefined);
    animation.cancel();
  }
  projections = [];
}
watch(
  () => props.full,
  async () => {
    const element = root.value;
    if (!element || typeof element.animate !== 'function') return;
    const generation = ++projectionGeneration;
    const before = element.getBoundingClientRect();
    const children = Array.from(
      element.querySelectorAll<HTMLElement>(
        '.record-widget--fixed .record-image-field, .record-widget--fixed .record-workspace-heading, .record-widget--fixed .record-field-placement, .record-card-center',
      ),
    ).map((child) => ({ child, box: child.getBoundingClientRect() }));
    cancelProjections();
    await nextTick();
    if (
      generation !== projectionGeneration ||
      !element.isConnected ||
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    )
      return;
    const after = element.getBoundingClientRect();
    const dx = before.left - after.left;
    const options = { duration: 260, easing: 'cubic-bezier(.2,.7,.2,1)' };
    for (const { child, box } of children) {
      if (!child.isConnected || !box.width || !box.height) continue;
      const final = child.getBoundingClientRect();
      if (!final.width || !final.height) continue;
      projections.push(
        child.animate(
          [
            {
              transformOrigin: '0 0',
              transform: `translate(${box.left - final.left - dx}px, ${box.top - final.top}px) scale(${box.width / final.width}, ${box.height / final.height})`,
            },
            { transformOrigin: '0 0', transform: 'none' },
          ],
          options,
        ),
      );
    }
    projections.push(
      element.animate(
        [{ transform: `translateX(${dx}px)` }, { transform: 'translateX(0)' }],
        options,
      ),
    );
  },
  { flush: 'pre' },
);
let observer: ResizeObserver | undefined;
let resizeFrame = 0;
let reported: { available: number; width: number } | undefined;
const widthOwner = Symbol('External pane width');
let widthContainer: HTMLElement | undefined;
function releaseExternalWidth() {
  if (widthContainer && externalWidthOwners.get(widthContainer) === widthOwner) {
    externalWidthOwners.delete(widthContainer);
    widthContainer.style.removeProperty('--pane-width');
  }
  widthContainer = undefined;
}
function publishExternalWidth(container: HTMLElement, width: number) {
  if (widthContainer !== container) releaseExternalWidth();
  if (props.reservedWidth !== undefined || !props.active || props.empty || width <= 0) {
    releaseExternalWidth();
    return;
  }
  widthContainer = container;
  externalWidthOwners.set(container, widthOwner);
  container.style.setProperty('--pane-width', `${width}px`);
}
function measure() {
  cancelAnimationFrame(resizeFrame);
  resizeFrame = requestAnimationFrame(() => {
    const element = root.value;
    const container = element?.parentElement;
    if (!element || !container) return;
    available.value = container.clientWidth;
    const width = props.active ? element.getBoundingClientRect().width : 0;
    publishExternalWidth(container, width);
    if (reported?.available === available.value && reported.width === width) return;
    reported = { available: available.value, width };
    emit('measure', reported);
  });
}
watch([() => geometry.value.outerWidth, () => props.active, () => props.reservedWidth], measure, {
  flush: 'post',
});
let drag: { id: number; element: HTMLElement; x: number; width: number } | undefined;
function start(event: PointerEvent) {
  if (event.button !== 0 || !(event.currentTarget instanceof HTMLElement)) return;
  event.preventDefault();
  drag = {
    id: event.pointerId,
    element: event.currentTarget,
    x: event.clientX,
    width: contentWidth.value,
  };
  event.currentTarget.setPointerCapture(event.pointerId);
}
function move(event: PointerEvent) {
  if (drag && event.pointerId === drag.id)
    local.value = Math.max(min.value, Math.min(max.value, drag.width + drag.x - event.clientX));
}
function finish(save: boolean) {
  const current = drag;
  drag = undefined;
  if (save && local.value !== undefined) resized(Math.round(contentWidth.value));
  local.value = undefined;
  if (current?.element.hasPointerCapture(current.id))
    current.element.releasePointerCapture(current.id);
}
function keyboard(event: KeyboardEvent) {
  const delta = event.key === 'ArrowLeft' ? 16 : event.key === 'ArrowRight' ? -16 : 0;
  if (!delta && event.key !== 'Home' && event.key !== 'End') return;
  event.preventDefault();
  resized(
    event.key === 'Home'
      ? min.value
      : event.key === 'End'
        ? max.value
        : Math.max(min.value, Math.min(max.value, contentWidth.value + delta)),
  );
}
onMounted(() => {
  const container = root.value?.parentElement;
  if (!container) return;
  available.value = container.clientWidth;
  measure();
  if (typeof ResizeObserver === 'undefined') return;
  observer = new ResizeObserver(measure);
  observer.observe(container);
  observer.observe(root.value!);
});
onBeforeUnmount(() => {
  settings?.expanded(expansionToken, false);
  projectionGeneration++;
  cancelProjections();
  observer?.disconnect();
  cancelAnimationFrame(resizeFrame);
  releaseExternalWidth();
  finish(false);
});
</script>
<template>
  <aside
    v-show="active"
    ref="root"
    class="docked-record-pane"
    :class="{
      'docked-record-pane--full': full,
      'docked-record-pane--stacked': active && stacked,
      'docked-record-pane--empty': empty,
      'docked-record-pane--mobile': mobile,
      'docked-record-pane--snapped': active && geometry.snapped,
      'docked-record-pane--record': recordCard,
      'docked-record-pane--external': reservedWidth === undefined,
    }"
    :style="{
      width: `${geometry.outerWidth}px`,
      '--pane-enter-offset': `${geometry.outerWidth}px`,
    }"
    :aria-label="label"
  >
    <div
      v-if="!mobile && max > min"
      class="docked-record-pane__separator"
      role="separator"
      tabindex="0"
      aria-orientation="vertical"
      :aria-label="uiText('shellResizeValue1', label)"
      :aria-valuemin="min"
      :aria-valuemax="max"
      :aria-valuenow="contentWidth"
      @keydown="keyboard"
      @pointerdown="start"
      @pointermove="move"
      @pointerup="finish(true)"
      @pointercancel="finish(false)"
      @lostpointercapture="finish(false)"
    />
    <button
      v-if="recordCard && full && geometry.snapped && !mobile"
      type="button"
      class="docked-record-pane__unpin"
      :aria-label="uiText('shellUnpinTheRecordCardAndRestoreThe')"
      :title="uiText('shellUnpinCard')"
      @click="unpin"
    />
    <slot />
  </aside>
</template>
<style scoped>
.docked-record-pane {
  background: var(--background);
}
.docked-record-pane--record {
  padding-inline: 5px;
  border: 0;
  box-shadow: inset 1px 0 var(--line);
}
.docked-record-pane--mobile {
  padding: 0;
  box-shadow: none;
}
.docked-record-pane__unpin {
  position: absolute;
  left: 0;
  top: 0;
  width: 9px;
  height: 36px;
  z-index: 8;
  border: 0;
  padding: 0;
  background: transparent;
  cursor: crosshair;
}
.docked-record-pane__unpin:hover,
.docked-record-pane__unpin:focus-visible {
  background: color-mix(in srgb, var(--brand) 22%, transparent);
}
/* Replacements animate inside the stationary side-column viewport. */
.docked-record-pane:not(.docked-record-pane--full):is(
    .record-switch-enter-active,
    .record-switch-leave-active,
    .record-switch-back-enter-active,
    .record-switch-back-leave-active
  ) {
  overflow: hidden;
  transform: none;
  clip-path: none;
  transition: none;
  background: transparent;
}
.docked-record-pane:not(.docked-record-pane--full):is(
    .record-switch-enter-active,
    .record-switch-leave-active,
    .record-switch-back-enter-active,
    .record-switch-back-leave-active
  )
  > :not(.docked-record-pane__separator) {
  transition: transform 260ms cubic-bezier(0.2, 0.7, 0.2, 1);
  background-color: var(--background);
}
.docked-record-pane:not(.docked-record-pane--full):is(
    .record-switch-enter-from,
    .record-switch-back-leave-to
  )
  > :not(.docked-record-pane__separator) {
  transform: translateX(calc(100% + 10px));
}
.docked-record-pane:not(.docked-record-pane--full):is(
    .record-switch-leave-to,
    .record-switch-back-enter-from
  )
  > :not(.docked-record-pane__separator) {
  transform: translateX(calc(-100% - 10px));
}
@media (prefers-reduced-motion: reduce) {
  .docked-record-pane > :not(.docked-record-pane__separator) {
    transition: none;
  }
}
</style>
