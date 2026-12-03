<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import ErrorState from '@core/ui/ErrorState.vue';
import { ref, shallowRef, watch } from 'vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import type { RecordEnvelope } from '@core/records/contracts';
import { requireInjection } from '@core/runtime/injection';
import { identityPort } from '../ports';
import InvitationResult from './InvitationResult.vue';
const uiText = useUiText();
const props = defineProps<{ record: RecordEnvelope; open: boolean }>();
const emit = defineEmits<{ 'update:open': [value: boolean] }>();
const api = requireInjection(identityPort).identity;
const result = shallowRef<{ url: string; expiresAt: string }>();
const busy = ref(false);
const error = ref<unknown>('');
watch(
  () => props.open,
  () => {
    result.value = undefined;
    error.value = '';
  },
);
async function create() {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  try {
    const grant = await api.createPasswordReset(props.record.id, props.record.version);
    result.value = { url: grant.url, expiresAt: grant.expiresAt };
  } catch (cause) {
    error.value = cause;
  } finally {
    busy.value = false;
  }
}
</script>
<template>
  <UModal
    :open="open"
    :title="uiText('authResetPassword')"
    :dismissible="!busy"
    @update:open="emit('update:open', $event)"
  >
    <template #body>
      <InvitationResult
        v-if="result"
        v-bind="result"
        purpose="password_reset"
        @done="emit('update:open', false)"
      />
      <div v-else class="space-y-4">
        <p>
          {{ uiText('identityCreateASingleUseLinkForSetting') }}
        </p>
        <ErrorState v-if="error" :error="error" />
        <UButton block :loading="busy" @click="create">{{ uiText('identityCreateLink') }}</UButton>
      </div>
    </template>
  </UModal>
</template>
