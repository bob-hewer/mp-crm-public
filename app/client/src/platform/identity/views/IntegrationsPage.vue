<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { computed, ref, shallowRef, watch } from 'vue';
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import UButton from '@nuxt/ui/components/Button.vue';
import UDropdownMenu from '@nuxt/ui/components/DropdownMenu.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import { useObject } from '@core/records/use-record-queries';
import { requireInjection } from '@core/runtime/injection';
import { useSession } from '@core/auth/use-session';
import { useLabels } from '@core/i18n/use-labels';
import { namedRoute, routeNames } from '@core/routing/routes';
import { useNotifications } from '@core/ui/use-notifications';
import type { ObjectDescriptor, FieldDescriptor } from '@core/metadata/contracts';
import type { LayoutDocument } from '@core/layouts/contracts';
import { layoutDescriptors } from '@core/layouts/record-layout';
import PageHeader from '@core/ui/PageHeader.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import LoadingState from '@core/ui/LoadingState.vue';
import PaginationBar from '@core/ui/PaginationBar.vue';
import OptionPill from '@core/ui/OptionPill.vue';
import RecordTable from '@core/records/views/RecordTable.vue';
import RecordViewToolbar from '@core/records/views/RecordViewToolbar.vue';
import SidePane from '@core/shell/SidePane.vue';
import { integrationsPort } from '../ports';
import type { Integration, IntegrationGrant } from '../application/integrations-api';
import IntegrationEditor from './IntegrationEditor.vue';
const uiText = useUiText();
const api = requireInjection(integrationsPort);
const labels = useLabels();
const session = useSession();
const notices = useNotifications();
const cache = useQueryClient();
const metadata = useObject(() => 'User');
const offset = ref(0);
const search = ref('');
const searchValue = computed(() => search.value.trim());
watch(searchValue, () => (offset.value = 0));
const query = useQuery({
  queryKey: computed(() => ['identity', 'integrations', offset.value, searchValue.value]),
  queryFn: ({ signal }) => api.list(offset.value, searchValue.value, signal),
});
const items = computed(() => query.data.value ?? []);
const selected = shallowRef<Integration>();
const editing = ref(false);
const full = ref(false);
const width = ref<number>();
const grant = shallowRef<IntegrationGrant>();
const operation = shallowRef<{ kind: 'rotate' | 'revoke'; integration: Integration }>();
const busy = ref(false);
const editor = ref<InstanceType<typeof IntegrationEditor>>();
const canCreate = computed(() => session.administrativeAccess('apiKeys', 'create'));
const canUpdate = computed(() => session.administrativeAccess('apiKeys', 'update'));
const byId = computed(() => new Map(items.value.map((item) => [item.user.id, item])));
const records = computed(() => items.value.map((item) => item.user));
const columns = ['$apiKey', 'blockedAt', '$roles', '$groups', '$createdAt'];
const tableMetadata = computed<ObjectDescriptor | undefined>(() => {
  const source = metadata.data.value;
  const title = source?.fields.find((field) => field.key === source.titleField);
  if (!source || !title) return undefined;
  const fields = layoutDescriptors(source.fields).map((field) => ({
    ...field,
    writable: false,
    uiEditable: false,
    inlineEditable: false,
  }));
  const virtual = (key: string): FieldDescriptor => ({
    ...title,
    key,
    required: false,
    storage: 'envelope',
    editability: 'read_only',
    configuredEditability: 'read_only',
    writable: false,
    uiEditable: false,
    inlineEditable: false,
    sortable: false,
    searchable: false,
    copyable: false,
    api: { read: false, write: false },
    query: { filter: false, sort: false, search: false },
  });
  return {
    ...source,
    actions: { read: true },
    fields: [...fields, ...['$apiKey', '$roles', '$groups'].map(virtual)],
  };
});
const layout = computed<LayoutDocument>(() => ({
  formatVersion: 2,
  entity: 'User',
  kind: 'list',
  blocks: [{ key: 'main', rows: [{ key: 'row', columns: [{ key: 'column', fields: columns }] }] }],
}));
function status(integration: Integration) {
  return labels.t(!integration.key || integration.key.revokedAt ? 'apiKeyRevoked' : 'apiKeyActive');
}
async function refresh() {
  await cache.invalidateQueries({ queryKey: ['identity', 'integrations'] });
}
async function open(integration?: Integration) {
  if (editor.value && !(await editor.value.requestLeave())) return false;
  if (selected.value?.user.id !== integration?.user.id) grant.value = undefined;
  if (
    !integration ||
    selected.value?.user.id !== integration.user.id ||
    integration.user.version >= selected.value.user.version
  )
    selected.value = integration;
  editing.value = true;
  return true;
}
async function close() {
  if (editor.value && !(await editor.value.requestLeave())) return;
  editing.value = false;
  selected.value = undefined;
  grant.value = undefined;
  full.value = false;
}
function saved(value: Integration, result?: IntegrationGrant) {
  selected.value = value;
  if (result) grant.value = result;
  notices.success();
  void refresh().catch(notices.error);
}
async function toggle(integration: Integration) {
  if (busy.value) return;
  busy.value = true;
  try {
    const updated = await api.blocked(
      integration.user.id,
      integration.user.version,
      !integration.user.values['blockedAt'],
    );
    if (selected.value?.user.id === updated.user.id) selected.value = updated;
    if (updated.user.values['blockedAt'] && grant.value?.user.id === updated.user.id)
      grant.value = undefined;
    notices.success();
    void refresh().catch(notices.error);
  } catch (error) {
    notices.error(error);
  } finally {
    busy.value = false;
  }
}
async function keyCommand() {
  const command = operation.value;
  if (!command || busy.value) return;
  busy.value = true;
  try {
    const { id } = command.integration.user;
    if (command.kind === 'rotate') {
      const issued = await api.rotate(id);
      grant.value = issued;
      selected.value = issued;
      editing.value = true;
    } else {
      const updated = await api.revoke(id);
      if (selected.value?.user.id === id) selected.value = updated;
      if (grant.value?.user.id === id) grant.value = undefined;
    }
    operation.value = undefined;
    notices.success();
    void refresh().catch(notices.error);
  } catch (error) {
    notices.error(error);
  } finally {
    busy.value = false;
  }
}
function rowActions(integration: Integration) {
  return [
    { label: labels.t('edit'), icon: 'i-tabler-pencil', onSelect: () => open(integration) },
    {
      label: labels.t('apiKeyRotate'),
      icon: 'i-tabler-refresh',
      disabled: Boolean(integration.user.values['blockedAt']) || busy.value,
      onSelect: async () => {
        if (await open(integration)) operation.value = { kind: 'rotate', integration };
      },
    },
    ...(integration.key && !integration.key.revokedAt
      ? [
          {
            label: labels.t('apiKeyRevoke'),
            icon: 'i-tabler-ban',
            disabled: busy.value,
            onSelect: () => {
              operation.value = { kind: 'revoke' as const, integration };
            },
          },
        ]
      : []),
    {
      label: labels.t(integration.user.values['blockedAt'] ? 'unblock' : 'block'),
      icon: 'i-tabler-user-off',
      disabled: busy.value,
      onSelect: () => toggle(integration),
    },
  ];
}
</script>
<template>
  <div class="page object-list-page">
    <div class="records-split" :class="{ 'records-split--full': full }">
      <div class="records-split__list" :inert="full">
        <PageHeader
          :title="labels.t('apiIntegrations')"
          :subtitle="labels.t('apiIntegrationsHelp')"
          :breadcrumbs="[{ label: labels.t('settings'), to: namedRoute(routeNames.settings) }]"
        />
        <ErrorState
          v-if="query.error.value || metadata.error.value"
          :error="query.error.value ?? metadata.error.value"
          @retry="
            query.refetch();
            metadata.refetch();
          "
        />
        <LoadingState v-if="!metadata.data.value || !query.data.value" />
        <template v-else-if="tableMetadata">
          <RecordViewToolbar
            v-model:search="search"
            :metadata="metadata.data.value"
            :filters="[]"
            :filterable="false"
            :record-actions="false"
            view="table"
            :views="[]"
            :can-create="canCreate"
            @create="open()"
          >
            <template #settings
              ><UButton
                color="neutral"
                variant="ghost"
                size="sm"
                to="/api/docs"
                target="_blank"
                icon="i-tabler-book"
                >{{ labels.t('documentation') }}</UButton
              ></template
            >
          </RecordViewToolbar>
          <RecordTable
            :metadata="tableMetadata"
            :records="records"
            :sortable="false"
            :layout="layout"
            :column-labels="{
              displayName: labels.t('name'),
              $apiKey: labels.t('apiKey'),
              blockedAt: labels.t('status'),
              $roles: labels.t('roles'),
              $groups: labels.t('groups'),
              $createdAt: labels.t('createdAt'),
            }"
            @open="open(byId.get($event))"
          >
            <template #cell-$apiKey="{ record }"
              ><span>{{ status(byId.get(record.id)!) }}</span
              ><span v-if="byId.get(record.id)?.key" class="text-muted">
                · {{ byId.get(record.id)?.key?.prefix }}…</span
              ></template
            >
            <template #cell-blockedAt="{ record }"
              ><OptionPill
                :label="labels.t(record.values['blockedAt'] ? 'blocked' : 'active')"
                :color="record.values['blockedAt'] ? '#ef4444' : '#22c55e'"
            /></template>
            <template #cell-$roles="{ record }"
              ><span>{{ byId.get(record.id)?.roleIds.length ?? 0 }}</span></template
            >
            <template #cell-$groups="{ record }"
              ><span>{{ byId.get(record.id)?.groupIds.length ?? 0 }}</span></template
            >
            <template #actions="{ record }">
              <UDropdownMenu
                v-if="canUpdate && byId.get(record.id)"
                :items="rowActions(byId.get(record.id)!)"
                :content="{ align: 'end' }"
              >
                <UButton
                  size="sm"
                  color="neutral"
                  variant="link"
                  icon="i-tabler-dots-vertical"
                  :aria-label="uiText('recordsRecordActions')"
                />
              </UDropdownMenu>
            </template>
          </RecordTable>
          <PaginationBar
            :offset="offset"
            :limit="50"
            :has-more="items.length === 50"
            @change="offset = $event"
          />
        </template>
      </div>
      <SidePane
        v-if="editing && metadata.data.value"
        :full="full"
        :width="width"
        :label="labels.t('apiIntegrations')"
        @resize="width = $event"
      >
        <IntegrationEditor
          :key="selected?.user.id ?? 'new'"
          ref="editor"
          :integration="selected"
          :metadata="metadata.data.value"
          :token="grant?.user.id === selected?.user.id ? grant?.token : undefined"
          :editable="selected ? canUpdate : canCreate"
          :full="full"
          :command-busy="busy"
          @saved="saved"
          @cancel="close"
          @mode="full = $event"
          @rotate="selected && (operation = { kind: 'rotate', integration: selected })"
          @revoke="selected && (operation = { kind: 'revoke', integration: selected })"
          @toggle="selected && toggle(selected)"
        />
      </SidePane>
    </div>
    <UModal
      :open="Boolean(operation)"
      :title="labels.t(operation?.kind === 'rotate' ? 'apiKeyRotate' : 'apiKeyRevoke')"
      :dismissible="!busy"
      @update:open="!$event && (operation = undefined)"
    >
      <template #body
        ><p>
          {{ labels.t(operation?.kind === 'rotate' ? 'apiKeyRotateHelp' : 'apiKeyRevokeHelp') }}
        </p></template
      >
      <template #footer>
        <UButton
          color="neutral"
          variant="outline"
          :disabled="busy"
          @click="operation = undefined"
          >{{ labels.t('cancel') }}</UButton
        >
        <UButton :loading="busy" @click="keyCommand">{{ labels.t('confirm') }}</UButton>
      </template>
    </UModal>
  </div>
</template>
