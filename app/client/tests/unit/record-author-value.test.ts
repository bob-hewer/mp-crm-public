// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { defineComponent, h, ref } from 'vue';
import { createRouter, createMemoryHistory } from 'vue-router';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import RecordAuthorValue from '@core/records/views/RecordAuthorValue.vue';
import PreviewFieldValue from '@core/forms/PreviewFieldValue.vue';
import { field } from './fixtures';
import { RecordsApi } from '@core/records/records-api';
import { recordsPort } from '@core/runtime/ports';
import { collaborationPort } from '@core/collaboration/api';
import { viewActivity } from '@core/runtime/view-activity';
import { invalidateRecords } from '@core/query/invalidation';

function router() {
  return createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: { template: '<div />' } },
      { name: 'user-detail', path: '/users/:userId', component: { template: '<div />' } },
    ],
  });
}
const author = '00000000-0000-4000-8000-000000000001';
describe('audit author labels', () => {
  it('keeps an allowed author readable when the other audit field is withheld', async () => {
    const api = new RecordsApi({
      async request(_path, decoder) {
        return decoder.parse({
          updatedBy: { id: author, label: 'Allowed Author', readable: false },
        });
      },
    });
    const cache = new QueryClient();
    const wrapper = mount(RecordAuthorValue, {
      props: { value: author, objectKey: 'Task', recordId: 'task-id' },
      global: {
        plugins: [router(), [VueQueryPlugin, { queryClient: cache }]],
        provide: {
          [recordsPort as symbol]: api,
          [collaborationPort as symbol]: { content: vi.fn() },
        },
      },
    });
    await flushPromises();
    expect(wrapper.get('input').element.value).toBe('Allowed Author');
    expect(wrapper.get('input').element.disabled).toBe(true);
    wrapper.unmount();
    cache.clear();
  });
  it.each(['createdBy', '$createdBy'])(
    'renders %s through the bounded record author projection',
    async (key) => {
      const api = {
        authors: vi.fn().mockResolvedValue({
          createdBy: { id: author, label: 'Audit Author', readable: false },
          updatedBy: null,
        }),
      };
      const cache = new QueryClient();
      const wrapper = mount(PreviewFieldValue, {
        props: {
          field: field(key, 'short_text', {
            storage: 'envelope',
            config: { referenceTarget: 'User' },
          }),
          value: author,
          objectKey: 'Task',
          recordId: 'task-id',
        },
        global: {
          plugins: [router(), [VueQueryPlugin, { queryClient: cache }]],
          provide: {
            [recordsPort as symbol]: api,
            [collaborationPort as symbol]: { content: vi.fn() },
          },
          stubs: { FieldValue: { props: ['value'], template: '<span>{{value}}</span>' } },
        },
      });
      await flushPromises();
      expect(wrapper.get('input').element.value).toBe('Audit Author');
      expect(api.authors).toHaveBeenCalledWith('Task', 'task-id', expect.any(AbortSignal));
      expect(wrapper.html()).not.toContain(author);
      wrapper.unmount();
      cache.clear();
    },
  );
  it('shows a virtual author avatar without opening the human User card', async () => {
    const api = new RecordsApi({
      async request(_path, decoder) {
        return decoder.parse({
          createdBy: {
            id: author,
            label: 'System',
            readable: true,
            virtual: true,
            avatar: `/api/iam/integrations/${author}/avatar.svg`,
          },
          updatedBy: null,
        });
      },
    });
    const cache = new QueryClient();
    const wrapper = mount(RecordAuthorValue, {
      props: { value: author, objectKey: 'Task', recordId: 'task-id' },
      global: {
        plugins: [router(), [VueQueryPlugin, { queryClient: cache }]],
        provide: {
          [collaborationPort as symbol]: { content: vi.fn() },
          [recordsPort as symbol]: api,
        },
      },
    });
    await flushPromises();
    expect(wrapper.text()).toBe('System');
    expect(wrapper.find('a').exists()).toBe(false);
    expect(wrapper.get('img').attributes('src')).toBe(`/api/iam/integrations/${author}/avatar.svg`);
    wrapper.unmount();
    cache.clear();
  });
  it('refreshes scoped author changes and suspends reads in a hidden view', async () => {
    const active = ref(true);
    const api = {
      authors: vi.fn().mockResolvedValue({
        createdBy: { id: author, label: 'Before', readable: false },
        updatedBy: null,
      }),
    };
    const cache = new QueryClient();
    const wrapper = mount(RecordAuthorValue, {
      props: { value: author, objectKey: 'Task', recordId: 'task-id' },
      global: {
        plugins: [router(), [VueQueryPlugin, { queryClient: cache }]],
        provide: {
          [collaborationPort as symbol]: { content: vi.fn() },
          [recordsPort as symbol]: api,
          [viewActivity as symbol]: () => active.value,
        },
      },
    });
    await flushPromises();
    expect(wrapper.get('input').element.value).toBe('Before');
    api.authors.mockResolvedValue({
      createdBy: { id: author, label: 'After', readable: false },
      updatedBy: null,
    });
    await invalidateRecords(cache, { Task: ['task-id'] });
    await flushPromises();
    expect(wrapper.get('input').element.value).toBe('After');
    active.value = false;
    await flushPromises();
    await invalidateRecords(cache, { User: [author] });
    expect(api.authors).toHaveBeenCalledTimes(2);
    active.value = true;
    await flushPromises();
    expect(api.authors).toHaveBeenCalledTimes(3);
    wrapper.unmount();
    cache.clear();
  });
  it.each([false, true])(
    'uses bounded record authors and honors User card readability %s',
    async (readable) => {
      const requests: string[] = [];
      const api = new RecordsApi({
        async request(path, decoder) {
          requests.push(path);
          expect(path).toBe('/api/records/Task/task-id/authors');
          return decoder.parse({
            createdBy: { id: author, label: 'Author Name', readable },
            updatedBy: { id: author, label: 'Author Name', readable },
          });
        },
      });
      const cache = new QueryClient();
      const wrapper = mount(
        defineComponent({
          render: () =>
            h('div', [
              h(RecordAuthorValue, { value: author, objectKey: 'Task', recordId: 'task-id' }),
              h(RecordAuthorValue, { value: author, objectKey: 'Task', recordId: 'task-id' }),
            ]),
        }),
        {
          global: {
            plugins: [router(), [VueQueryPlugin, { queryClient: cache }]],
            provide: {
              [collaborationPort as symbol]: { content: vi.fn() },
              [recordsPort as symbol]: api,
            },
          },
        },
      );
      await flushPromises();
      if (readable) expect(wrapper.text()).toContain('Author Name');
      else
        expect(wrapper.findAll('input').map((input) => input.element.value)).toEqual([
          'Author Name',
          'Author Name',
        ]);
      expect(wrapper.findAll('a')).toHaveLength(readable ? 2 : 0);
      expect(requests).toHaveLength(1);
      wrapper.unmount();
      cache.clear();
    },
  );

  it('resolves both authors through one shared label request without generic User reads', async () => {
    const requests: string[] = [];
    const api = new RecordsApi({
      async request(path, decoder, options) {
        requests.push(path);
        expect(path).toBe('/api/records/User/labels');
        expect(options?.body).toEqual({ ids: [author], limit: 50, offset: 0 });
        return decoder.parse({ items: [{ id: author, label: 'Local Admin' }] });
      },
    });
    const cache = new QueryClient();
    const wrapper = mount(
      defineComponent({
        render: () =>
          h('div', [
            h(RecordAuthorValue, { value: author }),
            h(RecordAuthorValue, { value: author }),
          ]),
      }),
      {
        global: {
          plugins: [router(), [VueQueryPlugin, { queryClient: cache }]],
          provide: {
            [collaborationPort as symbol]: { content: vi.fn() },
            [recordsPort as symbol]: api,
          },
        },
      },
    );
    await flushPromises();
    expect(wrapper.findAll('a').map((link) => link.text())).toEqual([
      'LALocal Admin',
      'LALocal Admin',
    ]);
    expect(wrapper.find('a').attributes('href')).toBe(`/users/${author}`);
    expect(wrapper.findAll('.record-image')).toHaveLength(2);
    expect(requests).toHaveLength(1);
    wrapper.unmount();
    cache.clear();
  });
  it('keeps the label while refreshing and renders denied or empty authors without loading flicker', async () => {
    const api = { labels: vi.fn().mockResolvedValue({ items: [{ id: author, label: 'Admin' }] }) };
    const cache = new QueryClient();
    const wrapper = mount(RecordAuthorValue, {
      props: { value: author },
      global: {
        plugins: [router(), [VueQueryPlugin, { queryClient: cache }]],
        provide: {
          [collaborationPort as symbol]: { content: vi.fn() },
          [recordsPort as symbol]: api,
        },
      },
    });
    await flushPromises();
    let rejectRefresh: (error: Error) => void = () => {};
    api.labels.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectRefresh = reject;
        }),
    );
    const refreshing = cache.invalidateQueries({ queryKey: ['records'] });
    await flushPromises();
    expect(wrapper.text()).toBe('ADAdmin');
    rejectRefresh(new Error('AUTHORIZATION_DENIED'));
    await refreshing;
    api.labels.mockRejectedValue(new Error('AUTHORIZATION_DENIED'));
    await flushPromises();
    expect(wrapper.text()).toBe('');
    expect(wrapper.find('a').exists()).toBe(false);
    expect(wrapper.get('input').element.value).toBe('');
    await wrapper.setProps({ value: '00000000-0000-4000-8000-000000000002' });
    await flushPromises();
    expect(wrapper.text()).toBe('');
    expect(wrapper.find('a').exists()).toBe(false);
    expect(api.labels).toHaveBeenCalledTimes(3);
    await wrapper.setProps({ value: null });
    await flushPromises();
    expect(wrapper.text()).toBe('');
    expect(wrapper.get('input').element.value).toBe('');
    expect(api.labels).toHaveBeenCalledTimes(3);
    wrapper.unmount();
    cache.clear();
  });
});
