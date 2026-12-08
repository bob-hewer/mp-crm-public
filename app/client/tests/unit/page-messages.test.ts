// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, nextTick } from 'vue';
import { mount } from '@vue/test-utils';
import PageMessageHost from '@core/ui/PageMessageHost.vue';
import { pageMessageDurationMs, usePageMessage } from '@core/ui/page-messages';

function openHost() {
  const owner = mount(
    defineComponent({
      setup() {
        return { messages: usePageMessage() };
      },
      render: () => h(PageMessageHost),
    }),
    { global: { stubs: { teleport: true } } },
  );
  return { owner, messages: owner.vm.messages };
}

describe('page messages', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it.each(['error', 'warning', 'success'] as const)(
    'dismisses a %s message at its configured deadline',
    async (color) => {
      const { owner, messages } = openHost();
      messages.show(color, 'Title', 'Details');
      await nextTick();
      const alert = owner.get(color === 'success' ? '[role=status]' : '[role=alert]');
      expect(alert.get('[data-slot=title]').text()).toBe('Title');
      expect(alert.get('[data-slot=description]').text()).toBe('Details');
      expect(alert.find('button').exists()).toBe(false);
      await vi.advanceTimersByTimeAsync(pageMessageDurationMs[color] - 1);
      expect(owner.find('[data-slot=title]').exists()).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(owner.find('[data-slot=title]').exists()).toBe(false);
      owner.unmount();
    },
  );

  it('cancels the previous deadline when the owner replaces a message with information', async () => {
    const { owner, messages } = openHost();
    messages.show('error', 'Old');
    await vi.advanceTimersByTimeAsync(pageMessageDurationMs.error - 1);
    messages.show('info', 'Current');
    await vi.advanceTimersByTimeAsync(60_000);
    const alert = owner.get('[role=status]');
    expect(alert.text()).toContain('Current');
    await alert.get('button').trigger('click');
    expect(owner.find('[role=status]').exists()).toBe(false);
    owner.unmount();
  });

  it('clears pending timers on disposal and ignores late replies from the disposed owner', async () => {
    const { owner, messages } = openHost();
    messages.show('warning', 'Warning');
    owner.unmount();
    messages.show('info', 'Stale');
    const next = openHost();
    await nextTick();
    expect(next.owner.find('[data-slot=title]').exists()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    next.owner.unmount();
  });
});
