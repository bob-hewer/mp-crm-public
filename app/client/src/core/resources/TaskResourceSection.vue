<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { computed, ref } from 'vue';
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import UButton from '@nuxt/ui/components/Button.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import UFormField from '@nuxt/ui/components/FormField.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import { useNotifications } from '@core/ui/use-notifications';
import { useLabels } from '@core/i18n/use-labels';
import { requireInjection } from '@core/runtime/injection';
import { invalidateRecords } from '@core/query/invalidation';
import { resourcePlanningPort, type Reservation } from './resource-planning';
import ResourceCalendar from './ResourceCalendar.vue';
import ReservationEditor from './ReservationEditor.vue';
const uiText = useUiText();
const props = defineProps<{
  task: { id: string; name: string; version: number };
  canEdit: boolean;
}>();
const api = requireInjection(resourcePlanningPort);
const cache = useQueryClient();
const labels = useLabels();
const catalog = useQuery({
  queryKey: ['planning', 'catalog'],
  queryFn: ({ signal }) => api.catalog(signal),
});
const query = useQuery({
  queryKey: computed(() => ['planning', 'task-reservations', props.task.id]),
  queryFn: ({ signal }) => api.taskReservations(props.task.id, signal),
});
const assignments = useQuery({
  queryKey: computed(() => ['planning', 'task-resources', props.task.id]),
  queryFn: ({ signal }) => api.assignments(props.task.id, signal),
});
const changing = ref(false);
const notices = useNotifications();
async function assign(sectionId: string, ids: string[]) {
  const current = assignments.data.value,
    targets = catalog.data.value?.targets;
  if (!current?.canEdit || !targets || changing.value) return;
  const existing = current.targetIds.filter(
    (id) => !targets.some((t) => t.id === id && t.sectionId === sectionId),
  );
  changing.value = true;
  try {
    await api.assignments(props.task.id, undefined, {
      targetIds: [...existing, ...ids],
      expectedVersion: current.expectedVersion,
      modelRevision: current.modelRevision,
    });
    await saved();
  } catch (error) {
    notices.error(error);
    await assignments.refetch();
  } finally {
    changing.value = false;
  }
}
const editor = ref<Reservation>();
const calendarOpen = ref(false);
const section = ref('');
const sections = computed(
  () =>
    catalog.data.value?.sections
      .filter((s) =>
        catalog.data.value?.targets.some(
          (t) => t.sectionId === s.id && t.showInCalendar && (t.canReserve || t.canManage),
        ),
      )
      .map((s) => ({ label: s.name, value: s.id })) ?? [],
);
const format = computed(
  () =>
    new Intl.DateTimeFormat(labels.locale.value, {
      dateStyle: 'short',
      timeStyle: 'short',
      timeZone: labels.timeZone.value,
    }),
);
function openCalendar() {
  section.value = sections.value[0]?.value ?? '';
  calendarOpen.value = true;
}
async function saved() {
  editor.value = undefined;
  calendarOpen.value = false;
  await Promise.all([
    cache.invalidateQueries({ queryKey: ['planning'] }),
    invalidateRecords(cache, { Task: [props.task.id] }),
  ]);
}
</script>
<template>
  <ErrorState v-if="query.error.value" :error="query.error.value" @retry="query.refetch()" />
  <ErrorState v-if="catalog.error.value" :error="catalog.error.value" @retry="catalog.refetch()" />
  <ErrorState
    v-if="assignments.error.value"
    :error="assignments.error.value"
    @retry="assignments.refetch()"
  />
  <div v-if="catalog.data.value && assignments.data.value" class="grid gap-2">
    <UFormField
      v-for="s in catalog.data.value.sections"
      :key="s.id"
      :label="s.name"
      orientation="horizontal"
      size="sm"
      :ui="{ root: 'grid grid-cols-[minmax(6rem,1fr)_2fr]' }"
    >
      <USelect
        multiple
        class="w-full"
        :model-value="
          assignments.data.value.targetIds.filter((id) =>
            catalog.data.value?.targets.some((t) => t.id === id && t.sectionId === s.id),
          )
        "
        :items="
          catalog.data.value.targets
            .filter((t) => t.sectionId === s.id)
            .map((t) => ({ label: t.name, value: t.id }))
        "
        :disabled="changing || !assignments.data.value.canEdit"
        :placeholder="uiText('choose')"
        @update:model-value="assign(s.id, $event)"
      />
    </UFormField>
  </div>
  <ul v-if="query.data.value && catalog.data.value" class="grid gap-2">
    <li v-for="row in query.data.value.reservations" :key="row.id" class="text-sm">
      <div class="flex items-center gap-2">
        <strong>{{ row.title }}</strong>
        <UButton
          v-if="row.canEdit"
          variant="ghost"
          icon="i-tabler-edit"
          :aria-label="uiText('resourcesEditBookingHelp')"
          @click="editor = row"
        />
      </div>
      <div v-for="a in row.allocations" :key="a.targetId + a.startAt" class="text-muted">
        {{ catalog.data.value.targets.find((t) => t.id === a.targetId)?.name }} ·
        {{ format.formatRange(new Date(a.startAt), new Date(a.endAt))
        }}<span v-if="a.quantity > 1"> × {{ a.quantity }}</span>
      </div>
    </li>
  </ul>
  <UButton
    v-if="canEdit && sections.length"
    variant="ghost"
    icon="i-tabler-calendar-plus"
    @click="openCalendar"
    >{{ uiText('resourcesChooseATime') }}</UButton
  >
  <UModal
    v-model:open="calendarOpen"
    :title="uiText('resourcesResourceCalendar')"
    :ui="{ content: 'sm:max-w-5xl' }"
  >
    <template #body
      ><template v-if="catalog.data.value && calendarOpen">
        <USelect
          v-model="section"
          :items="sections"
          :aria-label="uiText('resourcesResourceSection')"
        />
        <ResourceCalendar
          :catalog="catalog.data.value"
          :section-id="section"
          :task="task"
          @saved="saved"
        /> </template
    ></template>
  </UModal>
  <ReservationEditor
    v-if="editor && catalog.data.value"
    :catalog="catalog.data.value"
    :existing="editor"
    :target-ids="editor.allocations.map((a) => a.targetId)"
    :start-at="editor.startAt"
    :end-at="editor.endAt"
    :task="task"
    @close="editor = undefined"
    @saved="saved"
  />
</template>
