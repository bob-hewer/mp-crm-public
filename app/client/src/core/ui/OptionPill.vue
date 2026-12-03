<script setup lang="ts">
import { computed } from 'vue';
import UBadge from '@nuxt/ui/components/Badge.vue';
import AppIcon from './AppIcon.vue';

const props = withDefaults(
  defineProps<{
    label: string;
    color?: string;
    icon?: string;
    description?: string;
    removeLabel?: string;
    removeDisabled?: boolean;
  }>(),
  { color: '#64748b' },
);
const emit = defineEmits<{ remove: [] }>();

const style = computed<Record<string, string>>(() => ({
  '--pill-color': /^#[0-9a-f]{6}$/i.test(props.color) ? props.color : '#64748b',
  color: 'color-mix(in srgb, var(--pill-color) 66%, var(--ink))',
  backgroundColor: 'color-mix(in srgb, var(--pill-color) 15%, var(--surface))',
}));
</script>

<template>
  <UBadge
    color="neutral"
    variant="soft"
    size="sm"
    class="option-pill rounded-full"
    :class="{ 'option-pill--removable': removeLabel }"
    :style="style"
    :title="description"
  >
    <AppIcon v-if="icon" :name="icon" :size="13" />
    <span>{{ label }}</span>
    <button
      v-if="removeLabel"
      type="button"
      class="option-pill__remove"
      :disabled="removeDisabled"
      :aria-label="removeLabel"
      @click="emit('remove')"
    >
      <span aria-hidden="true">×</span>
    </button>
    <slot />
  </UBadge>
</template>
<style scoped>
.option-pill {
  --pill-height: 22px;
  font-size: 12px;
  line-height: 18px;
  min-height: var(--pill-height);
  padding: 1px 9px;
}
.option-pill--removable {
  padding-inline-end: 0;
}
.option-pill .option-pill__remove {
  display: grid;
  flex: 0 0 calc(var(--pill-height) - 2px);
  align-self: stretch;
  place-items: center;
  margin-inline-start: -3px;
  padding: 0;
  border-radius: 999px;
  font: inherit;
  line-height: 1;
}
.option-pill > span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
