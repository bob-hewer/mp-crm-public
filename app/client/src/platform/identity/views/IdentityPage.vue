<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';

import { computed, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useQuery } from '@tanstack/vue-query';
import UModal from '@nuxt/ui/components/Modal.vue';
import { identityPort } from '../ports';
import { entityFor, type IdentityKind } from '../application/identity-api';
import { requireInjection } from '@core/runtime/injection';
import { useObject } from '@core/records/use-record-queries';
import { useLabels } from '@core/i18n/use-labels';
import type { RecordEnvelope } from '@core/records/contracts';
import PageHeader from '@core/ui/PageHeader.vue';
import RecordTable from '@core/records/views/RecordTable.vue';
import RecordViewToolbar from '@core/records/views/RecordViewToolbar.vue';
import RecordPanelStack from '@core/records/views/RecordPanelStack.vue';
import PaginationBar from '@core/ui/PaginationBar.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import LoadingState from '@core/ui/LoadingState.vue';
import CreateUserDialog from './CreateUserDialog.vue';
import IdentityEditor from './IdentityEditor.vue';
import UserStatusField from './UserStatusField.vue';
import { identityListLayout } from '../application/identity-list-layout';
import { layoutDescriptors } from '@core/layouts/record-layout';
import type { LayoutDocument } from '@core/layouts/contracts';
import { namedRoute, routeNames } from '@core/routing/routes';
const uiText = useUiText();
const props = defineProps<{
  kind: IdentityKind;
}>();
const route = useRoute();
const router = useRouter();
const api = requireInjection(identityPort).identity;
const labels = useLabels();
const offset = ref(0);
const selected = ref<RecordEnvelope>();
const create = ref(false);
const dirty = ref(false);
const editor = ref<InstanceType<typeof IdentityEditor>>();
const panels = ref<InstanceType<typeof RecordPanelStack>>();
const userFull = ref(false);
const paneWidth = ref<number>();
const query = ref('');
const search = computed(() => query.value.trim());
watch(search, () => (offset.value = 0));
const routeRecordId = computed(() =>
  props.kind === 'roles' || typeof route.query['record'] !== 'string'
    ? undefined
    : route.query['record'],
);
const settings = namedRoute(routeNames.settings);
const metadata = useObject(() => entityFor[props.kind]);
const page = useQuery({
  queryKey: computed(() => ['identity', props.kind, offset.value, search.value]),
  queryFn: ({ signal }) => api.list(props.kind, offset.value, signal, search.value),
});
const routedRecord = useQuery({
  queryKey: computed(() => ['identity', props.kind, 'record', routeRecordId.value]),
  enabled: computed(() => Boolean(routeRecordId.value)),
  queryFn: ({ signal }) => api.get(props.kind, routeRecordId.value!, signal),
});
watch(
  () => [route.query['record'], routedRecord.data.value] as const,
  ([id, record]) => {
    if (typeof id === 'string') {
      if (props.kind === 'roles')
        void router.replace({ name: 'role-detail', params: { roleId: id } });
      else selected.value = record?.id === id ? record : undefined;
    } else if (props.kind === 'users') selected.value = undefined;
  },
  { immediate: true },
);
const tableMetadata = computed(() =>
  metadata.data.value
    ? { ...metadata.data.value, fields: layoutDescriptors(metadata.data.value.fields) }
    : undefined,
);
const layout = computed<LayoutDocument | undefined>(() =>
  metadata.data.value ? identityListLayout(props.kind, metadata.data.value) : undefined,
);
async function open(id: string) {
  if (props.kind === 'roles') {
    void router.push({ name: 'role-detail', params: { roleId: id } });
    return;
  }
  if (props.kind === 'users') {
    if (panels.value && !(await panels.value.requestLeave())) return;
    await router.push({ query: { ...route.query, record: id } });
    return;
  }
  selected.value = page.data.value?.find((record) => record.id === id);
}
function createRecord() {
  if (props.kind === 'roles') void router.push({ name: 'role-detail', params: { roleId: 'new' } });
  else create.value = true;
}
async function close(value: boolean) {
  if (!value && (!editor.value || (await editor.value.requestLeave()))) await finishClose();
}
async function finishClose() {
  selected.value = undefined;
  create.value = false;
  dirty.value = false;
  userFull.value = false;
  if (routeRecordId.value) {
    const nextQuery = { ...route.query };
    delete nextQuery['record'];
    await router.replace({ query: nextQuery });
  }
}
</script>
<template>
  <div class="page object-list-page">
    <div class="records-split" :class="{ 'records-split--full': userFull }">
      <div class="records-split__list" :inert="userFull">
        <PageHeader
          :title="labels.t(kind)"
          :breadcrumbs="[{ label: labels.t('settings'), to: settings }]"
        />
        <ErrorState
          v-if="page.error.value || metadata.error.value"
          :error="page.error.value ?? metadata.error.value"
          @retry="
            page.refetch();
            metadata.refetch();
          "
        /><ErrorState
          v-else-if="routedRecord.error.value"
          :error="routedRecord.error.value"
          @retry="routedRecord.refetch()"
        /><LoadingState v-else-if="!page.data.value || !metadata.data.value" /><template v-else
          ><RecordViewToolbar
            v-model:search="query"
            :metadata="metadata.data.value"
            :filters="[]"
            :filterable="false"
            :record-actions="false"
            view="table"
            :views="[]"
            can-create
            @create="createRecord" />
          <RecordTable
            :metadata="tableMetadata!"
            :records="page.data.value"
            :sortable="false"
            :layout="layout!"
            :column-labels="
              kind === 'users'
                ? {
                    blockedAt: uiText('automationsStatus'),
                    $createdAt: uiText('identityRegistrationDate'),
                  }
                : undefined
            "
            @open="open"
            ><template v-if="kind === 'users'" #cell-blockedAt="{ record }"
              ><UserStatusField :record="record" compact /></template></RecordTable
          ><PaginationBar
            :offset="offset"
            :limit="50"
            :has-more="page.data.value.length === 50"
            @change="offset = $event"
        /></template>
      </div>
      <RecordPanelStack
        v-if="kind === 'users' && selected"
        ref="panels"
        object-key="User"
        :record-id="selected.id"
        :full="userFull"
        :width="paneWidth"
        administration
        :origin-route="{ name: 'users' }"
        :origin-label="labels.t('users')"
        @mode="userFull = $event"
        @resize="paneWidth = $event"
        @close="finishClose"
        @close-all="finishClose"
      />
    </div>
    <CreateUserDialog v-if="kind === 'users'" v-model:open="create" />
    <UModal
      v-if="kind !== 'users'"
      :open="Boolean(selected) || create"
      :title="labels.t(kind)"
      :ui="{ content: 'sm:max-w-4xl' }"
      @update:open="close"
      ><template #body
        ><IdentityEditor
          ref="editor"
          v-if="metadata.data.value && (selected || create)"
          :key="selected?.id ?? 'new'"
          :kind="kind"
          :record="selected"
          :metadata="metadata.data.value"
          @saved="finishClose"
          @dirty="dirty = $event"
          @cancel="close(false)" /></template
    ></UModal>
  </div>
</template>
