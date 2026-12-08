<script setup lang="ts">
import { NodeViewWrapper, nodeViewProps } from '@tiptap/vue-3';
import ExpressionInlineTag from './ExpressionInlineTag.vue';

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
    class="expression-inline-tag inline-flex max-w-full select-none align-middle"
    data-type="expressionToken"
    contenteditable="false"
  >
    <ExpressionInlineTag
      editable
      :label="String(node.attrs['label'])"
      :title="node.attrs['title']"
      @click="edit"
      @keydown="remove"
    />
  </NodeViewWrapper>
</template>
