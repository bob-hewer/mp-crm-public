// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DOMWrapper, flushPromises, mount } from '@vue/test-utils';
import { ref } from 'vue';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import TaskCardSchedule from '@core/records/views/TaskCardSchedule.vue';
import EnumEditor from '@core/fields/views/EnumEditor.vue';
import OptionPillMenu from '@core/ui/OptionPillMenu.vue';
import type { RecordEnvelope, RecordValues } from '@core/records/contracts';
import { optionsPort, type AvailableOptions } from '@core/fields/options-api';
import { recordsPort } from '@core/runtime/ports';
import { field, object } from './fixtures';

const update = vi.hoisted(() => vi.fn());
const updateQueued = vi.hoisted(() => vi.fn());
vi.mock('@core/records/use-record-actions', () => ({
  useRecordActions: () => ({ busy: ref(false), update, updateQueued }),
}));
vi.mock('@core/preferences/use-preferences', () => ({
  usePreferences: () => ({ values: ref({ taskDayStart: '06:00' }) }),
}));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (key: string) => key,
    field: (_object: string, key: string) => key,
    enumLabel: (_object: string, _field: string, _key: string, label: string) => label,
    locale: ref('ru'),
    timeZone: ref('UTC'),
  }),
}));
vi.mock('@nuxt/ui/components/DropdownMenu.vue', () => ({
  default: {
    props: ['items'],
    template:
      '<div><slot/><button v-for="item in items.flat()" :disabled="item.disabled" @click="item.onSelect($event)">{{item.label}}</button></div>',
  },
}));
vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button><slot/></button>' },
}));
vi.mock('@core/ui/OptionPill.vue', () => ({
  default: { props: ['label'], template: '<span>{{label}}</span>' },
}));
vi.mock('@core/ui/AppIcon.vue', () => ({ default: { template: '<i/>' } }));

const options = [
  { key: 'low', label: 'Low' },
  { key: 'normal', label: 'Normal' },
  { key: 'high', label: 'High' },
  { key: 'retired', label: 'Retired', active: false },
];
const row = {
  objectKey: 'WorkItem',
  id: '00000000-0000-4000-8000-000000000001',
  version: 7,
  values: { priority: 'normal', amount: 1, completed: false },
  deletedAt: null,
};
const close: (() => void)[] = [];
beforeEach(() => {
  updateQueued.mockImplementation(async (source: () => RecordEnvelope, values: RecordValues) => {
    const record = source();
    return { ...record, version: record.version + 1, values: { ...record.values, ...values } };
  });
});
afterEach(() => {
  for (const cleanup of close.splice(0)) cleanup();
  update.mockClear();
  updateQueued.mockReset();
});
function render(overrides: Parameters<typeof field>[2] = {}, mode?: 'create' | 'patch') {
  const priority = field('priority', 'enum', {
    ...overrides,
    config: {
      options,
      optionRules: [
        {
          conditions: [{ field: 'amount', op: 'eq', value: 1 }],
          optionKeys: ['low'],
          input: 'current',
        },
      ],
    },
  });
  const metadata = object([field('amount', 'integer'), priority]);
  const resolve = vi.fn(async (): Promise<AvailableOptions> => ({
    sourceRevision: 'options-1',
    contextRevision: 'context-1',
    items: [
      {
        key: 'low',
        label: 'Low',
        order: 0,
        active: true,
        selectable: true,
        color: null,
        icon: null,
        description: null,
        itemId: null,
        catalogId: null,
      },
    ],
    selected: [
      {
        key: 'normal',
        label: 'Normal',
        order: 1,
        active: true,
        selectable: false,
        color: null,
        icon: null,
        description: null,
        itemId: null,
        catalogId: null,
      },
    ],
    dependencies: { current: ['amount'], persisted: [], related: [] },
  }));
  const cache = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  const wrapper = mount(TaskCardSchedule, {
    attachTo: document.body,
    props: {
      metadata,
      record: mode ? undefined : row,
      values: row.values,
      fieldKey: 'priority',
      disabled: false,
      mode,
    },
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: {
        [optionsPort as symbol]: { resolve },
        [recordsPort as symbol]: { addCustomOption: vi.fn() },
      },
      stubs: {
        TaskSchedulePopover: true,
        TaskReminderControl: true,
        TaskRepeatControl: true,
        RecordField: true,
      },
    },
  });
  close.push(() => {
    wrapper.unmount();
    cache.clear();
  });
  return { wrapper, resolve };
}

