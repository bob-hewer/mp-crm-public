<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';

import {
  computed,
  defineAsyncComponent,
  inject,
  onBeforeUnmount,
  onMounted,
  onUpdated,
  ref,
} from 'vue';
import type { DropdownMenuItem } from '@nuxt/ui/components/DropdownMenu.vue';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import { userNotificationsPort } from '@core/ui/user-notifications-api';
import UButton from '@nuxt/ui/components/Button.vue';
import type { RecordEnvelope, RecordValues } from '../contracts';
import RecordCardHeader from './RecordCardHeader.vue';
import RecordFavorite from './RecordFavorite.vue';
const uiText = useUiText();
const TaskCardSchedule = defineAsyncComponent(() => import('./TaskCardSchedule.vue'));

/** Shared card chrome and content regions; commands and fields enter through slots. */
const props = withDefaults(
  defineProps<{
    expanded?: boolean;
    showMode?: boolean;
    closable?: boolean;
    back?: boolean;
    menu?: DropdownMenuItem[];
    presentation?: 'full' | 'compact' | 'mobile';
    right?: boolean;
    stacked?: boolean;
    systemPanel?: boolean;
    closeLabel?: string;
    metadata?: ObjectDescriptor;
    record?: RecordEnvelope;
    draftValues?: RecordValues;
    boardOwnerId?: string | null;
    controlsDisabled?: boolean;
    commit?: boolean;
    saving?: boolean;
    saveDisabled?: boolean;
    saveLabel?: string;
    cancelLabel?: string;
    kind?: 'task' | 'crm';
  }>(),
  { showMode: true, closable: true },
);
const emit = defineEmits<{
  mode: [full: boolean];
  back: [];
  close: [];
  fields: [values: RecordValues];
  invalidSchedule: [invalid: boolean];
  save: [];
  cancel: [];
}>();
const favorite = defineModel<boolean>('favorite');
const favoritesAvailable = !!inject(userNotificationsPort, undefined);
const controlsVisible = computed(() => !!props.metadata);
const readOnlyControls = computed(() => props.controlsDisabled || !!props.record?.deletedAt);
const values = computed(() => props.draftValues ?? props.record?.values ?? {});
const draftMode = computed(() =>
  props.draftValues ? (props.record ? ('patch' as const) : ('create' as const)) : undefined,
);
const data = ref<HTMLElement>();
let heading: HTMLElement | undefined;
let offset = 0;
let pinned = false;
let frame = 0;
let resize: ResizeObserver | undefined;
let content: MutationObserver | undefined;

function resetHeading() {
  heading?.style.removeProperty('--record-heading-offset');
  heading?.style.removeProperty('--record-heading-inset');
  heading?.style.removeProperty('--record-heading-width');
  heading?.classList.remove('record-workspace-heading--pinned');
  offset = 0;
  pinned = false;
}

function measureHeading() {
  frame = 0;
  const scroller = data.value;
  if (!scroller) return;
  // Place the native track in the pane's existing side padding, outside the content width.
  const scrollbar = props.presentation === 'full' ? 0 : scroller.offsetWidth - scroller.clientWidth;
  scroller.parentElement?.style.setProperty('--record-scrollbar-width', `${scrollbar}px`);
  const title = scroller.querySelector<HTMLElement>('.record-workspace-heading') ?? undefined;
  if (title !== heading) {
    resetHeading();
    if (heading) resize?.unobserve(heading);
    heading = title;
    if (heading) resize?.observe(heading);
  }
  if (!heading) return;
  if (props.presentation === 'full' || scroller.scrollHeight <= scroller.clientHeight) {
    resetHeading();
    return;
  }
  // Subtract the previous translation to retain the title's natural position.
  // Translating its existing node lets it outlive the main block without remounting its editor.
  const titleBox = heading.getBoundingClientRect();
  const viewport = scroller.getBoundingClientRect();
  const natural = titleBox.top - viewport.top - scroller.clientTop + scroller.scrollTop - offset;
  offset = Math.max(0, scroller.scrollTop - natural);
  heading.style.setProperty('--record-heading-offset', `${offset}px`);
  heading.style.setProperty('--record-heading-inset', `${titleBox.left - viewport.left}px`);
  heading.style.setProperty('--record-heading-width', `${scroller.clientWidth}px`);
  const next = offset > 0;
  if (next !== pinned) {
    pinned = next;
    heading.classList.toggle('record-workspace-heading--pinned', next);
  }
}

