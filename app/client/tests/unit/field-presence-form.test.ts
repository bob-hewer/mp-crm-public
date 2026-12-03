// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { mount, flushPromises } from '@vue/test-utils';
import { defineComponent, h, ref } from 'vue';
import RecordForm from '@core/forms/RecordForm.vue';
import RemoteFieldChange from '@core/forms/RemoteFieldChange.vue';
import type { RecordEnvelope } from '@core/records/contracts';
import FieldEditor from '@core/fields/FieldEditor.vue';
import InlineFieldEditor from '@core/records/views/InlineFieldEditor.vue';
import { RichTextHandler } from '@core/fields/handlers/rich-text-handler';
import { fieldsPort, recordsPort } from '@core/runtime/ports';
import { field, object, runtime } from './fixtures';
import editorDocument from '../fixtures/rich-text-document.json';
import serverDocument from '../fixtures/rich-text-document-jsonb.json';

beforeEach(() => setActivePinia(createPinia()));

vi.mock('@core/forms/RemoteFieldChange.vue', () => ({ default: { template: '<span />' } }));
vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button><slot /></button>' },
}));
vi.mock('@nuxt/ui/components/Badge.vue', () => ({
  default: { template: '<span><slot /></span>' },
}));
vi.mock('@nuxt/ui/components/Tooltip.vue', () => ({
  default: { template: '<span><slot /></span>' },
}));
vi.mock('@core/relations/views/RelationInput.vue', () => ({ default: { template: '<div />' } }));
vi.mock('@core/forms/PreviewFieldValue.vue', () => ({ default: { template: '<span />' } }));

vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (key: string) => key,
    field: (_object: string, key: string) => key,
    locale: ref('en'),
    timeZone: ref('UTC'),
  }),
}));

const input = defineComponent({
  props: ['input'],
  emits: ['change'],
  setup(props, { emit }) {
    return () =>
      h('input', {
        value: props.input,
        onInput: (event: Event) => emit('change', (event.target as HTMLInputElement).value),
      });
  },
});
const global = {
  provide: {
    [fieldsPort as symbol]: {
      resolve: (descriptor: Parameters<typeof runtime.resolve>[0]) => ({
        ...runtime.resolve(descriptor),
        edit: input,
      }),
    },
    [recordsPort as symbol]: {},
  },
  stubs: {
    UButton: { template: '<button><slot /></button>' },
    UBadge: true,
    PreviewFieldValue: true,
  },
};

