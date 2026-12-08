// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DOMWrapper, flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { createMemoryHistory, createRouter } from 'vue-router';
import RecordFeed from '@core/collaboration/RecordFeed.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import EnumEditor from '@core/fields/views/EnumEditor.vue';
import { EnumHandler } from '@core/fields/handlers/enum-handler';
import { TemporalHandler } from '@core/fields/handlers/temporal-handler';
import {
  fieldsPort,
  recordsPort,
  sessionPort,
  metadataPort,
  relationsPort,
  filterBuilderViewPort,
  recordCreationViewPort,
} from '@core/runtime/ports';
import { RecordsApi } from '@core/records/records-api';
import { RelationsApi } from '@core/relations/relations-api';
import FilterBuilder from '@core/filters/FilterBuilder.vue';
import { recordsAffected } from '@core/query/record-scopes';
import type { FieldRuntime } from '@core/fields/contracts';
import { CollaborationApi, collaborationPort } from '@core/collaboration/api';
import type { IHttpClient } from '@core/http/i-http-client';
import { field, object } from './fixtures';

vi.mock('@core/collaboration/HistoryValue.vue', () => ({ default: { template: '<span />' } }));
vi.mock('@nuxt/ui/components/Modal.vue', () => ({
  default: {
    props: ['open'],
    template: '<div v-if="open"><slot name="body" /><slot name="footer" /></div>',
  },
}));
const state = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock('@core/ui/use-notifications', () => ({ useNotifications: () => ({ error: state.error }) }));
vi.mock('@core/i18n/use-labels', async () => {
  const { ref } = await import('vue');
  return {
    useLabels: () => ({
      locale: ref('ru'),
      timeZone: ref('UTC'),
      t: (key: string) => key,
      field: (_object: string, key: string) => key,
      entity: (key: string) => key,
      enumLabel: (_object: string, _field: string, key: string, label?: string) => label ?? key,
    }),
  };
});
let view: VueWrapper | undefined;
let client: QueryClient | undefined;
afterEach(() => {
  view?.unmount();
  client?.clear();
  state.error.mockClear();
});

