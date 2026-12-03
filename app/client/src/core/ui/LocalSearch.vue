<script setup lang="ts">
import { translateUi } from '@core/i18n/ui-text';

import { computed, nextTick, onMounted, ref } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import UInput from '@nuxt/ui/components/Input.vue';

const props = withDefaults(
  defineProps<{
    placeholder?: string;
    ariaLabel?: string;
    size?: 'sm' | 'md';
    disabled?: boolean;
    autofocus?: boolean;
    applied?: boolean;
  }>(),
  { size: 'sm' },
);
const model = defineModel<string>({ required: true });
const emit = defineEmits<{ clear: [] }>();
const root = ref<HTMLElement>();
const editing = ref(false);
const expanded = computed(() => editing.value || props.applied || Boolean(model.value));
const label = computed(() => props.ariaLabel || props.placeholder || translateUi('search'));

async function open() {
  editing.value = true;
  await nextTick();
  root.value?.querySelector('input')?.focus();
}
async function close() {
  model.value = '';
  emit('clear');
  editing.value = false;
  await nextTick();
  root.value?.querySelector('button')?.focus();
}
function focusout(event: FocusEvent) {
  // Opening replaces the focused trigger. Chromium dispatches blur while Vue
  // removes that button, before focus moves to the mounted input.
  if (event.target instanceof HTMLButtonElement && editing.value && !event.relatedTarget) return;
  if (!root.value?.contains(event.relatedTarget as Node | null)) editing.value = false;
}
onMounted(() => {
  if (props.autofocus) root.value?.querySelector('button')?.focus();
});
</script>

<template>
  <div
    ref="root"
    class="local-search"
    :class="{ 'local-search--expanded': expanded }"
    @focusout="focusout"
  >
    <template v-if="expanded">
      <UInput
        v-model="model"
        type="search"
        icon="i-tabler-search"
        :size="size"
        :disabled="disabled"
        :aria-label="label"
        :placeholder="placeholder || label"
        class="min-w-0 flex-1"
        @focus="editing = true"
        @keydown.esc.stop.prevent="close"
      />
      <slot />
    </template>
    <UButton
      v-else
      type="button"
      icon="i-tabler-search"
      color="neutral"
      variant="ghost"
      :size="size"
      :disabled="disabled"
      :aria-label="label"
      :title="label"
      :aria-expanded="false"
      @click.stop="open"
    />
  </div>
</template>

<style scoped>
.local-search {
  display: inline-flex;
  align-items: center;
  gap: 0.5rem;
  justify-self: start;
  flex: 0 1 auto;
  width: 2rem;
  min-width: 0;
  max-width: 100%;
  transition: width 220ms ease;
}
.local-search--expanded {
  width: min(17.5rem, 65vw);
}
@media (prefers-reduced-motion: reduce) {
  .local-search {
    transition: none;
  }
}
</style>
