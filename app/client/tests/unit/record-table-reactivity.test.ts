// @vitest-environment happy-dom
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { shallowMount } from '@vue/test-utils';
import { defineComponent, h, nextTick, reactive, ref, type PropType } from 'vue';
import RecordTable from '@core/records/views/RecordTable.vue';
import RecordActionMenu from '@core/records/views/RecordActionMenu.vue';
import RecordDraftScope from '@core/forms/RecordDraftScope.vue';
import type { RecordEnvelope } from '@core/records/contracts';
import { field, object } from './fixtures';
beforeEach(() => vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1024));
afterEach(() => vi.restoreAllMocks());

vi.mock('@core/relations/use-relation-previews', () => ({ provideRelationPreviews: () => {} }));
const labels = vi.hoisted(() => ({ select: 'Select' }));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({ t: () => labels.select, field: (_object: string, key: string) => key }),
}));
const row = (id: string): RecordEnvelope => ({
  id,
  objectKey: 'WorkItem',
  version: 1,
  values: { name: id, note: 'note' },
  createdAt: '',
  updatedAt: '',
  createdBy: null,
  updatedBy: null,
  deletedAt: null,
});
const props = () => ({
  metadata: object([field('name'), field('note')]),
  layout: {
    formatVersion: 3 as const,
    entity: 'WorkItem',
    kind: 'list' as const,
    fields: ['name', 'note'],
  },
  records: [row('first'), row('second')],
});

const scrollAreaStubs = { ScrollAreaRoot: false, ScrollAreaViewport: false };
const draftScopeContract = {
  props: {
    record: { type: Object as PropType<RecordEnvelope>, required: true as const },
    metadata: Object,
    recover: Boolean,
  },
  emits: ['dirty', 'retained'],
};
const draftScopeStub = { ...draftScopeContract, template: '<slot />' };

it('forwards the removed row identity from the default action menu', async () => {
  const initial = props();
  const view = shallowMount(RecordTable, {
    props: initial,
    global: {
      renderStubDefaultSlot: true,
      stubs: { ...scrollAreaStubs, RecordDraftScope: draftScopeStub },
    },
  });
  try {
    view.findAllComponents(RecordActionMenu)[1]!.vm.$emit('removed');
    expect(view.emitted('removed')).toEqual([[initial.records[1]]]);
    expect(view.emitted('open')).toBeUndefined();
  } finally {
    view.unmount();
  }
});

it('does not rerender rows for container changes, but retains values, selection, sizing and labels', async () => {
  const renders = new Map<string, number>();
  const Draft = defineComponent({
    ...draftScopeContract,
    setup:
      (props, { slots }) =>
      () => {
        renders.set(props.record.id, (renders.get(props.record.id) ?? 0) + 1);
        return slots.default?.();
      },
  });
  const initial = props();
  const rows = reactive(initial.records);
  const view = shallowMount(RecordTable, {
    props: { ...initial, records: rows, selected: new Set<string>() },
    global: { renderStubDefaultSlot: true, stubs: { ...scrollAreaStubs, RecordDraftScope: Draft } },
  });
  try {
    await nextTick();
    const before = new Map(renders);
    await view.setProps({ pending: true });
    expect(renders).toEqual(before);
    await view.setProps({ columnKeys: ['name', 'note'] });
    expect(renders).toEqual(before);
    rows[0]!.values.name = 'in-place';
    await nextTick();
    expect(view.get('tbody').text()).toContain('in-place');
    const changed = [
      { ...rows[0]!, version: 2, values: { name: 'committed', note: 'changed' } },
      rows[1]!,
    ];
    await view.setProps({ records: changed });
    expect(view.get('tbody').text()).toContain('committed');
    expect(renders.get('second')).toBe(before.get('second'));
    await view.setProps({ selected: new Set(['second']) });
    const selections = view.findAll('tbody u-checkbox-stub');
    expect(selections[0]!.attributes('modelvalue')).toBe('false');
    expect(selections[1]!.attributes('modelvalue')).toBe('true');
    await view.setProps({ widths: { name: 320 } });
    expect(view.get('tbody [data-column-key="name"]').attributes('style')).toContain('320px');
    labels.select = 'Выбрать';
    await view.setProps({ pending: false });
    expect(view.get('tbody u-checkbox-stub').attributes('aria-label')).toBe('Выбрать');
    await view.setProps({ columnOrder: ['note', 'name'], rowHeight: 'large' });
    expect(
      view
        .findAll('tbody tr')[0]!
        .findAll('[data-column-key]')
        .map((cell) => cell.attributes('data-column-key')),
    ).toEqual(['note', 'name']);
  } finally {
    view.unmount();
    labels.select = 'Select';
  }
});

it('retains reactivity of custom cells rather than memoizing external slot content', async () => {
  const content = ref('before');
  const view = shallowMount(RecordTable, {
    props: props(),
    slots: { 'cell-note': () => h('span', content.value) },
    global: {
      renderStubDefaultSlot: true,
      stubs: { ...scrollAreaStubs, RecordDraftScope: draftScopeStub },
    },
  });
  try {
    expect(view.get('tbody').text()).toContain('before');
    content.value = 'after';
    await nextTick();
    expect(view.get('tbody').text()).toContain('after');
  } finally {
    view.unmount();
  }
});