describe('record feed with actual Nuxt UI selects', () => {
  it('reproduces the upstream error for an empty All option', async () => {
    const errors: unknown[] = [];
    view = mount(USelect, {
      attachTo: document.body,
      props: {
        items: [{ label: 'Все пользователи', value: '' }],
        modelValue: '',
        defaultOpen: true,
        portal: false,
      },
      global: { stubs: { UIcon: true }, config: { errorHandler: (error) => errors.push(error) } },
    });
    await flushPromises();
    expect(
      errors.some((error) => error instanceof Error && error.message.includes('empty string')),
    ).toBe(true);
  });
  it('mounts enabled Feed with the shared builder and actual Nuxt selects, then applies and clears a filter', async () => {
    const errors: unknown[] = [];
    const requests: string[] = [];
    const feedRequests = () => requests.filter((path) => path.startsWith('/api/collaboration/'));
    const labelRequests: unknown[] = [];
    const http: IHttpClient = {
      async request(path, decoder, options) {
        requests.push(path);
        if (path === '/api/records/User/labels') {
          labelRequests.push(options?.body);
          return decoder.parse({
            items: [{ id: '12345678-1234-4234-8234-123456789abc', label: 'Alice' }],
            total: 1,
          });
        }
        if (!path.startsWith('/api/collaboration/')) throw new Error(`Unexpected endpoint ${path}`);
        return decoder.parse({
          items: [],
          nextCursor: null,
          authors: [{ id: '12345678-1234-4234-8234-123456789abc', label: 'Alice' }],
        });
      },
    };
    client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/', component: { template: '<div />' } }],
    });
    await router.push('/');
    const runtime: FieldRuntime = {
      resolve: (field) => ({
        handler: field.type === 'datetime' ? new TemporalHandler('datetime') : new EnumHandler(),
        read: {},
        edit: field.type === 'enum' ? EnumEditor : { template: '<input />' },
      }),
    };
    view = mount(RecordFeed, {
      attachTo: document.body,
      props: {
        objectKey: 'Test',
        recordId: 'record-1',
        metadata: {
          ...object([field('name', 'short_text', { showInFeed: true })]),
          feedEnabled: true,
        },
      },
      global: {
        plugins: [router, [VueQueryPlugin, { queryClient: client }]],
        provide: {
          [collaborationPort as symbol]: new CollaborationApi(http),
          [fieldsPort as symbol]: runtime,
          [recordsPort as symbol]: new RecordsApi(http),
          [relationsPort as symbol]: new RelationsApi(http),
          [metadataPort as symbol]: { object: async () => ({ ...object(), key: 'User' }) },
          [filterBuilderViewPort as symbol]: FilterBuilder,
          [recordCreationViewPort as symbol]: { resolve: () => undefined },
          [sessionPort as symbol]: { coordinator: { current: () => undefined } },
        },
        config: { errorHandler: (error) => errors.push(error) },
        stubs: { UIcon: true },
      },
    });
    await flushPromises();
    expect(errors).toEqual([]);
    await view.get('button').trigger('click');
    await view
      .findAll('button')
      .find((button) => button.text() === 'Добавить условие')
      ?.trigger('click');
    await view.get('input[role="combobox"]').trigger('focus');
    await flushPromises();
    await expect.poll(() => labelRequests).toContainEqual({ search: '', offset: 0, limit: 20 });
    const candidatesKey = client
      .getQueryCache()
      .getAll()
      .find((query) => query.queryKey[1] === 'relation-candidates')?.queryKey;
    if (!candidatesKey) throw new Error('Missing candidate dataset');
    expect(candidatesKey.at(-1)).toBe('labels');
    expect(recordsAffected(candidatesKey, { User: null })).toBe(true);
    const aliceOption = (scope: string) =>
      Array.from(document.querySelectorAll<HTMLElement>(`${scope} [role="option"]`)).find(
        (option) =>
          option.querySelector('[data-slot="itemLabel"]')?.textContent?.trim() === 'Alice',
      );
    await expect.poll(() => aliceOption('[role="listbox"]')).toBeDefined();
    aliceOption('[role="listbox"]')!.click();
    await flushPromises();
    const mounted = view;
    const authorValue = () =>
      mounted.get<HTMLInputElement>('.collection-editor__row input').element.value;
    expect(authorValue()).toBe('Alice');
    expect(view.find('.collection-editor__row a').exists()).toBe(false);
    await view.get('.collection-editor__row input').trigger('focus');
    await view.get('button[aria-label="unlink: Alice"]').trigger('click');
    await view.get('button[aria-label="choose"]').trigger('click');
    await flushPromises();
    expect(requests).toContain('/api/records/User/labels');
    expect(requests).not.toContain('/api/records/User/query');
    expect(requests.some((path) => path.startsWith('/api/relations/'))).toBe(false);
    expect(view.findAll('button').filter((button) => button.text() === 'filters')).toHaveLength(1);
    await expect.poll(() => aliceOption('[role="dialog"]')).toBeDefined();
    aliceOption('[role="dialog"]')!.click();
    await flushPromises();
    await view
      .findAll('button')
      .find((button) => button.text() === 'apply')
      ?.trigger('click');
    await expect
      .poll(() => feedRequests().at(-1))
      .toContain('author_id=12345678-1234-4234-8234-123456789abc');
    await view.get('button').trigger('click');
    await flushPromises();
    expect(authorValue()).toBe('Alice');
    await view
      .findAll('button')
      .find((button) => button.text() === 'clear')
      ?.trigger('click');
    await view
      .findAll('button')
      .find((button) => button.text() === 'Добавить условие')
      ?.trigger('click');
    await view.get('button[aria-label="field"]').trigger('click');
    const body = new DOMWrapper(document.body);
    const eventType = '[role="menuitem"]:has([data-source="eventType"])';
    await expect.poll(() => body.find(eventType).exists()).toBe(true);
    await body.get(eventType).trigger('click');
    const operator = view.getComponent(USelect);
    const value = view.getComponent({ name: 'SelectMenu' });
    expect(view.text()).not.toContain('Блок И');
    expect(view.findAll('[aria-label="Удалить условие или блок"]')).toHaveLength(1);
    for (const select of [operator, value]) {
      await select.get('[role="combobox"]').trigger('keydown', { key: 'ArrowDown' });
      await flushPromises();
      expect(errors).toEqual([]);
      expect(document.querySelectorAll('[role="option"]').length).toBeGreaterThan(0);
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await flushPromises();
    }
    expect(feedRequests()).toHaveLength(2);
    value.vm.$emit('update:modelValue', 'record.update');
    await flushPromises();
    await view
      .findAll('button')
      .find((button) => button.text() === 'apply')
      ?.trigger('click');
    expect(state.error).not.toHaveBeenCalled();
    await expect.poll(() => feedRequests().at(-1)).toContain('event_type=record.update');
    await view.get('button').trigger('click');
    await view
      .findAll('button')
      .find((button) => button.text() === 'clear')
      ?.trigger('click');
    await view
      .findAll('button')
      .find((button) => button.text() === 'apply')
      ?.trigger('click');
    await expect.poll(() => feedRequests().at(-1)).toBe('/api/collaboration/Test/record-1/feed?');
    expect(errors).toEqual([]);
  });
});
