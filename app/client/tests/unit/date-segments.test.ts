// @vitest-environment happy-dom
import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import DateSegments from '@core/fields/views/DateSegments.vue';

describe('segmented date entry', () => {
  it('inserts separators and emits a valid date after filling only segments', async () => {
    const wrapper = mount(DateSegments, {
      props: { input: '', pattern: 'dd.mm.yyyy, HH:mm', locale: 'ru', dateOnly: false },
    });
    const inputs = wrapper.findAll('input');
    for (const [index, value] of ['20', '09', '2026', '22', '37'].entries()) {
      await inputs[index]!.setValue(value);
      const emitted = wrapper.emitted('change')?.at(-1)?.[0];
      await wrapper.setProps({ input: String(emitted) });
    }
    expect(wrapper.text()).toContain('.');
    expect(wrapper.emitted('change')?.at(-1)).toEqual(['2026-09-20T22:37:00']);
    expect(inputs.map((input) => input.element.value)).toEqual(['20', '09', '2026', '22', '37']);
    wrapper.unmount();
  });
  it('does not change stored seconds on focus or blur, and responds to clear', async () => {
    const wrapper = mount(DateSegments, {
      props: {
        input: '2026-09-20T22:37:43',
        pattern: 'dd.mm.yyyy, HH:mm',
        locale: 'ru',
        dateOnly: false,
      },
    });
    await wrapper.find('input').trigger('focus');
    await wrapper.find('input').trigger('blur');
    expect(wrapper.emitted('change')).toBeUndefined();
    await wrapper.setProps({ input: '' });
    expect(wrapper.findAll('input').every((input) => input.element.value === '')).toBe(true);
    wrapper.unmount();
  });
  it('accepts a month number for the textual month segment', async () => {
    const wrapper = mount(DateSegments, {
      props: { input: '2026-09-20', pattern: 'dd mmmm yyyy', locale: 'ru', dateOnly: true },
    });
    const month = wrapper.findAll('input')[1]!;
    await month.setValue('10');
    await month.trigger('blur');
    expect(month.element.value).toBe('октября');
    expect(wrapper.emitted('change')?.at(-1)).toEqual(['2026-10-20']);
    wrapper.unmount();
  });
});
