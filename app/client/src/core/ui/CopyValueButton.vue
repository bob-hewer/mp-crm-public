<script setup lang="ts">
import { refAutoReset } from '@vueuse/core';
import UButton from '@nuxt/ui/components/Button.vue';
import UTooltip from '@nuxt/ui/components/Tooltip.vue';
import { TooltipProvider } from 'reka-ui';
import type { FieldSize } from '@core/fields/field-theme';
import { useLabels } from '@core/i18n/use-labels';
import { useNotifications } from './use-notifications';

const props = defineProps<{
  value: string;
  disabled?: boolean;
  alwaysVisible?: boolean;
  size?: FieldSize;
}>();
const { t } = useLabels();
const notices = useNotifications();
const copied = refAutoReset(false, 1500);

async function copy() {
  try {
    await navigator.clipboard.writeText(props.value);
    copied.value = true;
  } catch (error) {
    notices.error(error);
  }
}
</script>

<template>
  <TooltipProvider>
    <UTooltip :content="{ side: 'right' }" :text="t(copied ? 'copied' : 'copy')">
      <UButton
        type="button"
        data-copy-value
        :data-copy-visible="alwaysVisible || undefined"
        :color="copied ? 'success' : 'neutral'"
        variant="link"
        :size="size ?? 'sm'"
        :disabled="disabled"
        :icon="copied ? 'i-tabler-copy-check' : 'i-tabler-copy'"
        :aria-label="t(copied ? 'copied' : 'copy')"
        @click.stop="copy"
      />
    </UTooltip>
  </TooltipProvider>
</template>