function scheduleHeading() {
  if (!frame) frame = requestAnimationFrame(measureHeading);
}

onMounted(() => {
  resize = new ResizeObserver(scheduleHeading);
  if (data.value) resize.observe(data.value);
  content = new MutationObserver(scheduleHeading);
  if (data.value) content.observe(data.value, { childList: true, subtree: true });
  scheduleHeading();
});
onUpdated(scheduleHeading);
onBeforeUnmount(() => {
  cancelAnimationFrame(frame);
  resize?.disconnect();
  content?.disconnect();
  resetHeading();
});
</script>
<template>
  <section
    class="record-workspace"
    :class="{ 'record-workspace--task': kind === 'task', 'record-workspace--crm': kind === 'crm' }"
    :data-presentation="presentation"
  >
    <RecordCardHeader
      :expanded="expanded"
      :show-mode="showMode"
      :closable="closable"
      :back="back"
      :menu="menu"
      :close-label="closeLabel"
      @mode="emit('mode', $event)"
      @back="emit('back')"
      @close="emit('close')"
    >
      <template #tools="controls"><slot name="tools" v-bind="controls" /></template>
      <template v-if="controlsVisible" #leading>
        <TaskCardSchedule
          v-if="metadata"
          :metadata="metadata"
          :record="draftMode ? undefined : record"
          :values="values"
          :mode="draftMode"
          :board-owner-id="boardOwnerId"
          :disabled="readOnlyControls"
          @change="emit('fields', $event)"
          @invalid="emit('invalidSchedule', $event)"
        />
      </template>
      <template v-if="controlsVisible" #priority>
        <TaskCardSchedule
          v-if="metadata"
          field-key="priority"
          :metadata="metadata"
          :record="draftMode ? undefined : record"
          :values="values"
          :mode="draftMode"
          :disabled="readOnlyControls"
          @change="emit('fields', $event)"
        />
      </template>
      <template v-if="commit" #commit>
        <UButton
          type="button"
          color="neutral"
          variant="ghost"
          icon="i-tabler-x"
          :aria-label="cancelLabel ?? uiText('cancel')"
          :title="cancelLabel ?? uiText('cancel')"
          :disabled="saving"
          @click="emit('cancel')"
        />
        <UButton
          type="button"
          color="neutral"
          variant="ghost"
          icon="i-tabler-check"
          :aria-label="saveLabel ?? uiText('save')"
          :title="saveLabel ?? uiText('save')"
          :loading="saving"
          :disabled="saveDisabled"
          @click="emit('save')"
        />
      </template>
      <template v-if="favoritesAvailable && controlsVisible && !record?.deletedAt" #favorite>
        <RecordFavorite
          v-if="metadata && (record || draftMode === 'create')"
          v-model="favorite"
          :object-key="metadata.key"
          :record-id="record?.id"
          :disabled="controlsDisabled"
        />
      </template>
      <template #default="controls"><slot name="actions" v-bind="controls" /></template>
    </RecordCardHeader>
    <slot name="notice" />
    <div
      class="record-workspace-body"
      :class="{
        'record-workspace-body--right': right,
        'record-workspace-body--right-stacked': right && stacked,
        'record-workspace-body--system': systemPanel,
      }"
    >
      <section ref="data" class="record-workspace-data" @scroll.passive="scheduleHeading">
        <slot />
      </section>
      <slot name="panel" />
    </div>
    <slot name="footer" />
    <slot name="dialogs" />
  </section>
</template>
