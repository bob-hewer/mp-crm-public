// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { flushPromises, shallowMount } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import JobEditor from '@platform/operations/views/JobEditor.vue';
import DateEditor from '@core/fields/views/DateEditor.vue';
import RecordForm from '@core/forms/RecordForm.vue';
import { metadataPort, recordsPort } from '@core/runtime/ports';
import { operationsPort } from '@platform/operations/ports';
import { object } from './fixtures';

vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({ t: (key: string) => key, locale: ref('en'), timeZone: ref('UTC') }),
}));
vi.mock('@core/ui/use-notifications', () => ({
  useNotifications: () => ({ error: vi.fn(), success: vi.fn() }),
}));
const cache = new QueryClient();
afterEach(() => cache.clear());

it('prevents enqueueing with an unfinished run time until the same value is restored', async () => {
  const descriptor = object();
  const record = {
    objectKey: descriptor.key,
    id: crypto.randomUUID(),
    version: 1,
    values: { name: 'Old' },
  };
  const enqueue = vi.fn(async () => undefined);
  const editor = shallowMount(JobEditor, {
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      stubs: {
        UFormField: { template: '<div><slot /></div>' },
        RecordForm: {
          props: ['saveDisabled'],
          emits: ['save'],
          expose: ['validation'],
          data: () => ({ validation: { issues: {} } }),
          template: '<div />',
        },
      },
      provide: {
        [metadataPort as symbol]: {
          catalogue: async () => ({ objects: [descriptor] }),
          object: async () => descriptor,
        },
        [recordsPort as symbol]: { get: async () => record },
        [operationsPort as symbol]: { enqueue },
      },
    },
  });
  try {
    editor.getComponent({ name: 'USelect' }).vm.$emit('update:modelValue', descriptor.key);
    editor.getComponent({ name: 'UInput' }).vm.$emit('update:modelValue', record.id);
    await editor.get('form').trigger('submit');
    await flushPromises();
    const date = editor.getComponent(DateEditor);
    const form = editor.getComponent(RecordForm);
    date.vm.$emit('change', '2026-03-20T14:30:00');
    date.vm.$emit('incomplete', true);
    await flushPromises();
    expect(form.props('saveDisabled')).toBe(true);
    form.vm.$emit('save', { name: 'New' });
    expect(enqueue).not.toHaveBeenCalled();

    date.vm.$emit('incomplete', false);
    await flushPromises();
    expect(form.props('saveDisabled')).toBe(false);
    form.vm.$emit('save', { name: 'New' });
    await flushPromises();
    expect(enqueue).toHaveBeenCalledOnce();
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ runAt: '2026-03-20T14:30:00Z' }),
    );
  } finally {
    editor.unmount();
  }
});
