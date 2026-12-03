<script setup lang="ts">
import { translateUi, useUiText } from '@core/i18n/ui-text';
import ErrorState from '@core/ui/ErrorState.vue';
import { ref } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import UInput from '@nuxt/ui/components/Input.vue';
const uiText = useUiText();
const props = defineProps<{ url: string; expiresAt: string; purpose?: 'password_reset' }>();
defineEmits<{ done: [] }>();
const copied = ref(false);
const error = ref('');
async function copy() {
  error.value = '';
  try {
    await navigator.clipboard.writeText(props.url);
    copied.value = true;
  } catch {
    error.value = translateUi('identityCouldNotCopyTheLinkSelectIt');
  }
}
</script>
<template>
  <div class="space-y-4" role="status">
    <h3 class="font-semibold">
      {{ purpose ? uiText('identityPasswordResetLinkReady') : uiText('identityUserInvited') }}
    </h3>
    <p>{{ uiText('identityGiveTheUserThisSingleUseLink') }}</p>
    <UInput
      :model-value="url"
      readonly
      :aria-label="purpose ? uiText('identityPasswordResetLink') : uiText('identityInvitationLink')"
      class="w-full"
    />
    <p class="text-sm text-muted">
      {{ uiText('identityValidUntil') }} {{ new Date(expiresAt).toLocaleString() }}
    </p>
    <ErrorState v-if="error" :error="error" />
    <div class="flex gap-2 justify-end">
      <UButton color="neutral" variant="outline" icon="i-tabler-copy" @click="copy">
        {{ copied ? uiText('copied') : uiText('identityCopyLink') }}
      </UButton>
      <UButton @click="$emit('done')">{{ uiText('completed') }}</UButton>
    </div>
  </div>
</template>
