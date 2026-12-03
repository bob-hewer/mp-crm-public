<script setup lang="ts">
import { ref } from 'vue';
import { useLabels } from '@core/i18n/use-labels';
import QuietButton from './QuietButton.vue';
const props = defineProps<{ code?: string; title: string; copy?: () => Promise<boolean> }>();
const copied = ref(false);
const { t } = useLabels();
async function handleCopy() {
  copied.value = (await props.copy?.()) === true;
}
</script>
<template>
  <span class="inline-flex max-w-full items-center gap-1.5">
    <span v-if="code" class="shrink-0 font-mono text-xs">[{{ code }}]</span>
    <span class="min-w-0 font-medium">{{ title }}</span>
    <QuietButton
      v-if="copy"
      color="neutral"
      variant="ghost"
      size="xs"
      :icon="copied ? 'i-tabler-check' : 'i-tabler-copy'"
      :aria-label="t(copied ? 'diagnosticsCopied' : 'copyDiagnostics')"
      class="shrink-0"
      @click.stop="handleCopy"
      @keydown.stop
    />
  </span>
</template>
