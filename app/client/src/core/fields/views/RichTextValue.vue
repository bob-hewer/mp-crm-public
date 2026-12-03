<script setup lang="ts">
import { computed, h } from 'vue';
import theme from '#build/ui/editor';
import { tv } from '@nuxt/ui/utils/tv';
import { renderRichText } from '../rich-text-render';
import './rich-text-document.css';
import type { JSONContent } from '@tiptap/core';
import { richTextBlocksPort } from '../rich-text-blocks';
import { requireInjection } from '@core/runtime/injection';
import { sameValue } from '@core/records/value-equality';
const props = defineProps<{ value: unknown; text: string; control?: boolean }>();
const blocks = requireInjection(richTextBlocksPort);
const styles = tv({ extend: theme })();
const content = computed<JSONContent>((previous) => {
  const next = (props.value ?? { type: 'doc', content: [] }) as JSONContent;
  return previous && sameValue(previous, next) ? previous : next;
});
const Document = () =>
  h(
    'div',
    {
      class: [
        'tiptap',
        styles.base({ class: props.control ? 'min-h-8 py-1.5 px-2.5' : 'px-0 py-2 sm:px-0' }),
      ],
    },
    [renderRichText(content.value, blocks.readNodes)],
  );
</script>
<template>
  <div class="rich-text-document rich-text-document--read w-full"><Document /></div>
</template>
