// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia } from 'pinia';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { ref } from 'vue';
import RecordLayoutAuthoring from '@platform/configuration/views/RecordLayoutAuthoring.vue';
import { ConfigurationDraftState } from '@platform/configuration/application/configuration-draft-state';
import type { ConfigurationBundle } from '@platform/configuration/application/contracts';
import { configurationPort } from '@platform/configuration/ports';
import { layoutSchema, type LayoutDocument } from '@core/layouts/contracts';
import ConfirmDialog from '@core/ui/ConfirmDialog.vue';
import { metadataPort } from '@core/runtime/ports';
import { field, object } from './fixtures';
import { migrateRecordLayout } from '@core/layouts/widget-layout';
import { selectCardVariant, updateCardVariant } from '@core/layouts/card-layout';
import type { LayoutWidget } from '@core/layouts/widget-contracts';

vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (key: string) => key,
    entity: (key: string) => key,
    field: (_object: string, key: string) => key,
    locale: ref('en'),
    timeZone: ref('UTC'),
  }),
}));
vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button><slot /></button>' },
}));
vi.mock('@nuxt/ui/components/Icon.vue', () => ({ default: { template: '<span />' } }));

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

it('places fields in the chosen section and retains a valid saved layout after deleting the old start section', async () => {
  const metadata = object([field('name'), field('notes'), field('detail')]);
  const source: LayoutDocument = {
    formatVersion: 4,
    entity: metadata.key,
    kind: 'detail',
    main: { id: 'main', kind: 'group', x: 0, y: 0, width: 12, height: 2, children: [] },
    startTab: 'first',
    tabs: [
      {
        id: 'first',
        title: 'First section',
        widgets: [{ id: 'notes', kind: 'field', field: 'notes', x: 3, y: 4, width: 4, height: 2 }],
      },
      { id: 'second', title: 'Second section', widgets: [] },
    ],
  };
  const publishedSource = migrateRecordLayout(source, [], metadata.fields);
  const bundle: ConfigurationBundle = {
    formatVersion: 1,
    entities: [
      {
        formatVersion: 2,
        key: metadata.key,
        titleField: 'name',
        fields: {
          name: { type: 'short_text' },
          notes: { type: 'short_text' },
          detail: { type: 'short_text' },
        },
      },
    ],
    layouts: [publishedSource],
    navigation: [],
    translations: {},
  };
  const state = new ConfigurationDraftState();
  state.replace('r1', bundle);
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = mount(RecordLayoutAuthoring, {
    props: {
      metadata,
      layout: publishedSource,
      activeSection: 'first',
    },
    global: {
      plugins: [createPinia(), [VueQueryPlugin, { queryClient: cache }]],
      provide: {
        [metadataPort as symbol]: { catalogue: async () => ({ objects: [] }) },
        [configurationPort as symbol]: {
          draft: state,
          api: {
            export: async () => ({ revision: 'r1', bundle }),
            editor: async () => ({ types: [], derivedTypes: [], envelopeFields: {} }),
          },
        },
      },
      stubs: {
        Teleport: true,
        UModal: {
          props: ['open'],
          template: '<div v-if="open"><slot name="body" /><slot name="footer" /></div>',
        },
        FieldDialog: true,
        ConfirmDialog: true,
        ContextConfigurationDialog: true,
        RelatedViewSettings: true,
        AnalyticsWidgetSettings: true,
      },
    },
  });
  cleanups.push(() => {
    wrapper.unmount();
    cache.clear();
  });
  await flushPromises();
  wrapper.vm.addWidget('second', 'field');
  await flushPromises();
  await wrapper
    .findAll('button')
    .find((button) => button.text() === 'notes')!
    .trigger('click');
  const placed = wrapper.emitted<[LayoutDocument]>('update:layout')!.at(-1)![0];
  expect(placed.tabs![0]).toEqual(publishedSource.tabs![0]);
  expect(placed.tabs![1]!.widgets).toEqual([
    expect.objectContaining({ kind: 'field', field: 'notes', x: 0, y: 0 }),
  ]);
  expect(layoutSchema.safeParse(placed).success).toBe(true);
  const invalid = layoutSchema.parse(placed);
  const cell = invalid.tabs![1]!.widgets[0]!;
  invalid.tabs![1]!.widgets.push({ ...cell, id: 'duplicate' });
  invalid.tabs![1]!.rows![0]!.widgetIds.push('duplicate');
  expect(layoutSchema.safeParse(invalid).success).toBe(false);
  expect(placed.startTab).toBe('first');
  expect(wrapper.emitted('update:activeSection')).toEqual([['second']]);
  await wrapper.setProps({ layout: placed, activeSection: 'second' });
  wrapper.vm.addTab();
  const extended = wrapper.emitted<[LayoutDocument]>('update:layout')!.at(-1)![0];
  expect(extended.tabs!.slice(0, 2)).toEqual(placed.tabs);
  expect(extended.tabs![2]).toMatchObject({ titleKey: 'layoutsNewSection', widgets: [] });
  expect(extended.tabs![2]!.title).toBeUndefined();
  expect(extended.startTab).toBe('first');
  await wrapper.setProps({ layout: extended });
  wrapper.vm.removeTab('first');
  await flushPromises();
  wrapper.getComponent(ConfirmDialog).vm.$emit('confirm');
  const removed = wrapper.emitted<[LayoutDocument]>('update:layout')!.at(-1)![0];
  expect(removed.tabs![0]).toEqual(placed.tabs![1]);
  expect(removed.startTab).toBe('second');
  expect(layoutSchema.safeParse(removed).success).toBe(true);
  await wrapper.setProps({ layout: removed });
  expect(state.session.value!.snapshot.layouts[0]).toEqual(removed);
  expect(state.session.value!.snapshot.entities[0]!.fields).toEqual(bundle.entities[0]!.fields);
  expect(source.tabs![0]!.widgets[0]).toEqual({
    id: 'notes',
    kind: 'field',
    field: 'notes',
    x: 3,
    y: 4,
    width: 4,
    height: 2,
  });
});

