<script setup lang="ts">
import { translateUi, useUiText } from '@core/i18n/ui-text';
import ErrorState from '@core/ui/ErrorState.vue';
import { computed } from 'vue';
import UInput from '@nuxt/ui/components/Input.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import RecordFieldShell from '@core/ui/RecordFieldShell.vue';
import CopyValueButton from '@core/ui/CopyValueButton.vue';
import type { UserInvitation } from '../application/use-user-invitation';
const uiText = useUiText();
const props = defineProps<{ invitation: UserInvitation }>();
const url = computed(() =>
  props.invitation.state.value?.status === 'active' ? props.invitation.state.value.url : '',
);
const statusLabels = {
  get activated() {
    return translateUi('identityAccountActivated');
  },
  get blocked() {
    return translateUi('identityUserBlocked');
  },
  get missing() {
    return translateUi('identityInvitationNotCreated');
  },
  get used() {
    return translateUi('identityInvitationUsed');
  },
  get expired() {
    return translateUi('identityLinkExpired');
  },
  get unavailable() {
    return translateUi('identityALinkWasCreatedEarlierRefreshThe');
  },
};
const help = computed(() => {
  const value = props.invitation.state.value;
  if (!value) return translateUi('loading');
  return value.status === 'active'
    ? translateUi('identityValidUntilValue1', new Date(value.expiresAt).toLocaleString())
    : statusLabels[value.status];
});
</script>
<template>
  <div class="record-flow-field record-field-placement" data-presentation="column">
    <RecordFieldShell>
      <div class="record-field-heading">
        <span class="text-sm font-medium">{{ uiText('identityInvitationLink') }}</span>
      </div>
      <div class="record-control">
        <UInput
          :model-value="url ? '••••••••••••••••' : ''"
          :placeholder="help"
          :title="help"
          size="md"
          variant="none"
          readonly
          class="flex-1 min-w-0"
          :aria-label="uiText('identityInvitationLink')"
        />
        <CopyValueButton v-if="url" :value="url" :disabled="invitation.busy.value" always-visible />
        <UButton
          icon="i-tabler-refresh"
          color="neutral"
          variant="link"
          size="xs"
          :loading="invitation.busy.value"
          :disabled="!invitation.canRenew.value"
          :aria-label="uiText('identityRefreshInvitation')"
          @click="invitation.renew"
        />
      </div>
    </RecordFieldShell>
    <ErrorState v-if="invitation.error.value" :error="invitation.error.value" />
  </div>
</template>
