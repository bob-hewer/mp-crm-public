<script setup lang="ts">
import { computed, ref } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import { useQuery } from '@tanstack/vue-query';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import type { RecordValues } from '@core/records/contracts';
import { commandLayout } from '@core/forms/command-form';
import { useCreationTitle } from '@core/records/use-creation-title';
import { focusFieldControl } from '@core/ui/focus-field-control';
import RecordForm from '@core/forms/RecordForm.vue';
import RecordCard from '@core/records/views/RecordCard.vue';
import RecordFieldShell from '@core/ui/RecordFieldShell.vue';
import ApiKeyField from './ApiKeyField.vue';
import { useUnsavedChanges } from '@core/forms/use-unsaved-changes';
import UnsavedChangesDialog from '@core/forms/UnsavedChangesDialog.vue';
import OptionPillMenu from '@core/ui/OptionPillMenu.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import LoadingState from '@core/ui/LoadingState.vue';
import { requireInjection } from '@core/runtime/injection';
import { useLabels } from '@core/i18n/use-labels';
import { useNotifications } from '@core/ui/use-notifications';
import { identityPort, integrationsPort } from '../ports';
import type { Integration, IntegrationGrant } from '../application/integrations-api';
import { integrationForm } from '../application/integration-form';
const props = withDefaults(
  defineProps<{
    integration?: Integration;
    metadata: ObjectDescriptor;
    token?: string;
    editable?: boolean;
    full?: boolean;
    commandBusy?: boolean;
  }>(),
  { editable: true },
);
const emit = defineEmits<{
  saved: [value: Integration, grant?: IntegrationGrant];
  cancel: [];
  mode: [full: boolean];
  rotate: [];
  revoke: [];
  toggle: [];
}>();
const api = requireInjection(integrationsPort);
const identity = requireInjection(identityPort).identity;
const labels = useLabels();
const notices = useNotifications();
const busy = ref(false);
const fieldDirty = ref(false);
const roles = ref([...(props.integration?.roleIds ?? [])]);
const groups = ref([...(props.integration?.groupIds ?? [])]);
const form = ref<InstanceType<typeof RecordForm>>();
const descriptor = computed(() => {
  const source = integrationForm(props.metadata);
  return props.editable
    ? source
    : {
        ...source,
        fields: source.fields.map((field) => ({
          ...field,
          writable: false,
          uiEditable: false,
          editability: 'read_only' as const,
        })),
        valuesSchemas: {
          ...source.valuesSchemas,
          patch: {
            type: 'object' as const,
            properties: {},
            required: [],
            additionalProperties: false as const,
          },
        },
      };
});
const dirty = computed(
  () =>
    fieldDirty.value ||
    JSON.stringify(roles.value) !== JSON.stringify(props.integration?.roleIds ?? []) ||
    JSON.stringify(groups.value) !== JSON.stringify(props.integration?.groupIds ?? []),
);
const titleNumber = useCreationTitle(
  () => descriptor.value,
  () => props.editable,
  () => props.integration?.user.id,
);
const candidates = useQuery({
  queryKey: ['identity', 'integration-candidates'],
  queryFn: async ({ signal }) => {
    async function list(kind: 'roles' | 'groups') {
      const options: { key: string; label: string }[] = [];
      for (let offset = 0; ; offset += 50) {
        const page = await identity.list(kind, offset, signal);
        options.push(
          ...page
            .filter((record) => record.values['disabled'] !== true)
            .map((record) => ({
              key: record.id,
              label: String(record.values['name'] ?? record.id),
            })),
        );
        if (page.length < 50) return options;
      }
    }
    const [roles, groups] = await Promise.all([list('roles'), list('groups')]);
    return { roles, groups };
  },
});
const unsaved = useUnsavedChanges({
  dirty: () => dirty.value,
  busy: () => busy.value || Boolean(props.commandBusy),
  save: async () => {
    const values = form.value?.collect();
    return values ? save(values) : false;
  },
});
defineExpose({ requestLeave: unsaved.requestLeave });
function submit() {
  const values = form.value?.collect();
  if (values) void save(values);
}
async function save(values: RecordValues) {
  if (busy.value || props.commandBusy || !props.editable) return false;
  busy.value = true;
  try {
    const input = {
      displayName: String(
        values['displayName'] ?? props.integration?.user.values['displayName'] ?? '',
      ),
      roleIds: [...roles.value],
      groupIds: [...groups.value],
    };
    const result = props.integration
      ? await api.update(props.integration.user.id, props.integration.user.version, input)
      : await api.create(input);
    fieldDirty.value = false;
    emit(
      'saved',
      result,
      'token' in result && typeof result.token === 'string'
        ? { ...result, token: result.token }
        : undefined,
    );
    form.value?.reset();
    return true;
  } catch (error) {
    if (!form.value?.reportError(error)) notices.error(error);
    return false;
  } finally {
    busy.value = false;
  }
}
</script>
<template>
  <RecordCard
    :expanded="full"
    :presentation="full ? 'full' : 'compact'"
    @mode="emit('mode', $event)"
    @close="emit('cancel')"
  >
    <template #actions>
      <UButton
        v-if="integration && editable"
        size="sm"
        color="neutral"
        variant="ghost"
        :icon="integration.user.values['blockedAt'] ? 'i-tabler-circle-check' : 'i-tabler-ban'"
        :aria-label="labels.t(integration.user.values['blockedAt'] ? 'unblock' : 'block')"
        :title="labels.t(integration.user.values['blockedAt'] ? 'unblock' : 'block')"
        :disabled="busy || commandBusy"
        @click="emit('toggle')"
      />
      <UButton
        v-if="editable && (!integration || dirty)"
        size="sm"
        variant="ghost"
        icon="i-tabler-device-floppy"
        :loading="busy"
        :disabled="commandBusy"
        @click="submit"
        >{{ labels.t(integration ? 'save' : 'create') }}</UButton
      >
    </template>
    <ErrorState
      v-if="candidates.error.value || (titleNumber.needed.value && titleNumber.error.value)"
      :error="candidates.error.value ?? titleNumber.error.value"
      @retry="
        candidates.refetch();
        titleNumber.refetch();
      "
    />
    <LoadingState
      v-else-if="
        !candidates.data.value || (titleNumber.needed.value && titleNumber.isFetching.value)
      "
    />
    <template v-else>
      <RecordForm
        ref="form"
        quiet
        external-actions
        :descriptor="descriptor"
        :layout="commandLayout(descriptor)"
        :presentation="full ? 'full' : 'compact'"
        :creation-number="titleNumber.data.value"
        :original="integration?.user.values"
        :record="integration?.user"
        :busy="busy || commandBusy"
        @save="save"
        @cancel="emit('cancel')"
        @dirty="fieldDirty = $event"
      >
        <template #after-fields>
          <div class="grid gap-3">
            <RecordFieldShell class="record-field-editor">
              <div class="record-field-heading">
                <span class="text-sm font-medium">{{ labels.t('roles') }}</span>
              </div>
              <div class="record-control" @click="focusFieldControl">
                <OptionPillMenu
                  :options="candidates.data.value.roles"
                  :values="roles"
                  :aria-invalid="Boolean(form?.validation.issues.roleIds) || undefined"
                  :class="{ 'ring ring-inset ring-error': form?.validation.issues.roleIds }"
                  multiple
                  :disabled="busy || commandBusy || !editable"
                  :label="labels.t('roles')"
                  @change="roles = $event"
                />
              </div>
            </RecordFieldShell>
            <RecordFieldShell class="record-field-editor">
              <div class="record-field-heading">
                <span class="text-sm font-medium">{{ labels.t('groups') }}</span>
              </div>
              <div class="record-control" @click="focusFieldControl">
                <OptionPillMenu
                  :options="candidates.data.value.groups"
                  :values="groups"
                  :aria-invalid="Boolean(form?.validation.issues.groupIds) || undefined"
                  :class="{ 'ring ring-inset ring-error': form?.validation.issues.groupIds }"
                  :disabled="busy || commandBusy || !editable"
                  :label="labels.t('groups')"
                  @change="groups = $event"
                />
              </div>
            </RecordFieldShell>
            <ApiKeyField
              v-if="integration"
              :integration="integration"
              :token="token"
              :editable="editable"
              :busy="busy || commandBusy"
              @rotate="emit('rotate')"
              @revoke="emit('revoke')"
            />
          </div>
        </template>
      </RecordForm>
    </template>
    <template #dialogs
      ><UnsavedChangesDialog
        :open="unsaved.open.value"
        :busy="busy"
        @save="unsaved.saveAndLeave"
        @discard="unsaved.discard"
        @cancel="unsaved.cancel"
    /></template>
  </RecordCard>
</template>
