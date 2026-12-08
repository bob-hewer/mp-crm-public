// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { DOMWrapper, flushPromises, mount } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import EnumEditor from '@core/fields/views/EnumEditor.vue';
import MultiEnumEditor from '@core/fields/views/MultiEnumEditor.vue';
import { ApiError } from '@core/http/errors';
import { metadataPort, recordsPort } from '@core/runtime/ports';
import { field, object } from './fixtures';

const notify = vi.hoisted(() => vi.fn());
vi.mock('@core/ui/use-notifications', () => ({
  useNotifications: () => ({ error: notify }),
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
vi.mock('@core/ui/AppIcon.vue', () => ({ default: { template: '<span />' } }));
vi.mock('@iconify/vue', () => ({ Icon: { template: '<span />' }, iconLoaded: () => true }));
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  notify.mockClear();
});

it.each([
  { type: 'enum', pills: true },
  { type: 'multi_enum', pills: false },
  { type: 'multi_enum', pills: true },
] as const)(
  'keeps a rejected custom $type option with pills=$pills in the field without a toast',
  async ({ type, pills }) => {
    const api = {
      addCustomOption: vi
        .fn()
        .mockRejectedValueOnce(
          new ApiError(
            422,
            'VALIDATION_FAILED',
            'Adding custom options is disabled for this field',
          ),
        ),
    };
    const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = mount(type === 'enum' ? EnumEditor : MultiEnumEditor, {
      attachTo: document.body,
      props: {
        field: field('status', type, { config: { allowCustomOptions: true, options: [] } }),
        input: type === 'enum' ? '' : '[]',
        pills,
        objectKey: 'Contact',
        modelRevision: 'a'.repeat(64),
      },
      global: {
        plugins: [[VueQueryPlugin, { queryClient: cache }]],
        provide: {
          [recordsPort as symbol]: api,
          [metadataPort as symbol]: { object: async () => object() },
        },
      },
    });
    cleanups.push(() => {
      view.unmount();
      cache.clear();
    });
    const trigger = view.get<HTMLInputElement | HTMLButtonElement>('[role="combobox"]');
    trigger.element.focus();
    if (trigger.element instanceof HTMLButtonElement) await trigger.trigger('click');
    await flushPromises();
    const input =
      trigger.element instanceof HTMLInputElement
        ? new DOMWrapper(trigger.element)
        : new DOMWrapper(
            document.querySelector<HTMLInputElement>('input[placeholder="newOption"]')!,
          );
    await input.setValue('Новый вариант');
    async function create() {
      if (type === 'multi_enum' && pills) {
        await input.trigger('keydown', { key: 'Enter' });
        return;
      }
      const item = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((entry) =>
        entry.textContent?.includes('Новый вариант'),
      );
      expect(item).toBeDefined();
      await new DOMWrapper(item!).trigger('click');
    }
    await create();
    await flushPromises();
    expect((input.element as HTMLInputElement).value).toBe('Новый вариант');
    expect(input.attributes('aria-invalid')).toBe('true');
    expect(view.get('[role="alert"]').text()).toBe(
      'Проверьте введённые значения и повторите попытку.',
    );
    expect(view.emitted('change')).toBeUndefined();
    expect(notify).not.toHaveBeenCalled();
    api.addCustomOption.mockResolvedValueOnce({ key: 'new', label: 'Новый вариант' });
    await create();
    await flushPromises();
    expect(view.find('[role="alert"]').exists()).toBe(false);
    expect(view.emitted('change')).toEqual([[type === 'enum' ? 'new' : '["new"]']]);
  },
);