describe('compact record priority uses ordinary field rules', () => {
  it('offers resolved options and keeps the saved historical option disabled', async () => {
    const { wrapper, resolve } = render({ required: true });
    await flushPromises();
    const select = wrapper.getComponent({ name: 'SelectMenu' });
    const choices = select.props('items') as { label: string; key: string; disabled: boolean }[];
    expect(choices).toHaveLength(2);
    expect(choices).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: 'low', label: 'Low', disabled: false }),
        expect.objectContaining({ key: 'normal', label: 'Normal', disabled: true }),
      ]),
    );
    expect(select.props('modelValue')).toBe('normal');
    expect(select.props('clear')).toBeFalsy();
    select.vm.$emit('update:modelValue', 'low');
    await flushPromises();
    expect(updateQueued).toHaveBeenCalledWith(
      expect.any(Function),
      { priority: 'low' },
      'model-revision',
      expect.any(Function),
      undefined,
      { errorMode: 'throw' },
    );
    expect(resolve).toHaveBeenCalledWith(
      'WorkItem',
      'priority',
      expect.objectContaining({
        recordId: row.id,
        expectedVersion: 7,
        modelRevision: 'model-revision',
      }),
      expect.any(AbortSignal),
    );
  });

  it('prevents inline updates when quick editing is disabled', async () => {
    const { wrapper } = render({ inlineEditable: false });
    await flushPromises();
    const select = wrapper.getComponent({ name: 'SelectMenu' });
    expect(select.props('disabled')).toBe(true);
    expect(update).not.toHaveBeenCalled();
    expect(updateQueued).not.toHaveBeenCalled();
  });

  it('keeps quick-edit restrictions separate from create form editing', async () => {
    const { wrapper, resolve } = render({ inlineEditable: false }, 'create');
    await flushPromises();
    const select = wrapper.getComponent({ name: 'SelectMenu' });
    expect(select.props('disabled')).toBeFalsy();
    select.vm.$emit('update:modelValue', 'low');
    await flushPromises();
    expect(wrapper.emitted('change')).toEqual([[{ priority: 'low' }]]);
    expect(update).not.toHaveBeenCalled();
    expect(updateQueued).not.toHaveBeenCalled();
    expect(resolve.mock.calls).toHaveLength(1);
  });

  it('retains a rejected priority on its control and retries that selection without a global error', async () => {
    updateQueued.mockRejectedValueOnce(new Error('Priority rejected'));
    const { wrapper } = render();
    await flushPromises();
    wrapper.getComponent({ name: 'SelectMenu' }).vm.$emit('update:modelValue', 'low');
    await flushPromises();
    expect(wrapper.getComponent(EnumEditor).props('input')).toBe('low');
    expect(wrapper.getComponent(EnumEditor).props('invalid')).toBe(true);
    const trigger = wrapper.get<HTMLElement>('[role="combobox"]');
    expect(trigger.attributes('aria-invalid')).toBe('true');
    expect(trigger.attributes('aria-describedby')).toBe(
      wrapper.get('[data-field-error]').attributes('id'),
    );
    expect(wrapper.get('[data-field-error]').text()).toBe(
      'Повторите попытку или передайте диагностику администратору.',
    );
    expect(wrapper.get('[data-field-error]').classes()).toContain('sr-only');
    expect(update).not.toHaveBeenCalled();
    expect(updateQueued.mock.calls[0]?.[5]).toEqual({ errorMode: 'throw' });
    await wrapper.setProps({ record: { ...row, version: 8 } });
    await flushPromises();
    expect(wrapper.getComponent(EnumEditor).props('input')).toBe('low');
    expect(wrapper.get('[data-field-error]').text()).toBe(
      'Повторите попытку или передайте диагностику администратору.',
    );
    trigger.element.focus();
    await flushPromises();
    const retry = document.querySelector<HTMLElement>('[data-retry-task-priority]');
    expect(retry).not.toBeNull();
    await new DOMWrapper(retry!).trigger('click');
    await flushPromises();
    expect(updateQueued).toHaveBeenCalledTimes(2);
    expect(updateQueued.mock.calls[1]?.[1]).toEqual({ priority: 'low' });
    expect(wrapper.getComponent(EnumEditor).props('input')).toBe('low');
    expect(wrapper.find('[data-field-error]').exists()).toBe(false);
  });

  it('does not carry a rejected priority into another record', async () => {
    updateQueued.mockRejectedValueOnce(new Error('Priority rejected'));
    const { wrapper } = render();
    await flushPromises();
    wrapper.getComponent(EnumEditor).vm.$emit('change', 'low');
    await flushPromises();
    expect(wrapper.getComponent(EnumEditor).props('input')).toBe('low');
    await wrapper.setProps({
      record: {
        ...row,
        id: '00000000-0000-4000-8000-000000000002',
        values: { ...row.values, priority: 'high' },
      },
      values: { ...row.values, priority: 'high' },
    });
    await flushPromises();
    expect(wrapper.getComponent(EnumEditor).props('input')).toBe('high');
    expect(wrapper.find('[data-field-error]').exists()).toBe(false);
  });

  it('forwards validation attributes, styling and listeners to both native priority triggers', async () => {
    const focus = vi.fn();
    const wrapper = mount(OptionPillMenu, {
      props: { options, values: ['normal'], label: 'Priority', deferred: true },
      attrs: {
        'aria-invalid': 'true',
        'aria-describedby': 'priority-error',
        class: 'priority-style',
        style: { width: '200px' },
        onFocus: focus,
      },
    });
    close.push(() => wrapper.unmount());
    for (const deferred of [true, false]) {
      const trigger = wrapper.get('.pill-menu-trigger');
      expect(trigger.attributes('aria-invalid')).toBe('true');
      expect(trigger.attributes('aria-describedby')).toBe('priority-error');
      expect(trigger.classes()).toContain('priority-style');
      expect(trigger.attributes('style')).toContain('width: 200px');
      await trigger.trigger('focus');
      if (deferred) await trigger.trigger('click');
    }
    expect(focus).toHaveBeenCalledTimes(2);
    await wrapper.setProps({ disabled: true });
    expect(wrapper.get('.pill-menu-trigger').attributes('disabled')).toBeDefined();
  });
});
