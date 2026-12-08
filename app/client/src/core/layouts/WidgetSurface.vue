<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { computed, inject, nextTick, onBeforeUnmount, provide, ref, watch } from 'vue';
import { provideOverlayScope } from '@core/ui/overlay-scope';
import AppIcon from '@core/ui/AppIcon.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import {
  collectionPreviewContext,
  collectionPreviews,
  createCollectionPreview,
} from '@core/ui/collection-preview-context';
const uiText = useUiText();
const props = defineProps<{
  widgetId: string;
  projection?: boolean;
  customize?: boolean;
  maxRows?: number;
  matchHeight?: number;
}>();
const dialog = ref<HTMLDialogElement>();
const destination = ref<HTMLElement>();
const opener = ref<HTMLElement>();
const root = ref<HTMLElement>();
const previews = inject(collectionPreviews, undefined);
const preview = previews?.(props.widgetId) ?? createCollectionPreview();
const { limit, more } = preview;
const expanded = (preview.expanded ??= ref(false));
const { suspended: localSuspended } = provideOverlayScope(expanded);
const suspended = computed(() => localSuspended.value || preview.overlaySuspended?.value === true);
preview.open = open;
provide(collectionPreviewContext, preview);
const rowHeights = new WeakMap<HTMLElement, number>();
function collectionLines(collection: HTMLElement, rows: HTMLElement[]) {
  if (!collection.hasAttribute('data-collection-wrap'))
    return rows.map((row, index) => {
      const height = row.getBoundingClientRect().height;
      if (height) rowHeights.set(row, height);
      return { height: height || rowHeights.get(row) || 32, end: index + 1 };
    });
  // Measure all chips in one synchronous layout pass, including currently hidden
  // chips. Restoring display before paint keeps the control and its draft mounted.
  const hidden = rows.filter((row) => row.style.display === 'none');
  hidden.forEach((row) => {
    row.style.display = '';
  });
  const lines: { top: number; bottom: number; height: number; end: number }[] = [];
  try {
    rows.forEach((row, index) => {
      const rect = row.getBoundingClientRect();
      const line = lines.at(-1);
      if (line && rect.top < line.bottom - 0.5) {
        line.bottom = Math.max(line.bottom, rect.bottom);
        line.height = line.bottom - line.top;
        line.end = index + 1;
      } else
        lines.push({ top: rect.top, bottom: rect.bottom, height: rect.height, end: index + 1 });
    });
  } finally {
    hidden.forEach((row) => {
      row.style.display = 'none';
    });
  }
  return lines;
}
let sizes: ResizeObserver | undefined;
let changes: MutationObserver | undefined;
let frame = 0;
function schedule() {
  cancelAnimationFrame(frame);
  frame = requestAnimationFrame(measure);
}
let scrollPositions: { element: HTMLElement; top: number; left: number }[] = [];
function measure() {
  const element = root.value;
  const content =
    element?.querySelector<HTMLElement>('.record-widget__content') ??
    element?.querySelector<HTMLElement>('.widget-surface__content');
  const collection = content?.querySelector<HTMLElement>(
    '.widget-canvas--fields[data-collection-preview], [data-collection-preview]',
  );
  const rows = Array.from(
    collection?.querySelectorAll<HTMLElement>(':scope > [data-collection-row]') ?? [],
  );
  if (
    !element ||
    !collection ||
    !content ||
    (props.projection && props.maxRows === undefined) ||
    expanded.value
  ) {
    limit.value = undefined;
    more.value = 0;
  } else {
    const lines = collectionLines(collection, rows);
    const reportedTotal = Number(collection.dataset.collectionTotal);
    const countTotal = Number.isSafeInteger(reportedTotal)
      ? Math.max(rows.length, reportedTotal)
      : rows.length;
    if (props.maxRows !== undefined && !props.matchHeight) {
      const count = lines[props.maxRows - 1]?.end ?? rows.length;
      limit.value = count < rows.length ? count : undefined;
      more.value = countTotal - count;
      return;
    }
    const gap = parseFloat(getComputedStyle(collection).rowGap) || 0;
    const addition = collection.querySelector<HTMLElement>('[data-collection-addition]');
    const additionHeight = addition?.getBoundingClientRect().height ?? 0;
    const available =
      content.getBoundingClientRect().bottom -
      parseFloat(getComputedStyle(content).paddingBottom) -
      collection.getBoundingClientRect().top -
      (props.maxRows === undefined ? 28 : 0);
    const total =
      lines.reduce((sum, line) => sum + line.height, 0) +
      Math.max(0, lines.length - 1) * gap +
      (addition ? additionHeight + (rows.length ? gap : 0) : 0);
    if (total <= available + 0.5) {
      limit.value = undefined;
      more.value = countTotal - rows.length;
    } else {
      const room = available - (addition ? additionHeight + gap : 0);
      let used = 0,
        count = 0;
      for (const line of lines) {
        const next = used + line.height + (count ? gap : 0);
        if (next > room + 0.5) break;
        used = next;
        count = line.end;
      }
      limit.value = count;
      more.value = countTotal - count;
    }
  }
}
watch(root, (element) => {
  sizes?.disconnect();
  changes?.disconnect();
  if (!element) return;
  sizes = new ResizeObserver(schedule);
  sizes.observe(element);
  changes = new MutationObserver(() => {
    void nextTick(measure);
  });
  changes.observe(element, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['data-collection-total'],
  });
  void nextTick(measure);
});
async function open(event: MouseEvent) {
  opener.value = event.currentTarget as HTMLElement;
  scrollPositions = Array.from(root.value?.querySelectorAll<HTMLElement>('*') ?? [])
    .filter((element) => element.scrollTop !== 0 || element.scrollLeft !== 0)
    .map((element) => ({ element, top: element.scrollTop, left: element.scrollLeft }));
  expanded.value = true;
  await nextTick();
}

