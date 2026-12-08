<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import UButton from '@nuxt/ui/components/Button.vue';
import LocalSearch from '@core/ui/LocalSearch.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import { metadataPort, recordsPort } from '@core/runtime/ports';
import { requireInjection } from '@core/runtime/injection';
import { ApiError, blocksCachedData } from '@core/http/errors';
import { invalidateRecords } from '@core/query/invalidation';
import { useLabels } from '@core/i18n/use-labels';
import { useSession } from '@core/auth/use-session';
import { effectiveZone } from '@core/fields/handlers/temporal-handler';
import { useNotifications } from '@core/ui/use-notifications';
import ConfirmDialog from '@core/ui/ConfirmDialog.vue';
import { usePageMessage } from '@core/ui/page-messages';
import { publicErrorDescription } from '@core/ui/notification-diagnostics';
import PageHeader from '@core/ui/PageHeader.vue';
import LoadingState from '@core/ui/LoadingState.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import PaginationBar from '@core/ui/PaginationBar.vue';
import { recordTitle } from '../record-title';
import type { TrashRecord } from '../contracts';
import { isTaskWorkspaceObject, type TrashScope } from '@core/routing/routes';

const props = withDefaults(defineProps<{ scope?: TrashScope }>(), { scope: 'all' });
const session = useSession();
const metadata = requireInjection(metadataPort);
const records = requireInjection(recordsPort);
const cache = useQueryClient();
const labels = useLabels();
const notices = useNotifications();
const message = usePageMessage();
const catalogue = useQuery({
  queryKey: ['metadata', 'catalogue'],
  queryFn: ({ signal }) => metadata.catalogue(signal),
});
const objects = computed(() =>
  catalogue.error.value && blocksCachedData(catalogue.error.value)
    ? []
    : (catalogue.data.value?.objects.filter(
        (object) =>
          object.persistence === 'physical' &&
          object.actions['read'] &&
          (isTaskWorkspaceObject(object.key)
            ? props.scope !== 'crm' && session.administrativeAccess('tasks')
            : props.scope !== 'tasks' && session.administrativeAccess('crm')),
      ) ?? []),
);
const selectedKey = ref<string>();
const selected = computed(() => objects.value.find((object) => object.key === selectedKey.value));
watch(
  objects,
  (items) => {
    if (!items.some((object) => object.key === selectedKey.value)) selectedKey.value = undefined;
  },
  { immediate: true },
);
const offset = ref(0);
const limit = 50;
const searchInput = ref('');
const search = ref('');
watch(selectedKey, () => {
  offset.value = 0;
  searchInput.value = '';
  search.value = '';
});
const query = computed(() => ({ limit, offset: offset.value, search: search.value }));
const page = useQuery({
  queryKey: computed(() => [
    'records',
    selectedKey.value,
    'trash',
    selected.value?.modelRevision,
    selected.value?.policyRevision,
    query.value,
  ]),
  enabled: computed(() => Boolean(selected.value)),
  queryFn: ({ signal }) => records.trash(selectedKey.value!, query.value, signal),
});
const readablePage = computed(() =>
  page.error.value && blocksCachedData(page.error.value) ? undefined : page.data.value,
);
watch(
  () => readablePage.value?.total,
  (total) => {
    if (total !== undefined && offset.value >= total)
      offset.value = Math.max(0, Math.ceil(total / limit) - 1) * limit;
  },
);
const restoring = ref<string>();
const purgeTarget = ref<'all' | TrashRecord>();
const purging = ref(false);
const busy = computed(() => Boolean(restoring.value) || purging.value);
const canPurge = computed(
  () => catalogue.data.value?.administrator && selected.value?.actions['delete'],
);
watch(selectedKey, () => {
  purgeTarget.value = undefined;
});
async function confirmPurge() {
  const object = selected.value;
  const target = purgeTarget.value;
  if (!target || !object || !canPurge.value || busy.value) return;
  purging.value = true;
  try {
    const { purged } =
      target === 'all'
        ? await records.emptyTrash(object.key, object.modelRevision)
        : await records.purgeTrashedRecord(
            object.key,
            target.id,
            target.version,
            object.modelRevision,
          );
    if (target === 'all') offset.value = 0;
    await invalidateRecords(cache, { [object.key]: target === 'all' ? null : [target.id] });
    message.show('success', labels.t('trashEmptied', purged));
  } catch (error) {
    message.show(
      'error',
      labels.t('trashPurgeFailed'),
      error instanceof ApiError && error.status > 0 ? error.message : publicErrorDescription(error),
    );
  } finally {
    purgeTarget.value = undefined;
    purging.value = false;
  }
}
async function restore(record: TrashRecord) {
  const object = selected.value;
  if (busy.value || !object?.actions['restore'] || record.objectKey !== object.key) return;
  restoring.value = record.id;
  try {
    await records.restore(object.key, record.id, record.version, object.modelRevision);
    await invalidateRecords(cache, { [object.key]: [record.id] });
    notices.success('restored');
  } catch (error) {
    notices.error(error, { context: { objectKey: object.key, recordId: record.id } });
  } finally {
    restoring.value = undefined;
  }
}
function applySearch() {
  offset.value = 0;
  search.value = searchInput.value.trim();
}
function date(value: string) {
  return new Intl.DateTimeFormat(labels.locale.value, {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: effectiveZone(labels.timeZone.value),
  }).format(new Date(value));
}
</script>

