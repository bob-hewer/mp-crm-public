<script setup lang="ts">
import { computed } from 'vue';
import type { FieldDescriptor } from '@core/metadata/contracts';
import { useLabels } from '@core/i18n/use-labels';
import { enumOptions } from '../handlers/enum-handler';
import OptionPill from '@core/ui/OptionPill.vue';

const props = defineProps<{
  field: FieldDescriptor;
  value: unknown;
  text: string;
  objectKey?: string;
}>();
const { enumLabel } = useLabels();
const option = computed(() =>
  typeof props.value === 'string'
    ? enumOptions(props.field.config).find((item) => item.key === props.value)
    : undefined,
);
</script>

<template>
  <OptionPill
    v-if="option"
    :label="enumLabel(objectKey, field.key, option.key, option.label)"
    :color="option.color"
    :icon="option.icon"
    :description="option.description"
  />
  <span v-else>{{ text }}</span>
</template>