it('bounds visited columns while retaining focused editors and keyboard access', async () => {
  const keys = ['name', 'one', 'two', 'three', 'four', 'five', 'six'];
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(300);
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(220);
  const geometry = vi
    .spyOn(HTMLElement.prototype, 'offsetLeft', 'get')
    .mockImplementation(function (this: HTMLElement) {
      return 60 + keys.indexOf(this.dataset['columnKey'] ?? '') * 220;
    });
  const initial = props();
  const view = shallowMount(RecordTable, {
    attachTo: document.body,
    props: {
      ...initial,
      metadata: object(keys.map((key) => field(key))),
      layout: { ...initial.layout, fields: keys },
    },
    global: {
      renderStubDefaultSlot: true,
      stubs: {
        ...scrollAreaStubs,
        RecordDraftScope: draftScopeStub,
        TableRecordField: {
          props: ['field'],
          template: '<input data-mounted-field :aria-label="field.key" />',
        },
      },
    },
  });
  try {
    await nextTick();
    const first = view.get('tbody tr');
    expect(first.findAll('td[data-column-key]')).toHaveLength(7);
    expect(first.get('[data-column-key="two"]').find('[data-mounted-field]').exists()).toBe(true);
    expect(first.get('[data-column-key="three"]').find('[data-mounted-field]').exists()).toBe(
      false,
    );
    const retained = first.get('[data-column-key="one"] [data-mounted-field]').element;
    await first.get('[data-column-key="one"] input').trigger('focusin');
    const scroll = view.get('.record-table-content');
    await scroll.trigger('scroll');
    geometry.mockClear();
    (scroll.element as HTMLElement).scrollTop = 10;
    await scroll.trigger('scroll');
    expect(geometry).not.toHaveBeenCalled();
    (scroll.element as HTMLElement).scrollLeft = 650;
    await scroll.trigger('scroll');
    expect(first.get('[data-column-key="four"]').find('[data-mounted-field]').exists()).toBe(true);
    expect(first.get('[data-column-key="one"] [data-mounted-field]').element).toBe(retained);
    expect(first.get('[data-column-key="name"]').find('record-field-shell-stub').exists()).toBe(
      false,
    );
    await first.get('[data-column-key="six"] button').trigger('focus');
    expect(document.activeElement?.getAttribute('aria-label')).toBe('six');
    expect(first.get('[data-column-key="six"]').find('[data-mounted-field]').exists()).toBe(true);
    (scroll.element as HTMLElement).scrollLeft = 0;
    await scroll.trigger('scroll');
    expect(first.get('[data-column-key="six"]').find('[data-mounted-field]').exists()).toBe(true);
  } finally {
    view.unmount();
  }
});

it('keeps selection over all 100 records while bounding visited rows and retaining drafts', async () => {
  const initial = props();
  const records = Array.from({ length: 100 }, (_, index) => row(String(index)));
  const view = shallowMount(RecordTable, {
    props: { ...initial, records, selected: new Set<string>() },
    global: {
      renderStubDefaultSlot: true,
      stubs: { ...scrollAreaStubs, RecordDraftScope: draftScopeStub },
    },
  });
  try {
    const scroll = view.get('.record-table-content');
    Object.defineProperty(scroll.element, 'clientHeight', { value: 360 });
    await scroll.trigger('scroll');
    expect(view.findAll('tr[data-virtual-item]').length).toBeLessThan(15);
    expect(view.findAll('tbody tr')).toHaveLength(100);
    await view.setProps({ selected: new Set(records.map((record) => record.id)) });
    expect(view.get('thead u-checkbox-stub').attributes('modelvalue')).toBe('true');
    const draft = view.findAllComponents(RecordDraftScope)[1]!;
    draft.vm.$emit('retained', ['note']);
    (scroll.element as HTMLElement).scrollTop = 3200;
    await scroll.trigger('scroll');
    expect(view.find('[data-virtual-item="90"]').exists()).toBe(true);
    expect(view.find('[data-virtual-item="0"]').exists()).toBe(false);
    expect(view.find('[data-virtual-item="1"]').exists()).toBe(true);
    expect(view.findAll('tr[data-virtual-item]').length).toBeLessThan(17);
    expect(view.find('[data-virtual-item="50"]').exists()).toBe(false);
    expect(view.get('[data-virtual-item="90"] u-checkbox-stub').attributes('modelvalue')).toBe(
      'true',
    );
    draft.vm.$emit('retained', []);
    await nextTick();
    expect(view.find('[data-virtual-item="1"]').exists()).toBe(false);
  } finally {
    view.unmount();
  }
});

it('mounts a replacement column even when the total table width is unchanged', async () => {
  const initial = props();
  const view = shallowMount(RecordTable, {
    props: {
      ...initial,
      metadata: object([field('name'), field('note'), field('other')]),
      columnKeys: ['note'],
    },
    global: {
      renderStubDefaultSlot: true,
      stubs: { ...scrollAreaStubs, RecordDraftScope: draftScopeStub },
    },
  });
  try {
    await nextTick();
    expect(
      view.get('tbody [data-column-key="note"]').find('table-record-field-stub').exists(),
    ).toBe(true);
    await view.setProps({ columnKeys: ['other'] });
    await nextTick();
    expect(
      view.get('tbody [data-column-key="other"]').find('table-record-field-stub').exists(),
    ).toBe(true);
  } finally {
    view.unmount();
  }
});