function close() {
  if (!expanded.value || suspended.value) return;
  dialog.value?.close();
  expanded.value = false;
  void nextTick(() => {
    for (const { element, top, left } of scrollPositions) element.scrollTo({ top, left });
    scrollPositions = [];
    opener.value?.focus({ preventScroll: true });
  });
}
let modalMode: boolean | undefined;
let collectionFocus: HTMLElement | undefined;
function synchronizeDialog() {
  const element = dialog.value;
  if (!element) return;
  if (!expanded.value) {
    if (element.open) element.close();
    modalMode = undefined;
    return;
  }
  const modal = !suspended.value;
  if (element.open && modalMode === modal) return;
  const scroll = [element, ...element.querySelectorAll<HTMLElement>('*')]
    .filter((item) => item.scrollTop || item.scrollLeft)
    .map((item) => ({ element: item, top: item.scrollTop, left: item.scrollLeft }));
  if (document.activeElement instanceof HTMLElement && element.contains(document.activeElement))
    collectionFocus = document.activeElement;
  if (element.open) element.close();
  if (modal) element.showModal();
  else element.show();
  modalMode = modal;
  for (const item of scroll) item.element.scrollTo({ top: item.top, left: item.left });
  if (modal && collectionFocus?.isConnected) collectionFocus.focus({ preventScroll: true });
}
watch([expanded, suspended, dialog], synchronizeDialog, { flush: 'post' });
watch(() => props.projection, close);
watch(
  [
    () => props.projection,
    () => props.customize,
    () => props.maxRows,
    () => props.matchHeight,
    expanded,
  ],
  () => void nextTick(measure),
);
onBeforeUnmount(() => {
  dialog.value?.close();
  expanded.value = false;
  sizes?.disconnect();
  changes?.disconnect();
  cancelAnimationFrame(frame);
});
</script>
<template>
  <div
    ref="root"
    class="widget-surface"
    :class="{
      'widget-surface--card': maxRows !== undefined,
      'widget-surface--matched': !!matchHeight && !expanded,
    }"
    :style="matchHeight && !expanded ? { height: `${matchHeight}px` } : undefined"
    @input="schedule"
  >
    <Teleport :to="destination ?? 'body'" :disabled="!expanded">
      <div
        class="widget-surface__content"
        :class="{ 'widget-surface__content--expanded': expanded }"
      >
        <slot :limit="limit" :expanded="expanded" />
      </div>
    </Teleport>
    <UButton
      v-if="(!projection || maxRows !== undefined) && !expanded && more > 0"
      type="button"
      class="widget-surface__expand widget-surface__expand--collection"
      variant="link"
      color="neutral"
      size="xs"
      :aria-label="uiText('layoutsShowValue1More', more)"
      @click="open"
    >
      {{ uiText('presentationShowMore') }} {{ more }}
    </UButton>
    <Teleport to="body">
      <dialog
        ref="dialog"
        class="widget-surface__dialog"
        :class="{ 'widget-surface__dialog--suspended': suspended }"
        :inert="suspended || undefined"
        :aria-label="uiText('layoutsFullField')"
        @cancel.prevent="close"
        @click="if ($event.target === dialog) close();"
      >
        <UButton
          color="neutral"
          variant="link"
          size="sm"
          :ui="{ base: 'p-0 focus-visible:outline-1' }"
          type="button"
          class="widget-surface__close"
          :disabled="suspended"
          :aria-label="uiText('layoutsCloseExpandedField')"
          @click="close"
        >
          <AppIcon name="x" :size="18" />
        </UButton>
        <div ref="destination" />
      </dialog>
    </Teleport>
  </div>
</template>
<style scoped>
.widget-surface__dialog--suspended {
  inset: 0;
  z-index: auto;
  pointer-events: none;
}

.widget-surface--card {
  display: flex;
  flex-direction: column;
  align-items: stretch;
}
.widget-surface--card > .widget-surface__content {
  height: auto;
  min-height: 0;
}
.widget-surface--matched > .widget-surface__content {
  flex: 1 1 0;
  overflow: hidden;
}
.widget-surface--card > .widget-surface__expand--collection {
  position: static;
  transform: none;
  align-self: flex-start;
  flex: 0 0 auto;
  min-height: 28px;
  margin: 0;
  padding-block: 2px;
}
</style>
