<script setup lang="ts">
import UFormField from '@nuxt/ui/components/FormField.vue';
import { useUiText } from '@core/i18n/ui-text';
import { computed, ref } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import { useSession } from '@core/auth/use-session';
import { useLabels } from '@core/i18n/use-labels';
import type { WorkflowDefinition } from '../application/workflows-api';
const uiText = useUiText();
const props = defineProps<{ trigger: WorkflowDefinition['trigger']; workflowId: string }>();
const emit = defineEmits<{ change: [trigger: WorkflowDefinition['trigger']] }>();
const session = useSession();
const labels = useLabels();
const token = ref('');
const busy = ref(false);
const webhook = computed<Record<string, unknown>>(() => {
  const value = props.trigger.config['webhook'];
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
});
const url = computed(() => `${location.origin}/api/workflow-webhooks/${props.workflowId}`);
function update(key: string, value: unknown) {
  emit('change', {
    ...props.trigger,
    config: {
      ...props.trigger.config,
      webhook: { actorId: session.user.value?.id ?? '', ...webhook.value, [key]: value },
    },
  });
}
async function generate() {
  busy.value = true;
  try {
    const value = [...crypto.getRandomValues(new Uint8Array(32))]
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join('');
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
    update(
      'tokenHash',
      [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join(''),
    );
    token.value = value;
  } finally {
    busy.value = false;
  }
}
</script>
<template>
  <section class="mb-4 space-y-4 rounded-xl border border-default p-4">
    <p class="text-sm text-muted">{{ labels.t('workflowSystemExecutor') }}</p>
    <UFormField class="block text-sm" :label="uiText('automationsWebhookAddress')">
      <UInput readonly :model-value="url" class="mt-1 w-full" />
    </UFormField>
    <UButton variant="outline" :loading="busy" @click="generate">{{
      webhook['tokenHash']
        ? uiText('automationsReplaceWebhookToken')
        : uiText('automationsCreateWebhookToken')
    }}</UButton>
    <UFormField
      v-if="token"
      class="block text-sm"
      :label="uiText('automationsNewTokenCopyItBeforeClosingThe')"
    >
      <UInput readonly :model-value="token" class="mt-1 w-full font-mono" autocomplete="off" />
    </UFormField>
    <p v-else-if="webhook['tokenHash']" class="text-sm text-muted">
      {{ uiText('automationsTokenConfiguredItsOriginalValueIsNot') }}
    </p>
    <p class="text-sm text-muted">
      {{ uiText('automationsAfterPublishingSendAPOSTRequestWith') }}
    </p>
  </section>
</template>
