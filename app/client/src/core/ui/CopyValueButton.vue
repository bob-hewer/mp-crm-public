<script setup lang="ts">
import { ref } from 'vue';
import QuietButton from './QuietButton.vue';
import { useLabels } from '@core/i18n/use-labels';
import { useNotifications } from './use-notifications';

const props = defineProps<{ value: string; disabled?: boolean; alwaysVisible?: boolean }>();
const { t } = useLabels();
const notices = useNotifications();
const copied = ref(false);

async function copy() {
  try {
    await navigator.clipboard.writeText(props.value);
    copied.value = true;
    window.setTimeout(() => (copied.value = false), 1400);
  } catch (error) {
    notices.error(error);
  }
}
</script>

<template>
  <QuietButton
    data-copy-value
    :data-copy-visible="alwaysVisible || undefined"
    color="neutral"
    variant="link"
    size="xs"
    :disabled="disabled"
    :icon="copied ? 'i-tabler-check' : 'i-tabler-copy'"
    :aria-label="t(copied ? 'copied' : 'copy')"
    @click="copy"
  />
</template>
