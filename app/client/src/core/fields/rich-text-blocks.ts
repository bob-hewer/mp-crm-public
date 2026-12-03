import type { AnyExtension } from '@tiptap/core';
import type { EditorSuggestionMenuItem } from '@nuxt/ui';
import type { InjectionKey } from 'vue';
import type { RichTextNodeRenderer } from './rich-text-render';

/** Bootstrap registers trusted extensions and their slash-menu entries together. */
export interface RichTextBlocks {
  extensions: AnyExtension[];
  suggestions: EditorSuggestionMenuItem[];
  readNodes?: Readonly<Record<string, RichTextNodeRenderer>>;
}
export const richTextBlocksPort = Symbol('Rich text blocks') as InjectionKey<RichTextBlocks>;
