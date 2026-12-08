<script setup lang="ts">
import EnumSelection from './EnumSelection.vue';
import type { ControlProps } from './control-props';

defineOptions({ ownsFieldSegments: true });
const props = defineProps<ControlProps>();
const emit = defineEmits<{ change: [value: string | boolean]; activate: [] }>();
</script>

<template>
  <EnumSelection v-bind="props" @change="emit('change', $event)" @activate="emit('activate')">
    <template v-for="(_, name) in $slots" #[name]="scope"
      ><slot :name="name" v-bind="scope ?? {}"
    /></template>
  </EnumSelection>
</template>
