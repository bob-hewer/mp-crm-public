<script setup lang="ts">
import { NodeViewWrapper, nodeViewProps } from '@tiptap/vue-3';
import UBadge from '@nuxt/ui/components/Badge.vue';
import { FieldGroupReset } from '@nuxt/ui/composables/useFieldGroup';
import { fieldFocusClasses } from '@core/fields/field-theme';

const props = defineProps(nodeViewProps);

function edit() {
  const position = props.getPos();
  if (position !== undefined) props.extension.options['onEdit'](position);
}
function remove(event: KeyboardEvent) {
  if (event.key !== 'Backspace' && event.key !== 'Delete') return;
  event.preventDefault();
  event.stopPropagation();
  props.deleteNode();
  props.editor.view.focus();
}
</script>

<template>
  <NodeViewWrapper
    as="span"
    class="expression-inline-tag inline-flex max-w-full select-none align-baseline"
    data-type="expressionToken"
    contenteditable="false"
  >
    <FieldGroupReset>
      <UBadge
        as="button"
        type="button"
        color="primary"
        variant="subtle"
        :size="extension.options['badgeSize']()"
        :label="String(node.attrs['label'])"
        :title="node.attrs['title'] ?? node.attrs['label']"
        :class="['min-w-0 max-w-full cursor-grab rounded-full py-0', fieldFocusClasses.button]"
        :ui="{ label: 'truncate' }"
        aria-keyshortcuts="Backspace Delete"
        draggable="true"
        data-drag-handle
        @click="edit"
        @keydown="remove"
      />
    </FieldGroupReset>
  </NodeViewWrapper>
</template>
