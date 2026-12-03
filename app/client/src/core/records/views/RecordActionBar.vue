<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { computed, ref, onMounted, onUpdated, onBeforeUnmount, watch, nextTick } from 'vue';
import { useRecordActionInvocation } from '../use-record-action-invocation';
import UButton from '@nuxt/ui/components/Button.vue';
import UFieldGroup from '@nuxt/ui/components/FieldGroup.vue';
import UDropdownMenu, { type DropdownMenuItem } from '@nuxt/ui/components/DropdownMenu.vue';
import type { RecordAction } from '../action-port';
import { colorForeground } from '@core/ui/color-palette';
import { resolveIconComponent } from '@core/ui/icon-catalogue';
import ErrorState from '@core/ui/ErrorState.vue';
const uiText = useUiText();
const props = withDefaults(
  defineProps<{
    objectKey: string;
    surface: string;
    recordIds?: string[];
    size?: 'sm' | 'md';
    menuLabel?: string;
    extraItems?: DropdownMenuItem[];
    customActions?: boolean;
    availableWidth?: number;
  }>(),
  { recordIds: () => [], size: 'md', extraItems: () => [], customActions: true },
);
const { query, ordered, busy, unavailable, selectionLimitHint, invoke } = useRecordActionInvocation(
  () => props.objectKey,
  () => props.surface,
  () => props.recordIds,
  () => props.customActions,
);
const selection = computed(() => props.surface === 'selection');
const root = ref<HTMLElement>();
const measuring = ref<HTMLElement>();
const collapsed = ref(false);
let observer: ResizeObserver | undefined;
function standardControls() {
  return [
    ...(root.value?.querySelectorAll<HTMLElement>(
      '.record-action-bar__cluster button:not(.record-action-bar__action):not(.record-action-bar__overflow-button)',
    ) ?? []),
  ];
}
function measure() {
  if (props.menuLabel || selection.value) {
    collapsed.value = false;
    return;
  }
  const available = props.availableWidth ?? root.value?.clientWidth ?? 0;
  if (!available) return;
  const standardWidth = standardControls().reduce(
    (width, element) => width + element.offsetWidth,
    0,
  );
  const needed = (measuring.value?.scrollWidth ?? 0) + standardWidth;
  collapsed.value = ordered.value.length > 1 && needed > available;
}
function observeSizes() {
  observer?.disconnect();
  if (selection.value) return;
  for (const element of [root.value, measuring.value, ...standardControls()]) {
    if (element) observer?.observe(element);
  }
}
onMounted(() => {
  if (typeof ResizeObserver !== 'undefined') {
    observer = new ResizeObserver(measure);
    observeSizes();
  }
  measure();
});
onUpdated(() => {
  observeSizes();
  measure();
});
watch([ordered, () => props.size, () => props.availableWidth], async () => {
  await nextTick();
  observeSizes();
  measure();
});
onBeforeUnmount(() => observer?.disconnect());
const visible = computed(() => (collapsed.value ? ordered.value.slice(0, 1) : ordered.value));
function menuAction(action: RecordAction): DropdownMenuItem {
  return {
    label: action.label,
    description: selectionLimitHint(action),
    icon: resolveIconComponent(action.icon),
    disabled: unavailable(action),
    onSelect: () => invoke(action),
  };
}
const overflow = computed(() => (collapsed.value ? ordered.value.slice(1).map(menuAction) : []));
const menu = computed(() =>
  [
    ordered.value.map(menuAction),
    props.extraItems.map((item) => ({ ...item, disabled: !!busy.value || item.disabled })),
  ].filter((items) => items.length),
);
const groups = computed(() => [
  visible.value.filter((a) => a.position < 0),
  visible.value.filter((a) => a.position >= 0),
]);
function color(value: string): 'primary' | 'neutral' | 'success' | 'warning' | 'error' | 'info' {
  if (/^#[\da-f]{6}$/i.test(value)) return 'primary';
  if (
    value === 'primary' ||
    value === 'success' ||
    value === 'warning' ||
    value === 'error' ||
    value === 'info'
  )
    return value;
  return 'neutral';
}
function appearance(action: RecordAction) {
  if (!/^#[\da-f]{6}$/i.test(action.color)) return undefined;
  return {
    '--primary': action.color,
    '--ui-primary': action.color,
    ...(!selection.value && action.variant === 'solid'
      ? { color: colorForeground(action.color) }
      : {}),
  };
}
</script>
<template>
  <div ref="root" class="record-action-bar">
    <UDropdownMenu v-if="menuLabel && menu.length" :items="menu" :content="{ align: 'start' }">
      <UButton
        :size="size"
        color="neutral"
        variant="outline"
        :icon="resolveIconComponent('chevron-down')"
        trailing
        :loading="!!busy"
        :loading-icon="resolveIconComponent('loader-2')"
        >{{ menuLabel }}</UButton
      >
    </UDropdownMenu>
    <template v-else-if="!menuLabel">
      <div
        v-if="!selection"
        ref="measuring"
        class="record-action-bar__measure"
        aria-hidden="true"
        inert
      >
        <UButton
          v-for="action in ordered"
          :key="action.workflowId"
          :size="size"
          :color="color(action.color)"
          :variant="action.variant ?? 'outline'"
          :icon="resolveIconComponent(action.icon)"
          :square="action.iconOnly"
        >
          <span v-if="!action.iconOnly">{{ action.label }}</span>
        </UButton>
      </div>
      <component
        :is="selection ? 'div' : UFieldGroup"
        :size="selection ? undefined : size"
        class="record-action-bar__cluster"
        :class="{ 'flex-wrap gap-1': selection }"
      >
        <template v-for="(section, index) in groups" :key="index">
          <slot v-if="index === 1" />
          <UButton
            class="record-action-bar__action"
            :size="size"
            v-for="action in section"
            :key="action.workflowId"
            :color="color(action.color)"
            :variant="selection ? 'ghost' : (action.variant ?? 'outline')"
            :icon="resolveIconComponent(action.icon)"
            :loading-icon="resolveIconComponent('loader-2')"
            :square="action.iconOnly"
            :style="appearance(action)"
            :disabled="unavailable(action)"
            :loading="busy === action.workflowId"
            :aria-label="action.label"
            :title="selectionLimitHint(action) ?? action.label"
            @click="invoke(action)"
            ><span v-if="!action.iconOnly" class="min-w-0 truncate">{{
              action.label
            }}</span></UButton
          >
        </template>
        <UDropdownMenu v-if="overflow.length" :items="overflow" :content="{ align: 'end' }">
          <UButton
            class="record-action-bar__overflow-button"
            :size="size"
            color="neutral"
            variant="outline"
            icon="i-tabler-dots-vertical"
            :aria-label="uiText('recordsMoreActions')"
          />
        </UDropdownMenu>
      </component>
    </template>
    <ErrorState v-if="query.error.value" :error="query.error.value" @retry="query.refetch()" />
  </div>
</template>
<style scoped>
.record-action-bar {
  display: flex;
  align-items: center;
  position: relative;
  flex: 1 1 auto;
  max-width: 100%;
  gap: 4px;
  min-width: 0;
}
.record-action-bar__cluster {
  display: inline-flex;
  flex: 0 1 auto;
  min-width: 0;
  max-width: 100%;
}
.record-action-bar__action {
  flex: 0 1 auto;
  min-width: 0;
  max-width: 100%;
}
.record-action-bar__cluster > :deep(button:not(.record-action-bar__action)) {
  flex: none;
}
.record-action-bar__measure {
  position: absolute;
  display: flex;
  gap: 4px;
  width: max-content;
  visibility: hidden;
  pointer-events: none;
}
</style>
