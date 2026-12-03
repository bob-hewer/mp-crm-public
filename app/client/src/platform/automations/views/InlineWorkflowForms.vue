<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import UButton from '@nuxt/ui/components/Button.vue';
import { usePreferences } from '@core/preferences/use-preferences';
import { provideMobileLayout } from '@core/layouts/use-mobile-layout';
import { useSession } from '@core/auth/use-session';
import { useLabels } from '@core/i18n/use-labels';
import { requireInjection } from '@core/runtime/injection';
import { humanTasksPort } from '../ports';
import HumanTaskDialog from './HumanTaskDialog.vue';
import type { ConfirmedForm, OpeningForm } from '../application/record-actions-api';
import { humanText } from '../application/human-field';
const { user, authenticated } = useSession();
const preferences = usePreferences();
provideMobileLayout(() => preferences.values.value.interfaceMode);
const { t } = useLabels();
const api = requireInjection(humanTasksPort);
const pending = useQuery({
  queryKey: computed(() => ['workflow-tasks', 'inline', user.value?.id]),
  queryFn: ({ signal }) => api.inline(signal),
  enabled: authenticated,
});
const opening = useQuery<OpeningForm | null>({
  queryKey: computed(() => ['workflow-tasks', 'opening', user.value?.id]),
  enabled: false,
  queryFn: () => null,
});
const dismissed = ref<string[]>([]);
const dialogIds = new Map<string, string>();
function dialogId(task: OpeningForm | ConfirmedForm) {
  return dialogIds.get(task.id) ?? task.id;
}
watch(
  () => user.value?.id,
  () => {
    dismissed.value = [];
    dialogIds.clear();
  },
);
const forms = computed(
  () => pending.data.value?.items.filter((task) => task.assigneeId === user.value?.id) ?? [],
);
watch(forms, (items: ConfirmedForm[]) => {
  const ids = new Set(items.map((task) => task.id));
  for (const id of dialogIds.keys()) if (!ids.has(id)) dialogIds.delete(id);
  for (const item of items) if (item.openingId) dialogIds.set(item.id, item.openingId);
  const pendingIds = new Set(items.map(dialogId));
  if (opening.data.value) pendingIds.add(opening.data.value.id);
  dismissed.value = dismissed.value.filter((id) => pendingIds.has(id));
});
const current = computed(() => {
  const preview = opening.data.value;
  return preview && !dismissed.value.includes(preview.id)
    ? preview
    : forms.value.find((task) => !dismissed.value.includes(dialogId(task)));
});
function close(id: string) {
  if (!dismissed.value.includes(id)) dismissed.value.push(id);
}
async function completed(id: string) {
  close(id);
  await pending.refetch();
}
</script>
<template>
  <HumanTaskDialog
    v-for="task in current ? [current] : []"
    :key="dialogId(task)"
    :open="true"
    :task="task"
    @update:open="!$event && close(dialogId(task))"
    @completed="completed(dialogId(task))"
  />
  <UButton
    v-if="!current && forms.length"
    class="fixed bottom-4 right-4 z-40"
    @click="dismissed = []"
    >{{ t('humanOpenForm') }} ·
    {{ humanText(forms[0]?.spec.title ?? '', forms[0]?.spec.titleKey, t) }}</UButton
  >
</template>
