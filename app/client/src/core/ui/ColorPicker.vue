<script setup lang="ts">
import { translateUi } from '@core/i18n/ui-text';

import { ref } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import UPopover from '@nuxt/ui/components/Popover.vue';
import ColorPalette from './ColorPalette.vue';

withDefaults(defineProps<{ modelValue?: string; disabled?: boolean; label?: string }>(), {
  modelValue: '#18181b',
  disabled: false,
  label: translateUi('color'),
});
const emit = defineEmits<{ 'update:modelValue': [value: string] }>();
const open = ref(false);

function select(value: string) {
  emit('update:modelValue', value);
}
</script>

<template>
  <UPopover v-model:open="open" :content="{ align: 'start', side: 'bottom', sideOffset: 6 }">
    <UButton
      type="button"
      color="neutral"
      variant="outline"
      class="color-picker__trigger size-8 p-1.5"
      :disabled="disabled"
      :aria-label="label"
    >
      <span class="size-4 rounded-sm ring-1 ring-black/10" :style="{ background: modelValue }" />
    </UButton>

    <template #content>
      <div class="w-[22rem] p-3">
        <ColorPalette
          :model-value="modelValue"
          @update:model-value="select"
          @commit="open = false"
        />
      </div>
    </template>
  </UPopover>
</template>
