<script setup lang="ts">
import UButton from '@nuxt/ui/components/Button.vue';
import { computed, inject } from 'vue';
import { useFieldGroup } from '@nuxt/ui/composables/useFieldGroup';
import { fieldSegmentContext } from './field-segment-context';

withDefaults(defineProps<{ label: string; icon?: string; title?: string; active?: boolean }>(), {
  icon: 'i-tabler-list-search',
});
const invalid = inject(fieldSegmentContext, undefined);
const { orientation } = useFieldGroup({});
const native = computed(() => Boolean(orientation.value));
</script>

<template>
  <UButton
    type="button"
    :color="native && invalid ? 'error' : native && active ? 'primary' : 'neutral'"
    :variant="native ? 'outline' : 'ghost'"
    :icon="icon"
    square
    class="field-segment-button self-stretch shrink-0"
    :aria-label="label"
    :title="title ?? label"
  />
</template>
