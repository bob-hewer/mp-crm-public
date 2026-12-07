// @vitest-environment happy-dom
import { afterEach, expect, it } from 'vitest';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { flushPromises, mount } from '@vue/test-utils';
import TableColoringSettingsDialog from '@platform/configuration/views/TableColoringSettingsDialog.vue';
import type { IHttpClient } from '@core/http/i-http-client';
import { ConfigurationApi } from '@platform/configuration/application/configuration-api';
import { configurationPort } from '@platform/configuration/ports';
import { object } from './fixtures';

let dispose: (() => void) | undefined;
afterEach(() => dispose?.());

it('opens and saves table colors without reading or invalidating the complete configuration', async () => {
  const metadata = object();
  const before = { revision: 'old', coloring: { mode: 'field', field: 'status' } };
  const after = { revision: 'new', coloring: null, changed: true };
  const calls: Parameters<IHttpClient['request']>[] = [];
  const api = new ConfigurationApi({
    async request(path, decoder, options) {
      calls.push([path, decoder, options]);
      return decoder.parse(options?.method === 'PUT' ? after : before);
    },
  });
  const cache = new QueryClient();
  const configurationKey = ['configuration', 'export'];
  const pageKey = ['records', metadata.key, 'page'];
  cache.setQueryData(configurationKey, { revision: 'old' });
  cache.setQueryData(pageKey, { items: [] });
  const wrapper = mount(TableColoringSettingsDialog, {
    props: { metadata, mode: 'field' },
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: { [configurationPort as symbol]: { api } },
      stubs: {
        UModal: { template: '<div><slot name="body"/><slot name="footer"/></div>' },
        UButton: { template: '<button><slot/></button>' },
        ColoringEditor: true,
        LoadingState: true,
      },
    },
  });
  dispose = () => {
    wrapper.unmount();
    cache.clear();
  };
  await flushPromises();
  const editor = wrapper.getComponent({ name: 'ColoringEditor' });
  expect(editor.props('modelValue')).toEqual(before.coloring);
  editor.vm.$emit('update:modelValue', undefined);
  await wrapper.findAll('button').at(-1)!.trigger('click');
  await flushPromises();

  const path = `/api/admin/configuration/objects/${metadata.key}/table-coloring`;
  expect(calls.map(([url, , options]) => [url, options?.method, options?.body])).toEqual([
    [path, undefined, undefined],
    [path, 'PUT', { expectedRevision: 'old', coloring: null }],
  ]);
  expect(cache.getQueryState(configurationKey)?.isInvalidated).toBe(false);
  expect(cache.getQueryState(pageKey)?.isInvalidated).toBe(false);
  expect(wrapper.emitted('close')).toHaveLength(1);
});
