// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { h } from 'vue';
import LayoutRenderer from '@core/layouts/LayoutRenderer.vue';
import { layoutFields, layoutSchema, type LayoutDocument } from '@core/layouts/contracts';
import { changeWidget } from '@core/layouts/widget-authoring';
import { migrateRecordLayout } from '@core/layouts/widget-layout';
import { field } from './fixtures';

vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({ t: (key: string) => key, field: (_object: string, key: string) => key }),
}));

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

function fields(enteredAt: string) {
  return [
    field('name', 'short_text', { required: true }),
    field('manualDate', 'datetime', { required: true, editability: 'read_only' }),
    field(enteredAt, 'datetime', {
      required: true,
      editability: 'read_only',
      configuredEditability: 'read_only',
      writable: false,
      uiEditable: false,
      inlineEditable: false,
      api: { read: true, write: false },
      config: { pipelineRole: 'enteredAt' },
    }),
  ];
}

function render(enteredAt: string, layout?: LayoutDocument) {
  const wrapper = mount(LayoutRenderer, {
    props: { objectKey: 'WorkItem', fields: fields(enteredAt), layout },
    slots: {
      default: ({ field }: { field: { key: string } }) =>
        h('output', { 'data-field': field.key }, field.key),
    },
  });
  cleanups.push(() => wrapper.unmount());
  return wrapper;
}

describe.each(['stageEnteredAt', 'statusChangedAt'])('pipeline entry layout: %s', (enteredAt) => {
  it('omits the managed timestamp from the fallback layout', () => {
    const wrapper = render(enteredAt);
    expect(wrapper.find(`[data-field="${enteredAt}"]`).exists()).toBe(false);
    expect(wrapper.find('[data-field="name"]').exists()).toBe(true);
    expect(wrapper.find('[data-field="manualDate"]').exists()).toBe(true);
  });

  it('renders an explicit placement and keeps it removed after editing and normalization', async () => {
    const explicit: LayoutDocument = {
      formatVersion: 4,
      entity: 'WorkItem',
      kind: 'detail',
      main: {
        id: 'main',
        kind: 'group',
        x: 0,
        y: 0,
        width: 12,
        height: 1,
        children: [
          { id: 'entry-time', kind: 'field', field: enteredAt, x: 0, y: 0, width: 12, height: 1 },
        ],
      },
      tabs: [{ id: 'details', widgets: [] }],
      startTab: 'details',
    };
    const wrapper = render(enteredAt, explicit);
    expect(wrapper.find(`[data-field="${enteredAt}"]`).exists()).toBe(true);

    const removed = changeWidget(explicit, 'entry-time');
    await wrapper.setProps({ layout: layoutSchema.parse(JSON.parse(JSON.stringify(removed))) });

    expect(wrapper.find(`[data-field="${enteredAt}"]`).exists()).toBe(false);
    expect(wrapper.find('[data-field="name"]').exists()).toBe(true);
    expect(wrapper.find('[data-field="manualDate"]').exists()).toBe(true);
  });

  it('does not add the timestamp during legacy migration but retains authored placements', () => {
    const legacy: LayoutDocument = {
      formatVersion: 3,
      entity: 'WorkItem',
      kind: 'detail',
      blocks: [],
      sidebar: ['name'],
    };
    const implicit = migrateRecordLayout(legacy, [], fields(enteredAt));
    expect(layoutFields(implicit)).toEqual(['name', 'manualDate']);

    const authored = { ...legacy, sidebar: ['name', enteredAt] };
    const explicit = migrateRecordLayout(authored, [authored], fields(enteredAt));
    expect(layoutFields(explicit)).toEqual(['name', enteredAt, 'manualDate']);
    expect(explicit.legacyLayouts).toEqual([authored]);
  });
});
