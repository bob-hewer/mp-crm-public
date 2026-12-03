<script setup lang="ts">
import UModal from '@nuxt/ui/components/Modal.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import { useLabels } from '@core/i18n/use-labels';
import { computed } from 'vue';
const props = defineProps<{
  open: boolean;
  title: string;
  busy?: boolean;
  description?: string;
  destructive?: boolean;
  confirmLabel?: string;
  cancelLabel?: string;
}>();
const activated = computed<boolean>((before) => before || props.open);
const emit = defineEmits<{
  'update:open': [value: boolean];
  confirm: [];
}>();
const { t } = useLabels();
</script>
<template>
  <UModal
    v-if="activated"
    :open="open"
    :title="title"
    :dismissible="!busy"
    @update:open="emit('update:open', $event)"
  >
    <template #body>
      <slot>
        <p v-if="description" class="text-sm text-muted">{{ description }}</p>
      </slot>
    </template>
    <template #footer>
      <div class="ml-auto flex gap-2">
        <UButton
          color="neutral"
          variant="outline"
          :disabled="busy"
          @click="emit('update:open', false)"
          >{{ cancelLabel ?? t('cancel') }}</UButton
        >
        <UButton
          :color="destructive ? 'error' : 'primary'"
          :loading="busy"
          @click="emit('confirm')"
          >{{ confirmLabel ?? t('confirm') }}</UButton
        >
      </div>
    </template>
  </UModal>
</template>
