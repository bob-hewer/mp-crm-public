<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';

import {
  computed,
  inject,
  ref,
  shallowReactive,
  watch,
  type ComponentPublicInstance,
  onBeforeUnmount,
} from 'vue';
import RecordCardHeader from './RecordCardHeader.vue';
import RecordCardDialog from './RecordCardDialog.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import SidePane from '@core/shell/SidePane.vue';
import RecordCollaboration from '@core/collaboration/RecordCollaboration.vue';
import { useObject, useRecordPrefetch, objectQueryOptions } from '../use-record-queries';
import { useQueryClient } from '@tanstack/vue-query';
import { metadataPort } from '@core/runtime/ports';
import { requireInjection } from '@core/runtime/injection';
import { recordOpeningMode, recordOpeningParts } from '../record-opening';
import { recordCardView } from '../record-card-view';
import { pushRecordPanel, recordPanelTarget, type RecordPanelEntry } from '../record-panel-stack';
import RecordWorkspace from './RecordWorkspace.vue';
import { usePageBreadcrumbs } from '@core/shell/breadcrumbs';
import { useLabels } from '@core/i18n/use-labels';
import { recordDimensions } from '@core/layouts/record-dimensions';
import { useMobileLayout } from '@core/layouts/use-mobile-layout';
import { recordsRoute, recordOpenRoute } from '@core/routing/routes';
import type { RouteLocationRaw } from 'vue-router';
const uiText = useUiText();
const props = defineProps<{
  objectKey: string;
  originObjectKey?: string;
  recordId: string;
  full: boolean;
  modal?: boolean;
  width?: number;
  persistentSplit?: boolean;
  configure?: boolean;
  suspended?: boolean;
  administration?: boolean;
  originRoute?: RouteLocationRaw;
  originLabel?: string;
}>();
const emit = defineEmits<{
  mode: [full: boolean];
  expanded: [full: boolean];
  resize: [width: number];
  close: [];
  closeAll: [];
  dirty: [dirty: boolean];
}>();
const views = inject(recordCardView, undefined);
const prefetchRecord = useRecordPrefetch();
const cache = useQueryClient();
const metadataApi = requireInjection(metadataPort);
const openError = ref<unknown>();
let openGeneration = 0;
const entries = ref<RecordPanelEntry[]>([]);
// Navigation may remove an entry before its outgoing slide has finished.
// Keep only visible departing cards mounted until Vue completes their leave.
const departing = shallowReactive(new Map<string, RecordPanelEntry>());
const renderedEntries = computed(() => [...entries.value, ...departing.values()]);
const interaction = ref<number>();
const interactionRecord = ref<number>(0);
const transition = ref('record-switch');
const entrance = ref<string>();
const closing = ref(false);
const interactionEntrance = ref(false);
watch(
  () => props.suspended,
  (suspended) => {
    transition.value = suspended ? 'record-switch' : 'record-switch-back';
    if (suspended) interactionEntrance.value = false;
  },
  { flush: 'sync' },
);
const cards = shallowReactive(new Map<string, { requestLeave(): Promise<boolean> }>());
const collaboration = ref<InstanceType<typeof RecordCollaboration>>();
const top = computed(() => entries.value.length - 1);
const lastFull = computed(() =>
  entries.value.reduce((last, entry, index) => (entry.full && !entry.modal ? index : last), -1),
);
const background = computed(() =>
  entries.value
    .slice(0, top.value)
    .reduce((last, entry, index) => (entry.full && !entry.modal ? index : last), -1),
);
const hasSidePanel = computed(
  () =>
    lastFull.value >= 0 &&
    !entries.value[top.value]?.modal &&
    (props.suspended || interaction.value !== undefined || !entries.value[top.value]?.full),
);
const mobile = useMobileLayout();
const availableWidth = ref(0);
const fullMinimum = recordDimensions.fullMinimum + 10;
const sideWidth = ref(recordDimensions.compactDefault + 10);
const columns = computed(
  () =>
    hasSidePanel.value &&
    !mobile.value &&
    availableWidth.value >= fullMinimum + recordDimensions.compactMinimum + 10,
);
function measured(size: { available: number; width: number }, side = false) {
  availableWidth.value = size.available;
  if (side && size.width > 0) sideWidth.value = size.width;
}
function reservedWidth(entry: RecordPanelEntry, index: number) {
  if (!columns.value || props.suspended) return 0;
  return entry.full && index === lastFull.value ? sideWidth.value : fullMinimum;
}
const resizingColumns = ref(false);
let columnsTimer: ReturnType<typeof setTimeout> | undefined;
watch(
  [hasSidePanel, lastFull],
  ([reserved, fullIndex], [previousReserved, previousFull]) => {
    clearTimeout(columnsTimer);
    resizingColumns.value = fullIndex === previousFull && reserved !== previousReserved;
    if (resizingColumns.value)
      columnsTimer = setTimeout(() => {
        resizingColumns.value = false;
      }, 260);
  },
  { flush: 'sync' },
);
onBeforeUnmount(() => clearTimeout(columnsTimer));
watch(lastFull, (index) => emit('expanded', index >= 0), { immediate: true });
const titles = shallowReactive(new Map<string, string>());
const labels = useLabels();
usePageBreadcrumbs(
  () =>
    lastFull.value < 0
      ? []
      : [
          {
            label:
              props.originLabel ?? labels.entity(props.originObjectKey ?? props.objectKey, true),
            to: props.originRoute ?? recordsRoute(props.originObjectKey ?? props.objectKey),
            onClick: async (event: MouseEvent) => {
              event.preventDefault();
              if (await leave()) emit('closeAll');
            },
          },
          ...entries.value.slice(0, lastFull.value + 1).map((entry, index) => ({
            label: titles.get(identity(entry)) ?? entry.recordId,
            to: recordOpenRoute(entry.objectKey, entry.recordId),
            onClick: async (event: MouseEvent) => {
              event.preventDefault();
              if (await leave()) {
                transition.value = 'record-switch-back';
                entries.value = entries.value.slice(0, index + 1);
                interaction.value = undefined;
              }
            },
          })),
        ],
  20,
);
const interactionEntry = computed(
  () => entries.value[interactionRecord.value] ?? entries.value[top.value],
);
const metadata = useObject(() => interactionEntry.value?.objectKey ?? props.objectKey);
function identity(entry: RecordPanelEntry) {
  return `${entry.objectKey}:${entry.recordId}`;
}
watch(
  entries,
  (current, previous) => {
    const active = new Set(current.map(identity));
    for (const key of active) departing.delete(key);
    const previousTop = previous.length - 1;
    const previousFull = previous.reduce((last, entry, index) => (entry.full ? index : last), -1);
    const visibleIndexes =
      interaction.value !== undefined || props.suspended
        ? [previousFull]
        : [previousTop, ...(!previous[previousTop]?.full ? [previousFull] : [])];
    for (const index of visibleIndexes) {
      const entry = previous[index];
      if (entry && !active.has(identity(entry))) departing.set(identity(entry), entry);
    }
  },
  { flush: 'sync' },
);
function register(entry: RecordPanelEntry, value: Element | ComponentPublicInstance | null) {
  if (value && 'requestLeave' in value && typeof value.requestLeave === 'function')
    cards.set(identity(entry), value as { requestLeave(): Promise<boolean> });
  else cards.delete(identity(entry));
}
watch(
  () => [props.objectKey, props.recordId],
  () => {
    openGeneration++;
    openError.value = undefined;
    closing.value = false;
    transition.value = 'record-switch';
    entrance.value =
      !props.persistentSplit && !entries.value.length && !props.full
        ? `${props.objectKey}:${props.recordId}`
        : undefined;
    entries.value = [
      {
        objectKey: props.objectKey,
        recordId: props.recordId,
        full: props.full,
        modal: props.modal,
      },
    ];
    interaction.value = undefined;
  },
  { immediate: true },
);
// An opening-policy refresh applies to the next record, not the mounted editor.
// Replacing its container would discard unsaved values and its departure guard.
watch(
  () => props.full,
  (full) => {
    if (entries.value[0]) entries.value[0].full = full;
  },
);
async function leave(index = top.value) {
  if (
    interaction.value !== undefined &&
    collaboration.value &&
    !(await collaboration.value.requestLeave())
  )
    return false;
  const entry = entries.value[index];
  return (
    !entry || !cards.has(identity(entry)) || (await cards.get(identity(entry))!.requestLeave())
  );
}
async function open(objectKey: string, recordId: string, source = top.value) {
  if (!(await leave())) return;
  const generation = ++openGeneration;
  openError.value = undefined;
  entrance.value =
    lastFull.value >= 0 && !hasSidePanel.value ? `${objectKey}:${recordId}` : undefined;
  if (!views?.(objectKey)) void prefetchRecord(objectKey, recordId);
  transition.value = entries.value.some(
    (entry) => entry.objectKey === objectKey && entry.recordId === recordId,
  )
    ? 'record-switch-back'
    : 'record-switch';
  let object;
  try {
    object = await cache.ensureQueryData(objectQueryOptions(cache, metadataApi, objectKey));
  } catch (error) {
    if (generation === openGeneration) openError.value = error;
    return;
  }
  if (generation !== openGeneration) return;
  const opening = recordOpeningParts(recordOpeningMode(object.ui.recordOpening, 'relation'));
  entries.value = pushRecordPanel(entries.value.slice(0, source + 1), {
    objectKey,
    recordId,
    ...opening,
  });
  interaction.value = undefined;
}
function follow(event: MouseEvent, index: number) {
  if (event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  const anchor = event.target instanceof Element ? event.target.closest('a[href]') : undefined;
  if (!anchor) return;
  if (anchor.hasAttribute('download') || anchor.getAttribute('target') === '_blank') return;
  const target = recordPanelTarget(anchor.getAttribute('href')!, location.href);
  if (!target) return;
  event.preventDefault();
  event.stopPropagation();
  void open(target.objectKey, target.recordId, index);
}
async function back() {
  if (closing.value) return;
  if (!(await leave())) return;
  openGeneration++;
  transition.value = 'record-switch-back';
  entrance.value =
    interaction.value === undefined &&
    !entries.value[top.value]?.full &&
    entries.value[top.value - 1]?.full
      ? identity(entries.value[top.value]!)
      : undefined;
  if (interaction.value !== undefined) interaction.value = undefined;
  else if (entries.value.length > 1) entries.value = entries.value.slice(0, -1);
  else if (!entries.value[0]?.full && !entries.value[0]?.modal) {
    entrance.value = props.persistentSplit ? undefined : identity(entries.value[0]!);
    closing.value = true;
  } else emit('close');
}
function left(entry: RecordPanelEntry) {
  departing.delete(identity(entry));
  if (closing.value && entry === entries.value[0]) emit('close');
}
function recordRemoved(objectKey: string, recordId: string) {
  const entry = entries.value[top.value];
  if (entry?.objectKey !== objectKey || entry.recordId !== recordId) return;
  // Deletion already succeeded. This identity has no draft left to save or
  // resource to retain during a closing transition; other cards stay mounted.
  interaction.value = undefined;
  entries.value = entries.value.slice(0, -1);
  departing.delete(identity(entry));
  if (!entries.value.length) emit('close');
}
async function mode(index: number, full: boolean) {
  transition.value = full ? 'record-switch' : 'record-switch-back';
  if (index === 0) emit('mode', full);
  else if (entries.value[index]) entries.value[index].full = full;
}
async function discuss(index: number) {
  if (!(await leave())) return;
  transition.value = interaction.value === index ? 'record-switch-back' : 'record-switch';
  if (interaction.value !== index)
    interactionEntrance.value = lastFull.value >= 0 && !hasSidePanel.value;
  entrance.value = undefined;
  interactionRecord.value = index;
  interaction.value = interaction.value === index ? undefined : index;
}
function visible(index: number) {
  if (interaction.value !== undefined)
    return entries.value[index]?.full && index === lastFull.value;
  if (entries.value[top.value]?.modal) {
    const base = entries.value.reduce(
      (last, entry, position) => (entry.modal ? last : position),
      0,
    );
    return (index >= base && index <= top.value) || index === lastFull.value;
  }
  return index === top.value || (!entries.value[top.value]?.full && index === background.value);
}
function active(index: number) {
  return !!(
    !closing.value &&
    (props.suspended ? entries.value[index]?.full && index === lastFull.value : visible(index))
  );
}
defineExpose({ open, requestLeave: leave, recordRemoved });
</script>
<template>
  <ErrorState v-if="openError" :error="openError" />
  <template v-for="(entry, index) in renderedEntries" :key="identity(entry)">
    <Transition
      :name="entrance === identity(entry) && !entry.full ? 'side-pane' : transition"
      appear
      :duration="260"
      @after-leave="left(entry)"
    >
      <component
        :is="entry.modal ? RecordCardDialog : SidePane"
        :active="active(index)"
        :object-key="entry.objectKey"
        record-card
        :full="entry.full"
        :width="width"
        :reserved-width="reservedWidth(entry, index)"
        :half="persistentSplit"
        :inert="departing.has(identity(entry))"
        :label="uiText('recordsRecordCard')"
        :class="{
          'record-stack-overlay': index > 0 && lastFull >= 0 && !entry.full && !columns,
          'record-stack-background': visible(index) && index !== top && !entries[top]?.modal,
          'record-stack-inactive': !active(index),
          'record-stack-reserved': entry.full && index === lastFull && hasSidePanel,
          'record-stack-suspended': entry.full && index === lastFull && suspended,
          'record-stack-external-columns': entry.full && index === lastFull && suspended && columns,
          'record-stack-layout-transition': entry.full && resizingColumns,
          'record-stack-closing-in-place': persistentSplit && closing && index === 0,
        }"
        :style="{ zIndex: 10 + index }"
        @resize="emit('resize', $event)"
        @measure="measured($event, !entry.full && index === top && active(index))"
        @click.capture="follow($event, index)"
        @close="back"
        @after-leave="entry.modal && left(entry)"
      >
        <component
          :is="views?.(entry.objectKey) ?? RecordWorkspace"
          :ref="(value: Element | ComponentPublicInstance | null) => register(entry, value)"
          :object-key="entry.objectKey"
          :record-id="entry.recordId"
          :page="entry.full"
          :back="index > 0"
          managed
          :administration="administration"
          :configure="index === 0 && configure"
          @mode="mode(index, $event)"
          @back="back"
          @close="back"
          @archived="back"
          @dirty="emit('dirty', $event)"
          @title="titles.set(identity(entry), $event)"
          @linked="(objectKey: string, recordId: string) => open(objectKey, recordId, index)"
          @interaction="discuss(index)"
        />
      </component>
    </Transition>
  </template>
  <Transition :name="interactionEntrance ? 'side-pane' : transition" :duration="260">
    <SidePane
      v-if="interactionEntry"
      :active="interaction !== undefined && !suspended"
      :width="width"
      :reserved-width="columns ? fullMinimum : 0"
      :half="persistentSplit"
      :label="uiText('recordsRecordCardPanel')"
      :class="{
        'record-stack-overlay': lastFull >= 0 && !columns,
        'record-stack-inactive': interaction === undefined || suspended,
      }"
      :style="{ zIndex: 20 + entries.length }"
      @resize="emit('resize', $event)"
      @measure="measured($event, interaction !== undefined && !suspended)"
    >
      <RecordCardHeader
        :show-mode="false"
        back
        :back-label="uiText('recordsBackToCard')"
        :close-label="uiText('recordsCloseDiscussion')"
        @back="back"
        @close="back"
      >
        <template #tools
          ><span class="text-sm">{{ uiText('collaborationRecordDiscussion') }}</span></template
        >
      </RecordCardHeader>
      <RecordCollaboration
        v-if="metadata.data.value"
        ref="collaboration"
        :object-key="interactionEntry.objectKey"
        :record-id="interactionEntry.recordId"
        :metadata="metadata.data.value"
        :active="interaction !== undefined && !suspended"
      />
    </SidePane>
  </Transition>
</template>
<style scoped>
.record-stack-layout-transition {
  transition: width 260ms cubic-bezier(0.2, 0.7, 0.2, 1);
}
.docked-record-pane.record-stack-closing-in-place {
  position: relative;
}
@media (prefers-reduced-motion: reduce) {
  .record-stack-layout-transition {
    transition: none;
  }
}
</style>
