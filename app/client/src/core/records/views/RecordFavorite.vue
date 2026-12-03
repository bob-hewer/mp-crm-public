<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';

import { computed, ref } from 'vue';
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import UButton from '@nuxt/ui/components/Button.vue';
import { requireInjection } from '@core/runtime/injection';
import { userNotificationsPort } from '@core/ui/user-notifications-api';
import { useNotifications } from '@core/ui/use-notifications';
const uiText = useUiText();
const props = defineProps<{ objectKey: string; recordId?: string; disabled?: boolean }>();
const draft = defineModel<boolean>();
const api = requireInjection(userNotificationsPort),
  cache = useQueryClient(),
  notices = useNotifications();
const key = computed(() => ['record-favorite', props.objectKey, props.recordId]);
const state = useQuery({
  queryKey: key,
  queryFn: ({ signal }) => api.favorite(props.objectKey, props.recordId!, undefined, signal),
  enabled: computed(() => !!props.recordId),
});
const enabled = computed(() => (props.recordId ? !!state.data.value?.enabled : !!draft.value));
const busy = ref(false);
async function toggle() {
  if (busy.value || props.disabled) return;
  if (!props.recordId) {
    draft.value = !draft.value;
    return;
  }
  if (!state.data.value) return;
  const target = key.value;
  busy.value = true;
  try {
    cache.setQueryData(
      target,
      await api.favorite(props.objectKey, props.recordId, !state.data.value.enabled),
    );
  } catch (error) {
    notices.error(error);
  } finally {
    busy.value = false;
  }
}
</script>
<template>
  <UButton
    color="neutral"
    variant="ghost"
    size="sm"
    :icon="enabled ? 'i-tabler-star-filled' : 'i-tabler-star'"
    :aria-pressed="enabled"
    :aria-label="enabled ? uiText('filtersRemoveFromFavorites') : uiText('recordsAddToFavorites')"
    :disabled="disabled || busy || (!!recordId && !state.data.value)"
    @click="toggle"
  />
</template>