describe('ordinary form field presence', () => {
  it('keeps an ungrouped schedule field editable and submits its ordinary patch', async () => {
    const wrapper = mount(RecordForm, {
      global,
      props: {
        descriptor: object([field('name'), field('startsAt', 'datetime', { schedulePart: true })]),
        original: { name: 'Saved', startsAt: '2026-11-28T10:00:00Z' },
      },
    });
    const editor = wrapper
      .findAllComponents(FieldEditor)
      .find((item) => item.props('field').key === 'startsAt');
    expect(editor).toBeDefined();
    await editor!.get('input').setValue('2026-11-28T11:00:00Z');
    await wrapper.get('form').trigger('submit');
    expect(wrapper.emitted('save')).toEqual([[{ startsAt: '2026-11-28T11:00:00Z' }]]);
    wrapper.unmount();
  });

  it('evaluates audit operands from the record without submitting system values', async () => {
    const createdBy = '00000000-0000-4000-8000-000000000002';
    const audit = field('createdBy', 'short_text', {
      storage: 'envelope',
      uiEditable: false,
      writable: false,
      editability: 'read_only',
      configuredEditability: 'read_only',
      api: { read: true, write: false },
      config: { referenceTarget: 'User' },
    });
    const metadata = object([
      field('name'),
      audit,
      field('details', 'short_text', {
        rules: { required: [{ field: 'createdBy', op: 'eq', value: createdBy }] },
      }),
    ]);
    const values = { name: 'Saved', details: 'Before' };
    const wrapper = mount(RecordForm, {
      global,
      props: {
        descriptor: metadata,
        original: values,
        record: { id: 'r', objectKey: 'WorkItem', version: 1, values, createdBy, deletedAt: null },
      },
    });
    const editor = wrapper
      .findAllComponents(FieldEditor)
      .find((item) => item.props('field').key === 'details');
    expect(editor).toBeDefined();
    expect(editor!.props('field').required).toBe(true);
    await editor!.get('input').setValue('After');
    await wrapper.get('form').trigger('submit');
    expect(wrapper.emitted('save')).toEqual([[{ details: 'After' }]]);
    wrapper.unmount();
  });
  it('marks the required control on each invalid submit while preserving the same unfinished draft', async () => {
    const wrapper = mount(RecordForm, {
      global,
      props: {
        descriptor: object([field('name'), field('detail', 'short_text', { required: true })]),
      },
    });
    const name = wrapper.findAllComponents(FieldEditor)[0]!;
    await name.get('input').setValue('Unfinished draft');
    await wrapper.get('form').trigger('submit');
    await flushPromises();
    const detail = wrapper.get('[data-field-key="detail"]');
    const alert = detail.get('[role="alert"][data-field-error]');
    expect(alert.text()).toBe('required');
    expect(detail.get('[role="group"][aria-describedby]').attributes('aria-describedby')).toBe(
      alert.attributes('id'),
    );
    await wrapper.get('form').trigger('submit');
    await flushPromises();
    expect(detail.findAll('[role="alert"][data-field-error]')).toHaveLength(1);
    expect(name.get('input').element.value).toBe('Unfinished draft');
    expect(wrapper.emitted('save')).toBeUndefined();
    wrapper.unmount();
  });
  it('does not reparse or serialize an unchanged large rich-text draft while typing a scalar', async () => {
    vi.useFakeTimers();
    const handler = new RichTextHandler();
    const parse = vi.spyOn(handler, 'fromInput');
    const serialize = vi.spyOn(handler, 'toInput');
    const document = {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x'.repeat(4_000_000) }] }],
    };
    const values = { body: document, name: 'Saved', total: 1 };
    const preview = vi.fn(async (_object: string, _body: unknown) => ({ values: { total: 2 } }));
    const wrapper = mount(RecordForm, {
      global: {
        ...global,
        provide: {
          [fieldsPort as symbol]: {
            resolve: (descriptor: Parameters<typeof runtime.resolve>[0]) => ({
              ...runtime.resolve(descriptor),
              ...(descriptor.type === 'rich_text' ? { handler } : {}),
              edit: input,
            }),
          },
          [recordsPort as symbol]: { preview },
        },
      },
      props: {
        descriptor: object([
          field('body', 'rich_text'),
          field('name'),
          field('total', 'integer', { computed: true, uiEditable: false, previewInputs: ['name'] }),
        ]),
        original: values,
        initialEntries: { body: { state: 'value', input: JSON.stringify(document) } },
        record: {
          objectKey: 'WorkItem',
          id: 'r',
          version: 1,
          values,
          modelRevision: 'model-revision',
          createdBy: null,
          updatedBy: null,
          createdAt: '',
          updatedAt: '',
          deletedAt: null,
        },
      },
    });
    try {
      parse.mockClear();
      serialize.mockClear();
      const name = wrapper
        .findAllComponents(FieldEditor)
        .find((editor) => editor.props('field').key === 'name')!;
      for (const value of ['D', 'Dr', 'Draft']) await name.get('input').setValue(value);
      expect(parse).not.toHaveBeenCalled();
      expect(serialize).not.toHaveBeenCalled();
      expect(preview).not.toHaveBeenCalled();
      expect(wrapper.emitted('dirty')?.at(-1)).toEqual([true]);
      await vi.advanceTimersByTimeAsync(80);
      expect(preview).toHaveBeenCalledTimes(1);
      expect(preview.mock.calls[0]?.[1]).toMatchObject({ values: { name: 'Draft' } });
    } finally {
      wrapper.unmount();
      vi.useRealTimers();
    }
  });
  it('removes the required marker and accepts a blank field when its exception matches', async () => {
    const descriptor = object([
      field('name'),
      field('detail', 'short_text', {
        required: true,
        rules: { required: [{ field: 'name', op: 'eq', value: 'Optional' }] },
      }),
    ]);
    const wrapper = mount(RecordForm, {
      global,
      props: { descriptor, original: { name: 'Required', detail: 'Saved' } },
    });
    const detail = wrapper.findAllComponents(FieldEditor)[1]!;
    await wrapper.findAll('input')[0]!.setValue('Optional');
    expect(detail.props('field').required).toBe(false);
    await detail.get('input').setValue('');
    expect(wrapper.vm.collect()).toEqual({ name: 'Optional', detail: null });
    await wrapper.findAll('input')[0]!.setValue('Required');
    expect(detail.props('field').required).toBe(true);
    expect(wrapper.vm.collect()).toBeUndefined();
    wrapper.unmount();
  });
  it('makes an omitted conditionally required field reachable and reveals its save issue', async () => {
    const condition = [{ field: 'name', op: 'eq' as const, value: 'Require' }];
    const descriptor = object([
      field('name'),
      field('detail', 'short_text', {
        hidden: true,
        rules: { required: condition, visible: [{ field: 'name', op: 'eq', value: 'Show' }] },
      }),
    ]);
    const wrapper = mount(RecordForm, {
      attachTo: document.body,
      global,
      props: {
        descriptor,
        original: { name: 'Require', detail: null },
        layout: { formatVersion: 3, entity: 'WorkItem', kind: 'detail', fields: ['name'] },
      },
    });
    const detail = wrapper
      .findAllComponents(FieldEditor)
      .find((editor) => editor.props('field').key === 'detail')!;
    expect(detail.isVisible()).toBe(false);
    expect(wrapper.vm.collect()).toBeUndefined();
    await flushPromises();
    expect(detail.isVisible()).toBe(true);
    expect(detail.props('field').required).toBe(true);
    await detail.get('input').setValue('Filled');
    expect(wrapper.vm.collect()).toEqual({ detail: 'Filled' });
    wrapper.unmount();
  });
  it('preserves the raw draft while conditions replace its editor with a locked field', async () => {
    const condition = [{ field: 'name', op: 'eq' as const, value: 'Show' }];
    const descriptor = object([
      field('name'),
      field('detail', 'short_text', {
        hidden: true,
        editability: 'read_only',
        configuredEditability: 'read_only',
        rules: { visible: condition, editable: condition },
      }),
    ]);
    const wrapper = mount(RecordForm, {
      attachTo: document.body,
      global,
      props: { descriptor, original: { name: 'Show', detail: 'Saved' } },
    });
    const editor = wrapper
      .findAllComponents(FieldEditor)
      .find((item) => item.props('field').key === 'detail')!;
    const nameEditor = wrapper
      .findAllComponents(FieldEditor)
      .find((item) => item.props('field').key === 'name')!;
    await editor.get('input').setValue('My raw draft');
    await nameEditor.get('input').setValue('Hide');
    await flushPromises();
    expect(
      wrapper.findAllComponents(FieldEditor).some((item) => item.props('field').key === 'detail'),
    ).toBe(false);
    expect(wrapper.vm.collect()).toBeUndefined();
    // Save exposes the issue, but must not unlock the field or discard its pending value.
    await flushPromises();
    const rejected = wrapper.get('[data-field-key="detail"]');
    expect(rejected.get('[role="alert"][data-field-error]').text()).toBe('notEditable');
    expect(rejected.find('input').exists()).toBe(false);
    await nameEditor.get('input').setValue('Show');
    const restored = wrapper
      .findAllComponents(FieldEditor)
      .find((item) => item.props('field').key === 'detail')!;
    expect(restored.isVisible()).toBe(true);
    expect(restored.get('input').element.value).toBe('My raw draft');
    expect(restored.props('disabled')).toBe(false);
    expect(wrapper.vm.collect()).toEqual({ detail: 'My raw draft' });
    wrapper.unmount();
  });
  it('ignores an identical rich JSONB snapshot but preserves drafts for real remote changes', async () => {
    const record: RecordEnvelope = {
      objectKey: 'WorkItem',
      id: 'rich-row',
      version: 1,
      values: { body: serverDocument },
      createdBy: null,
      updatedBy: null,
      createdAt: '',
      updatedAt: '',
      deletedAt: null,
    };
    const wrapper = mount(RecordForm, {
      global: {
        ...global,
        provide: {
          ...global.provide,
          [fieldsPort as symbol]: {
            resolve: () => ({ handler: new RichTextHandler(), edit: input, read: {} }),
          },
        },
      },
      props: {
        descriptor: object([field('body', 'rich_text')]),
        original: { body: structuredClone(serverDocument) },
        record,
        remote: { record, fields: [] },
      },
    });
    expect(wrapper.findAllComponents(RemoteFieldChange)).toHaveLength(0);
    await wrapper.get('input').setValue(JSON.stringify(editorDocument));
    expect(wrapper.emitted('dirty')?.at(-1)).toEqual([false]);
    expect(wrapper.vm.collect()).toEqual({});
    const mine = {
      ...editorDocument,
      content: [
        ...editorDocument.content,
        { type: 'paragraph', content: [{ type: 'text', text: 'My draft' }] },
      ],
    };
    await wrapper.get('input').setValue(JSON.stringify(mine));
    expect(wrapper.emitted('dirty')?.at(-1)).toEqual([true]);
    expect(wrapper.findAllComponents(RemoteFieldChange)).toHaveLength(0);
    await wrapper.setProps({
      remote: {
        record: { ...record, version: 2, values: { body: { type: 'doc', content: [] } } },
        fields: [],
      },
    });
    expect(wrapper.findAllComponents(RemoteFieldChange)).toHaveLength(1);
    expect(wrapper.vm.collect()).toEqual({ body: mine });
    wrapper.unmount();
  });

  it('renders missing required fields from an outdated layout and blocks save until filled', async () => {
    const wrapper = mount(RecordForm, {
      global,
      props: {
        descriptor: object([field('name'), field('count', 'integer', { required: true })]),
        original: { name: 'Saved', count: null },
        layout: {
          formatVersion: 2,
          entity: 'WorkItem',
          kind: 'detail',
          blocks: [
            { key: 'main', rows: [{ key: 'row', columns: [{ key: 'column', fields: ['name'] }] }] },
          ],
        },
      },
    });
    expect(wrapper.findAllComponents(FieldEditor)).toHaveLength(2);
    expect(
      wrapper.get('.record-layout__sidebar').findComponent(FieldEditor).props('field').key,
    ).toBe('count');
    expect(wrapper.text()).not.toMatch(/unset|useValue|null/);
    await wrapper.get('form').trigger('submit');
    expect(wrapper.emitted('save')).toBeUndefined();
    const count = wrapper.get('[data-field-key="count"]');
    const alert = count.get('[role="alert"][data-field-error]');
    expect(alert.text()).toBe('required');
    expect(count.get('[role="group"][aria-describedby]').attributes('aria-describedby')).toBe(
      alert.attributes('id'),
    );
    expect(count.get('input').attributes('aria-invalid')).toBe('true');
    await wrapper.findAll('input')[1]!.setValue('0');
    await wrapper.get('form').trigger('submit');
    expect(wrapper.emitted('save')).toEqual([[{ count: 0 }]]);
    await wrapper.findAll('input')[0]!.setValue('Other');
    await wrapper.findAll('input')[0]!.setValue('Saved');
    await wrapper.findAll('input')[1]!.setValue('');
    // Returning to the historical null removes dirty, even though a full save is invalid.
    expect(wrapper.emitted('dirty')?.at(-1)).toEqual([false]);
    wrapper.unmount();
  });

  it('creates visible defaults and empty values without technical actions', async () => {
    const wrapper = mount(RecordForm, {
      global,
      props: {
        descriptor: object([
          field('name'),
          field('count', 'integer', { valueSchema: { default: 5 } }),
          field('code', 'short_text', { editability: 'read_only_after_create', required: true }),
        ]),
      },
    });
    await wrapper.findAll('input')[2]!.setValue('Once');
    await wrapper.get('form').trigger('submit');
    expect(wrapper.emitted('save')).toEqual([[{ name: null, count: 5, code: 'Once' }]]);
    wrapper.unmount();
  });

  it('does not block an edit on inaccessible or create-only mandatory fields', async () => {
    const descriptor = object([
      field('name'),
      field('locked', 'short_text', { required: true }),
      field('once', 'short_text', { required: true, editability: 'read_only_after_create' }),
    ]);
    delete descriptor.valuesSchemas.patch.properties['locked'];
    const wrapper = mount(RecordForm, {
      global,
      props: { descriptor, original: { name: 'Saved', locked: null, once: null } },
    });
    await wrapper.get('input').setValue('Changed');
    await wrapper.get('form').trigger('submit');
    expect(wrapper.emitted('save')).toEqual([[{ name: 'Changed' }]]);
    await wrapper.get('input').setValue('Saved');
    expect(wrapper.emitted('dirty')?.at(-1)).toEqual([false]);
    wrapper.unmount();
  });

  it('inline preserves untouched null and sends null when a scalar is cleared', async () => {
    const wrapper = mount(InlineFieldEditor, {
      global,
      props: {
        field: field('count', 'integer'),
        value: null,
        objectKey: 'WorkItem',
        modelRevision: 'r',
      },
    });
    await wrapper.get('form').trigger('submit');
    expect(wrapper.emitted('save')).toBeUndefined();
    expect(wrapper.emitted('cancel')).toHaveLength(1);
    await wrapper.setProps({ value: 5 });
    expect(wrapper.get('input').element.value).toBe('');
    await wrapper.get('input').setValue('8');
    await wrapper.setProps({ value: 6 });
    expect(wrapper.get('input').element.value).toBe('8');
    await wrapper.get('input').setValue('');
    await wrapper.get('form').trigger('submit');
    expect(wrapper.emitted('save')).toEqual([
      [{ count: null }, expect.any(Function), expect.any(Function)],
    ]);
    wrapper.unmount();
  });
});

