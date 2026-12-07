// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { defineComponent, h, inject, ref, nextTick } from 'vue';
import { viewActivity } from '@core/runtime/view-activity';
import RecordDraftScope from '@core/forms/RecordDraftScope.vue';
import { inlineDraftContext, type InlineDraftContext } from '@core/forms/inline-draft-context';
import { recordPreviewContext, useRecordPreview } from '@core/forms/use-record-preview';
import { RecordsApi } from '@core/records/records-api';
import { fieldsPort, recordsPort } from '@core/runtime/ports';
import type { RecordEnvelope } from '@core/records/contracts';
import { field, object, runtime } from './fixtures';

afterEach(() => vi.useRealTimers());
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({ timeZone: ref('UTC'), locale: ref('en') }),
}));

describe('real record draft scope', () => {
  it('rebases a newer calendar companion without clearing its draft on an old completion', () => {
    let edit!: InlineDraftContext;
    const metadata = object([field('start', 'datetime'), field('end', 'datetime')]);
    metadata.ui.recordViews.calendar = {
      enabled: true,
      defaultView: 'month',
      startField: 'start',
      endField: 'end',
    };
    const record: RecordEnvelope = {
      objectKey: 'WorkItem',
      id: 'row',
      version: 1,
      values: { start: '2026-10-20T10:00:00Z', end: '2026-10-20T11:00:00Z' },
      createdAt: '',
      updatedAt: '',
      createdBy: null,
      updatedBy: null,
      deletedAt: null,
    };
    const child = defineComponent({
      setup() {
        edit = inject(inlineDraftContext)!;
        return () => h('div');
      },
    });
    const wrapper = mount(RecordDraftScope, {
      props: { metadata, record },
      global: { provide: { [fieldsPort as symbol]: runtime, [recordsPort as symbol]: {} } },
      slots: { default: () => h(child) },
    });
    edit.change('start', '2026-10-20T12:00:00Z', true);
    const submitted = edit.groupChanges!('start')!;
    const complete = edit.captureSave!(Object.keys(submitted));
    edit.change('end', '2026-10-20T15:00:00Z', true);
    expect(complete(submitted)).toBe(false);
    expect(edit.get!('end')?.value).toBe('2026-10-20T15:00:00Z');
    expect(edit.get!('end')?.original).toBe(submitted.end);
    expect(wrapper.vm.snapshot().entries.end).toBeDefined();
    wrapper.unmount();
  });

  it('skips unrelated edits, prepares only the last relevant draft and preserves immediate validity', async () => {
    vi.useFakeTimers();
    let edit!: InlineDraftContext;
    const preview = vi.fn(async () => ({ values: { total: '20' } }));
    const enumerate = vi.fn(Reflect.ownKeys);
    const values = new Proxy<Record<string, unknown>>(
      { name: 'Saved', price: '1', total: '10', text: 'x'.repeat(4_000_000) },
      { ownKeys: enumerate },
    );
    const record = {
      objectKey: 'WorkItem',
      id: 'row',
      version: 1,
      createdBy: null,
      updatedBy: null,
      createdAt: '',
      updatedAt: '',
      deletedAt: null,
      values,
    };
    const Child = defineComponent({
      setup() {
        edit = inject(inlineDraftContext)!;
        const state = inject(recordPreviewContext)!;
        return () => h('output', state.value.status);
      },
    });
    const wrapper = mount(RecordDraftScope, {
      props: {
        metadata: object([
          field(),
          field('price', 'decimal'),
          field('total', 'decimal', { computed: true, previewInputs: ['price'] }),
        ]),
        record,
      },
      global: {
        provide: { [fieldsPort as symbol]: runtime, [recordsPort as symbol]: { preview } },
      },
      slots: { default: () => h(Child) },
    });
    enumerate.mockClear();
    edit.change('name', 'Comment', true);
    await vi.advanceTimersByTimeAsync(200);
    expect(preview).not.toHaveBeenCalled();
    for (const price of ['2', '20', '200']) {
      edit.change('price', price, true);
      await vi.advanceTimersByTimeAsync(20);
    }
    expect(preview).not.toHaveBeenCalled();
    expect(enumerate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60);
    expect(preview).toHaveBeenCalledTimes(1);
    expect(preview.mock.calls[0]).toEqual([
      'WorkItem',
      expect.objectContaining({ values: { name: 'Comment', price: '200' } }),
      expect.any(AbortSignal),
    ]);
    edit.change('name', 'Different comment', true);
    await vi.advanceTimersByTimeAsync(200);
    expect(preview).toHaveBeenCalledTimes(1);
    edit.change('name', '', false);
    await nextTick();
    expect(wrapper.get('output').text()).toBe('incomplete');
    edit.change('name', 'Complete', true);
    await vi.advanceTimersByTimeAsync(80);
    expect(preview).toHaveBeenCalledTimes(2);
    edit.clear('price');
    await nextTick();
    expect(wrapper.get('output').text()).toBe('idle');
    wrapper.unmount();
  });

  it('compiles after debounce and renews same-version virtual/context inputs while rejecting a late result', async () => {
    vi.useFakeTimers();
    const metadata = ref(
      object([
        field('price', 'decimal'),
        field('total', 'decimal', { computed: true, previewInputs: ['price'] }),
      ]),
    );
    const record = ref<RecordEnvelope>({
      objectKey: 'WorkItem',
      id: 'row',
      version: 1,
      values: { price: '1', total: '2' },
      createdBy: null,
      updatedBy: null,
      createdAt: '',
      updatedAt: '',
      deletedAt: null,
    });
    const entries = ref([{ key: 'price', revision: 1, valid: true }]);
    const compile = vi.fn(() => ({ price: String(entries.value[0]!.revision) }));
    let finish!: (value: { values: { total: string } }) => void;
    const preview = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      )
      .mockResolvedValue({ values: { total: 'New' } });
    const Probe = defineComponent({
      setup() {
        const state = useRecordPreview(
          () => metadata.value,
          () => record.value,
          compile,
          () => entries.value,
        );
        return () => h('output', JSON.stringify(state.value));
      },
    });
    const wrapper = mount(Probe, { global: { provide: { [recordsPort as symbol]: { preview } } } });
    expect(compile).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(80);
    expect(compile).toHaveBeenCalledTimes(1);
    const signal = preview.mock.calls[0]![2] as AbortSignal;
    record.value = {
      ...record.value,
      values: { ...record.value.values, total: 'External virtual' },
    };
    await vi.advanceTimersByTimeAsync(80);
    expect(preview).toHaveBeenCalledTimes(2);
    expect(signal.aborted).toBe(true);
    finish({ values: { total: 'Old' } });
    await Promise.resolve();
    expect(wrapper.get('output').text()).toContain('New');
    metadata.value = { ...metadata.value, modelRevision: 'new-model' };
    await vi.advanceTimersByTimeAsync(80);
    expect(preview).toHaveBeenLastCalledWith(
      'WorkItem',
      expect.objectContaining({ modelRevision: 'new-model' }),
      expect.any(AbortSignal),
    );
    entries.value = [];
    await nextTick();
    expect(wrapper.get('output').text()).toContain('idle');
    wrapper.unmount();
  });

  it('connects inline edits to preview without changing saved values and clears on cancel', async () => {
    vi.useFakeTimers();
    const requests: unknown[] = [];
    const active = ref(true);
    const api = new RecordsApi({
      async request(path, decoder, options) {
        requests.push({ path, body: options?.body });
        return decoder.parse({ values: { total: '20.10' } });
      },
    });
    const record: RecordEnvelope = {
      objectKey: 'WorkItem',
      id: 'row-1',
      version: 4,
      createdBy: null,
      updatedBy: null,
      createdAt: '',
      updatedAt: '',
      deletedAt: null,
      values: { name: 'Saved', total: '10.00' },
    };
    const child = defineComponent({
      setup() {
        const draft = inject(inlineDraftContext)!;
        const preview = inject(recordPreviewContext)!;
        return () =>
          h('div', [
            h('button', { onClick: () => draft.change('name', 'Draft', true) }, 'Edit'),
            h('button', { onClick: () => draft.clear('name') }, 'Cancel'),
            h('button', { onClick: () => draft.change('name', '', false) }, 'Incomplete'),
            h('output', JSON.stringify(preview.value)),
          ]);
      },
    });
    const wrapper = mount(RecordDraftScope, {
      props: { metadata: object([field(), field('total', 'decimal', { computed: true })]), record },
      global: {
        provide: {
          [fieldsPort as symbol]: runtime,
          [recordsPort as symbol]: api,
          [viewActivity as symbol]: () => active.value,
        },
      },
      slots: { default: () => h(child) },
    });
    await wrapper.findAll('button')[0]!.trigger('click');
    expect(wrapper.get('output').text()).toContain('pending');
    await vi.advanceTimersByTimeAsync(80);
    expect(wrapper.get('output').text()).toContain('20.10');
    expect(requests).toEqual([
      {
        path: '/api/records/WorkItem/preview',
        body: {
          modelRevision: 'model-revision',
          recordId: 'row-1',
          expectedVersion: 4,
          timeZone: 'UTC',
          values: { name: 'Draft' },
        },
      },
    ]);
    expect(record.values).toEqual({ name: 'Saved', total: '10.00' });
    active.value = false;
    await nextTick();
    await vi.advanceTimersByTimeAsync(200);
    expect(wrapper.get('output').text()).toBe('{"status":"idle","values":{}}');
    expect(requests).toHaveLength(1);
    expect(wrapper.vm.snapshot().entries).toHaveProperty('name');
    active.value = true;
    await nextTick();
    await vi.advanceTimersByTimeAsync(80);
    expect(requests).toHaveLength(2);
    await wrapper.setProps({ record: { ...record, values: { name: 'Remote', total: '30.00' } } });
    await vi.advanceTimersByTimeAsync(80);
    expect(requests).toHaveLength(3);
    expect(wrapper.vm.snapshot().entries.name?.input).toBe(JSON.stringify('Draft'));
    await wrapper.findAll('button')[2]!.trigger('click');
    expect(wrapper.get('output').text()).toBe('{"status":"incomplete","values":{}}');
    await vi.advanceTimersByTimeAsync(80);
    expect(requests).toHaveLength(3);
    await wrapper.findAll('button')[1]!.trigger('click');
    expect(wrapper.get('output').text()).toBe('{"status":"idle","values":{}}');
    wrapper.unmount();
  });

  it('renders the current expression from draft values before the network response', async () => {
    vi.useFakeTimers();
    const metadata = object([
      field('price', 'decimal'),
      field('code', 'expression', {
        computed: true,
        previewInputs: ['price'],
        resultType: 'short_text',
        config: {
          tags: [
            { id: 'label', kind: 'field', path: 'company.name' },
            { id: 'separator', kind: 'text', text: '-' },
            { id: 'number', kind: 'number', digits: 3 },
            { id: 'suffix', kind: 'text', text: '-' },
            { id: 'total', kind: 'formula', expression: 'price * 2' },
          ],
        },
      }),
    ]);
    const record = ref<RecordEnvelope>({
      objectKey: 'WorkItem',
      id: 'row',
      version: 1,
      deletedAt: null,
      values: { price: '1.05', code: 'Copied-007-2.1' },
      expressionNumbers: { code: '7' },
      expressionCopies: { code: { label: 'Copied' } },
    });
    const price = ref('2.45');
    const preview = vi.fn(async () => ({ values: { code: 'Copied-007-4.9' } }));
    const probe = defineComponent({
      setup() {
        const state = useRecordPreview(
          () => metadata,
          () => record.value,
          () => ({ price: price.value }),
          () => [{ key: 'price', valid: true, revision: price.value }],
        );
        return () => h('output', String(state.value.values['code'] ?? ''));
      },
    });
    const view = mount(probe, { global: { provide: { [recordsPort as symbol]: { preview } } } });
    expect(view.get('output').text()).toBe('Copied-007-4.9');
    expect(preview).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(80);
    expect(preview).toHaveBeenCalledTimes(1);
    expect(view.get('output').text()).toBe('Copied-007-4.9');
    record.value = { ...record.value, expressionNumbers: {} };
    price.value = '10';
    await nextTick();
    expect(view.get('output').text()).toBe('Copied-007-4.9');
    view.unmount();
  });
  it('retains relation input and its baseline when transferring the inline draft', async () => {
    const original = { objectKey: 'Contact', recordId: 'old' };
    const selected = { objectKey: 'Contact', recordId: 'new' };
    const child = defineComponent({
      setup() {
        const draft = inject(inlineDraftContext)!;
        return () =>
          h(
            'button',
            { onClick: () => draft.change('contact', selected, true, undefined, original) },
            'Select',
          );
      },
    });
    const wrapper = mount(RecordDraftScope, {
      props: {
        metadata: object([field('contact', 'relation')]),
        record: {
          objectKey: 'WorkItem',
          id: 'row',
          version: 1,
          values: {},
          createdBy: null,
          updatedBy: null,
          createdAt: '',
          updatedAt: '',
          deletedAt: null,
        },
      },
      global: { provide: { [fieldsPort as symbol]: runtime, [recordsPort as symbol]: {} } },
      slots: { default: () => h(child) },
    });
    await wrapper.get('button').trigger('click');
    expect(wrapper.vm.snapshot()).toEqual({
      entries: {
        contact: {
          state: 'value',
          input: JSON.stringify(selected),
          sourceType: 'relation:relation',
        },
      },
      original: { contact: original },
    });
    expect(wrapper.emitted('dirty')?.at(-1)).toEqual([true]);
    wrapper.unmount();
  });
});
