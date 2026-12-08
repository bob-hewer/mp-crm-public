// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import FieldRebuildButton from '@platform/configuration/views/FieldRebuildButton.vue';
import { fieldRebuildPort } from '@core/fields/rebuild-port';

vi.mock('@tanstack/vue-query', () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));
vi.mock('@core/ui/use-notifications', () => ({
  useNotifications: () => ({ success: vi.fn(), error: vi.fn() }),
}));
vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button><slot /></button>' },
}));
vi.mock('@nuxt/ui/components/Modal.vue', () => ({
  default: {
    props: ['open', 'title'],
    template:
      '<section v-if="open"><h2>{{ title }}</h2><slot name="body" /><slot name="footer" /></section>',
  },
}));
vi.mock('@nuxt/ui/components/Tooltip.vue', () => ({
  default: {
    props: ['open', 'text'],
    template: '<slot /><span v-if="open" role="tooltip">{{ text }}</span>',
  },
}));

describe('selected field rebuild', () => {
  it.each([
    ['Да', true],
    ['Нет', false],
  ] as const)('starts with automation choice %s', async (label, runAutomations) => {
    const rebuild = vi.fn().mockResolvedValue({});
    const wrapper = mount(FieldRebuildButton, {
      props: { objectKey: 'Invoice', fieldKey: 'total', label: 'Итого' },
      global: { provide: { [fieldRebuildPort as symbol]: { rebuild } } },
    });
    expect(rebuild).not.toHaveBeenCalled();
    await wrapper.get('button').trigger('click');
    expect(wrapper.get('h2').text()).toBe('Запускать автоматизации?');
    const choice = () => wrapper.findAll('button').find((button) => button.text() === label)!;
    await choice().trigger('click');
    await flushPromises();
    expect(rebuild).toHaveBeenCalledWith({
      objectKey: 'Invoice',
      fieldKey: 'total',
      runAutomations,
      idempotencyKey: expect.any(String),
    });
    const first = rebuild.mock.calls[0]![0].idempotencyKey;
    await wrapper.get('button').trigger('click');
    await choice().trigger('click');
    await flushPromises();
    expect(rebuild.mock.calls[1]![0].idempotencyKey).not.toBe(first);
    wrapper.unmount();
  });

  it('preserves idempotency for a failed request retry', async () => {
    const rebuild = vi.fn().mockRejectedValueOnce(new Error('network')).mockResolvedValue({});
    const wrapper = mount(FieldRebuildButton, {
      props: { objectKey: 'Invoice', fieldKey: 'total', label: 'Итого' },
      global: { provide: { [fieldRebuildPort as symbol]: { rebuild } } },
    });
    await wrapper.get('button').trigger('click');
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Нет')!
      .trigger('click');
    await flushPromises();
    expect(wrapper.find('h2').exists()).toBe(true);
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Нет')!
      .trigger('click');
    await flushPromises();
    expect(rebuild.mock.calls[1]![0]).toEqual(rebuild.mock.calls[0]![0]);
    wrapper.unmount();
  });
});

it('queues the fill action for a generated field without an automation choice', async () => {
  const fillGenerated = vi.fn().mockResolvedValue(undefined);
  const wrapper = mount(FieldRebuildButton, {
    props: { objectKey: 'Invoice', fieldKey: 'reference', label: 'Номер', fillGenerated: true },
    global: { provide: { [fieldRebuildPort as symbol]: { fillGenerated } } },
  });
  try {
    const button = wrapper.get('button');
    expect(button.text()).toBe('Применить для всех');
    await button.trigger('click');
    await flushPromises();
    expect(fillGenerated).toHaveBeenCalledWith({
      objectKey: 'Invoice',
      fieldKey: 'reference',
      idempotencyKey: expect.any(String),
    });
    expect(wrapper.find('h2').exists()).toBe(false);
  } finally {
    wrapper.unmount();
  }
});

it('explains why an unsaved generated field cannot enqueue a job', async () => {
  const fillGenerated = vi.fn().mockResolvedValue(undefined);
  const wrapper = mount(FieldRebuildButton, {
    props: {
      objectKey: 'Invoice',
      fieldKey: 'reference',
      label: 'Номер',
      fillGenerated: true,
      saveRequired: true,
    },
    global: { provide: { [fieldRebuildPort as symbol]: { fillGenerated } } },
  });
  try {
    await wrapper.get('button').trigger('click');
    expect(wrapper.get('[role="status"]').text()).toBe(
      'Сначала сохраните поле. Затем можно заполнить пустые значения в существующих записях.',
    );
    expect(fillGenerated).not.toHaveBeenCalled();
    await wrapper.setProps({ saveRequired: false });
    expect(wrapper.find('[role="status"]').exists()).toBe(false);
  } finally {
    wrapper.unmount();
  }
});

it('explains an unsaved expression in a tooltip without adding a status row', async () => {
  const rebuild = vi.fn();
  const wrapper = mount(FieldRebuildButton, {
    props: {
      objectKey: 'Invoice',
      fieldKey: 'reference',
      label: 'Код',
      recalculateExpression: true,
      saveRequired: true,
    },
    global: { provide: { [fieldRebuildPort as symbol]: { rebuild } } },
  });
  try {
    await wrapper.get('button').trigger('click');
    expect(wrapper.find('[role="status"]').exists()).toBe(false);
    expect(wrapper.get('[role="tooltip"]').text()).toContain('Сохраните поле');
    expect(rebuild).not.toHaveBeenCalled();
  } finally {
    wrapper.unmount();
  }
});
