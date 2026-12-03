<script setup lang="ts">
import { translateUi } from '@core/i18n/ui-text';

import { computed, ref } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import UPopover from '@nuxt/ui/components/Popover.vue';
import AppIcon from './AppIcon.vue';
import IconPalette from './IconPalette.vue';
import { normalizeIconId } from './icon-catalogue';

const props = withDefaults(
  defineProps<{ modelValue?: string; disabled?: boolean; label?: string }>(),
  { modelValue: 'object', disabled: false, label: translateUi('uiIcon') },
);
const emit = defineEmits<{ 'update:modelValue': [value: string] }>();
const open = ref(false);

const current = computed(() => normalizeIconId(props.modelValue));

function select(value: string) {
  emit('update:modelValue', value);
  open.value = false;
}
</script>

<template>
  <UPopover v-model:open="open" :content="{ align: 'start', side: 'bottom', sideOffset: 6 }">
    <UButton
      type="button"
      color="neutral"
      variant="outline"
      class="icon-picker__trigger size-8 p-0"
      :disabled="disabled"
      :aria-label="label"
    >
      <AppIcon :name="current" :size="18" />
    </UButton>

    <template #content>
      <div class="w-[22rem] p-3">
        <IconPalette :model-value="modelValue" autofocus @update:model-value="select" />
      </div>
    </template>
  </UPopover>
</template>
