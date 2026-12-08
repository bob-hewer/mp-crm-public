// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import FormulaEditor from '@platform/configuration/views/FormulaEditor.vue';

const notificationError = vi.hoisted(() => vi.fn());
vi.mock('@core/ui/use-notifications', () => ({
  useNotifications: () => ({ error: notificationError }),
}));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({ t: (key: string) => key }),
}));
vi.mock('@nuxt/ui/components/Select.vue', () => ({
  default: { template: '<select />' },
}));

afterEach(() => notificationError.mockClear());

it('describes formula syntax and server errors without an in-flow error paragraph', async () => {
  const view = mount(FormulaEditor, { props: { modelValue: '(', fields: [] } });
  try {
    await flushPromises();
    expect(view.get('[role="textbox"]').attributes('aria-invalid')).toBe('true');
    const status = view.get('[role="textbox"]').attributes('aria-describedby');
    expect(view.get(`[id="${status}"]`).text()).toBe('Введите выражение.');
    expect(view.get(`[id="${status}"]`).classes()).toContain('sr-only');

    await view.setProps({ modelValue: 'unknownFunction(1)' });
    expect(view.get(`[id="${status}"]`).text()).toBe('Неизвестная функция «unknownFunction».');

    await view.setProps({ modelValue: '1 + 2', error: 'Выберите числовой тип поля' });
    expect(view.get('[role="textbox"]').attributes('aria-invalid')).toBe('true');
    expect(view.get(`[id="${status}"]`).text()).toBe('Выберите числовой тип поля');

    await view.setProps({ error: undefined });
    expect(view.get('[role="textbox"]').attributes('aria-invalid')).not.toBe('true');
    const validStatus = view.get('[role="textbox"]').attributes('aria-describedby');
    expect(view.get(`[id="${validStatus}"]`).text()).toBe('syntaxValid');
    expect(notificationError).not.toHaveBeenCalled();
  } finally {
    view.unmount();
  }
});

it('accepts server-supported functions and separate branch scopes', async () => {
  const view = mount(FormulaEditor, {
    props: {
      modelValue: `if (true) { let _Value = elapsedSeconds(startAt); return _Value; }
        else { let _Value = elapsedSeconds(endAt); return _Value; };;;`,
      fields: [],
    },
  });
  await flushPromises();
  expect(view.get('[role="textbox"]').attributes('aria-invalid')).not.toBe('true');
  view.unmount();
});
