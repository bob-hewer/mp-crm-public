// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { defineComponent, h, inject, ref } from 'vue';
import { InlineDraftRecovery, inlineDraftRecoveryPort } from '@core/forms/inline-draft-recovery';
import { RequestEpoch } from '@core/http/request-epoch';
import { ApiError } from '@core/http/errors';
import RecordDraftScope from '@core/forms/RecordDraftScope.vue';
import RecordTable from '@core/records/views/RecordTable.vue';
import { inlineDraftContext, type InlineDraftContext } from '@core/forms/inline-draft-context';
import { fieldsPort, recordsPort } from '@core/runtime/ports';
import type { RecordEnvelope } from '@core/records/contracts';
import { field, object, runtime } from './fixtures';

vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    timeZone: ref('UTC'),
    locale: ref('en'),
    t: (key: string) => key,
    field: (_object: string, key: string) => key,
  }),
}));
vi.mock('@core/relations/use-relation-previews', () => ({ provideRelationPreviews: () => {} }));
const row = (id = 'row'): RecordEnvelope => ({
  objectKey: 'WorkItem',
  id,
  version: 1,
  values: { name: 'saved', links: ['old'] },
  createdAt: '',
  updatedAt: '',
  createdBy: null,
  updatedBy: null,
  deletedAt: null,
});
function fixture() {
  const metadata = object([field('name'), field('links', 'relation_many')]);
  const epoch = new RequestEpoch();
  const read = vi.fn(async () => row());
  const describe = vi.fn(async () => metadata);
  const recovery = new InlineDraftRecovery(epoch, read, describe);
  function open(record = row()) {
    let edit!: InlineDraftContext;
    const child = defineComponent({
      setup() {
        edit = inject(inlineDraftContext)!;
        return () => h('span');
      },
    });
    const view = mount(RecordDraftScope, {
      props: { metadata, record, recover: true },
      global: {
        provide: {
          [fieldsPort as symbol]: runtime,
          [recordsPort as symbol]: {},
          [inlineDraftRecoveryPort as symbol]: recovery,
        },
      },
      slots: { default: () => h(child) },
    });
    return { view, edit };
  }
  return { metadata, epoch, read, describe, recovery, open };
}

it('restores failed scalar/relation inputs and their original baseline after row/route unmount', async () => {
  const test = fixture();
  const first = test.open();
  first.edit.change('name', 'unsaved', true, { state: 'value', input: 'unsaved' });
  first.edit.change('links', ['new'], true, { state: 'value', input: '["new"]' });
  first.view.unmount();
  await flushPromises();
  const other = test.open(row('other-page'));
  expect(other.view.vm.snapshot().entries).toEqual({});
  other.view.unmount();
  const returned = test.open({ ...row(), version: 2, values: { name: 'remote', links: ['old'] } });
  expect(returned.edit.get!('name')?.original).toBe('saved');
  expect(returned.edit.get!('name')?.value).toBe('unsaved');
  expect(returned.edit.get!('links')?.value).toEqual(['new']);
  expect(returned.view.emitted('retained')?.[0]).toEqual([['name', 'links']]);
  returned.edit.clear('name');
  returned.edit.clear('links');
  returned.view.unmount();
  const clean = test.open();
  expect(clean.view.vm.snapshot().entries).toEqual({});
  clean.view.unmount();
});

it('late save completion cannot erase a newer edit restored in another scope', async () => {
  const test = fixture();
  const first = test.open();
  first.edit.change('name', 'submitted', true);
  const acknowledge = first.edit.captureSave!(['name']);
  first.view.unmount();
  const returned = test.open();
  returned.edit.change('name', 'newer', true);
  expect(acknowledge({ name: 'submitted' })).toBe(false);
  expect(returned.edit.get!('name')).toMatchObject({ value: 'newer', original: 'submitted' });
  returned.view.unmount();
  await flushPromises();
});

it('releases the recovery owner when a save finishes after the row was unmounted', async () => {
  const test = fixture();
  const first = test.open();
  first.edit.change('name', 'submitted', true);
  const acknowledge = first.edit.captureSave!(['name']);
  first.view.unmount();
  await flushPromises();
  expect(acknowledge({ name: 'submitted' })).toBe(true);
  first.edit.clear('name');
  first.edit.change('name', 'obsolete callback', true);
  test.read.mockClear();
  await test.recovery.revalidate();
  expect(test.read).not.toHaveBeenCalled();
  const returned = test.open();
  expect(returned.view.vm.snapshot().entries).toEqual({});
  returned.view.unmount();
});

