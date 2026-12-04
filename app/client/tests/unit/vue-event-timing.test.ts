// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { defineComponent, h } from 'vue';

it('delivers a click to existing Vue listeners after the wall clock moves backwards', () => {
  const parent = vi.fn();
  const child = vi.fn();
  const originalTime = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(originalTime);
  const wrapper = mount(
    defineComponent({
      setup: () => () =>
        h('div', { onClickCapture: parent }, h('button', { onClick: child }, 'Save')),
    }),
  );
  try {
    clock.mockReturnValue(originalTime - 1000);
    wrapper.get<HTMLButtonElement>('button').element.click();
    expect(parent).toHaveBeenCalledOnce();
    expect(child).toHaveBeenCalledOnce();
  } finally {
    wrapper.unmount();
    clock.mockRestore();
  }
});
