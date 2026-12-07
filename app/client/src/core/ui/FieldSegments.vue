<script setup lang="ts">
import { computed, ref } from 'vue';
import UFieldGroup from '@nuxt/ui/components/FieldGroup.vue';
import { tv } from '@nuxt/ui/utils/tv';
import inputTheme from '#build/ui/input';
import { focusFieldControl } from './focus-field-control';

defineProps<{ invalid?: boolean; input?: boolean }>();
const group = ref<InstanceType<typeof UFieldGroup>>();
const element = computed<HTMLElement | undefined>(() => group.value?.$el);
const inputClasses = tv(inputTheme)({ size: 'md', variant: 'outline' }).base({
  class: 'p-0 space-x-0 transition-none',
});
defineExpose({ element });
</script>
<template>
  <UFieldGroup
    ref="group"
    class="field-segments"
    :class="{ 'field-segments--input': input }"
    :ui="{ base: input ? inputClasses : 'space-x-0' }"
    :data-field-segments-invalid="invalid ? '' : undefined"
    role="group"
    @click="focusFieldControl"
  >
    <div class="field-segments__value"><slot /></div>
    <slot name="actions" />
    <slot name="fx" />
  </UFieldGroup>
</template>