it.each(['standard', 'full'] as const)(
  'saves the %s list template onto the canonical layout without changing the other variant',
  async (variant) => {
    const placement = (key: string): LayoutWidget => ({
      id: key,
      kind: 'field',
      field: key,
      x: 0,
      y: key === 'secret' ? 1 : 0,
      width: 12,
      height: 1,
    });
    const keys = [
      'name',
      'standardBase',
      'standardList',
      'fullBase',
      'fullList',
      'visible',
      'secret',
    ];
    const metadata = object(keys.filter((key) => key !== 'secret').map((key) => field(key)));
    metadata.key = 'Task';
    const canonical = migrateRecordLayout(
      {
        formatVersion: 4,
        entity: metadata.key,
        kind: 'detail',
        main: {
          id: 'main',
          kind: 'group',
          x: 0,
          y: 0,
          width: 12,
          height: 1,
          children: [placement('standardBase')],
        },
        taskListTemplates: { inbox: [placement('standardList')] },
        tabs: [{ id: 'details', widgets: [placement('visible'), placement('secret')] }],
        startTab: 'details',
      },
      [],
      [],
    );
    canonical.taskFieldScopes = {};
    canonical.fullLayout!.main.children = [placement('fullBase')];
    canonical.fullLayout!.taskListTemplates = { inbox: [placement('fullList')] };
    canonical.miniTableDefaults = {
      standard: { columns: ['visible', 'secret'], widths: { visible: 160, secret: 320 } },
      full: { columns: ['secret', 'visible'], widths: { secret: 480, visible: 320 } },
    };
    canonical.miniTablePresets = {
      shared: {
        name: 'Shared tasks',
        columns: ['visible', 'secret'],
        widths: { visible: 160, secret: 480 },
      },
    };
    const projection = structuredClone(canonical);
    projection.miniTableDefaults = {
      standard: { columns: ['visible'], widths: { visible: 160 } },
      full: { columns: ['visible'], widths: { visible: 320 } },
    };
    projection.miniTablePresets = {
      shared: { name: 'Shared tasks', columns: ['visible'], widths: { visible: 160 } },
    };
    for (const selected of [projection, projection.fullLayout!]) {
      selected.main!.children = structuredClone(selected.taskListTemplates!.inbox!);
      delete selected.taskListTemplates;
      selected.tabs![0]!.widgets = selected.tabs![0]!.widgets.filter(
        (item) => item.field !== 'secret',
      );
      selected.tabs![0]!.rows!.forEach(
        (row) => (row.widgetIds = row.widgetIds.filter((id) => id !== 'secret')),
      );
    }
    const bundle: ConfigurationBundle = {
      formatVersion: 1,
      entities: [
        {
          formatVersion: 2,
          key: metadata.key,
          titleField: 'name',
          fields: Object.fromEntries(keys.map((key) => [key, { type: 'short_text' }])),
        },
      ],
      layouts: [canonical],
      navigation: [],
      translations: {},
    };
    const state = new ConfigurationDraftState();
    state.replace('r1', bundle);
    const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = mount(RecordLayoutAuthoring, {
      props: {
        metadata,
        layout: projection,
        variant,
        taskTemplate: 'inbox',
        baseLayout: canonical,
      },
      global: {
        plugins: [createPinia(), [VueQueryPlugin, { queryClient: cache }]],
        provide: {
          [metadataPort as symbol]: { catalogue: async () => ({ objects: [] }) },
          [configurationPort as symbol]: {
            draft: state,
            api: {
              export: async () => ({ revision: 'r1', bundle }),
              editor: async () => ({ types: [], derivedTypes: [], envelopeFields: {} }),
            },
          },
        },
        stubs: {
          Teleport: true,
          UModal: {
            props: ['open'],
            template: '<div v-if="open"><slot name="body" /><slot name="footer" /></div>',
          },
          FieldDialog: true,
          ConfirmDialog: true,
          ContextConfigurationDialog: true,
          RelatedViewSettings: true,
          AnalyticsWidgetSettings: true,
        },
      },
    });
    cleanups.push(() => {
      wrapper.unmount();
      cache.clear();
    });
    await flushPromises();
    const edited = selectCardVariant(projection, variant);
    edited.main!.children![0]!.title = 'Edited list field';
    await wrapper.setProps({ layout: updateCardVariant(projection, edited, variant) });
    await flushPromises();
    const saved = state.session.value!.snapshot.layouts[0]!;
    expect(saved.miniTableDefaults).toEqual(canonical.miniTableDefaults);
    expect(saved.miniTablePresets).toEqual(canonical.miniTablePresets);
    const other = variant === 'standard' ? 'full' : 'standard';
    expect(selectCardVariant(saved, other)).toEqual(selectCardVariant(canonical, other));
    expect(selectCardVariant(saved, variant).main!.children!.map((item) => item.field)).toEqual([
      `${variant}Base`,
    ]);
    expect(selectCardVariant(saved, variant).taskListTemplates!.inbox).toEqual([
      expect.objectContaining({ field: `${variant}List`, title: 'Edited list field' }),
    ]);
    expect(selectCardVariant(saved, variant).tabs![0]!.widgets.map((item) => item.field)).toEqual([
      'visible',
      'secret',
    ]);
    expect(layoutSchema.safeParse(saved).success).toBe(true);
  },
);