describe('saved remote changes in a local draft', () => {
  it('keeps ignored remote changes out of the patch and applies them without a save', async () => {
    const record: RecordEnvelope = {
      objectKey: 'WorkItem',
      id: 'row',
      version: 1,
      values: { name: 'Saved' },
      createdBy: null,
      updatedBy: null,
      createdAt: '',
      updatedAt: '',
      deletedAt: null,
    };
    const wrapper = mount(RecordForm, {
      global,
      props: {
        descriptor: object([field('name')]),
        original: record.values,
        record,
        remote: { record: { ...record, version: 2, values: { name: 'Theirs' } }, fields: [] },
      },
    });
    expect(wrapper.emitted('dirty')?.at(-1)).toEqual([false]);
    expect(wrapper.vm.collect()).toEqual({});
    wrapper.findComponent(RemoteFieldChange).vm.$emit('apply');
    await flushPromises();
    expect(wrapper.emitted('dirty')?.at(-1)).toEqual([false]);
    expect(wrapper.vm.collect()).toEqual({});
    wrapper.unmount();
  });

  it('applies one field, previews with the new revision, preserves another draft and allows ignoring the notification', async () => {
    vi.useFakeTimers();
    const record: RecordEnvelope = {
      objectKey: 'WorkItem',
      id: 'row',
      version: 1,
      values: { name: 'Saved', count: 1, total: 2 },
      createdBy: null,
      updatedBy: null,
      createdAt: '',
      updatedAt: '',
      deletedAt: null,
    };
    const preview = vi.fn(async () => ({ values: { total: 8 } }));
    const wrapper = mount(RecordForm, {
      global: { ...global, provide: { ...global.provide, [recordsPort as symbol]: { preview } } },
      props: {
        descriptor: object([
          field('name'),
          field('count', 'integer'),
          field('total', 'integer', { computed: true, editability: 'read_only' }),
        ]),
        original: record.values,
        record,
        initialEntries: { name: { state: 'value', input: 'Mine' } },
      },
    });
    const remote = {
      record: { ...record, version: 2, values: { name: 'Theirs', count: 4, total: 8 } },
      fields: [],
    };
    await wrapper.setProps({ remote });
    expect(wrapper.vm.collect()).toEqual({ name: 'Mine' });
    await flushPromises();
    const markers = wrapper.findAllComponents(RemoteFieldChange);
    // The presentation-only marker is stubbed; its events drive the real form.
    markers[1]!.vm.$emit('apply');
    await flushPromises();
    expect(wrapper.findAll('input')[0]!.element.value).toBe('Mine');
    expect(wrapper.findAll('input')[1]!.element.value).toBe('4');
    expect(wrapper.emitted('save')).toBeUndefined();
    await flushPromises();
    expect(wrapper.vm.collect()).toEqual({ name: 'Mine' });
    expect(wrapper.vm.saveVersion()).toBe(2);
    await vi.advanceTimersByTimeAsync(80);
    expect(preview).toHaveBeenLastCalledWith(
      'WorkItem',
      expect.objectContaining({
        expectedVersion: 2,
        values: { name: 'Mine', count: 4 },
      }),
      expect.any(AbortSignal),
    );
    await wrapper.setProps({
      remote: {
        ...remote,
        record: {
          ...remote.record,
          version: 3,
          values: { ...remote.record.values, name: 'Changed again' },
        },
      },
    });
    expect(wrapper.vm.collect()).toEqual({ name: 'Mine' });
    await vi.advanceTimersByTimeAsync(80);
    const requests = preview.mock.calls.length;
    // A virtual dependency can change with the same record version.
    await wrapper.setProps({
      remote: {
        ...remote,
        record: {
          ...remote.record,
          version: 3,
          values: { ...remote.record.values, name: 'Changed again', total: 99 },
        },
      },
    });
    await vi.advanceTimersByTimeAsync(80);
    expect(preview.mock.calls.length).toBe(requests + 1);
    wrapper.unmount();
    vi.useRealTimers();
  });
});
