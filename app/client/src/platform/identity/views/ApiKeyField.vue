<script setup lang="ts">
import UInput from '@nuxt/ui/components/Input.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import CopyValueButton from '@core/ui/CopyValueButton.vue';
import RecordFieldShell from '@core/ui/RecordFieldShell.vue';
import { useLabels } from '@core/i18n/use-labels';
import type { Integration } from '../application/integrations-api';
defineProps<{ integration: Integration; token?: string; editable?: boolean; busy?: boolean }>();
const emit = defineEmits<{ rotate: []; revoke: [] }>();
const labels = useLabels();
</script>
<template>
  <div class="record-flow-field record-field-placement" data-presentation="column">
    <RecordFieldShell>
      <div class="record-field-heading">
        <span class="text-sm font-medium">{{ labels.t('apiKey') }}</span>
      </div>
      <div class="record-control">
        <UInput
          :model-value="token ?? (integration.key ? `${integration.key.prefix}…` : '')"
          :placeholder="labels.t('apiKeyRevoked')"
          :aria-label="labels.t('apiKey')"
          size="md"
          variant="none"
          readonly
          autocomplete="off"
          class="flex-1 min-w-0"
        />
        <CopyValueButton v-if="token" :value="token" :disabled="busy" />
        <UButton
          v-if="editable"
          icon="i-tabler-refresh"
          color="neutral"
          variant="link"
          size="xs"
          :disabled="busy || Boolean(integration.user.values['blockedAt'])"
          :aria-label="labels.t('apiKeyRotate')"
          @click="emit('rotate')"
        />
        <UButton
          v-if="editable && integration.key && !integration.key.revokedAt"
          icon="i-tabler-ban"
          color="neutral"
          variant="link"
          size="xs"
          :disabled="busy"
          :aria-label="labels.t('apiKeyRevoke')"
          @click="emit('revoke')"
        />
      </div>
    </RecordFieldShell>
    <p class="text-xs text-muted">
      {{
        labels.t(
          token
            ? 'apiKeyOnce'
            : integration.key && !integration.key.revokedAt
              ? 'apiKeyActive'
              : 'apiKeyRevoked',
        )
      }}
    </p>
  </div>
</template>
