// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import UButton from '@nuxt/ui/components/Button.vue';
import QuietButton from '@core/ui/QuietButton.vue';
vi.mock('@iconify/vue', () => ({ Icon: { template: '<svg />' }, iconLoaded: () => true }));

it.each([
  {
    color: 'primary',
    variant: 'link',
    size: 'md',
    class: 'record-table-link p-0 text-sm font-semibold text-left',
  },
  {
    color: 'neutral',
    variant: 'link',
    size: 'xs',
    icon: 'i-tabler-arrows-diagonal',
    class: 'table-record-field__expand',
  },
  { color: 'neutral', variant: 'link', size: 'sm', icon: 'i-tabler-dots-vertical' },
] as Array<{
  color: 'primary' | 'neutral';
  variant: 'link';
  size: 'md' | 'sm' | 'xs';
  icon?: string;
  class?: string;
}>)('uses the same generated button classes and native activation as Nuxt: %s', (props) => {
  const options = { props, slots: !('icon' in props) ? { default: 'Title' } : {} };
  const original = mount(UButton, {
    ...options,
    props: { ...props, square: 'icon' in props, ui: { base: 'focus-visible:outline-1' } },
  });
  const quiet = mount(QuietButton, options);
  try {
    expect(quiet.get('button').classes().sort()).toEqual(original.get('button').classes().sort());
    expect(quiet.get('button').attributes('type')).toBe('button');
    if ('icon' in props)
      expect(quiet.get('[data-slot="leadingIcon"]').classes()).toEqual(
        expect.arrayContaining(original.get('[data-slot="leadingIcon"]').classes()),
      );
  } finally {
    original.unmount();
    quiet.unmount();
  }
});
