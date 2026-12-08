// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import AttachmentsEditor from '@core/fields/views/AttachmentsEditor.vue';
import FileUpload from '@core/collaboration/FileUpload.vue';
import FieldErrorTooltip from '@core/ui/FieldErrorTooltip.vue';
import { ApiError } from '@core/http/errors';
import { collaborationPort, type Attachment } from '@core/collaboration/api';
import { draftValue, type ControlDraft } from '@core/forms/record-draft';
import { field, runtime } from './fixtures';
import InlineFieldEditor from '@core/records/views/InlineFieldEditor.vue';
import InlineFieldSession from '@core/records/views/InlineFieldSession.vue';
import { ArrayHandler } from '@core/fields/handlers/array-handler';
import { fieldsPort } from '@core/runtime/ports';
import { ref } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (key: string) => key,
    field: (_: string, key: string) => key,
    locale: ref('en'),
    timeZone: ref('UTC'),
  }),
}));

const cleanup: VueWrapper[] = [];
afterEach(() => cleanup.splice(0).forEach((view) => view.unmount()));
function setup(inline = false) {
  const pending: {
    resolve: (file: Attachment) => void;
    reject: (cause: unknown) => void;
    signal: AbortSignal;
  }[] = [];
  const upload = vi.fn(
    (_key: string, _file: File, _record?: string, _field?: string, signal?: AbortSignal) =>
      new Promise<Attachment>((resolve, reject) =>
        pending.push({ resolve, reject, signal: signal! }),
      ),
  );
  const view = mount(inline ? InlineFieldEditor : AttachmentsEditor, {
    attachTo: document.body,
    props: {
      field: field('files', 'attachments'),
      input: '[]',
      value: [],
      objectKey: 'Test',
      modelRevision: 'm1',
      quiet: true,
      resetKey: 0,
    },
    global: {
      plugins: [
        createRouter({ history: createMemoryHistory(), routes: [] }),
        [VueQueryPlugin, { queryClient: new QueryClient() }],
      ],
      provide: {
        [collaborationPort as symbol]: {
          upload,
          info: async (_object: string, id: string) => file(id),
        },
        [fieldsPort as symbol]: {
          resolve: () => ({ handler: new ArrayHandler(), edit: AttachmentsEditor, read: {} }),
        },
      },
      stubs: {
        AttachmentLinks: true,
        UButton: { template: '<button><slot /></button>' },
        ErrorState: true,
      },
    },
  });
  cleanup.push(view);
  return { view, upload, pending };
}
async function select(view: VueWrapper, count = 1) {
  const input = view.get('input[type="file"]');
  Object.defineProperty(input.element, 'files', {
    configurable: true,
    value: Array.from({ length: count }, (_, i) => new File(['test'], `${i}.txt`)),
  });
  await input.trigger('change');
}
async function uploadAction(view: VueWrapper, label: string) {
  view.getComponent(FileUpload).get('button').element.focus();
  await flushPromises();
  const action = [...document.querySelectorAll('button')].find(
    (button) => button.textContent?.trim() === label,
  );
  expect(action, label).toBeDefined();
  action!.click();
  await flushPromises();
}
const file = (id: string): Attachment => ({
  id,
  filename: 'test.txt',
  size: 4,
  createdAt: '',
  authorId: '',
  fieldKey: 'files',
});
it('Escape cancels the actual lazy inline session and a late upload cannot recreate it', async () => {
  const { view, pending } = setup(true);
  await select(view);
  await flushPromises();
  expect(view.findComponent(InlineFieldSession).exists()).toBe(true);
  await view.get('form').trigger('keydown', { key: 'Escape' });
  await flushPromises();
  expect(view.findComponent(InlineFieldSession).exists()).toBe(false);
  expect(view.findComponent(AttachmentsEditor).props('resetKey')).toBeGreaterThan(0);
  expect(pending[0]!.signal.aborted).toBe(true);
  pending[0]!.resolve(file('late'));
  await flushPromises();
  expect(view.findComponent(InlineFieldSession).exists()).toBe(false);
  expect(view.emitted('save')).toBeUndefined();
});
it('saves a completed batch through the real inline session exactly once', async () => {
  const { view, pending } = setup(true);
  await select(view, 2);
  await flushPromises();
  await view.get('form').trigger('submit');
  expect(view.emitted('save')).toBeUndefined();
  pending[0]!.resolve(file('first'));
  await flushPromises();
  pending[1]!.resolve(file('second'));
  await flushPromises();
  expect(view.emitted('save')).toHaveLength(1);
  expect(view.emitted('save')![0]![0]).toEqual({ files: ['first', 'second'] });
});
it('blocks Save/Create while a batch is pending and publishes every completed file together', async () => {
  const { view, pending } = setup();
  await select(view, 2);
  const controls = view.emitted('pending')![0]![0] as ControlDraft;
  expect(() =>
    draftValue(
      field('files', 'attachments'),
      { state: 'value', input: '[]', controls },
      runtime,
      'UTC',
      'en',
    ),
  ).toThrow();
  pending[0]!.resolve(file('first'));
  await flushPromises();
  expect(view.emitted('change')).toBeUndefined();
  expect(pending).toHaveLength(2);
  pending[1]!.resolve(file('second'));
  await flushPromises();
  expect(view.emitted('change')).toEqual([['["first","second"]']]);
  expect(view.emitted('pending')!.at(-1)).toEqual([undefined]);
});
it('retains a rejected batch as an invalid draft without publishing the completed prefix', async () => {
  const { view, pending } = setup();
  await select(view, 2);
  pending[0]!.resolve(file('first'));
  await flushPromises();
  pending[1]!.reject(new ApiError(422, 'VALIDATION_FAILED', 'Invalid attachment filename'));
  await flushPromises();
  expect(view.emitted('change')).toBeUndefined();
  const controls = view.emitted('pending')!.at(-1)![0] as ControlDraft;
  expect(controls).toEqual({ input: '["first"]', invalid: true });
  expect(() =>
    draftValue(
      field('files', 'attachments'),
      { state: 'value', input: '[]', controls },
      runtime,
      'UTC',
      'en',
    ),
  ).toThrow();
  const upload = view.getComponent(FileUpload);
  expect(upload.getComponent(FieldErrorTooltip).props('error')).toBe(
    'Проверьте введённые значения и повторите попытку.',
  );
  expect(upload.get('button').attributes('aria-invalid')).toBe('true');
  expect(upload.findComponent({ name: 'ErrorState' }).exists()).toBe(false);
});
it('marks the actual upload control for form-level field validation', async () => {
  const { view } = setup();
  await view.setProps({ invalid: true, describedBy: 'files-error' });
  const button = view.getComponent(FileUpload).get('button');
  expect(button.attributes('aria-invalid')).toBe('true');
  expect(button.attributes('aria-describedby')).toBe('files-error');
});
it('keeps a rejected batch in the inline session when Save is attempted', async () => {
  const { view, pending } = setup(true);
  await select(view, 2);
  pending[0]!.resolve(file('first'));
  await flushPromises();
  pending[1]!.reject(new Error('Upload rejected'));
  await flushPromises();
  await view.get('form').trigger('submit');
  await flushPromises();
  expect(view.findComponent(InlineFieldSession).exists()).toBe(true);
  expect(view.emitted('save')).toBeUndefined();
  expect(view.getComponent(FileUpload).get('button').attributes('aria-invalid')).toBe('true');
});
it('retries only failed and unattempted files and publishes the whole retained batch once', async () => {
  const { view, pending, upload } = setup();
  await select(view, 3);
  pending[0]!.resolve(file('first'));
  await flushPromises();
  pending[1]!.reject(new Error('Upload rejected'));
  await flushPromises();
  await select(view, 0);
  await uploadAction(view, 'Повторить загрузку');
  expect(upload.mock.calls.map((call) => call[1].name)).toEqual(['0.txt', '1.txt', '1.txt']);
  expect(view.emitted('change')).toBeUndefined();
  pending[2]!.resolve(file('second'));
  await flushPromises();
  expect(upload.mock.calls.map((call) => call[1].name)).toEqual([
    '0.txt',
    '1.txt',
    '1.txt',
    '2.txt',
  ]);
  pending[3]!.resolve(file('third'));
  await flushPromises();
  expect(view.emitted('change')).toEqual([['["first","second","third"]']]);
  expect(view.emitted('pending')!.at(-1)).toEqual([undefined]);
  expect(view.getComponent(FileUpload).get('button').attributes('aria-invalid')).toBeUndefined();
});
it('allows replacement selection to correct a rejected batch without dropping its completed files', async () => {
  const { view, pending } = setup();
  await view.setProps({ input: '["existing"]' });
  await select(view, 2);
  pending[0]!.resolve(file('first'));
  await flushPromises();
  pending[1]!.reject(new Error('Upload rejected'));
  await flushPromises();
  await select(view);
  pending[2]!.resolve(file('replacement'));
  await flushPromises();
  expect(view.emitted('change')).toEqual([['["existing","first","replacement"]']]);
  expect(view.emitted('pending')!.at(-1)).toEqual([undefined]);
});
it('explicit cancellation clears the rejected pending batch without publishing it', async () => {
  const { view, pending } = setup();
  await select(view, 2);
  pending[0]!.resolve(file('discarded'));
  await flushPromises();
  pending[1]!.reject(new Error('Upload rejected'));
  await flushPromises();
  await uploadAction(view, 'Отменить загрузку');
  expect(view.emitted('change')).toBeUndefined();
  expect(view.emitted('pending')!.at(-1)).toEqual([undefined]);
  expect(view.getComponent(FileUpload).get('button').attributes('aria-invalid')).toBeUndefined();
  await select(view);
  pending[2]!.resolve(file('new'));
  await flushPromises();
  expect(view.emitted('change')).toEqual([['["new"]']]);
});
it('cancels an active library upload and ignores the late file result', async () => {
  const { view, pending } = setup();
  await select(view);
  await view.get('[aria-label="Отменить загрузку"]').trigger('click');
  expect(pending[0]!.signal.aborted).toBe(true);
  pending[0]!.resolve(file('late'));
  await flushPromises();
  expect(view.emitted('change')).toBeUndefined();
  expect(view.emitted('pending')!.at(-1)).toEqual([undefined]);
});

it('shows existing attachment metadata in the file upload list and removes by id', async () => {
  const { view, upload } = setup();
  await view.setProps({ input: '["already-attached"]' });
  await flushPromises();
  expect(view.get('[data-slot="fileName"]').text()).toBe('test.txt');
  await view.get('[aria-label="Убрать из поля test.txt"]').trigger('click');
  expect(view.emitted('change')?.at(-1)).toEqual(['[]']);
  expect(upload).not.toHaveBeenCalled();
});
it.each(['reset', 'unmount'] as const)(
  'aborts and ignores a late result after %s',
  async (action) => {
    const { view, pending } = setup();
    await select(view, 2);
    if (action === 'reset') await view.setProps({ resetKey: 1 });
    else view.unmount();
    expect(pending[0]!.signal.aborted).toBe(true);
    pending[0]!.resolve(file('late'));
    await flushPromises();
    expect(view.emitted('change')).toBeUndefined();
    expect(pending).toHaveLength(1);
    if (action === 'reset') {
      await select(view);
      pending[1]!.resolve(file('current'));
      await flushPromises();
      expect(view.emitted('change')).toEqual([['["current"]']]);
    }
  },
);
