// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { ref } from 'vue';
import { createPinia } from 'pinia';
import { useNotificationHistory } from '@core/shell/ui-state';
import { createMemoryHistory, createRouter } from 'vue-router';
import LayoutEditor from '../../src/platform/configuration/views/LayoutEditor.vue';
import type {
  ConfigurationBundle,
  EntitySource,
} from '../../src/platform/configuration/application/contracts';
import { layoutFields } from '@core/layouts/contracts';
import { recordsPort } from '@core/runtime/ports';
vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button><slot /></button>' },
}));
vi.mock('@nuxt/ui/components/DropdownMenu.vue', () => ({
  default: {
    props: ['items'],
    template:
      '<div><slot/><button v-for="item in items" :disabled="item.disabled" @click="item.onSelect">{{ item.label }}</button></div>',
  },
}));
vi.mock('@nuxt/ui/components/Input.vue', () => ({ default: { template: '<input />' } }));
vi.mock('@core/ui/AppIcon.vue', () => ({ default: { template: '<i />' } }));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    locale: ref('ru'),
    t: (key: string) => key,
    field: (_object: string, key: string) => key,
  }),
}));
const entity: EntitySource = {
  formatVersion: 2,
  key: 'Item',
  titleField: 'name',
  fields: {
    name: { type: 'short_text', required: true },
    status: { type: 'short_text' },
    extra: { type: 'short_text' },
  },
};
const bundle: ConfigurationBundle = {
  formatVersion: 1,
  entities: [entity],
  navigation: [],
  translations: {},
  layouts: [
    { formatVersion: 3, entity: 'Item', kind: 'detail', sidebar: ['name'], blocks: [] },
    { formatVersion: 3, entity: 'Item', kind: 'mobile_detail', fields: ['status'] },
    { formatVersion: 3, entity: 'Item', kind: 'kanban', fields: ['status'] },
    { formatVersion: 3, entity: 'Item', kind: 'list', fields: ['name', 'status'] },
  ],
};
const wrappers: ReturnType<typeof mount>[] = [];
afterEach(() => {
  for (const wrapper of wrappers.splice(0)) wrapper.unmount();
});
function editor() {
  const wrapper = mount(LayoutEditor, { props: { entity, bundle } });
  wrappers.push(wrapper);
  return wrapper;
}
describe('the settings layout editor owns list and kanban only', () => {
  it('reorders board columns without changing the enum, card fields or transitions', async () => {
    const source: EntitySource = {
      ...entity,
      ui: { recordViews: { kanban: { enabled: true, statusField: 'status' } } },
      fields: {
        ...entity.fields,
        status: { type: 'enum', config: { options: ['demo', 'review'] } },
      },
    };
    const wrapper = mount(LayoutEditor, {
      props: { entity: source, bundle: { ...bundle, entities: [source] } },
    });
    wrappers.push(wrapper);
    await wrapper.findAll('nav button')[1]!.trigger('click');
    await wrapper.get('[aria-label="Переместить review выше"]').trigger('click');
    const changed = wrapper.emitted<[ConfigurationBundle]>('change')!.at(-1)![0];
    expect(changed.entities[0]?.ui?.recordViews?.['kanban']).toEqual({
      enabled: true,
      statusField: 'status',
      columnOptions: ['review', 'demo'],
    });
    expect(changed.entities[0]?.fields).toEqual(source.fields);
    expect(changed.layouts).toEqual(bundle.layouts);
  });
  it('excludes rich text from both palettes and historical placements', async () => {
    const source = { ...entity, fields: { ...entity.fields, body: { type: 'rich_text' } } };
    const wrapper = mount(LayoutEditor, {
      props: {
        entity: source,
        bundle: {
          ...bundle,
          layouts: [
            { formatVersion: 3, entity: 'Item', kind: 'list', fields: ['name', 'body'] },
            { formatVersion: 3, entity: 'Item', kind: 'kanban', fields: ['name', 'body'] },
          ],
        },
      },
    });
    wrappers.push(wrapper);
    expect(wrapper.find('[data-layout-drag-field="body"]').exists()).toBe(false);
    await wrapper.findAll('nav button')[1]!.trigger('click');
    expect(wrapper.find('[data-layout-drag-field="body"]').exists()).toBe(false);
    expect(wrapper.find('[data-layout-drag-field="name"]').exists()).toBe(true);
  });
  it('keeps the last kanban field through keyboard and button removal', async () => {
    const wrapper = editor();
    expect(wrapper.findAll('nav button').map((item) => item.text())).toEqual([
      'Таблица',
      'Карточка канбана',
    ]);
    await wrapper.findAll('nav button')[1]!.trigger('click');
    expect(
      wrapper
        .findAll('button')
        .find((item) => item.text() === 'Убрать из макета')!
        .attributes('disabled'),
    ).toBeDefined();
    await wrapper.get('[data-layout-drag-field="status"]').trigger('keydown', { key: ' ' });
    await wrapper.get('[data-layout-drop="remove"]').trigger('keydown', { key: 'Enter' });
    expect(wrapper.emitted('change')).toBeUndefined();
    expect(wrapper.get('[data-layout-drag-status]').text()).toBe('Перенос сюда запрещён');
  });
  it('reorders list fields through keyboard and leaves all card documents untouched', async () => {
    const wrapper = editor();
    await wrapper.get('[data-layout-drag-field="status"]').trigger('keydown', { key: ' ' });
    await wrapper.get('[data-layout-before="name"]').trigger('keydown', { key: 'Enter' });
    const changed = wrapper.emitted('change')?.[0]?.[0] as ConfigurationBundle;
    expect(layoutFields(changed.layouts.find((item) => item.kind === 'list')!)).toEqual([
      'status',
      'name',
    ]);
    expect(changed.layouts.filter((item) => item.kind !== 'list')).toEqual(
      bundle.layouts.filter((item) => item.kind !== 'list'),
    );
  });
  it('opens the first readable record with layout editing enabled, and explains an empty result', async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', component: { template: '<div />' } },
        {
          path: '/records/:objectKey/:recordId',
          name: 'record-detail',
          component: { template: '<div />' },
        },
      ],
    });
    await router.push('/');
    const page = vi.fn().mockResolvedValue({ items: [{ id: 'first-readable' }], total: 1 });
    const pinia = createPinia();
    const wrapper = mount(LayoutEditor, {
      props: { entity, bundle },
      global: { plugins: [router, pinia], provide: { [recordsPort as symbol]: { page } } },
    });
    wrappers.push(wrapper);
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Настроить макет карточек')!
      .trigger('click');
    await flushPromises();
    expect(page).toHaveBeenCalledWith('Item', { offset: 0, limit: 1, filters: [] });
    expect(router.currentRoute.value.params.recordId).toBe('first-readable');
    expect(router.currentRoute.value.query.customize).toBe('1');
    page.mockResolvedValue({ items: [], total: 0 });
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Настроить макет карточек')!
      .trigger('click');
    await flushPromises();
    expect(useNotificationHistory(pinia).entries[0]?.description).toContain(
      'Нет доступных записей',
    );
    expect(router.currentRoute.value.params.recordId).toBe('first-readable');
  });
});
