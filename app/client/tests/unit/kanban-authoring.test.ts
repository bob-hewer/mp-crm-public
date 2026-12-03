// @vitest-environment happy-dom
import { ref } from 'vue';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { flushPromises, mount } from '@vue/test-utils';
import { expect, it, vi } from 'vitest';
import KanbanLayoutColumns from '@platform/configuration/views/KanbanLayoutColumns.vue';
import type { ConfigurationBundle } from '@platform/configuration/application/contracts';
import RecordViewSettingsDialog from '@platform/configuration/views/RecordViewSettingsDialog.vue';
import { bundle, object } from './fixtures';
const configuration = vi.hoisted(() => ({ draft: vi.fn() }));
vi.mock('@platform/configuration/application/use-configuration-draft', () => ({
  useConfigurationDraft: configuration.draft,
}));
it.each([
  { shared: false, side: 'left' as const },
  { shared: true, side: 'right' as const },
])(
  'inserts a CRM column on the $side in its canonical option source (shared catalog: $shared)',
  async ({ shared, side }) => {
    const id = crypto.randomUUID();
    const original = {
      id: crypto.randomUUID(),
      key: 'draft',
      label: 'Черновик',
      order: 0,
      active: true,
    };
    const field = {
      type: 'enum',
      config: shared
        ? { optionSource: { kind: 'catalog', catalogId: id } }
        : { options: [original] },
    };
    const entity = {
      ...bundle.entities[0]!,
      fields: { status: field },
      ui: {
        recordViews: { kanban: { enabled: true, statusField: 'status', columnOptions: ['draft'] } },
      },
    };
    const source: ConfigurationBundle = {
      ...bundle,
      formatVersion: 2,
      pipelines: undefined,
      entities: [entity],
      catalogs: shared
        ? [{ id, key: 'statuses', label: 'Статусы', active: true, items: [original] }]
        : [],
    };
    const wrapper = mount(KanbanLayoutColumns, {
      props: { entity, bundle: source, columnPosition: { anchor: 'draft', side } },
      global: {
        stubs: {
          UButton: { template: '<button><slot/></button>' },
          UInput: {
            props: ['modelValue'],
            template: `<input :value="modelValue" @input="$emit('update:modelValue',$event.target.value)" />`,
          },
          USelect: true,
          AppIcon: true,
        },
      },
    });
    await wrapper.get('input').setValue('На проверке');
    await wrapper.get('form').trigger('submit');
    const [next] = wrapper.emitted<[ConfigurationBundle]>('change')![0]!;
    const options = shared
      ? next.catalogs?.[0]?.items
      : next.entities[0]?.fields.status?.config?.options;
    expect(options).toEqual([
      original,
      expect.objectContaining({ label: 'На проверке', order: 1 }),
    ]);
    const option = (options as { key: string }[])[1]!;
    expect(next.entities[0]?.ui?.recordViews?.kanban).toMatchObject({
      columnOptions: side === 'left' ? [option.key, 'draft'] : ['draft', option.key],
    });
    if (shared) expect(next.entities[0]?.fields.status).toEqual(field);
    expect(entity.ui.recordViews.kanban.columnOptions).toEqual(['draft']);
    wrapper.unmount();
  },
);

it('persists a dropped CRM column against the captured revision and keeps hidden options hidden', async () => {
  const entity = {
    ...bundle.entities[0]!,
    fields: { status: { type: 'enum', config: { options: ['one', 'two', 'hidden'] } } },
    ui: {
      recordViews: {
        kanban: { enabled: true, statusField: 'status', columnOptions: ['one', 'two'] },
      },
    },
  };
  const save = vi.fn(async () => true);
  configuration.draft.mockReturnValue({
    bundle: ref({ ...bundle, entities: [entity] }),
    revision: ref('revision-one'),
    save,
    loaded: { error: ref(null) },
    saveError: ref(null),
  });
  const wrapper = mount(RecordViewSettingsDialog, {
    props: {
      metadata: { ...object(), key: entity.key },
      view: 'kanban',
      section: 'columns',
      columnMove: { source: 'one', target: 'two' },
    },
    global: {
      plugins: [[VueQueryPlugin, { queryClient: new QueryClient() }]],
      stubs: { UModal: true },
    },
  });
  await flushPromises();
  expect(save).toHaveBeenCalledWith(
    expect.objectContaining({
      entities: [
        expect.objectContaining({
          ui: {
            recordViews: {
              kanban: { enabled: true, statusField: 'status', columnOptions: ['two', 'one'] },
            },
          },
        }),
      ],
    }),
    'revision-one',
    { restoreOnFailure: true },
  );
  expect(wrapper.emitted('close')).toHaveLength(1);
  wrapper.unmount();
});

it.each(['table', 'kanban'] as const)(
  'publishes field layout edits for the chosen %s view only on save',
  async (view) => {
    const entity = bundle.entities[0]!;
    const save = vi.fn(async () => false);
    configuration.draft.mockReturnValue({
      bundle: ref(bundle),
      revision: ref('before'),
      save,
      loaded: { error: ref(null) },
      saveError: ref(null),
    });
    const wrapper = mount(RecordViewSettingsDialog, {
      props: { metadata: { ...object(), key: entity.key }, view, section: 'displayFields' },
      global: {
        plugins: [[VueQueryPlugin, { queryClient: new QueryClient() }]],
        stubs: {
          UModal: { template: '<div><slot name="body"/><slot name="footer"/></div>' },
          DisplayLayoutFields: true,
          UButton: { template: '<button><slot/></button>' },
        },
      },
    });
    const editor = wrapper.getComponent({ name: 'DisplayLayoutFields' });
    const kind = view === 'table' ? 'list' : 'kanban';
    expect(editor.props('kind')).toBe(kind);
    const updated: ConfigurationBundle = {
      ...bundle,
      layouts: [
        ...bundle.layouts.filter((item) => item.kind !== kind || item.entity !== entity.key),
        { formatVersion: 3, kind, entity: entity.key, fields: ['name'] },
      ],
    };
    editor.vm.$emit('change', updated);
    await flushPromises();
    expect(save).not.toHaveBeenCalled();
    const submit = wrapper.findAll('button').find((button) => button.text() === 'Сохранить')!;
    await submit.trigger('click');
    await flushPromises();
    expect(save).toHaveBeenCalledWith(updated, 'before', { restoreOnFailure: true });
    expect(wrapper.emitted('close')).toBeUndefined();
    save.mockResolvedValue(true);
    await submit.trigger('click');
    await flushPromises();
    expect(wrapper.emitted('close')).toHaveLength(1);
    wrapper.unmount();
  },
);
