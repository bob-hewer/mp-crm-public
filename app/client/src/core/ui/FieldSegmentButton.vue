<script setup lang="ts">
import UButton from '@nuxt/ui/components/Button.vue';
import { computed, inject } from 'vue';
import { useFieldGroup } from '@nuxt/ui/composables/useFieldGroup';
import { fieldSegmentContext } from './field-segment-context';

const props = withDefaults(
  defineProps<{ label: string; icon?: string; title?: string; active?: boolean }>(),
  {
    icon: 'i-tabler-list-search',
  },
);
const invalid = inject(fieldSegmentContext, undefined);
const { orientation } = useFieldGroup({});
const native = computed(() => Boolean(orientation.value));
const appearance = computed(() => {
  if (!native.value) return undefined;
  if (invalid?.value) return 'ring-error focus-visible:ring-error';
  return props.active ? 'bg-primary/10 text-primary hover:bg-primary/15' : undefined;
});
</script>

<template>
  <UButton
    type="button"
    :color="native && invalid ? 'error' : 'neutral'"
    :variant="native ? 'outline' : 'ghost'"
    :icon="icon"
    square
    class="field-segment-button self-stretch shrink-0"
    :class="appearance"
    :aria-label="label"
    :title="title ?? label"
  />
</template>
