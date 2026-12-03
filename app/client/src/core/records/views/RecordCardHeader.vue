<script setup lang="ts">
import { translateUi, useUiText } from '@core/i18n/ui-text';
import { ref, onMounted, onUpdated, onBeforeUnmount } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import UTheme from '@nuxt/ui/components/Theme.vue';
import UDropdownMenu, { type DropdownMenuItem } from '@nuxt/ui/components/DropdownMenu.vue';
const uiText = useUiText();
const props = withDefaults(
  defineProps<{
    expanded?: boolean;
    showMode?: boolean;
    closable?: boolean;
    back?: boolean;
    menu?: DropdownMenuItem[];
    closeLabel?: string;
    backLabel?: string;
  }>(),
  {
    showMode: true,
    closable: true,
    closeLabel: translateUi('recordsCloseCard'),
    backLabel: translateUi('recordsBackToPreviousCard'),
  },
);
const size = 'sm' as const;
const header = ref<HTMLElement>();
const actionArea = ref<HTMLElement>();
const recordControls = ref<HTMLElement>();
const actionSlot = ref<HTMLElement>();
const availableWidth = ref<number>();
let observer: ResizeObserver | undefined;
function gap(element: HTMLElement) {
  return Number.parseFloat(getComputedStyle(element).columnGap) || 0;
}
function width(elements: Element[]) {
  return elements.reduce((total, element) => total + element.getBoundingClientRect().width, 0);
}
function measure() {
  if (!header.value || !actionArea.value || !recordControls.value || !actionSlot.value) return;
  const controls = [...recordControls.value.children].filter(
    (element) => element !== actionSlot.value,
  );
  const tools = [...actionArea.value.children].filter(
    (element) => element !== recordControls.value,
  );
  let area = actionArea.value.clientWidth;
  if (getComputedStyle(actionArea.value).display === 'contents') {
    const navigation = [...header.value.children].filter((element) => element !== actionArea.value);
    area = header.value.clientWidth - width(navigation) - gap(header.value) * navigation.length;
  } else {
    area -= width(tools) + gap(actionArea.value) * tools.length;
  }
  // Measure the slot's capacity, not its collapsed contents, so widening can expand it again.
  availableWidth.value = Math.max(
    0,
    area - width(controls) - gap(recordControls.value) * controls.length,
  );
}
function observe() {
  observer?.disconnect();
  for (const element of [
    header.value,
    actionArea.value,
    ...(actionArea.value?.children ?? []),
    ...(recordControls.value?.children ?? []),
  ]) {
    if (element && element !== actionSlot.value) observer?.observe(element);
  }
  measure();
}
onMounted(() => {
  if (typeof ResizeObserver !== 'undefined') observer = new ResizeObserver(measure);
  observe();
});
onUpdated(observe);
onBeforeUnmount(() => observer?.disconnect());
const emit = defineEmits<{ mode: [full: boolean]; back: []; close: [] }>();
</script>
<template>
  <UTheme :props="{ button: { size }, fieldGroup: { size } }">
    <header ref="header" class="record-workspace-header">
      <UButton
        v-if="showMode"
        color="neutral"
        variant="ghost"
        :icon="
          expanded
            ? 'i-tabler-layout-sidebar-right-collapse'
            : 'i-tabler-layout-sidebar-right-expand'
        "
        :aria-label="expanded ? uiText('recordsCompactCard') : uiText('recordsFullCard')"
        @click="emit('mode', !props.expanded)"
      />
      <UButton
        v-if="back"
        color="neutral"
        variant="ghost"
        icon="i-tabler-arrow-left"
        :aria-label="backLabel"
        @click="emit('back')"
      />
      <div v-if="$slots.leading" class="record-workspace-header__leading">
        <slot name="leading" :size="size" />
      </div>
      <div ref="actionArea" class="record-workspace-header__actions">
        <slot name="tools" :size="size" />
        <div ref="recordControls" class="record-workspace-header__record-actions">
          <slot name="priority" :size="size" />
          <div v-if="$slots.default" ref="actionSlot" class="record-workspace-header__action-slot">
            <slot :size="size" :available-width="availableWidth" />
          </div>
          <slot name="commit" :size="size" />
          <slot name="favorite" :size="size" />
          <UDropdownMenu v-if="menu?.length" :items="menu" :content="{ align: 'end' }">
            <UButton
              color="neutral"
              variant="ghost"
              icon="i-tabler-dots-vertical"
              :aria-label="uiText('recordsRecordCardSettings')"
            />
          </UDropdownMenu>
          <UButton
            v-if="closable"
            color="neutral"
            variant="ghost"
            icon="i-tabler-x"
            :aria-label="closeLabel"
            @click="emit('close')"
          />
        </div>
      </div>
    </header>
  </UTheme>
</template>
<style scoped>
.record-workspace-header__leading {
  display: flex;
  align-items: center;
  min-width: 0;
  flex: 0 1 auto;
  max-width: min(50%, 22rem);
}
.record-workspace-header__actions {
  min-width: 0;
  flex: 1 1 0;
}
.record-workspace-header__record-actions {
  min-width: 0;
  flex: 0 1 auto;
  margin-left: auto;
}
.record-workspace-header__record-actions > :deep(button) {
  flex: none;
}
.record-workspace-header__action-slot {
  display: flex;
  align-items: center;
  min-width: 0;
  flex: 0 1 auto;
}
.record-workspace-header__record-actions {
  justify-content: flex-end;
}
</style>
