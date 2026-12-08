// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { DOMWrapper, flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { onMounted, ref } from 'vue';
import { createPinia } from 'pinia';
import { createMemoryHistory, createRouter } from 'vue-router';
import ImageEditor from '@core/fields/views/ImageEditor.vue';
import InlineFieldEditor from '@core/records/views/InlineFieldEditor.vue';
import InlineFieldSession from '@core/records/views/InlineFieldSession.vue';
import RecordForm from '@core/forms/RecordForm.vue';
import { ImageHandler } from '@core/fields/handlers/image-handler';
import { fieldsPort, recordsPort } from '@core/runtime/ports';
import { collaborationPort } from '@core/collaboration/api';
import { ApiError } from '@core/http/errors';
import { field, object } from './fixtures';

const notifications = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock('@core/ui/use-notifications', () => ({ useNotifications: () => notifications }));
vi.mock('@nuxt/ui/components/Icon.vue', () => ({ default: { template: '<span />' } }));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (key: string) => key,
    field: (_object: string, key: string) => key,
    locale: ref('ru'),
    timeZone: ref('UTC'),
  }),
}));
const views: VueWrapper[] = [];
afterEach(() => {
  views.splice(0).forEach((view) => view.unmount());
  notifications.error.mockClear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
function setup(upload = vi.fn(), inline = false) {
  const view = mount(inline ? InlineFieldEditor : ImageEditor, {
    props: {
      field: field('recordImage', 'image'),
      input: '',
      value: null,
      objectKey: 'Example',
      quiet: true,
    },
    global: {
      plugins: [createRouter({ history: createMemoryHistory(), routes: [] })],
      provide: {
        [collaborationPort as symbol]: { upload },
        [fieldsPort as symbol]: {
          resolve: () => ({ handler: new ImageHandler(), edit: ImageEditor, read: {} }),
        },
      },
      stubs: {
        ImageValue: true,
        Cropper: {
          emits: ['change'],
          setup(_props, { emit, expose }) {
            const result = () => ({
              canvas: document.createElement('canvas'),
              coordinates: { left: 100, top: 100, width: 200, height: 200 },
              image: { width: 400, height: 400, transforms: {} },
            });
            expose({ getResult: result });
            onMounted(() => emit('change', result()));
            return () => null;
          },
        },
        UButton: { template: '<button><slot /></button>' },
        UModal: {
          props: ['open'],
          template: '<section v-if="open"><slot name="body" /><slot name="footer" /></section>',
        },
      },
    },
  });
  views.push(view);
  return view;
}
async function select(view: VueWrapper, type: string) {
  const input = view.get('input[type="file"]');
  Object.defineProperty(input.element, 'files', {
    configurable: true,
    value: [new File(['image'], 'portrait.png', { type })],
  });
  await input.trigger('change');
  await flushPromises();
}
it.each([
  ['text/plain', 'Выберите PNG, JPEG, WebP или GIF'],
  ['image/png', 'Изображение слишком большое (максимум 40 Мп)'],
])(
  'attaches rejected %s selection to the image control without a notification',
  async (type, message) => {
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn().mockResolvedValue({ width: 10000, height: 10000, close: vi.fn() }),
    );
    const view = setup();
    await select(view, type);
    const control = view.get('[aria-label="Заменить изображение"]');
    expect(control.attributes('aria-invalid')).toBe('true');
    expect(view.get(`[id="${control.attributes('aria-describedby')}"]`).text()).toBe(message);
    expect(view.emitted('change')).toBeUndefined();
    expect(view.emitted('pending')?.at(-1)?.[0]).toMatchObject({ invalid: true });
    expect(notifications.error).not.toHaveBeenCalled();
    const pendingCount = view.emitted('pending')?.length;
    await view.setProps({ resetKey: 1 });
    expect(control.attributes('aria-invalid')).not.toBe('true');
    expect(view.emitted('pending')).toHaveLength(pendingCount!);
  },
);

it('retains the selected image and crop after rejection and retries the same draft', async () => {
  const id = 'd45da945-425d-4339-b2b6-59b9e9b96bd5';
  const upload = vi
    .fn()
    .mockRejectedValueOnce(new ApiError(422, 'VALIDATION_FAILED', 'Изображение отклонено'))
    .mockResolvedValue({ id });
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn().mockResolvedValue({ width: 400, height: 400, close: vi.fn() }),
  );
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:crop-draft');
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    drawImage: vi.fn(),
  } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((callback) =>
    callback(new Blob(['thumbnail'])),
  );
  const view = setup(upload);
  await select(view, 'image/png');
  const preview = view.get('[aria-label="Предпросмотр кадрирования"] img').attributes();
  const apply = view
    .findAll('button')
    .find((button) => button.text() === 'Использовать изображение')!;
  await apply.trigger('click');
  await flushPromises();
  expect(apply.attributes('aria-invalid')).toBe('true');
  expect(view.get(`[id="${apply.attributes('aria-describedby')}"]`).text()).toBe(
    'Проверьте введённые значения и повторите попытку.',
  );
  expect(view.get('[aria-label="Предпросмотр кадрирования"] img').attributes()).toEqual(preview);
  expect(view.emitted('change')).toBeUndefined();
  expect(view.emitted('pending')?.at(-1)?.[0]).toMatchObject({ invalid: true });
  expect(notifications.error).not.toHaveBeenCalled();
  await apply.trigger('click');
  await flushPromises();
  expect(view.find('[aria-label="Предпросмотр кадрирования"]').exists()).toBe(false);
  expect(JSON.parse(String(view.emitted('change')?.[0]?.[0]))).toMatchObject({
    original: id,
    crop: { size: 0.5 },
  });
  expect(view.emitted('pending')?.at(-1)).toEqual([undefined]);
});

