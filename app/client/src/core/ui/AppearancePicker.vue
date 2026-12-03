<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import UFieldGroup from '@nuxt/ui/components/FieldGroup.vue';
import IconPicker from './IconPicker.vue';
import ColorPicker from './ColorPicker.vue';
const uiText = useUiText();
withDefaults(defineProps<{ icon?: string; color?: string; disabled?: boolean }>(), {
  icon: 'object',
  color: '#18181b',
  disabled: false,
});
const emit = defineEmits<{
  'update:icon': [value: string];
  'update:color': [value: string];
}>();
</script>

<template>
  <UFieldGroup size="md" role="group" :aria-label="uiText('iconAndColor')">
    <IconPicker
      :model-value="icon"
      :disabled="disabled"
      @update:model-value="emit('update:icon', $event)"
    />
    <ColorPicker
      :model-value="color"
      :disabled="disabled"
      @update:model-value="emit('update:color', $event)"
    />
  </UFieldGroup>
</template>
