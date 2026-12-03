<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { computed, defineAsyncComponent, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import UButton from '@nuxt/ui/components/Button.vue';
import UDropdownMenu from '@nuxt/ui/components/DropdownMenu.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import LoadingState from '@core/ui/LoadingState.vue';
import PageHeader from '@core/ui/PageHeader.vue';
import { requireInjection } from '@core/runtime/injection';
import { resourcePlanningPort } from '@core/resources/resource-planning';
import { useObject } from '@core/records/use-record-queries';
import { taskResourceRoute, tasksRoute } from '@core/routing/routes';
import ResourceCreateLayout from './ResourceCreateLayout.vue';
import type { RecordEnvelope } from '@core/records/contracts';
import RecordCreate from '@core/records/views/RecordCreate.vue';
import CalendarRecordDialog from '@core/records/views/CalendarRecordDialog.vue';
const uiText = useUiText();
const ResourceCalendar = defineAsyncComponent(() => import('@core/resources/ResourceCalendar.vue'));
const api = requireInjection(resourcePlanningPort);
const cache = useQueryClient();
const route = useRoute(),
  router = useRouter();
const catalog = useQuery({
  queryKey: ['planning', 'catalog'],
  queryFn: ({ signal }) => api.catalog(signal),
});
const section = computed(() =>
  catalog.data.value?.sections.find((s) => s.id === route.params.listId),
);
const records = computed(
  () => catalog.data.value?.targets.filter((item) => item.sectionId === section.value?.id) ?? [],
);
const selectedTarget = computed(() => records.value.find((r) => r.id === route.query.resource));
const objectKey = computed(() =>
  section.value?.kind === 'person' ? 'Performer' : 'PlanningResource',
);
const sectionDescriptor = useObject('ResourceSection');
const targetDescriptor = useObject(() => (section.value ? objectKey.value : ''));
const create = ref<'section' | 'resource'>();
const creationForm = ref<InstanceType<typeof RecordCreate>>();
async function dismissCreation() {
  if (!creationForm.value || (await creationForm.value.requestLeave())) create.value = undefined;
}
const record = ref<{ objectKey: string; id: string }>();
watch(
  () =>
    [
      route.query.createSection,
      route.params.listId,
      catalog.data.value,
      sectionDescriptor.data.value,
    ] as const,
  ([requested, sectionId, data, descriptor]) => {
    if (!data || route.params.section !== 'resources') return;
    if (requested === '1' && !descriptor) return;
    const query = { ...route.query };
    delete query.createSection;
    if (requested === '1' && descriptor?.actions.create) create.value = 'section';
    if (!sectionId && data.sections[0]) {
      void router.replace({
        name: route.name!,
        params: { ...route.params, listId: data.sections[0].id },
        query,
      });
    } else if (requested === '1') {
      void router.replace({ query });
    }
  },
  { immediate: true },
);
watch(
  () => [route.query.createResource, targetDescriptor.data.value] as const,
  ([requested, descriptor]) => {
    if (requested !== '1' || !descriptor || route.params.section !== 'resources') return;
    if (descriptor.actions.create) create.value = 'resource';
    const query = { ...route.query };
    delete query.createResource;
    void router.replace({ query });
  },
  { immediate: true },
);
async function saved(record: RecordEnvelope) {
  const createdSection = create.value === 'section';
  create.value = undefined;
  await cache.invalidateQueries({ queryKey: ['planning'] });
  if (createdSection) await router.push(taskResourceRoute(record.id));
}
</script>
<template>
  <div class="object-list-page flex h-full min-h-0 min-w-0 flex-col overflow-hidden p-2">
    <PageHeader
      :title="selectedTarget?.name || section?.name || uiText('recordsResources')"
      :breadcrumbs="[
        { label: uiText('tasksWorkspace'), to: tasksRoute('all') },
        ...(section ? [{ label: uiText('recordsResources'), to: taskResourceRoute() }] : []),
        ...(selectedTarget && section
          ? [{ label: section.name, to: taskResourceRoute(section.id) }]
          : []),
      ]"
    />
    <ErrorState
      v-if="catalog.error.value"
      :error="catalog.error.value"
      @retry="catalog.refetch()"
    />
    <LoadingState v-else-if="catalog.isPending.value" />
    <template v-else-if="catalog.data.value">
      <p v-if="!section && route.params.listId" class="text-muted">
        {{ uiText('tasksSectionUnavailable') }}
      </p>
      <p v-else-if="!section && !catalog.data.value.sections.length" class="text-muted">
        {{ uiText('tasksNoResourceSectionsYet') }}
        <UButton v-if="sectionDescriptor.data.value?.actions.create" @click="create = 'section'">{{
          uiText('tasksCreateSection')
        }}</UButton>
      </p>
      <template v-else-if="section">
        <ResourceCalendar
          :catalog="catalog.data.value"
          :section-id="section.id"
          :target-id="selectedTarget?.id"
          @open-task="record = { objectKey: 'Task', id: $event }"
        >
          <template #actions>
            <UDropdownMenu
              :items="[
                ...(section && targetDescriptor.data.value?.actions.create
                  ? [
                      {
                        label: uiText('shellCreateResource'),
                        icon: 'i-tabler-plus',
                        onSelect: () => (create = 'resource'),
                      },
                    ]
                  : []),
                ...(selectedTarget && targetDescriptor.data.value?.actions.update
                  ? [
                      {
                        label: uiText('shellResourceSettings'),
                        icon: 'i-tabler-settings',
                        onSelect: () => {
                          if (selectedTarget)
                            record = { objectKey: selectedTarget.objectKey, id: selectedTarget.id };
                        },
                      },
                    ]
                  : []),
                ...(section && sectionDescriptor.data.value?.actions.update
                  ? [
                      {
                        label: uiText('shellSectionSettings'),
                        icon: 'i-tabler-folder-cog',
                        onSelect: () => {
                          if (section) record = { objectKey: 'ResourceSection', id: section.id };
                        },
                      },
                    ]
                  : []),
                ...(sectionDescriptor.data.value?.actions.create
                  ? [
                      {
                        label: uiText('tasksCreateSection'),
                        icon: 'i-tabler-folder-plus',
                        onSelect: () => (create = 'section'),
                      },
                    ]
                  : []),
              ]"
              ><UButton
                variant="ghost"
                color="neutral"
                icon="i-tabler-dots-vertical"
                :aria-label="uiText('tasksResourceActions')"
            /></UDropdownMenu>
          </template>
        </ResourceCalendar>
      </template>
    </template>
    <UModal
      :open="!!create"
      :ui="{ content: 'sm:max-w-3xl', body: 'p-4 sm:p-5' }"
      :title="
        create === 'section' ? uiText('shellCreateResourceSection') : uiText('shellCreateResource')
      "
      @update:open="!$event && dismissCreation()"
    >
      <template #body
        ><RecordCreate
          v-if="create"
          ref="creationForm"
          notify-on-leave
          :object-key="create === 'section' ? 'ResourceSection' : objectKey"
          :initial-values="
            create === 'resource' && section
              ? {
                  section: section.id,
                  showInCalendar: section.kind !== 'equipment',
                }
              : {}
          "
          :form-layout="ResourceCreateLayout"
          presentation="compact"
          @cancel="create = undefined"
          @created="saved"
      /></template>
    </UModal>
    <CalendarRecordDialog
      v-if="record"
      :record-id="record.id"
      :object-key="record.objectKey"
      @close="
        record = undefined;
        catalog.refetch();
      "
    />
  </div>
</template>
