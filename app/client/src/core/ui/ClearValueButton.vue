<script setup lang="ts">
import UButton from '@nuxt/ui/components/Button.vue';
import { useLabels } from '@core/i18n/use-labels';
defineProps<{ disabled?: boolean; label?: string }>();
const emit = defineEmits<{ clear: [] }>();
const labels = useLabels();
</script>

<template>
  <UButton
    data-clear-value
    type="button"
    color="neutral"
    variant="link"
    size="xs"
    icon="i-tabler-x"
    :disabled="disabled"
    :aria-label="label ?? labels.t('clear')"
    @pointerdown.prevent
    @click.stop="emit('clear')"
  />
</template>
