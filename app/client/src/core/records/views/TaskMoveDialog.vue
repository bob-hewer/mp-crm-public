<script setup lang="ts">
import { computed, onMounted, ref, shallowRef, useSlots } from 'vue';
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import UButton from '@nuxt/ui/components/Button.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import UPopover from '@nuxt/ui/components/Popover.vue';
import { effectiveZone } from '@core/fields/handlers/temporal-handler';
import { responseCommitIds } from '@core/http/commit-receipts';
import { useLabels } from '@core/i18n/use-labels';
import { invalidateRecords } from '@core/query/invalidation';
import { requireInjection } from '@core/runtime/injection';
import { recordsPort, resourcesPort } from '@core/runtime/ports';
import { useNotifications } from '@core/ui/use-notifications';
import { pointerAnchor } from '@core/ui/pointer-anchor';
import { recordTitle } from '../record-title';
import type { DraggedTask, TaskListDestination } from '../task-drag';
import { taskSectionLabels } from '../task-sections';
import { useTaskLists } from '../use-task-lists';

const props = defineProps<{ source: DraggedTask; destination?: TaskListDestination }>();
const emit = defineEmits<{ close: [] }>();
defineSlots<{ default?: (props: { capture: (event: MouseEvent) => void }) => unknown }>();
const anchored = Boolean(useSlots().default);
const bodySlot = anchored ? 'content' : 'body';
const open = ref(false);
const reference = shallowRef<ReturnType<typeof pointerAnchor>>();
function capture(event: MouseEvent) {
  reference.value = pointerAnchor(event);
}
const surface = computed(() =>
  anchored
    ? {
        reference: reference.value,
        content: { align: 'end' as const, collisionPadding: 8 },
        ui: {
          content:
            'w-64 max-w-[var(--reka-popper-available-width)] max-h-[var(--reka-popper-available-height)] overflow-auto',
        },
      }
    : { title: labels.t('taskMoveTitle') },
);
const api = requireInjection(recordsPort);
const resources = requireInjection(resourcesPort);
const cache = useQueryClient();
const labels = useLabels();
const notices = useNotifications();
const { lists } = useTaskLists();
const nav = useQuery({
  queryKey: ['navigation'],
  queryFn: ({ signal }) => resources.navigation(signal),
});
const options = computed(
  () =>
    [
      {
        value: 'inbox',
        label: taskSectionLabels.inbox,
        destination: { kind: 'inbox', id: 'inbox' },
      },
      ...lists.items.value.map((list) => ({
        value: `list:${list.id}`,
        label: recordTitle(list, lists.descriptor.value?.titleField),
        destination: { kind: 'list' as const, id: list.id },
      })),
      ...(nav.data.value?.entries ?? []).flatMap((entry) =>
        entry.tasksEnabled && entry.objectKey
          ? [
              {
                value: `crm:${entry.objectKey}`,
                label: labels.entity(entry.objectKey, true),
                destination: { kind: 'crm' as const, id: entry.objectKey },
              },
            ]
          : [],
      ),
    ] satisfies { value: string; label: string; destination: TaskListDestination }[],
);
const selected = ref<string>();
const destination = computed(
  () =>
    props.destination ?? options.value.find((item) => item.value === selected.value)?.destination,
);
const busy = ref(false);
const step = ref<'select' | 'confirm'>('select');
function close() {
  open.value = false;
  step.value = 'select';
  selected.value = undefined;
  emit('close');
}
function chooseList(value: string) {
  selected.value = value;
  void move();
}
async function move(confirmed = false) {
  const target = destination.value;
  if (!target || busy.value) return;
  busy.value = true;
  const { record, modelRevision, sourceListId } = props.source;
  try {
    const result = await api.moveTaskToList(record.id, {
      expectedVersion: record.version,
      modelRevision,
      sourceListId,
      targetListId: target.kind === 'list' ? target.id : undefined,
      crmObject: target.kind === 'crm' ? target.id : undefined,
      confirmed,
      timeZone: effectiveZone(labels.timeZone.value),
    });
    if (result.confirmationRequired) {
      step.value = 'confirm';
      return;
    }
    if (result.record) {
      const affected = { Task: [record.id] };
      await invalidateRecords(cache, affected, affected, new Set(), responseCommitIds(result));
      await cache.invalidateQueries({ queryKey: ['task-list-location', record.id] });
    }
    close();
  } catch (error) {
    notices.error(error);
    if (props.destination) close();
  } finally {
    busy.value = false;
  }
}

onMounted(() => {
  if (props.destination) void move();
});
</script>

<template>
  <component
    :is="anchored ? UPopover : UModal"
    v-bind="surface"
    :open="anchored ? open : step !== 'select'"
    :dismissible="!busy"
    @update:open="$event ? (open = true) : !busy && close()"
  >
    <template v-if="anchored" #default>
      <slot :capture="capture" />
    </template>
    <template #[bodySlot]>
      <div :class="anchored ? 'p-2' : undefined">
        <ul v-if="step === 'select'" :aria-label="labels.t('taskMoveTitle')">
          <li v-for="option in options" :key="option.value">
            <UButton
              color="neutral"
              variant="ghost"
              size="sm"
              class="w-full justify-start"
              :disabled="busy"
              @click="chooseList(option.value)"
            >
              <span class="truncate">{{ option.label }}</span>
            </UButton>
          </li>
        </ul>
        <template v-else>
          <p>{{ labels.t('taskMovePrivateDescription') }}</p>
          <UButton class="mt-3" :loading="busy" @click="move(true)">
            {{ labels.t('taskMoveTitle') }}
          </UButton>
        </template>
      </div>
    </template>
  </component>
</template>
