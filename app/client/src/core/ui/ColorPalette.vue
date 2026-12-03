<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { computed, ref, watch } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import UColorPicker from '@nuxt/ui/components/ColorPicker.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import { colorPalette } from './color-palette';
const uiText = useUiText();

const props = withDefaults(defineProps<{ modelValue?: string }>(), { modelValue: '#18181b' });
const emit = defineEmits<{
  'update:modelValue': [value: string];
  commit: [];
}>();
const customOpen = ref(false);
const draft = ref(props.modelValue);
const valid = computed(() => /^#[0-9a-f]{6}$/i.test(draft.value));

watch(
  () => props.modelValue,
  (value) => {
    draft.value = value;
  },
);

function select(value: string) {
  if (!/^#[0-9a-f]{6}$/i.test(value)) return;
  draft.value = value;
  emit('update:modelValue', value);
}

function commit(value: string) {
  select(value);
  emit('commit');
}
</script>

<template>
  <div>
    <div class="grid grid-cols-12 gap-1.5" role="group" :aria-label="uiText('color')">
      <UButton
        v-for="color in colorPalette"
        :key="color"
        type="button"
        color="neutral"
        variant="ghost"
        class="size-6 p-0"
        :aria-label="color"
        :aria-pressed="modelValue.toLowerCase() === color"
        @click="commit(color)"
      >
        <span
          class="size-5 rounded-sm ring-1 ring-black/10"
          :class="
            modelValue.toLowerCase() === color
              ? 'outline outline-2 outline-offset-1 outline-primary'
              : ''
          "
          :style="{ background: color }"
        />
      </UButton>
    </div>

    <UButton
      type="button"
      color="neutral"
      variant="ghost"
      size="sm"
      icon="i-tabler-plus"
      class="mt-3"
      :aria-expanded="customOpen"
      @click="customOpen = !customOpen"
    >
      {{ uiText('uiCustomColor') }}
    </UButton>

    <div v-if="customOpen" class="mt-3 border-t border-default pt-3">
      <UColorPicker
        v-model="draft"
        size="sm"
        class="w-full"
        @update:model-value="select(String($event))"
      />
      <div class="mt-3 flex gap-2">
        <UInput
          v-model="draft"
          maxlength="7"
          class="min-w-0 flex-1"
          @keydown.enter.prevent="valid && commit(draft)"
        />
        <UButton :disabled="!valid" @click="commit(draft)">{{ uiText('confirmColor') }}</UButton>
      </div>
    </div>
  </div>
</template>
