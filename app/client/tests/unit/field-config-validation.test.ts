// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';
import FieldConfigEditor from '@platform/configuration/views/FieldConfigEditor.vue';

vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({ t: (key: string) => key, locale: ref('ru') }),
}));
vi.mock('@iconify/vue', () => ({ Icon: { template: '<span />' }, iconLoaded: () => true }));

it.each([
  {
    type: 'decimal',
    key: 'precision',
    invalid: '13',
    message: 'Введите число от 0 до 12.',
  },
  {
    type: 'short_text',
    key: 'minLength',
    invalid: '-',
    message: 'Введите целое число.',
  },
])('floats an invalid $key setting while retaining its draft until correction', async (sample) => {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/', component: { template: '<div />' } }],
  });
  await router.push('/');
  const view = mount(FieldConfigEditor, {
    attachTo: document.body,
    props: { type: sample.type, config: { [sample.key]: 2 } },
    global: { plugins: [router] },
  });
  try {
    const label = view
      .findAll('label')
      .find((element) => element.text().startsWith(`fieldConfig_${sample.key}`))!;
    const input = view.get(`[id="${label.attributes('for')}"]`);
    (input.element as HTMLInputElement).focus();
    await input.setValue(sample.invalid);
    await flushPromises();

    expect(input.attributes('aria-invalid')).toBe('true');
    expect(view.emitted('validity')).toEqual([[true], [false]]);
    expect(view.emitted('change')).toBeUndefined();
    const description = view.get(`[id="${input.attributes('aria-describedby')}"]`);
    expect(description.text()).toBe(sample.message);
    expect(description.classes()).toContain('sr-only');
    expect((input.element as HTMLInputElement).value).toBe(sample.invalid);
    const popup = document.querySelector('[data-field-error-tooltip]');
    expect(popup?.textContent).toBe(sample.message);
    expect(view.element.contains(popup)).toBe(false);

    await input.setValue('3');
    await flushPromises();
    expect(input.attributes('aria-invalid')).not.toBe('true');
    expect(input.attributes('aria-describedby')).toBeUndefined();
    expect(view.emitted('validity')).toEqual([[true], [false], [true]]);
    expect(view.emitted('change')).toEqual([[{ [sample.key]: 3 }]]);
  } finally {
    view.unmount();
    router.options.history.destroy();
    await flushPromises();
  }
});

it('previews padded generated numbers with the exact prefix and suffix', async () => {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/', component: { template: '<div />' } }],
  });
  await router.push('/');
  const view = mount(FieldConfigEditor, {
    props: {
      type: 'auto_number',
      config: { prefix: 'INV ', suffix: ' / EU', digits: 3, start: 17 },
    },
    global: { plugins: [router] },
  });
  try {
    expect(
      view.get<HTMLInputElement>('input[aria-label="fieldConfig_preview"]:disabled').element.value,
    ).toBe('INV 017 / EU');
    await view.setProps({ config: { digits: 2, start: 100 } });
    expect(
      view.get<HTMLInputElement>('input[aria-label="fieldConfig_preview"]:disabled').element.value,
    ).toBe('100');
    await view.setProps({ config: {} });
    expect(
      view.get<HTMLInputElement>('input[aria-label="fieldConfig_preview"]:disabled').element.value,
    ).toBe('000001');
    await view.setProps({ config: { digits: 2, start: 0 } });
    expect(
      view.get<HTMLInputElement>('input[aria-label="fieldConfig_preview"]:disabled').element.value,
    ).toBe('00');
  } finally {
    view.unmount();
    router.options.history.destroy();
  }
});

it('blocks saving a generated number when its padding is out of range', async () => {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/', component: { template: '<div />' } }],
  });
  await router.push('/');
  const view = mount(FieldConfigEditor, {
    props: { type: 'auto_number', config: {} },
    global: { plugins: [router] },
  });
  try {
    const digits = view.findAll('label').find((label) => label.text() === 'fieldConfig_digits')!;
    const input = view.get(`[id="${digits.attributes('for')}"]`);
    await input.setValue('20');
    expect(input.attributes('aria-invalid')).toBe('true');
    expect(view.emitted('validity')).toEqual([[true], [false]]);
    await input.setValue('1');
    expect(view.emitted('validity')).toEqual([[true], [false], [true]]);
    expect(view.emitted('change')).toEqual([[{ digits: 1 }]]);
  } finally {
    view.unmount();
    router.options.history.destroy();
  }
});
