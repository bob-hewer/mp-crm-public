<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { routeNames } from '@core/routing/routes';
import { computed, ref } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import UInput from '@nuxt/ui/components/Input.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import { requireInjection } from '@core/runtime/injection';
import { operationsPort } from '../ports';
import PageHeader from '@core/ui/PageHeader.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import LoadingState from '@core/ui/LoadingState.vue';
import EmptyState from '@core/ui/EmptyState.vue';
import PaginationBar from '@core/ui/PaginationBar.vue';
import { useLabels } from '@core/i18n/use-labels';
const uiText = useUiText();
const api = requireInjection(operationsPort);
const { t } = useLabels();
const objectInput = ref('');
const recordInput = ref('');
const object = ref<string>();
const record = ref<string>();
const offset = ref(0);
const detail = ref<string>();
const audit = useQuery({
  queryKey: computed(() => ['operations', 'audit', object.value, record.value, offset.value]),
  queryFn: ({ signal }) => api.audit(offset.value, object.value, record.value, signal),
});
function filter() {
  object.value = objectInput.value || undefined;
  record.value = recordInput.value || undefined;
  offset.value = 0;
}
</script>
<template>
  <div class="page">
    <PageHeader
      :title="t('audit')"
      :breadcrumbs="[{ label: t('settings'), to: { name: routeNames.settings } }]"
    ></PageHeader>
    <form class="mb-5 flex flex-wrap gap-2" @submit.prevent="filter">
      <UInput v-model="objectInput" :placeholder="t('object')" /><UInput
        v-model="recordInput"
        :placeholder="uiText('recordUuidExample')"
        class="min-w-72"
      /><UButton type="submit" color="neutral" variant="outline">{{ t('apply') }}</UButton>
    </form>
    <LoadingState v-if="audit.isPending.value" /><ErrorState
      v-else-if="audit.error.value"
      :error="audit.error.value"
      @retry="audit.refetch"
    /><template v-else
      ><div class="overflow-auto rounded-xl border border-default">
        <table class="w-full text-sm">
          <thead class="bg-elevated text-left text-muted">
            <tr>
              <th class="p-3">{{ t('time') }}</th>
              <th class="p-3">{{ t('event') }}</th>
              <th class="p-3">{{ t('object') }}</th>
              <th class="p-3">{{ t('record') }}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="event in audit.data.value?.items ?? []"
              :key="event.id"
              class="border-t border-default"
            >
              <td class="whitespace-nowrap p-3">{{ event.occurredAt }}</td>
              <td class="p-3">{{ event.type }}</td>
              <td class="p-3">{{ event.objectKey }}</td>
              <td class="break-all p-3 font-mono text-xs">{{ event.recordId }}</td>
              <td class="p-3">
                <UButton
                  color="neutral"
                  variant="ghost"
                  @click="detail = JSON.stringify(event, null, 2)"
                  >{{ t('details') }}</UButton
                >
              </td>
            </tr>
          </tbody>
        </table>
        <EmptyState v-if="!audit.data.value?.items.length" />
      </div>
      <PaginationBar
        :offset="offset"
        :limit="50"
        :has-more="(audit.data.value?.items.length ?? 0) === 50"
        @change="offset = $event" /></template
    ><UModal
      :open="detail !== undefined"
      :title="t('details')"
      :ui="{ content: 'sm:max-w-4xl' }"
      @update:open="!$event && (detail = undefined)"
      ><template #body>
        <pre class="overflow-auto text-xs">{{ detail }}</pre>
      </template></UModal
    >
  </div>
</template>
