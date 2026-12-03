<script setup lang="ts">
import { translateUi, useUiText } from '@core/i18n/ui-text';
import { computed, ref } from 'vue';
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import RecordPicker from '@core/ui/RecordPicker.vue';
import type { RecordPickerValue } from '@core/ui/record-picker';
import ErrorState from '@core/ui/ErrorState.vue';
import { useNotifications } from '@core/ui/use-notifications';
import { requireInjection } from '@core/runtime/injection';
import { recordsPort } from '@core/runtime/ports';
import { identityPort } from '../ports';
import { recordTitle } from '@core/records/record-title';
import type { RecordEnvelope } from '@core/records/contracts';
const uiText = useUiText();

const props = defineProps<{ record: RecordEnvelope }>();
const emit = defineEmits<{ saved: [record: RecordEnvelope] }>();
const api = requireInjection(identityPort).identity;
const records = requireInjection(recordsPort);
const cache = useQueryClient();
const notices = useNotifications();
const key = computed(() => ['identity', 'user-contact', props.record.id, props.record.version]);
const state = useQuery({
  queryKey: key,
  queryFn: ({ signal }) => api.userContact(props.record.id, signal),
});
const contactId = computed(() => state.data.value?.contactId);
const contact = useQuery({
  queryKey: computed(() => ['records', 'Contact', 'one', contactId.value]),
  enabled: computed(() => !!contactId.value),
  queryFn: ({ signal }) => records.get('Contact', contactId.value!, signal),
});
const selected = computed(() =>
  contactId.value
    ? {
        objectKey: 'Contact',
        id: contactId.value,
        label: contact.data.value
          ? recordTitle(contact.data.value, 'name')
          : translateUi('identityLinkedContact'),
      }
    : undefined,
);
const pending = ref(false);
async function save(value: RecordPickerValue | RecordPickerValue[] | undefined) {
  if (!state.data.value || pending.value || Array.isArray(value)) return;
  pending.value = true;
  try {
    const result = await api.setUserContact(props.record.id, {
      expectedVersion: state.data.value.expectedVersion,
      modelRevision: state.data.value.modelRevision,
      contactId: value?.id ?? null,
    });
    emit('saved', result);
    await cache.invalidateQueries({ queryKey: ['identity', 'user-contact', props.record.id] });
  } catch (error) {
    notices.error(error);
    await state.refetch();
  } finally {
    pending.value = false;
  }
}
</script>
<template>
  <div class="grid gap-1">
    <span class="text-sm">{{ uiText('identityLinkedContact') }}</span>
    <ErrorState v-if="state.error.value" :error="state.error.value" @retry="state.refetch()" />
    <RecordPicker
      v-else
      object-key="Contact"
      :model-value="selected"
      :disabled="pending || state.isPending.value"
      @update:model-value="save"
    />
  </div>
</template>
