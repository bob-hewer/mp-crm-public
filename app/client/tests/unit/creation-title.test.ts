// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';
import { ref } from 'vue';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import RecordForm from '@core/forms/RecordForm.vue';
import TextEditor from '@core/fields/views/TextEditor.vue';
import LongTextEditor from '@core/fields/views/LongTextEditor.vue';
import InlineFieldEditor from '@core/records/views/InlineFieldEditor.vue';
import { fieldsPort, recordsPort } from '@core/runtime/ports';
import { collaborationPort } from '@core/collaboration/api';
import { field, object, runtime } from './fixtures';

beforeEach(() => setActivePinia(createPinia()));

vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (key: string) => key,
    field: (_object: string, key: string) => key,
    locale: ref('ru'),
    timeZone: ref('UTC'),
  }),
}));
vi.mock('@core/forms/RemoteFieldChange.vue', () => ({ default: { template: '<span />' } }));
vi.mock('@core/forms/PreviewFieldValue.vue', () => ({ default: { template: '<span />' } }));
vi.mock('@core/relations/views/RelationInput.vue', () => ({ default: { template: '<span />' } }));
vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button><slot /></button>' },
}));
vi.mock('@nuxt/ui/components/Badge.vue', () => ({ default: { template: '<span />' } }));
const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));
function form(required = false, computed = false, type = 'short_text') {
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = mount(RecordForm, {
    attachTo: document.body,
    props: {
      descriptor: object([
        field('name', type, { required, computed }),
        field('image', 'image', { writable: false, uiEditable: false, editability: 'read_only' }),
      ]),
      creationNumber: 8,
    },
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: {
        [fieldsPort as symbol]: {
          resolve: (descriptor: Parameters<typeof runtime.resolve>[0]) => ({
            ...runtime.resolve(descriptor),
            edit: descriptor.type === 'long_text' ? LongTextEditor : TextEditor,
          }),
        },
        [recordsPort as symbol]: {},
        [collaborationPort as symbol]: {},
      },
    },
  });
  cleanups.push(() => {
    wrapper.unmount();
    cache.clear();
  });
  return wrapper;
}
it('keeps the technical name a placeholder through focus and generates the image from the current title', async () => {
  const wrapper = form();
  const title = wrapper.get<HTMLInputElement>('input.record-heading-input');
  expect(title.attributes('placeholder')).toBe('Без имени-08');
  expect(title.element.value).toBe('');
  expect(wrapper.get('[role="img"]').attributes('aria-label')).toBe('Без имени-08');
  await title.trigger('focus');
  expect(title.attributes('placeholder')).toBeUndefined();
  await title.trigger('blur');
  expect(title.attributes('placeholder')).toBe('Без имени-08');
  expect(wrapper.vm.collect()).toEqual({ name: null });
  await title.setValue('Music production');
  expect(wrapper.get('[role="img"]').attributes('aria-label')).toBe('Music production');
  expect(wrapper.vm.collect()).toEqual({ name: 'Music production' });
  await title.setValue('');
  expect(wrapper.get('[role="img"]').attributes('aria-label')).toBe('Без имени-08');
  wrapper.vm.reset();
  await wrapper.setProps({ original: { name: 'Без имени-08' } });
  await flushPromises();
  expect(title.element.value).toBe('Без имени-08');
  await title.trigger('focus');
  expect(title.element.value).toBe('Без имени-08');
  await title.setValue('');
  expect(title.attributes('placeholder')).toBeUndefined();
  await title.trigger('blur');
  expect(title.attributes('placeholder')).toBe('Без имени-08');
  expect(wrapper.vm.collect()).toEqual({ name: null });
});
it('does not let a technical placeholder satisfy a required title', async () => {
  const wrapper = form(true);
  expect(wrapper.get('input.record-heading-input').attributes('placeholder')).toBe('Без имени-08');
  expect(wrapper.vm.collect()).toBeUndefined();
  await wrapper.get('input.record-heading-input').setValue('Actual title');
  expect(wrapper.vm.collect()).toEqual({ name: 'Actual title' });
});
it('does not offer a technical placeholder for a computed title', () => {
  const wrapper = form(false, true);
  expect(wrapper.find('[placeholder]').exists()).toBe(false);
});
it('hides a long-text title placeholder throughout focus and restores it only when empty', async () => {
  const wrapper = form(false, false, 'long_text');
  const title = wrapper.get<HTMLTextAreaElement>('textarea');
  expect(title.attributes('placeholder')).toBe('Без имени-08');
  await title.trigger('focus');
  expect(title.attributes('placeholder')).toBeUndefined();
  expect(title.element.value).toBe('');
  await title.setValue('Draft');
  await title.setValue('');
  expect(title.attributes('placeholder')).toBeUndefined();
  await title.trigger('blur');
  expect(title.attributes('placeholder')).toBe('Без имени-08');
  expect(wrapper.vm.collect()).toEqual({ name: null });
});
it('previews an unnamed title for a cleared saved record without substituting it into the patch', async () => {
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const creationTitleNumber = vi.fn(async () => ({ number: 9 }));
  const descriptor = object();
  const wrapper = mount(InlineFieldEditor, {
    attachTo: document.body,
    props: {
      field: descriptor.fields[0]!,
      metadata: descriptor,
      record: {
        id: 'saved',
        objectKey: descriptor.key,
        version: 1,
        createdBy: null,
        updatedBy: null,
        createdAt: '2026-10-08T12:00:00Z',
        updatedAt: '2026-10-08T12:00:00Z',
        deletedAt: null,
        values: { name: 'Saved title' },
      },
      value: 'Saved title',
      objectKey: descriptor.key,
      modelRevision: descriptor.modelRevision,
      quiet: true,
      heading: true,
    },
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: {
        [recordsPort as symbol]: { creationTitleNumber },
        [fieldsPort as symbol]: {
          resolve: (item: Parameters<typeof runtime.resolve>[0]) => ({
            ...runtime.resolve(item),
            edit: TextEditor,
          }),
        },
      },
    },
  });
  cleanups.push(() => {
    wrapper.unmount();
    cache.clear();
  });
  const title = wrapper.get<HTMLInputElement>('input.record-heading-input');
  await flushPromises();
  expect(creationTitleNumber).toHaveBeenCalledTimes(1);
  title.element.focus();
  await flushPromises();
  expect(title.element.value).toBe('Saved title');
  await title.setValue('');
  await flushPromises();
  expect(creationTitleNumber).toHaveBeenCalledWith(
    descriptor.key,
    expect.any(AbortSignal),
    'saved',
  );
  expect(creationTitleNumber).toHaveBeenCalledTimes(1);
  expect(title.attributes('placeholder')).toBeUndefined();
  title.element.blur();
  await flushPromises();
  expect(title.attributes('placeholder')).toBe('Без имени-09');
  expect(title.element.value).toBe('');
  expect(wrapper.emitted('save')?.[0]?.[0]).toEqual({ name: null });
  await wrapper.setProps({ value: 'Без имени-09' });
  (wrapper.emitted('save')?.[0]?.[1] as () => void)();
  await flushPromises();
  expect(title.element.value).toBe('Без имени-09');
  await wrapper.setProps({ field: { ...descriptor.fields[0]!, required: true } });
  title.element.focus();
  await title.setValue('');
  await flushPromises();
  expect(title.attributes('placeholder')).toBeUndefined();
  title.element.blur();
  await flushPromises();
  expect(title.attributes('placeholder')).toBe('Без имени-09');
  expect(wrapper.emitted('save')).toHaveLength(1);
  const issue = wrapper.get('[role="alert"][data-field-error]');
  expect(issue.text()).toContain('required');
  expect(title.attributes('aria-invalid')).toBe('true');
  expect(title.attributes('aria-describedby')).toBe(issue.attributes('id'));
});
