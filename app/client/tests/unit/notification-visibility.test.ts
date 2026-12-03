// @vitest-environment happy-dom
import { defineComponent, h, nextTick, ref } from 'vue';
import { mount } from '@vue/test-utils';
import { afterEach, expect, it, vi } from 'vitest';
import { useVisibleNotifications } from '@core/ui/use-visible-notifications';
import { acknowledgeVisibleBatch } from '@core/ui/acknowledge-visible-batch';

it('retries a failed receipt once and drops retries after a user change', async () => {
  vi.useFakeTimers();
  const send = vi.fn().mockRejectedValue(new Error('offline'));
  const failed = expect(acknowledgeVisibleBatch(send, () => true)).rejects.toThrow('offline');
  await vi.advanceTimersByTimeAsync(1000);
  await failed;
  expect(send).toHaveBeenCalledTimes(2);
  const obsolete = acknowledgeVisibleBatch(send, () => false);
  await vi.advanceTimersByTimeAsync(1000);
  await obsolete;
  expect(send).toHaveBeenCalledTimes(3);
  send.mockResolvedValue(undefined);
  await acknowledgeVisibleBatch(send, () => true);
  expect(send).toHaveBeenCalledTimes(4);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
it('requires one uninterrupted visible second for each unread row', async () => {
  vi.useFakeTimers();
  let report!: (
    e: { target: Element; isIntersecting: boolean; intersectionRatio: number }[],
  ) => void;
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(callback: typeof report) {
        report = callback;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const read = vi.fn(),
    open = ref(false),
    items = ref(['a', 'b']);
  const view = mount(
    defineComponent({
      setup() {
        const root = ref<HTMLElement>();
        useVisibleNotifications(root, open, items, read);
        return () =>
          h(
            'ul',
            { ref: root },
            items.value.map((id) =>
              h('li', { key: id, 'data-id': id, 'data-source': 'server', 'data-read': 'false' }),
            ),
          );
      },
    }),
  );
  open.value = true;
  await nextTick();
  const row = view.find('li').element;
  const observe = (visible: boolean) =>
    report([{ target: row, isIntersecting: visible, intersectionRatio: visible ? 1 : 0 }]);
  observe(true);
  vi.advanceTimersByTime(800);
  observe(false);
  vi.advanceTimersByTime(500);
  expect(read).not.toHaveBeenCalled();
  observe(true);
  vi.advanceTimersByTime(700);
  items.value = [...items.value, 'c'];
  await nextTick();
  vi.advanceTimersByTime(300);
  expect(read.mock.calls).toEqual([['a', 'server']]);
  observe(true);
  open.value = false;
  await nextTick();
  vi.advanceTimersByTime(1500);
  expect(read).toHaveBeenCalledTimes(1);
  view.unmount();
});