<template>
  <section class="page page--wide space-y-4">
    <ConfirmDialog
      v-if="selected && canPurge && purgeTarget"
      open
      destructive
      :title="
        purgeTarget === 'all'
          ? labels.t('trashEmptyConfirmTitle', labels.entity(selected.key, true))
          : labels.t('trashPurgeConfirmTitle', recordTitle(purgeTarget, selected.titleField))
      "
      :description="
        labels.t(
          purgeTarget === 'all' ? 'trashEmptyConfirmDescription' : 'trashPurgeConfirmDescription',
        )
      "
      :confirm-label="labels.t('trashPermanentlyDelete')"
      :busy="purging"
      @update:open="
        (open) => {
          if (!open && !purging) purgeTarget = undefined;
        }
      "
      @confirm="confirmPurge"
    />
    <PageHeader :title="labels.t('trash')" :subtitle="labels.t('trashRetention')" />
    <ErrorState
      v-if="catalogue.error.value"
      :error="catalogue.error.value"
      @retry="catalogue.refetch()"
    />
    <ErrorState v-if="page.error.value" :error="page.error.value" @retry="page.refetch()" />
    <LoadingState v-if="catalogue.isPending.value" />
    <template v-else-if="objects.length">
      <div class="flex flex-wrap items-center gap-3">
        <USelect
          size="sm"
          v-model="selectedKey"
          :items="
            objects.map((object) => ({
              value: object.key,
              label: labels.entity(object.key, true),
            }))
          "
          :placeholder="labels.t('trashSelectObject')"
          :aria-label="labels.t('trashObject')"
          :disabled="busy"
          class="min-w-48"
        />
        <form class="flex min-w-0 gap-2" @submit.prevent="applySearch">
          <LocalSearch
            v-model="searchInput"
            :aria-label="labels.t('search')"
            :disabled="!selected || busy"
            :applied="Boolean(search)"
            @clear="applySearch"
          >
            <UButton
              size="sm"
              type="submit"
              color="neutral"
              variant="outline"
              :disabled="!selected || busy"
              >{{ labels.t('search') }}</UButton
            >
          </LocalSearch>
        </form>
        <UButton
          size="sm"
          icon="i-tabler-refresh"
          color="neutral"
          variant="ghost"
          :aria-label="labels.t('refresh')"
          :disabled="!selected || page.isFetching.value || busy"
          @click="page.refetch()"
        />
        <UButton
          size="sm"
          v-if="canPurge"
          icon="i-tabler-trash"
          color="error"
          variant="outline"
          :disabled="busy || !readablePage || (!readablePage.total && !search)"
          @click="purgeTarget = 'all'"
          >{{ labels.t('trashEmptyAction') }}</UButton
        >
      </div>
      <p v-if="!selected" class="py-6 text-sm text-muted">{{ labels.t('trashChooseObject') }}</p>
      <LoadingState v-else-if="page.isPending.value" />
      <template v-else-if="readablePage">
        <div class="overflow-x-auto">
          <table class="w-full text-left text-sm">
            <thead class="border-b border-default text-muted">
              <tr>
                <th class="p-3">{{ labels.t('record') }}</th>
                <th class="p-3">{{ labels.t('trashedAt') }}</th>
                <th class="p-3">{{ labels.t('purgeAt') }}</th>
                <th class="p-3">
                  <span class="sr-only">{{ labels.t('actions') }}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="record in readablePage.items"
                :key="record.id"
                class="border-b border-default"
              >
                <td class="p-3">{{ recordTitle(record, selected?.titleField) }}</td>
                <td class="whitespace-nowrap p-3">
                  <time :datetime="record.deletedAt">{{ date(record.deletedAt) }}</time>
                </td>
                <td class="whitespace-nowrap p-3">
                  <time :datetime="record.purgeAt">{{ date(record.purgeAt) }}</time>
                </td>
                <td class="p-3">
                  <div class="flex items-center gap-2">
                    <UButton
                      size="sm"
                      v-if="selected?.actions['restore']"
                      icon="i-tabler-restore"
                      color="neutral"
                      variant="outline"
                      :loading="restoring === record.id"
                      :disabled="busy || page.isFetching.value"
                      @click="restore(record)"
                      >{{ labels.t('restore') }}</UButton
                    >
                    <UButton
                      size="sm"
                      v-if="canPurge"
                      icon="i-tabler-trash"
                      color="error"
                      variant="outline"
                      :disabled="busy || page.isFetching.value"
                      @click="purgeTarget = record"
                      >{{ labels.t('trashPermanentlyDelete') }}</UButton
                    >
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <p v-if="!readablePage.items.length" class="py-6 text-sm text-muted">
          {{ labels.t('trashEmpty') }}
        </p>
        <PaginationBar
          :offset="offset"
          :limit="limit"
          :total="readablePage.total"
          :busy="page.isFetching.value || busy"
          @change="offset = $event"
        />
      </template>
    </template>
    <p v-else-if="!catalogue.error.value" class="py-6 text-sm text-muted">
      {{ labels.t('trashNoObjects') }}
    </p>
  </section>
</template>