it.each([403, 404, 410])(
  'purges unavailable record output on authorization check (%s)',
  async (status) => {
    const test = fixture();
    const first = test.open();
    first.edit.change('name', 'private', true);
    test.read.mockRejectedValue(new ApiError(status, 'DENIED', 'Unavailable'));
    await test.recovery.revalidate({ WorkItem: ['row'] });
    first.edit.change('name', 'late private callback', true);
    expect(first.view.vm.snapshot().entries).toEqual({});
    first.view.unmount();
  },
);

it('retains input on network failure but clears it at an actor boundary, including old callbacks', async () => {
  const test = fixture();
  const first = test.open();
  first.edit.change('name', 'private', true);
  test.read.mockRejectedValue(new ApiError(0, 'NETWORK_ERROR', 'Offline'));
  first.view.unmount();
  await flushPromises();
  const returned = test.open();
  expect(returned.edit.get!('name')?.value).toBe('private');
  test.epoch.advance();
  first.edit.change('name', 'late', true);
  expect(returned.view.vm.snapshot().entries).toEqual({});
  returned.view.unmount();
  const anotherActor = test.open();
  expect(anotherActor.view.vm.snapshot().entries).toEqual({});
  anotherActor.view.unmount();
});

it('prunes revoked fields with fresh metadata without confusing narrow projections with ACL', async () => {
  const test = fixture();
  const first = test.open();
  first.edit.change('name', 'private', true);
  await first.view.setProps({ record: { ...row(), values: {} } });
  expect(first.edit.get!('name')?.value).toBe('private');
  test.describe.mockResolvedValue({
    ...test.metadata,
    fields: test.metadata.fields.map((f) =>
      f.key === 'name' ? { ...f, api: { read: false, write: false } } : f,
    ),
  });
  await test.recovery.revalidate();
  first.edit.change('name', 'late private callback', true);
  expect(first.view.vm.snapshot().entries).toEqual({});
  first.view.unmount();
});

it('rechecks a notice that arrives during authorization reads and ignores unrelated rows', async () => {
  const test = fixture();
  const first = test.open();
  first.edit.change('name', 'private', true);
  let finish!: (value: RecordEnvelope) => void;
  test.read.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const pending = test.recovery.revalidate({ WorkItem: ['row'] });
  await test.recovery.revalidate({ WorkItem: ['other'] });
  expect(test.read).toHaveBeenCalledTimes(1);
  const later = test.recovery.revalidate({ WorkItem: ['row'] });
  test.read.mockRejectedValue(new ApiError(403, 'DENIED', 'Unavailable'));
  finish(row());
  await Promise.all([pending, later]);
  expect(test.read).toHaveBeenCalledTimes(2);
  expect(first.view.vm.snapshot().entries).toEqual({});
  first.view.unmount();
});

it('keeps removed rows out of the real table while recovering their input on return', async () => {
  const test = fixture();
  const edits = new Map<string, InlineDraftContext>();
  const Child = defineComponent({
    props: { id: { type: String, required: true } },
    setup(props) {
      const edit = inject(inlineDraftContext)!;
      edits.set(props.id, edit);
      return () => h('span', String(edit.get!('name')?.value ?? 'clean'));
    },
  });
  const view = mount(RecordTable, {
    props: {
      metadata: test.metadata,
      records: [row()],
      layout: { formatVersion: 3, entity: 'WorkItem', kind: 'list', fields: ['name', 'links'] },
    },
    slots: {
      actions: () => '',
      'cell-links': ({ record }: { record: RecordEnvelope }) => h(Child, { id: record.id }),
    },
    global: {
      provide: {
        [fieldsPort as symbol]: runtime,
        [recordsPort as symbol]: {},
        [inlineDraftRecoveryPort as symbol]: test.recovery,
      },
    },
  });
  edits.get('row')!.change('name', 'recover me', true);
  await view.setProps({ records: [row('second-page')] });
  expect(view.find('[data-virtual-item="row"]').exists()).toBe(false);
  expect(view.text()).not.toContain('recover me');
  await view.setProps({ records: [row()] });
  expect(view.text()).toContain('recover me');
  edits.get('row')!.clear('name');
  view.unmount();
  await flushPromises();
});
