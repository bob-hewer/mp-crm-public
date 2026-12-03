import type { Completion } from '@codemirror/autocomplete';
import { h, render, type Component } from 'vue';
import IconLetterT from '@tabler/icons-vue/dist/esm/icons/IconLetterT.mjs';
import IconH1 from '@tabler/icons-vue/dist/esm/icons/IconH1.mjs';
import IconH2 from '@tabler/icons-vue/dist/esm/icons/IconH2.mjs';
import IconH3 from '@tabler/icons-vue/dist/esm/icons/IconH3.mjs';
import IconH4 from '@tabler/icons-vue/dist/esm/icons/IconH4.mjs';
import IconH5 from '@tabler/icons-vue/dist/esm/icons/IconH5.mjs';
import IconH6 from '@tabler/icons-vue/dist/esm/icons/IconH6.mjs';
import IconList from '@tabler/icons-vue/dist/esm/icons/IconList.mjs';
import IconListNumbers from '@tabler/icons-vue/dist/esm/icons/IconListNumbers.mjs';
import IconListCheck from '@tabler/icons-vue/dist/esm/icons/IconListCheck.mjs';
import IconBlockquote from '@tabler/icons-vue/dist/esm/icons/IconBlockquote.mjs';
import IconCode from '@tabler/icons-vue/dist/esm/icons/IconCode.mjs';
import IconSeparator from '@tabler/icons-vue/dist/esm/icons/IconSeparator.mjs';
import IconBold from '@tabler/icons-vue/dist/esm/icons/IconBold.mjs';
import IconItalic from '@tabler/icons-vue/dist/esm/icons/IconItalic.mjs';
import IconHighlight from '@tabler/icons-vue/dist/esm/icons/IconHighlight.mjs';
import IconStrikethrough from '@tabler/icons-vue/dist/esm/icons/IconStrikethrough.mjs';
import IconSquare from '@tabler/icons-vue/dist/esm/icons/IconSquare.mjs';
const icons: Record<string, Component> = {
  'i-tabler-letter-t': IconLetterT,
  'i-tabler-h-1': IconH1,
  'i-tabler-h-2': IconH2,
  'i-tabler-h-3': IconH3,
  'i-tabler-h-4': IconH4,
  'i-tabler-h-5': IconH5,
  'i-tabler-h-6': IconH6,
  'i-tabler-list': IconList,
  'i-tabler-list-numbers': IconListNumbers,
  'i-tabler-list-check': IconListCheck,
  'i-tabler-blockquote': IconBlockquote,
  'i-tabler-code': IconCode,
  'i-tabler-separator': IconSeparator,
  'i-tabler-bold': IconBold,
  'i-tabler-italic': IconItalic,
  'i-tabler-highlight': IconHighlight,
  'i-tabler-strikethrough': IconStrikethrough,
  'i-tabler-square': IconSquare,
};
export function commandIcon(option: Completion) {
  const host = document.createElement('span');
  const component = icons[option.type ?? ''] ?? IconLetterT;
  render(h(component, { size: 16, 'stroke-width': 1.6 }), host);
  const svg = host.firstElementChild!.cloneNode(true);
  render(null, host);
  host.append(svg);
  host.className = 'md-command-icon';
  host.setAttribute('aria-hidden', 'true');
  return host;
}
