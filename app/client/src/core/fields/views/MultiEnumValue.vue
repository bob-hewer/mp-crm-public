<script setup lang="ts">
import { computed, inject } from 'vue';
import { collectionPreviewContext } from '@core/ui/collection-preview-context';
import type { FieldDescriptor } from '@core/metadata/contracts';
import { enumOptions } from '../handlers/enum-handler';
import OptionPill from '@core/ui/OptionPill.vue';

const props = defineProps<{
  field: FieldDescriptor;
  value: unknown;
  text: string;
}>();
const preview = inject(collectionPreviewContext, undefined);
const options = computed(() => enumOptions(props.field.config));
const selected = computed(() =>
  Array.isArray(props.value)
    ? props.value
        .filter((value): value is string => typeof value === 'string')
        .map((key) => options.value.find((option) => option.key === key) ?? { key, label: key })
    : [],
);
</script>

<template>
  <span v-if="selected.length" class="pill-list" data-collection-preview data-collection-wrap>
    <OptionPill
      v-for="(option, index) in selected"
      :key="option.key"
      data-collection-row
      v-show="preview?.limit.value === undefined || index < preview.limit.value"
      :label="option.label"
      :color="option.color"
      :icon="option.icon"
      :description="option.description"
    />
  </span>
  <span v-else>{{ text }}</span>
</template>
