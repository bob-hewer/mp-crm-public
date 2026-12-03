<script lang="ts">
import { tv } from '@nuxt/ui/utils/tv';
import buttonTheme from '#build/ui/button';
const theme = tv(buttonTheme);
const styles = new Map<string, ReturnType<typeof theme>>();
</script>
<script setup lang="ts">
import { computed, useSlots } from 'vue';
import AppIcon from './AppIcon.vue';

/** Native action trigger with the generated Nuxt theme; no router or form lifecycle. */
const props = withDefaults(
  defineProps<{
    color?: 'primary' | 'neutral';
    variant?: 'link' | 'ghost';
    size?: 'xs' | 'sm' | 'md';
    icon?: string;
    disabled?: boolean;
    class?: string | Record<string, boolean>;
  }>(),
  { color: 'primary', variant: 'link', size: 'md' },
);
const slots = useSlots();
const ui = computed(() => {
  const square = !slots.default;
  const key = `${props.color}:${props.variant}:${props.size}:${Boolean(props.icon)}:${square}`;
  let style = styles.get(key);
  if (!style) {
    style = theme({
      color: props.color,
      variant: props.variant,
      size: props.size,
      square,
      leading: Boolean(props.icon),
      active: false,
    });
    styles.set(key, style);
  }
  return style;
});
</script>
<template>
  <button
    type="button"
    data-slot="base"
    :disabled="disabled"
    :class="ui.base({ class: props.class })"
  >
    <AppIcon v-if="icon" :name="icon" data-slot="leadingIcon" :class="ui.leadingIcon()" />
    <slot />
  </button>
</template>
