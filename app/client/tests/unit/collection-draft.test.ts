// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { mount } from '@vue/test-utils';
import { defineComponent, h, ref } from 'vue';
import RecordForm from '@core/forms/RecordForm.vue';
import ArrayEditor from '@core/fields/views/ArrayEditor.vue';
import { createFieldRuntime } from '../../src/bootstrap/register-fields';
import { fieldsPort, recordsPort } from '@core/runtime/ports';
import { compileDraft, type ControlDraft, type DraftEntry } from '@core/forms/record-draft';
import { field, object } from './fixtures';
beforeEach(() => setActivePinia(createPinia()));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (key: string) => key,
    field: (_: string, key: string) => key,
    locale: ref('en'),
    timeZone: ref('UTC'),
  }),
}));
vi.mock('@nuxt/ui/components/Input.vue', () => ({
  default: defineComponent({
    inheritAttrs: false,
    props: ['modelValue'],
    emits: ['update:modelValue'],
    setup(props, { emit, attrs, slots }) {
      return () =>
        h('div', [
          h('input', {
            ...attrs,
            value: props.modelValue,
            onInput: (event: Event) =>
              emit('update:modelValue', (event.target as HTMLInputElement).value),
          }),
          h('div', { 'data-slot': 'trailing' }, slots['trailing']?.()),
        ]);
    },
  }),
}));
vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button type="button"><slot /></button>' },
}));
vi.mock('@nuxt/ui/components/Badge.vue', () => ({ default: { template: '<span />' } }));
vi.mock('@core/forms/PreviewFieldValue.vue', () => ({ default: { template: '<span />' } }));
const runtime = createFieldRuntime();
const global = { provide: { [fieldsPort as symbol]: runtime, [recordsPort as symbol]: {} } };
const model = object([field('links', 'multi_url')]);
function form(initialEntries?: Record<string, DraftEntry>) {
  return mount(RecordForm, {
    global,
    props: { descriptor: model, original: { links: [] }, initialEntries },
  });
}
describe('nested collection input belongs to the field draft', () => {
  it('includes an unadded row in Save exactly once and restores it across mounts', async () => {
    const wrapper = form();
    await wrapper.get('input').setValue('https://example.com');
    expect(wrapper.emitted('dirty')?.at(-1)).toEqual([true]);
    expect(wrapper.vm.collect()).toEqual({ links: ['https://example.com'] });
    const entry = wrapper.getComponent(ArrayEditor).emitted('pending')?.at(-1)?.[0] as ControlDraft;
    wrapper.unmount();
    const restored = form({ links: { input: '[]', state: 'value', controls: entry } });
    expect((restored.get('input').element as HTMLInputElement).value).toBe('https://example.com');
    expect(restored.vm.collect()).toEqual({ links: ['https://example.com'] });
    await restored.getComponent(ArrayEditor).get('button').trigger('click');
    expect(restored.vm.collect()).toEqual({ links: ['https://example.com'] });
    expect(restored.getComponent(ArrayEditor).findAll('input')).toHaveLength(2);
    restored.unmount();
  });
  it('blocks invalid raw input and preserves the exact text', async () => {
    const wrapper = form();
    await wrapper.get('input').setValue('https://unfinished host');
    expect(wrapper.vm.collect()).toBeUndefined();
    await expect
      .poll(() => wrapper.findAll('[role="alert"][data-field-error]').map((item) => item.text()))
      .toContain('invalidUrl');
    expect((wrapper.get('input').element as HTMLInputElement).value).toBe(
      'https://unfinished host',
    );
    await wrapper.get('input').setValue('');
    expect(wrapper.vm.collect()).toEqual({});
    wrapper.unmount();
  });
  it('refuses unresolved relation text without fabricating a reference', () => {
    const descriptor = object([field('related', 'relation_many')]);
    expect(
      compileDraft(
        descriptor,
        {
          related: {
            state: 'value',
            input: '[]',
            controls: { input: '[]', search: 'unselected', invalid: true },
          },
        },
        {},
        runtime,
        'UTC',
        'en',
      ).issues,
    ).toEqual([{ field: 'related', code: 'invalidValue' }]);
  });
  it('preserves the unadded row while removing an existing element', async () => {
    const wrapper = mount(RecordForm, {
      global,
      props: { descriptor: model, original: { links: ['https://old.example'] } },
    });
    await wrapper.findAll('input')[1]!.setValue('https://new.example');
    await wrapper.findAll('input')[0]!.setValue('');
    await wrapper.findAll('input')[0]!.trigger('focusout');
    expect((wrapper.get('input').element as HTMLInputElement).value).toBe('https://new.example');
    expect(wrapper.vm.collect()).toEqual({ links: ['https://new.example'] });
    wrapper.unmount();
  });
  it('filters empty rows on Save before blur, retains the bottom input, and submits a replacement array', async () => {
    const wrapper = mount(RecordForm, {
      global,
      props: {
        descriptor: model,
        original: { links: ['https://first.example', 'https://second.example'] },
      },
    });
    await wrapper.findAll('input')[0]!.trigger('focus');
    const clear = wrapper.get('[data-clear-value]');
    expect(clear.element.closest('[data-slot="trailing"]')).not.toBeNull();
    await clear.trigger('click');
    expect(wrapper.vm.collect()).toEqual({ links: ['https://second.example'] });
    expect(wrapper.findAll('input')).toHaveLength(3);
    await wrapper.findAll('input')[0]!.trigger('focusout');
    expect(wrapper.findAll('input')).toHaveLength(2);
    await wrapper.findAll('input')[1]!.trigger('focus');
    await wrapper.findAll('input')[1]!.trigger('focusout');
    expect(wrapper.findAll('input')).toHaveLength(2);
    wrapper.unmount();
  });
});
