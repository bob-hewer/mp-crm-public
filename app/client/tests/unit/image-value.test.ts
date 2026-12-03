// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import ImageValue from '@core/fields/views/ImageValue.vue';
import { collaborationPort } from '@core/collaboration/api';

it('allocates no query for initials, loads a later image and releases it when cleared', async () => {
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const content = vi.fn(async () => new Blob(['image'], { type: 'image/png' }));
  const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:test-image');
  const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  const view = mount(ImageValue, {
    props: { value: null, objectKey: 'User', title: 'Local Admin' },
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: { [collaborationPort as symbol]: { content } },
    },
  });
  expect(view.text()).toBe('LA');
  expect(cache.getQueryCache().getAll()).toHaveLength(0);
  const id = 'd45da945-425d-4339-b2b6-59b9e9b96bd5';
  await view.setProps({
    value: {
      original: id,
      variants: { 64: id, 128: id, 256: id, 1024: id },
      crop: { x: 0, y: 0, size: 1 },
    },
  });
  await flushPromises();
  expect(view.get('img').attributes('src')).toBe('blob:test-image');
  expect(create).toHaveBeenCalledOnce();
  expect(content).toHaveBeenCalledOnce();
  const query = cache.getQueryCache().getAll()[0]!;
  expect(query.getObserversCount()).toBe(1);
  await view.setProps({ value: null });
  expect(query.getObserversCount()).toBe(0);
  expect(revoke).toHaveBeenCalledWith('blob:test-image');
  expect(view.text()).toBe('LA');
  await view.setProps({ title: 'Тест Тестов' });
  expect(view.text()).toBe('ТТ');
  view.unmount();
  cache.clear();
  create.mockRestore();
  revoke.mockRestore();
});
