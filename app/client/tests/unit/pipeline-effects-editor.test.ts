// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { z } from 'zod';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import USelect from '@nuxt/ui/components/Select.vue';
import FieldEditor from '@core/fields/FieldEditor.vue';
import { fieldsPort } from '@core/runtime/ports';
import { createFieldRuntime } from '../../src/bootstrap/register-fields';
import PipelineEffectsEditor from '@platform/configuration/views/PipelineEffectsEditor.vue';
import type { PipelineEffect } from '@core/pipelines/pipelines-api';
import { field, object } from './fixtures';

const notificationError = vi.hoisted(() => vi.fn());
vi.mock('@core/ui/use-notifications', () => ({
  useNotifications: () => ({ error: notificationError }),
}));

vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (key: string) => key,
    field: (_object: string, key: string) => key,
    timeZone: ref('Europe/Moscow'),
    locale: ref('ru'),
  }),
}));
vi.mock('@nuxt/ui/components/Select.vue', () => ({
  default: { props: ['items', 'modelValue'], emits: ['update:modelValue'], template: '<div />' },
}));
vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button><slot /></button>' },
}));
vi.mock('@core/fields/FieldEditor.vue', () => ({
  default: {
    props: ['field', 'entry', 'error', 'optionsPurpose'],
    emits: ['change'],
    template: '<div />',
  },
}));

let view: VueWrapper | undefined;
afterEach(() => {
  view?.unmount();
  notificationError.mockClear();
});
const metadata = object([
  field('amount', 'decimal'),
  field('closedAt', 'datetime'),
  field('assignee', 'relation'),
  field('status', 'enum', { config: { pipelineRole: 'status' } }),
  field('total', 'decimal', { computed: true }),
  field('readonly', 'short_text', { editability: 'read_only' }),
]);
const selectItems = z.object({
  items: z.array(z.object({ value: z.string(), label: z.string() })),
});
metadata.relations.push({
  sourceObject: metadata.key,
  key: 'assignee',
  field: 'assignee',
  kind: 'many_to_one',
  direction: 'forward',
  cardinality: 'one',
  relatedObjects: ['User'],
});
function render(effects: PipelineEffect[]) {
  view = mount(PipelineEffectsEditor, {
    props: { modelValue: effects, metadata },
    global: { provide: { [fieldsPort as symbol]: createFieldRuntime() } },
  });
  return view;
}

it('uses shared FieldEditor and precise field codec, preserving invalid draft until corrected', async () => {
  const view = render([{ field: 'amount', kind: 'set', value: '12345678901234567890.25' }]);
  const input = view.getComponent(FieldEditor);
  expect(input.props('entry').input).toBe('12345678901234567890.25');
  expect(input.props('optionsPurpose')).toBe('authoring');
  input.vm.$emit('change', { state: 'value', input: 'bad decimal' });
  await flushPromises();
  expect(input.props('entry').input).toBe('bad decimal');
  expect(view.emitted('update:modelValue')).toBeUndefined();
  expect(view.emitted('invalid')?.at(-1)).toEqual([true]);
  input.vm.$emit('change', { state: 'value', input: '98765432109876543210.75' });
  await flushPromises();
  expect(view.emitted('update:modelValue')?.at(-1)).toEqual([
    [{ field: 'amount', kind: 'set', value: '98765432109876543210.75' }],
  ]);
  expect(view.emitted('invalid')?.at(-1)).toEqual([false]);
});

it('offers only appropriate timestamp/actor operations and excludes managed, computed and readonly targets', async () => {
  const view = render([
    { field: 'closedAt', kind: 'now' },
    { field: 'assignee', kind: 'actor' },
  ]);
  const selects = view.findAllComponents(USelect);
  expect(selectItems.parse(selects[0]!.props()).items.map((item) => item.value)).toEqual([
    'set',
    'clear',
    'now',
  ]);
  expect(selectItems.parse(selects[1]!.props()).items.map((item) => item.value)).toEqual([
    'set',
    'clear',
    'actor',
  ]);
  expect(selectItems.parse(selects.at(-1)!.props()).items).toEqual([
    { value: 'amount', label: 'amount' },
  ]);
  selects[0]!.vm.$emit('update:modelValue', 'clear');
  await flushPromises();
  expect(view.emitted('update:modelValue')?.at(-1)?.[0]).toEqual([
    { field: 'closedAt', kind: 'clear' },
    { field: 'assignee', kind: 'actor' },
  ]);
});

it('marks stale target configuration invalid instead of silently losing the assignment', async () => {
  const effect: PipelineEffect = { field: 'missing', kind: 'set', value: 'saved' };
  const view = render([effect]);
  expect(notificationError).toHaveBeenCalledWith(
    'missing: Поле недоступно для изменения.',
    expect.any(Object),
  );
  expect(view.text()).not.toContain('Поле недоступно');
  expect(view.find('[role="alert"]').exists()).toBe(false);
  expect(view.emitted('invalid')?.at(-1)).toEqual([true]);
  await view.get('button[aria-label="Убрать изменение: missing"]').trigger('click');
  expect(view.emitted('update:modelValue')?.at(-1)).toEqual([[]]);
});
