// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { ref } from 'vue';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import UCheckbox from '@nuxt/ui/components/Checkbox.vue';
import PermissionScope from '@core/ui/PermissionScope.vue';
import EntityEditor from '@platform/configuration/views/EntityEditor.vue';
import ObjectAccessEditor from '@platform/configuration/views/ObjectAccessEditor.vue';
import { configurationPort } from '@platform/configuration/ports';
import type { ConfigurationBundle } from '@platform/configuration/application/contracts';

vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    locale: ref('ru'),
    t: (key: string) => key,
    entity: (key: string) => key,
    field: (_object: string, key: string) => key,
  }),
}));
vi.mock('@platform/configuration/application/use-configuration-draft', () => ({
  useConfigurationDraft: () => ({ revision: ref('r1'), capabilities: { data: ref(undefined) } }),
}));
vi.mock('@core/ui/use-notifications', () => ({
  useNotifications: () => ({ success: vi.fn(), error: vi.fn() }),
}));
vi.mock('@nuxt/ui/components/Tabs.vue', () => ({
  default: {
    props: ['items'],
    emits: ['update:modelValue'],
    template:
      '<nav><button v-for="item in items" @click="$emit(\'update:modelValue\', item.value)">{{item.value}}</button></nav>',
  },
}));

const wrappers: VueWrapper[] = [];
const caches: QueryClient[] = [];
afterEach(() => {
  wrappers.splice(0).forEach((wrapper) => wrapper.unmount());
  caches.splice(0).forEach((cache) => cache.clear());
});

function source(): ConfigurationBundle {
  return {
    formatVersion: 1,
    entities: [
      {
        formatVersion: 2,
        key: 'Contact',
        persistence: 'physical',
        titleField: 'name',
        fields: { name: { type: 'short_text', required: true } },
      },
      {
        formatVersion: 2,
        key: 'User',
        persistence: 'system',
        titleField: 'username',
        fields: { username: { type: 'short_text' } },
      },
    ],
    layouts: [],
    navigation: null,
    translations: { ru: { common: {}, entities: {} } },
  };
}

async function editor(bundle = source()) {
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  caches.push(cache);
  const wrapper = mount(EntityEditor, {
    props: { entity: bundle.entities[0]!, bundle, types: [] },
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: {
        [configurationPort as symbol]: {
          access: {
            roles: async () => [{ id: 'role', label: 'Managers', disabled: false }],
            policy: async () => ({ policyRevision: 1, permissions: [] }),
            savePolicy: async () => ({ policyRevision: 2, changed: true }),
          },
        },
      },
      stubs: {
        UButton: { template: '<button><slot/></button>' },
        UCheckbox: true,
        UInput: true,
        USelect: true,
        AppearancePicker: true,
        ViewSettingsEditor: true,
        MetadataLifecycleActions: true,
        RelationsEditor: true,
        PipelineSettings: true,
        ConfirmDialog: true,
        FieldDialog: true,
      },
    },
  });
  wrappers.push(wrapper);
  await flushPromises();
  return wrapper;
}

it('enables ownership on the legacy Contact through the object setting in one save', async () => {
  const original = source();
  const wrapper = await editor(original);
  const setting = wrapper
    .findAllComponents(UCheckbox)
    .find((item) => Reflect.get(item.props(), 'label') === 'Ответственный');
  expect(
    setting,
    'The object setting must be available without editing configuration JSON',
  ).toBeDefined();
  setting!.vm.$emit('update:modelValue', true);
  await flushPromises();
  const saved = wrapper.emitted('save')?.[0]?.[0] as ConfigurationBundle;
  expect(saved.entities[0]).toMatchObject({
    fields: { assignee: { type: 'relation', storage: 'relation' } },
    relations: { assignee: { kind: 'many_to_one', sourceField: 'assignee', target: 'User' } },
    access: { ownerField: 'assignee' },
  });
  expect(saved.translations.ru?.entities.Contact?.fields.assignee).toBe('Ответственный');
  expect(original.entities[0]?.fields.assignee).toBeUndefined();
  expect(original.entities[0]?.access).toBeUndefined();
});

it('offers own and group scopes from the nested source mappings in the real access editor', async () => {
  const bundle = source();
  bundle.entities[0]!.access = { ownerField: 'assignee', groupField: 'team' };
  bundle.entities[0]!.fields.assignee = { type: 'relation', storage: 'relation' };
  bundle.entities[0]!.fields.team = { type: 'relation', storage: 'relation' };
  bundle.entities[0]!.relations = {
    assignee: { kind: 'many_to_one', sourceField: 'assignee', target: 'User' },
    team: { kind: 'many_to_one', sourceField: 'team', target: 'Group' },
  };
  bundle.entities.push({
    formatVersion: 2,
    key: 'Group',
    persistence: 'system',
    titleField: 'name',
    fields: { name: { type: 'short_text' } },
  });
  const wrapper = await editor(bundle);
  await wrapper
    .findAll('nav button')
    .find((button) => button.text() === 'access')!
    .trigger('click');
  await flushPromises();
  const scopes = wrapper.getComponent(ObjectAccessEditor).findAllComponents(PermissionScope);
  expect(scopes.length).toBeGreaterThan(0);
  expect(scopes[0]!.props('items').map((item) => item.value)).toEqual([
    'denied',
    'own',
    'group',
    'all',
  ]);
});
