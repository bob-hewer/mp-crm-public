<script setup lang="ts">
import { computed, inject, ref, watch, nextTick } from 'vue';
import { mobileRightSwipe } from '@core/ui/mobile-right-swipe';
import UModal from '@nuxt/ui/components/Modal.vue';
import { DialogRoot, DialogContent, DialogTitle, VisuallyHidden } from 'reka-ui';
import { useLabels } from '@core/i18n/use-labels';
import { layoutEditorPort } from '@core/runtime/ports';
import { useMobileLayout } from '@core/layouts/use-mobile-layout';
import SidePane from '@core/shell/SidePane.vue';
import RetainedContent from '@core/ui/RetainedContent.vue';
import { provideOverlayScope } from '@core/ui/overlay-scope';

defineOptions({ inheritAttrs: false });
const props = withDefaults(
  defineProps<{
    objectKey: string;
    preventDismiss?: boolean;
    full?: boolean;
    modal?: boolean;
    active?: boolean;
  }>(),
  { modal: true, active: true },
);
const emit = defineEmits<{ close: []; afterLeave: [] }>();
const { entity } = useLabels();
const editor = inject(layoutEditorPort, undefined);
const mobile = useMobileLayout();
const { suspended } = provideOverlayScope(() => props.active);
const retained = ref<InstanceType<typeof RetainedContent>>();
const mobileDestination = ref<HTMLElement>();
const drawerDestination = ref<HTMLElement>();
const modalDestination = ref<HTMLElement>();
let swipe: { id: number; x: number; y: number } | undefined;
function onSwipeStart(event: TouchEvent) {
  swipe = undefined;
  if (
    !props.active ||
    props.preventDismiss ||
    suspended.value ||
    editor?.editing?.() ||
    event.touches.length !== 1
  )
    return;
  if (
    event.target instanceof Element &&
    event.target.closest(
      'input, textarea, select, [contenteditable="true"], .board-tabs__scroll, .kanban-scroll, [role="tablist"]',
    )
  )
    return;
  const touch = event.touches[0];
  if (touch) swipe = { id: touch.identifier, x: touch.clientX, y: touch.clientY };
}
function onSwipeEnd(event: TouchEvent) {
  const started = swipe;
  swipe = undefined;
  if (!started || !props.active || props.preventDismiss || suspended.value || editor?.editing?.())
    return;
  const touch = Array.from(event.changedTouches).find((item) => item.identifier === started.id);
  if (touch && mobileRightSwipe(started, { x: touch.clientX, y: touch.clientY })) emit('close');
}
function onSwipeCancel() {
  swipe = undefined;
}
const destination = computed(() =>
  mobile.value
    ? mobileDestination.value
    : props.modal
      ? modalDestination.value
      : drawerDestination.value,
);
watch(
  [mobile, () => props.modal, suspended, () => editor?.editing?.()],
  () => retained.value?.prepareMove(),
  { flush: 'sync' },
);
watch(
  () => props.active,
  async (active) => {
    if (!active && (mobile.value || !props.modal)) {
      await nextTick();
      emit('afterLeave');
    }
  },
);
</script>

<template>
  <Teleport to="body">
    <div class="record-opening-layer">
      <DialogRoot v-if="mobile" :open="active" :modal="false" :unmount-on-hide="false">
        <DialogContent
          as-child
          role="complementary"
          :aria-describedby="undefined"
          @interact-outside.prevent
          @escape-key-down.prevent="!preventDismiss && !suspended && emit('close')"
          @close-auto-focus.prevent
        >
          <section
            v-bind="$attrs"
            class="record-opening-host--mobile docked-record-pane"
            :aria-label="entity(objectKey)"
            :data-mobile-card-active="active ? 'true' : undefined"
            @touchstart.passive="onSwipeStart"
            @touchend.passive="onSwipeEnd"
            @touchcancel="onSwipeCancel"
          >
            <VisuallyHidden
              ><DialogTitle>{{ entity(objectKey) }}</DialogTitle></VisuallyHidden
            >
            <div ref="mobileDestination" class="record-card-projection" />
          </section>
        </DialogContent>
      </DialogRoot>
      <div v-else-if="!modal" v-show="active" class="record-dialog-drawer-host">
        <DialogRoot :open="active" :modal="false" :unmount-on-hide="false">
          <DialogContent
            as-child
            role="complementary"
            :aria-describedby="undefined"
            @interact-outside.prevent
            @escape-key-down.prevent="!preventDismiss && !suspended && emit('close')"
            @close-auto-focus.prevent
          >
            <SidePane record-card :active="active" :full="full" :label="entity(objectKey)">
              <VisuallyHidden
                ><DialogTitle>{{ entity(objectKey) }}</DialogTitle></VisuallyHidden
              >
              <div ref="drawerDestination" class="record-card-projection" />
            </SidePane>
          </DialogContent>
        </DialogRoot>
      </div>
      <UModal
        v-else
        :portal="false"
        :open="active"
        :unmount-on-hide="false"
        :modal="!suspended && !editor?.editing?.()"
        :overlay="!editor?.editing?.()"
        :dismissible="!suspended && !preventDismiss && !editor?.editing?.()"
        :title="entity(objectKey)"
        :ui="{
          content: full
            ? 'w-[calc(100vw-20px)] sm:max-w-[1300px] h-[min(90dvh,70rem)] overflow-hidden'
            : 'w-[calc(100vw-20px)] sm:max-w-[660px] h-[min(85dvh,54rem)] overflow-hidden',
        }"
        @update:open="!$event && emit('close')"
        @after:leave="emit('afterLeave')"
      >
        <template #content>
          <div
            ref="modalDestination"
            v-bind="$attrs"
            class="docked-record-pane record-card-dialog"
          />
        </template>
      </UModal>
    </div>
  </Teleport>
  <RetainedContent
    ref="retained"
    :destination="destination"
    :restore-focus="!suspended"
    :inert="suspended"
  >
    <slot />
  </RetainedContent>
</template>

<style scoped>
.record-opening-layer,
.record-card-projection {
  display: contents;
}
.record-card-dialog.docked-record-pane {
  position: relative;
  inset: auto;
  width: 100%;
  height: 100%;
  min-height: 0;
  overflow: hidden;
  padding: 0 10px;
  border: 0;
}
.record-dialog-drawer-host {
  position: fixed;
  inset: 40px 0 0 var(--card-nav-width, 232px);
  z-index: auto;
  display: flex;
  justify-content: flex-end;
  pointer-events: none;
}
.record-dialog-drawer-host > :deep(.docked-record-pane) {
  pointer-events: auto;
}
@media (max-width: 1023px) {
  .record-dialog-drawer-host {
    left: 0;
  }
}
</style>
