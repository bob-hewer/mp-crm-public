<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import {
  computed,
  inject,
  nextTick,
  onBeforeUnmount,
  ref,
  watch,
  type ComponentPublicInstance,
} from 'vue';
import { useSortableList } from '@core/ui/use-sortable-list';
import { useLabels } from '@core/i18n/use-labels';
import AppIcon from '@core/ui/AppIcon.vue';
import { widgetAuthoringControls, type WidgetAuthoringControls } from './widget-drag-context';
import UDropdownMenu from '@nuxt/ui/components/DropdownMenu.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import UInput from '@nuxt/ui/components/Input.vue';
const uiText = useUiText();
const props = defineProps<{
  items: readonly { id: string; label: string }[];
  modelValue: string;
  label?: string;
  customize?: boolean;
  editableIds?: readonly string[];
  authoringControls?: WidgetAuthoringControls;
  startDrag?: (event: PointerEvent, id: string) => void;
  draggingId?: string;
}>();
const emit = defineEmits<{ 'update:modelValue': [id: string] }>();
const { t } = useLabels();
const root = ref<HTMLElement>();
const controls = props.authoringControls ?? inject(widgetAuthoringControls, undefined);
const sortable = useSortableList({
  list: root,
  axis: 'horizontal',
  order: () => props.editableIds ?? [],
  disabled: () => !props.customize || !controls || Boolean(props.startDrag),
  change: (order, moved) => controls?.reorderTab(moved, order[order.indexOf(moved) + 1]),
});
function isSortable(id: string) {
  return !props.startDrag && props.customize && controls && props.editableIds?.includes(id);
}
function bindTab(id: string, element: Element | ComponentPublicInstance | null) {
  sortable.bind(id, isSortable(id) ? element : null);
}
const renaming = ref<string>();
const pendingRename = ref<{ id: string; label: string }>();
const name = ref('');
function afterMenuClose(event: Event) {
  if (!pendingRename.value) return;
  event.preventDefault();
  // The menu's modal focus scope must close before mounting an autofocus input.
  // Otherwise its focus trap can blur and immediately commit the new editor.
  name.value = pendingRename.value.label;
  renaming.value = pendingRename.value.id;
  pendingRename.value = undefined;
}
function finishRename() {
  if (renaming.value) controls?.renameTab?.(renaming.value, name.value);
  renaming.value = undefined;
}
function reorder(event: KeyboardEvent, id: string) {
  if (!props.customize || !event.altKey || !controls || !props.editableIds) return false;
  const delta = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0;
  const index = props.editableIds.indexOf(id);
  if (!delta || index < 0 || index + delta < 0 || index + delta >= props.editableIds.length)
    return false;
  event.preventDefault();
  controls.reorderTab(id, props.editableIds[index + (delta < 0 ? -1 : 2)]);
  return true;
}
const overflow = ref(false);
const hidden = ref<string[]>([]);
let observer: ResizeObserver | undefined;
let frame = 0;
function schedule() {
  cancelAnimationFrame(frame);
  frame = requestAnimationFrame(measure);
}
function measure() {
  if (!root.value) return;
  const box = root.value.getBoundingClientRect();
  overflow.value = root.value.scrollWidth > root.value.clientWidth + 1;
  hidden.value = Array.from(root.value.querySelectorAll<HTMLElement>('[role="tab"]')).flatMap(
    (element, index) => {
      const item = element.getBoundingClientRect();
      return item.left < box.left - 1 || item.right > box.right + 1 ? [props.items[index]!.id] : [];
    },
  );
}
const menu = computed(() =>
  props.items
    .filter((item) => hidden.value.includes(item.id))
    .map((item) => ({
      label: item.label,
      onSelect: () => {
        emit('update:modelValue', item.id);
        root.value
          ?.querySelectorAll<HTMLElement>('[role="tab"]')
          [props.items.findIndex((tab) => tab.id === item.id)]?.scrollIntoView({
            block: 'nearest',
            inline: 'nearest',
          });
      },
    })),
);
watch(root, (element) => {
  observer?.disconnect();
  if (element) {
    observer = new ResizeObserver(schedule);
    observer.observe(element);
    void nextTick(schedule);
  }
});
watch(
  () => props.items,
  () => void nextTick(schedule),
);
onBeforeUnmount(() => {
  observer?.disconnect();
  cancelAnimationFrame(frame);
});
function wheel(event: WheelEvent) {
  if (!root.value || !overflow.value || (!event.deltaX && !event.shiftKey)) return;
  event.preventDefault();
  root.value.scrollLeft += event.deltaX || event.deltaY;
}
function select(event: MouseEvent, id: string) {
  emit('update:modelValue', id);
  (event.currentTarget as HTMLElement).scrollIntoView({ block: 'nearest', inline: 'nearest' });
}
function keyboard(event: KeyboardEvent, index: number, items: readonly { id: string }[]) {
  const delta = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
  if (!delta) return;
  event.preventDefault();
  const next = (index + delta + items.length) % items.length;
  emit('update:modelValue', items[next]!.id);
  root.value?.querySelectorAll<HTMLElement>('[role="tab"]')[next]?.focus();
}
</script>
<template>
  <div class="board-tabs">
    <nav
      ref="root"
      class="board-tabs__scroll"
      role="tablist"
      :aria-label="label ?? uiText('layoutsBoardTabs')"
      @wheel="wheel"
      @scroll.passive="measure"
    >
      <div
        v-for="(item, index) in items"
        :key="item.id"
        class="board-tab group flex shrink-0 items-center"
        :class="{ 'card-layout-drag-placeholder': draggingId === item.id }"
        :ref="(element) => bindTab(item.id, element)"
        :data-card-tab="item.id"
        :data-selected="modelValue === item.id"
      >
        <UInput
          v-if="renaming === item.id"
          v-model="name"
          autofocus
          size="sm"
          :aria-label="uiText('layoutsTabName')"
          @keydown.enter.prevent="finishRename"
          @keydown.esc.prevent="renaming = undefined"
          @blur="finishRename"
        />
        <button
          v-else
          type="button"
          role="tab"
          :data-board-tab="item.id"
          :aria-selected="modelValue === item.id"
          :tabindex="modelValue === item.id ? 0 : -1"
          :data-sortable-handle="isSortable(item.id) ? '' : undefined"
          @pointerdown="startDrag?.($event, item.id)"
          @click="select($event, item.id)"
          @keydown="if (!reorder($event, item.id)) keyboard($event, index, items);"
        >
          <AppIcon
            v-if="customize && controls && editableIds?.includes(item.id)"
            name="grip-vertical"
            :size="14"
            class="board-tab__drag mr-1.5 inline-block cursor-grab"
          />
          {{ item.label }}
        </button>
        <UDropdownMenu
          v-if="customize && controls?.removeTab && editableIds?.includes(item.id)"
          :content="{ onCloseAutoFocus: afterMenuClose }"
          :items="[
            {
              label: uiText('layoutsRename'),
              icon: 'i-tabler-pencil',
              onSelect: () => {
                pendingRename = item;
              },
            },
            ...(controls?.relationWidget?.(item.id)
              ? [
                  {
                    label: t('widgetSettings'),
                    icon: 'i-tabler-adjustments-horizontal',
                    onSelect: () => {
                      const id = controls?.relationWidget?.(item.id);
                      if (id) controls?.addFields?.(id);
                    },
                  },
                  {
                    label: t('fieldSelectionSettings'),
                    icon: 'i-tabler-list-check',
                    onSelect: () => {
                      const id = controls?.relationWidget?.(item.id);
                      if (id) controls?.addFields?.(id, true);
                    },
                  },
                ]
              : []),
            {
              label: uiText('layoutsAddWidget'),
              icon: 'i-tabler-plus',
              onSelect: () => controls?.addWidget(item.id),
            },
            {
              label: uiText('layoutsAddTab'),
              icon: 'i-tabler-folder-plus',
              onSelect: () => controls?.addTab(),
            },
            {
              label: uiText('layoutsMakeDefault'),
              icon: 'i-tabler-star',
              onSelect: () => controls?.startTab?.(item.id),
            },
            {
              label: uiText('layoutsDeleteTab'),
              icon: 'i-tabler-trash',
              color: 'error',
              disabled: editableIds.length <= 1,
              onSelect: () => controls?.removeTab?.(item.id),
            },
          ]"
        >
          <UButton
            class="board-tab__menu"
            color="neutral"
            variant="link"
            size="xs"
            icon="i-tabler-dots-vertical"
            :aria-label="uiText('layoutsMenuForTabValue1', item.label)"
          />
        </UDropdownMenu>
      </div>
    </nav>
    <UDropdownMenu v-if="overflow && menu.length" :items="menu"
      ><UButton
        color="neutral"
        variant="ghost"
        icon="i-tabler-dots"
        :aria-label="uiText('layoutsHiddenTabs')"
    /></UDropdownMenu>
    <div v-if="$slots.actions" class="ml-auto flex shrink-0 items-center gap-2">
      <slot name="actions" />
    </div>
  </div>
</template>
