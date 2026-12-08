// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import WorkflowValue from '@platform/automations/views/WorkflowValue.vue';
import { workflowValidationAttemptKey } from '@platform/automations/application/workflow-validation';
vi.mock('@iconify/vue', () => ({ Icon: { template: '<span />' }, iconLoaded: () => true }));

it.each([
  { invoice: { amount: '13500.75', items: [null, false, 0, ''], owner: { $ref: 'input.owner' } } },
  [{ nested: [0, false] }, null],
])('preserves structured HTTP JSON and keeps invalid edits out of the model', async (value) => {
  const attempted = ref(false);
  const view = mount(WorkflowValue, {
    props: { modelValue: value, label: 'Body', sources: [], structured: true },
    global: {
      provide: { [workflowValidationAttemptKey as symbol]: attempted },
      stubs: {
        USelect: true,
        UTextarea: {
          props: ['modelValue'],
          emits: ['update:modelValue'],
          template:
            '<textarea :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
        },
      },
    },
  });
  expect(view.emitted('update:modelValue')).toBeUndefined();
  expect(JSON.parse(view.get('textarea').element.value)).toEqual(value);
  await view.get('textarea').setValue('{"broken":');
  expect(view.emitted('invalid')?.at(-1)).toEqual([true]);
  expect(view.text()).not.toContain('Применить JSON');
  expect(view.find('[data-slot="error"]').exists()).toBe(false);
  expect(view.emitted('invalid')?.at(-1)).toEqual([true]);
  attempted.value = true;
  await flushPromises();
  expect(view.get('[data-slot="error"]').text()).toContain('Некорректный JSON');
  expect(view.get('textarea').element.value).toBe('{"broken":');
  expect(view.emitted('update:modelValue')).toBeUndefined();
  await view.get('textarea').setValue(JSON.stringify(value));
  expect(view.emitted('update:modelValue')).toEqual([[value]]);
  expect(view.emitted('invalid')?.at(-1)).toEqual([false]);
  view.unmount();
});

it.each(['literal JSON-looking text', '{"invoice":1}', false, 0, null])(
  'keeps an intentional scalar body untouched',
  (value) => {
    const view = mount(WorkflowValue, {
      props: { modelValue: value, label: 'Body', sources: [], structured: true },
      global: { stubs: { USelect: true, UInput: true } },
    });
    expect(view.find('textarea[aria-label="Body: JSON"]').exists()).toBe(false);
    expect(view.emitted('update:modelValue')).toBeUndefined();
    view.unmount();
  },
);

it('applies valid JSON while typing without replacing formatting or introducing an extra button', async () => {
  const attempted = ref(false);
  const view = mount(WorkflowValue, {
    props: { modelValue: { original: true }, label: 'Body', sources: [], structured: true },
    global: {
      provide: { [workflowValidationAttemptKey as symbol]: attempted },
    },
  });
  await view.get('textarea[aria-label="Body: JSON"]').setValue('{ "new": 42 }');
  expect(view.emitted('update:modelValue')?.at(-1)).toEqual([{ new: 42 }]);
  expect(view.emitted('invalid')?.at(-1)).toEqual([false]);
  expect(view.find('[data-slot="error"]').exists()).toBe(false);
  await view.setProps({ modelValue: { new: 42 } });
  attempted.value = true;
  await flushPromises();
  expect(view.find('[data-slot="error"]').exists()).toBe(false);
  expect(view.get('textarea').element.value).toBe('{ "new": 42 }');
  expect(view.get('textarea').attributes('rows')).toBe('1');
  expect(view.findAll('button')).toHaveLength(1); // The fx segment is the only action.
  await view.get('textarea').setValue('');
  expect(view.emitted('update:modelValue')?.at(-1)).toEqual([null]);
  await view.setProps({ modelValue: null });
  expect(view.get('textarea').element.value).toBe('');
  expect(view.emitted('invalid')?.at(-1)).toEqual([false]);
  view.unmount();
});
