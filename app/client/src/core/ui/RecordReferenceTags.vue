<script setup lang="ts" generic="T extends RecordSearchOption">
import { computed, nextTick, ref, shallowRef, watchEffect, type Directive } from 'vue';
import UInputTags from '@nuxt/ui/components/InputTags.vue';
import type { FieldSize, FieldVariant } from '@core/fields/field-theme';
import type { RecordSearchOption } from './record-picker';

defineOptions({ inheritAttrs: false });
const props = defineProps<{
  modelValue: T[];
  size: FieldSize;
  variant?: FieldVariant;
  disabled?: boolean;
}>();
const emit = defineEmits<{ 'update:modelValue': [items: T[]] }>();
defineSlots<{ 'item-text'?: (scope: { item: T }) => unknown }>();
const input = ref<{ inputRef?: HTMLInputElement }>();
const tagIds = shallowRef<string[]>([]);
function syncSelection() {
  tagIds.value = props.modelValue.map((tag) => tag.id);
}
watchEffect(syncSelection);
const tagById = computed(() => new Map(props.modelValue.map((tag) => [tag.id, tag])));
// Nuxt exposes the tag label slot but no per-item props. Keep its item and
// delete control, and apply the reference color and removal permission there.
const vTagItem: Directive<HTMLElement, { disabled: boolean; color?: string; row?: boolean }> = (
  label,
  { value },
) => {
  const item = label.closest<HTMLElement>('[data-slot=item]');
  if (!item) return;
  item.toggleAttribute('data-disabled', value.disabled);
  item.toggleAttribute('data-collection-row', Boolean(value.row));
  const remove = item.querySelector<HTMLButtonElement>('[data-slot=itemDelete]');
  if (remove) remove.disabled = value.disabled;
  if (value.color) item.style.setProperty('--reference-color', value.color);
  else item.style.removeProperty('--reference-color');
  item.toggleAttribute('data-reference-color', Boolean(value.color));
};
function tagLabel(id: string) {
  return tagById.value.get(id)?.label ?? '';
}
function removeTags(ids: string[]) {
  // A typed title is a search query. Only an authorized candidate can add a reference.
  if (props.disabled || ids.length >= props.modelValue.length) return;
  const kept = new Set(ids);
  const next = props.modelValue.filter((tag) => kept.has(tag.id) || tag.removable === false);
  if (next.length < props.modelValue.length) emit('update:modelValue', next);
  // Reka updates the native model immediately. A task may still require
  // confirmation, so restore the owner's selection if the removal was deferred.
  void nextTick(() => {
    if (ids.length !== props.modelValue.length) syncSelection();
  });
}
defineExpose({ inputRef: computed(() => input.value?.inputRef) });
</script>
<template>
  <UInputTags
    ref="input"
    v-bind="$attrs"
    :model-value="tagIds"
    :display-value="tagLabel"
    :delimiter="''"
    :size="size"
    :variant="variant ?? 'outline'"
    :disabled="disabled"
    :ui="{
      input: disabled ? 'hidden' : undefined,
      itemDelete: 'disabled:hidden',
    }"
    @update:model-value="removeTags"
  >
    <template #item-text="{ item: id }">
      <span
        v-if="tagById.has(id)"
        v-tag-item="{
          disabled: !!disabled || tagById.get(id)!.removable === false,
          color: tagById.get(id)!.color,
          row: tagById.get(id)!.collectionRow,
        }"
      >
        <slot name="item-text" :item="tagById.get(id)!">{{ tagLabel(id) }}</slot>
      </span>
    </template>
  </UInputTags>
</template>

<style scoped>
:deep([data-reference-color]) {
  --ui-bg-elevated: color-mix(in srgb, var(--reference-color) 18%, var(--ui-bg));
  --ui-bg-accented: color-mix(in srgb, var(--reference-color) 30%, var(--ui-bg));
  --ui-border-accented: color-mix(in srgb, var(--reference-color) 42%, var(--ui-border));
  --ui-text: color-mix(in srgb, var(--reference-color) 60%, var(--ui-text-highlighted));
}
</style>
