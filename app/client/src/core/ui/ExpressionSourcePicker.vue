<script setup lang="ts">
import { ref } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import UPopover from '@nuxt/ui/components/Popover.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import ExpressionSourceList from './ExpressionSourceList.vue';
import { useUiText } from '@core/i18n/ui-text';
defineProps<{
  items: readonly { label: string; value: string }[];
  modelValue?: string;
  placeholder?: string;
}>();
const emit = defineEmits<{ 'update:modelValue': [value: string] }>();
const open = ref(false);
const search = ref('');
const t = useUiText();
function select(item: { value: string }) {
  open.value = false;
  emit('update:modelValue', item.value);
}
</script>
<template>
  <UPopover
    v-model:open="open"
    :ui="{ content: 'w-80 max-w-[calc(100vw-2rem)]' }"
    @update:open="search = ''"
  >
    <UButton
      type="button"
      color="neutral"
      variant="outline"
      trailing-icon="i-tabler-chevron-down"
      class="w-full justify-between text-left"
      :aria-label="placeholder"
    >
      {{ items.find((item) => item.value === modelValue)?.label ?? (modelValue || placeholder) }}
    </UButton>
    <template #content>
      <div class="grid gap-1 p-2">
        <UInput
          v-model="search"
          icon="i-tabler-search"
          :aria-label="t('automationsSearchFieldsOrResults')"
          :placeholder="t('automationsFindAFieldOrStep')"
        />
        <ExpressionSourceList :items="items" :search="search" @select="select" />
      </div>
    </template>
  </UPopover>
</template>
