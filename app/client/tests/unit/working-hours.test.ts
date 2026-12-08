// @vitest-environment happy-dom
import { mount, flushPromises } from '@vue/test-utils';
import { expect, it, vi } from 'vitest';
import { parseTime } from '@internationalized/date';
import WorkingHoursControl from '@core/resources/WorkingHoursControl.vue';
import { readWeek, writeWeek } from '@core/resources/working-hours';
import { ApiError } from '@core/http/errors';
vi.mock('@core/i18n/use-labels', () => ({ useLabels: () => ({ t: (key: string) => key }) }));

function setup(save: (values: string[]) => boolean | Promise<boolean>) {
  return mount(WorkingHoursControl, {
    props: { value: [], save },
    global: {
      stubs: {
        UButton: { template: '<button><slot/></button>' },
        UModal: {
          props: ['open'],
          template: '<section v-if="open"><slot name="body"/><slot name="footer"/></section>',
        },
        USelect: {
          props: ['modelValue', 'items'],
          emits: ['update:modelValue'],
          template:
            '<select :value="modelValue" @change="$emit(\'update:modelValue\',$event.target.value)"><option v-for="item in items" :value="item.value">{{item.label}}</option></select>',
        },
        UInputTime: {
          props: ['modelValue'],
          emits: ['update:modelValue'],
          methods: { parseTime },
          template:
            '<input :value="modelValue?.toString().slice(0, 5) ?? \'\'" @input="$emit(\'update:modelValue\',parseTime($event.target.value))"/>',
        },
      },
    },
  });
}

it('round-trips split shifts, overnight work and midnight without assigning days off', () => {
  const hours = ['1 09:00-12:00', '1 13:00-18:00', '5 20:00-02:00', '7 00:00-24:00'];
  expect(writeWeek(readWeek(hours))).toEqual(hours);
});

it('applies daily ranges to each weekday, then allows independent days and cancellation', async () => {
  const save = vi.fn(() => true);
  const view = setup(save);
  const click = async (text: string) =>
    view
      .findAll('button')
      .find((b) => b.text() === text)!
      .trigger('click');
  await click('Круглосуточно');
  await view.get('select').setValue('daily');
  await view.get('[aria-label="Конец интервала"]').setValue('12:00');
  await click('Интервал');
  const inputs = view.findAll('input');
  await inputs[2]!.setValue('13:00');
  await inputs[3]!.setValue('18:00');
  await view.get('select').setValue('weekly');
  const remove = view.findAll('button[aria-label="Убрать интервал"]');
  await remove[13]!.trigger('click');
  await remove[12]!.trigger('click');
  await click('Применить');
  await flushPromises();
  const expected = Array.from({ length: 6 }, (_, i) => [
    `${i + 1} 09:00-12:00`,
    `${i + 1} 13:00-18:00`,
  ]).flat();
  expect(save).toHaveBeenCalledWith(expected);
  await view.setProps({ value: expected });
  await click('По дням недели · 6 из 7');
  await view.get('select').setValue('unlimited');
  await click('Отмена');
  expect(save).toHaveBeenCalledTimes(1);
  view.unmount();
});

it.each([
  {
    code: 'VALIDATION_FAILED',
    error: new ApiError(422, 'VALIDATION_FAILED', 'Invalid working hours'),
    expected: 'Проверьте введённые значения и повторите попытку.',
  },
  {
    code: 'NETWORK_ERROR',
    error: new ApiError(0, 'NETWORK_ERROR', 'Network error'),
    expected:
      'Результат операции неизвестен. Проверьте соединение и состояние записи перед повтором.',
  },
])(
  'keeps a rejected working-hours draft and its local error until successful retry: $code',
  async ({ error, expected }) => {
    const save = vi
      .fn<(values: string[]) => Promise<boolean>>()
      .mockRejectedValueOnce(error)
      .mockResolvedValue(true);
    const view = setup(save);
    const unhandled = vi.fn();
    view.vm.$.appContext.config.errorHandler = unhandled;
    const click = async (text: string) =>
      view
        .findAll('button')
        .find((button) => button.text() === text)!
        .trigger('click');
    await click('Круглосуточно');
    await view.get('select').setValue('daily');
    await view.get('[aria-label="Конец интервала"]').setValue('17:00');
    await click('Применить');
    await flushPromises();
    expect(unhandled).not.toHaveBeenCalled();
    expect(view.get('[role="alert"]').text()).toBe(expected);
    expect(view.get('select').element.value).toBe('daily');
    expect(view.get<HTMLInputElement>('[aria-label="Конец интервала"]').element.value).toBe(
      '17:00',
    );
    await view.get('[aria-label="Конец интервала"]').setValue('16:00');
    expect(view.get('[role="alert"]').text()).toBe(expected);
    expect(save).toHaveBeenCalledTimes(1);
    await click('Применить');
    await flushPromises();
    expect(save).toHaveBeenLastCalledWith(
      Array.from({ length: 7 }, (_, i) => `${i + 1} 09:00-16:00`),
    );
    expect(view.find('section').exists()).toBe(false);
    expect(view.find('[role="alert"]').exists()).toBe(false);
    expect(unhandled).not.toHaveBeenCalled();
    view.unmount();
  },
);