it('cancels the crop without uploads and releases the selected image', async () => {
  const upload = vi.fn();
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn().mockResolvedValue({ width: 400, height: 400, close: vi.fn() }),
  );
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:crop-draft');
  const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
  const view = setup(upload);
  await select(view, 'image/png');
  await view
    .findAll('button')
    .find((button) => button.text() === 'Отмена')!
    .trigger('click');
  expect(revoke).toHaveBeenCalledWith('blob:crop-draft');
  expect(upload).not.toHaveBeenCalled();
  expect(view.emitted('change')).toBeUndefined();
  expect(view.emitted('pending')?.at(-1)).toEqual([undefined]);
});

it('keeps a rejected selection in the lazy session until cancellation without recreating it', async () => {
  const view = setup(vi.fn(), true);
  await select(view, 'text/plain');
  expect(view.findComponent(InlineFieldSession).exists()).toBe(true);
  await view.get('form').trigger('submit');
  await flushPromises();
  expect(view.emitted('save')).toBeUndefined();
  await view.get('form').trigger('keydown', { key: 'Escape' });
  await flushPromises();
  expect(view.findComponent(InlineFieldSession).exists()).toBe(false);
  expect(view.get('[aria-label="Заменить изображение"]').attributes('aria-invalid')).not.toBe(
    'true',
  );
});

it.each(['empty', 'existing'] as const)(
  'dismisses a rejected selection in a form while preserving its %s image value',
  async (state) => {
    const id = 'd45da945-425d-4339-b2b6-59b9e9b96bd5';
    const previous = {
      original: id,
      variants: { 64: id, 128: id, 256: id, 1024: id },
      crop: { x: 0, y: 0, size: 1 },
    };
    const view = mount(RecordForm, {
      attachTo: document.body,
      props: {
        descriptor: object([field('recordImage', 'image')]),
        original: state === 'existing' ? { recordImage: previous } : undefined,
      },
      global: {
        plugins: [createPinia()],
        provide: {
          [collaborationPort as symbol]: { upload: vi.fn() },
          [recordsPort as symbol]: {},
          [fieldsPort as symbol]: {
            resolve: () => ({ handler: new ImageHandler(), edit: ImageEditor, read: {} }),
          },
        },
        stubs: {
          ImageValue: true,
          UButton: { template: '<button><slot /></button>' },
          UModal: true,
        },
      },
    });
    views.push(view);
    const before = view.vm.collect();
    const image = view.getComponent(ImageEditor);
    const originalInput = image.props('input');
    await select(view, 'text/plain');
    expect(view.vm.collect()).toBeUndefined();
    const preview = view.get<HTMLButtonElement>('[aria-label="Заменить изображение"]');
    preview.element.focus();
    await flushPromises();
    const cancel = document.querySelector('[data-cancel-image-selection]');
    expect(cancel).not.toBeNull();
    expect(cancel?.closest('form')).toBeNull();
    await new DOMWrapper(cancel!).trigger('click');
    await flushPromises();
    expect(preview.attributes('aria-invalid')).not.toBe('true');
    expect(image.props('input')).toBe(originalInput);
    expect(view.vm.collect()).toEqual(before);
    view.vm.submit();
    expect(view.emitted('save')?.at(-1)?.[0]).toEqual(before);
    expect(notifications.error).not.toHaveBeenCalled();
  },
);
