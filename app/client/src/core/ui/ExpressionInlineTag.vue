<script setup lang="ts">
import { TagsInputItem, TagsInputItemText, TagsInputRoot } from 'reka-ui';
import { tv } from '@nuxt/ui/utils/tv';
import inputTagsTheme from '#build/ui/input-tags';
import { fieldFocusClasses } from '@core/fields/field-theme';

defineProps<{ label: string; title?: string; editable?: boolean }>();
// The compact native item fits a single editor line at both field sizes.
const ui = tv(inputTagsTheme)({ size: 'sm' });
</script>

<template>
  <!-- The expression document owns editing. Use the same item primitives as InputTags
       without adding a separate text input or delete action inside each inline node. -->
  <TagsInputRoot
    as="span"
    :model-value="[label]"
    class="inline-flex min-w-0 max-w-full align-middle"
  >
    <TagsInputItem
      as="span"
      :value="label"
      :title="editable ? undefined : (title ?? label)"
      data-slot="item"
      :class="ui.item({ class: ['min-w-0 max-w-full', editable && 'cursor-grab'] })"
      :draggable="editable || undefined"
      :data-drag-handle="editable ? '' : undefined"
    >
      <button
        v-if="editable"
        type="button"
        :title="title ?? label"
        :class="['min-w-0 truncate', fieldFocusClasses.button]"
        aria-keyshortcuts="Backspace Delete"
      >
        <TagsInputItemText data-slot="itemText" :class="ui.itemText()" />
      </button>
      <TagsInputItemText
        v-else
        data-slot="itemText"
        :class="ui.itemText({ class: 'min-w-0 truncate' })"
      />
    </TagsInputItem>
  </TagsInputRoot>
</template>
