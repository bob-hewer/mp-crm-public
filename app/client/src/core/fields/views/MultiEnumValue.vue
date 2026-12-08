<script setup lang="ts">
import { computed, inject } from 'vue';
import { collectionPreviewContext } from '@core/ui/collection-preview-context';
import type { FieldDescriptor } from '@core/metadata/contracts';
import { useLabels } from '@core/i18n/use-labels';
import { enumOptions } from '../handlers/enum-handler';
import UInputTags from '@nuxt/ui/components/InputTags.vue';
import { vTagRows } from '../native-tag-rows';
import type { FieldSize } from '../field-theme';

const props = defineProps<{
  field: FieldDescriptor;
  objectKey?: string;
  value: unknown;
  text: string;
  size?: FieldSize;
}>();
const preview = inject(collectionPreviewContext, undefined);
const { enumLabel } = useLabels();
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
  <UInputTags
    v-if="selected.length"
    v-tag-rows="{ total: selected.length, limit: preview?.limit.value, disabled: true }"
    :model-value="selected"
    :display-value="(option) => enumLabel(objectKey, field.key, option.key, option.label)"
    :size="size ?? 'sm'"
    variant="none"
    disabled
    :ui="{ input: 'hidden', itemDelete: 'hidden' }"
  />
  <span v-else>{{ text }}</span>
</template>
