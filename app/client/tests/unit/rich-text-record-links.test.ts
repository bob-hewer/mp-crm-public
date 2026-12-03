// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { defineComponent, h } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import RichTextEditor from '@core/fields/views/RichTextEditor.vue';
import { createRichTextBlocks } from '@/bootstrap/rich-text';
import { richTextBlocksPort } from '@core/fields/rich-text-blocks';
import { metadataPort } from '@core/runtime/ports';
import { MetadataApi } from '@core/metadata/metadata-api';
import type { IHttpClient } from '@core/http/i-http-client';
import { field, object } from './fixtures';

const state = vi.hoisted(() => ({ insert: vi.fn(), run: vi.fn() }));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({ field: (_object: string, key: string) => key }),
}));
vi.mock('@nuxt/ui/components/Editor.vue', () => ({
  default: defineComponent({
    setup(_props, { slots }) {
      const chain = {
        focus: () => chain,
        insertContent: (value: unknown) => {
          state.insert(value);
          return chain;
        },
        run: state.run,
      };
      return () => h('div', slots.default?.({ editor: { chain: () => chain } }));
    },
  }),
}));
vi.mock('@nuxt/ui/components/EditorToolbar.vue', () => ({ default: { template: '<div />' } }));
vi.mock('@nuxt/ui/components/EditorDragHandle.vue', () => ({ default: { template: '<div />' } }));
vi.mock('@nuxt/ui/components/EditorSuggestionMenu.vue', () => ({
  default: { template: '<div />' },
}));
vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button><slot /></button>' },
}));
vi.mock('@nuxt/ui/components/Popover.vue', () => ({
  default: {
    props: ['open'],
    emits: ['update:open'],
    template:
      '<div><div @click="$emit(\'update:open\', !open)"><slot /></div><slot v-if="open" name="content" /></div>',
  },
}));
vi.mock('@nuxt/ui/components/Select.vue', () => ({
  default: {
    props: ['modelValue', 'items'],
    emits: ['update:modelValue'],
    template:
      '<select :value="modelValue" @change="$emit(\'update:modelValue\', $event.target.value)"><option value="">Select</option><option v-for="item in items" :value="item">{{ item }}</option></select>',
  },
}));
vi.mock('@core/ui/RecordPicker.vue', () => ({
  default: {
    props: ['objectKey'],
    emits: ['update:modelValue'],
    template:
      "<button data-record-picker @click=\"$emit('update:modelValue', { objectKey, id: '12345678-1234-4234-8234-123456789abc', label: 'Chosen record' })\">Choose record</button>",
  },
}));
let wrapper: VueWrapper | undefined;
let client: QueryClient | undefined;
afterEach(() => {
  wrapper?.unmount();
  client?.clear();
  vi.clearAllMocks();
});

describe('rich text record links', () => {
  it('queries permitted objects only when opened and inserts a routed text link for the selected record', async () => {
    const request = vi.fn();
    const http: IHttpClient = {
      async request(path, decoder) {
        request(path);
        return decoder.parse({
          objects: [
            object(),
            { ...object(), key: 'User', persistence: 'logical' },
            { ...object(), key: 'Hidden', actions: { read: false } },
          ],
          administrator: false,
          policyRevision: 1,
        });
      },
    };
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { name: 'records', path: '/records/:objectKey', component: { render: () => null } },
        {
          name: 'record-detail',
          path: '/records/:objectKey/:recordId',
          component: { template: '<div />' },
        },
      ],
    });
    await router.push('/records/WorkItem/current');
    await router.isReady();
    client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    wrapper = mount(RichTextEditor, {
      props: { input: '', field: field('description', 'rich_text'), objectKey: 'WorkItem' },
      global: {
        plugins: [router, [VueQueryPlugin, { queryClient: client }]],
        provide: {
          [richTextBlocksPort as symbol]: createRichTextBlocks(),
          [metadataPort as symbol]: new MetadataApi(http),
        },
      },
    });
    await flushPromises();
    expect(request).not.toHaveBeenCalled();
    await wrapper.get('button').trigger('click');
    await flushPromises();
    expect(request).toHaveBeenCalledExactlyOnceWith('/api/metadata/objects');
    expect(wrapper.findAll('option').map((item) => item.text())).toEqual(['Select', 'WorkItem']);
    await wrapper.get('select').setValue('WorkItem');
    await wrapper.get('[data-record-picker]').trigger('click');
    expect(state.insert).toHaveBeenCalledExactlyOnceWith({
      type: 'text',
      text: 'Chosen record',
      marks: [
        {
          type: 'link',
          attrs: {
            href: '/records/WorkItem?record=12345678-1234-4234-8234-123456789abc',
            target: '_self',
            rel: 'noopener noreferrer',
          },
        },
      ],
    });
    expect(state.run).toHaveBeenCalledOnce();
    expect(wrapper.find('select').exists()).toBe(false);
  });
});
