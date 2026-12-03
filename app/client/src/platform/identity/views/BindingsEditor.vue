<script setup lang="ts">
import { computed, ref } from 'vue';
import type { RecordEnvelope } from '@core/records/contracts';
import { useQuery } from '@tanstack/vue-query';
import RecordFieldShell from '@core/ui/RecordFieldShell.vue';
import type { BindingAddress } from '../application/access-api';
import { requireInjection } from '@core/runtime/injection';
import { identityPort } from '../ports';
import { useLabels } from '@core/i18n/use-labels';
import { useNotifications } from '@core/ui/use-notifications';
import { useIdentityInvalidation } from '../application/use-identity-invalidation';
import OptionPillMenu from '@core/ui/OptionPillMenu.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import LoadingState from '@core/ui/LoadingState.vue';
const props = defineProps<{ address: BindingAddress }>();
const ports = requireInjection(identityPort);
const labels = useLabels();
const notices = useNotifications();
const invalidate = useIdentityInvalidation();
const busy = ref(false);
const bindings = useQuery({
  queryKey: computed(() => ['identity', 'bindings', props.address]),
  queryFn: ({ signal }) => ports.access.binding(props.address, signal),
});
const candidates = useQuery({
  queryKey: computed(() => ['identity', 'binding-options', props.address]),
  queryFn: async ({ signal }) => {
    const targetKind =
      props.address.relation === 'members'
        ? 'users'
        : props.address.relation === 'groups'
          ? 'groups'
          : 'roles';
    const records: RecordEnvelope[] = [];
    let offset = 0;
    while (true) {
      const page = await ports.identity.list(targetKind, offset, signal);
      records.push(...page);
      if (page.length < 50) break;
      offset += 50;
    }
    const binding = await ports.access.binding(props.address, signal);
    const missing = binding.targetIds.filter((id) => !records.some((record) => record.id === id));
    records.push(
      ...(await Promise.all(missing.map((id) => ports.identity.get(targetKind, id, signal)))),
    );
    return records.map((record) => ({
      key: record.id,
      label: String(record.values['displayName'] ?? record.values['name'] ?? ''),
    }));
  },
});
async function change(ids: string[]) {
  const binding = bindings.data.value;
  if (busy.value || !binding) return;
  const address = { ...props.address };
  const changes = [
    ...binding.targetIds.filter((id) => !ids.includes(id)).map((id) => ({ id, enabled: false })),
    ...ids.filter((id) => !binding.targetIds.includes(id)).map((id) => ({ id, enabled: true })),
  ];
  if (!changes.length) return;
  busy.value = true;
  let revision = binding.policyRevision;
  try {
    for (const change of changes) {
      const result = await ports.access.bind(address, change.id, revision, change.enabled);
      revision = result.policyRevision;
    }
    await invalidate();
  } catch (error) {
    notices.error(error);
    await invalidate().catch(notices.error);
  } finally {
    busy.value = false;
  }
}
</script>
<template>
  <div class="record-flow-field" data-presentation="column">
    <RecordFieldShell>
      <div class="record-field-heading">
        <span class="text-sm font-medium">{{ labels.t(address.relation) }}</span>
      </div>
      <div class="record-control">
        <ErrorState
          v-if="bindings.error.value || candidates.error.value"
          :error="bindings.error.value ?? candidates.error.value"
          @retry="
            bindings.refetch();
            candidates.refetch();
          "
        />
        <LoadingState v-else-if="!bindings.data.value || !candidates.data.value" />
        <OptionPillMenu
          v-else
          :options="candidates.data.value"
          :values="bindings.data.value.targetIds"
          :label="labels.t(address.relation)"
          multiple
          :disabled="busy"
          @change="change"
        />
      </div>
    </RecordFieldShell>
  </div>
</template>
