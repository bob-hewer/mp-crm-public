import { h, type VNodeChild } from 'vue';
import type { JSONContent } from '@tiptap/core';

export type RichTextNodeRenderer = (node: JSONContent, children: VNodeChild[]) => VNodeChild;
export function safeRichTextLink(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const href = value.trim();
  if (/^(https?:|mailto:|tel:)/i.test(href) || /^(\/[^/]|#)/.test(href)) return href;
  return undefined;
}

/** Render trusted node types with escaped text, without creating an editor engine. */
export function renderRichText(
  value: JSONContent,
  custom: Readonly<Record<string, RichTextNodeRenderer>> = {},
): VNodeChild {
  const children = (value.content ?? []).map((node) => renderRichText(node, custom));
  if (value.type && custom[value.type]) return custom[value.type]!(value, children);
  if (value.type === 'text') {
    let content: VNodeChild = value.text ?? '';
    for (const mark of value.marks ?? []) {
      const tags: Record<string, string> = {
        bold: 'strong',
        italic: 'em',
        strike: 's',
        underline: 'u',
        code: 'code',
      };
      if (mark.type && tags[mark.type]) content = h(tags[mark.type]!, {}, [content]);
      else if (mark.type === 'link') {
        const href = safeRichTextLink(mark.attrs?.['href']);
        if (href)
          content = h(
            'a',
            {
              href,
              target: mark.attrs?.['target'] === '_self' ? '_self' : '_blank',
              rel: 'noopener noreferrer',
            },
            [content],
          );
      }
    }
    return content;
  }
  switch (value.type) {
    case 'doc':
      return children;
    case 'paragraph':
      return h('p', {}, children.length ? children : [h('br')]);
    case 'heading': {
      const level = Number(value.attrs?.['level']);
      return h(`h${Number.isInteger(level) && level >= 1 && level <= 6 ? level : 2}`, {}, children);
    }
    case 'bulletList':
      return h('ul', {}, children);
    case 'orderedList':
      return h('ol', { start: Number(value.attrs?.['start']) || 1 }, children);
    case 'listItem':
      return h('li', {}, children);
    case 'blockquote':
      return h('blockquote', {}, children);
    case 'codeBlock':
      return h('pre', {}, [h('code', {}, children)]);
    case 'hardBreak':
      return h('br');
    case 'horizontalRule':
      return h('hr');
    default:
      return children;
  }
}
