// @vitest-environment happy-dom
import { effectScope, ref } from 'vue';
import { expect, it, vi } from 'vitest';
import { useMinuteSignal } from '@core/ui/use-minute-signal';

it('shares one timer and pauses hidden or inactive display consumers', () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-25T09:00:37Z'));
  const visible = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  const scope = effectScope();
  const active = ref(true);
  try {
    const clocks = scope.run(() => Array.from({ length: 200 }, () => useMinuteSignal(active)))!;
    expect(vi.getTimerCount()).toBe(1);
    const before = clocks[0]!.value;
    vi.advanceTimersByTime(60000);
    expect(clocks.every((clock) => clock.value === before + 23000)).toBe(true);
    visible.mockReturnValue(true);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(120000);
    visible.mockReturnValue(false);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(clocks[0]!.value).toBe(Date.now());
    expect(vi.getTimerCount()).toBe(1);
    active.value = false;
    expect(vi.getTimerCount()).toBe(0);
    active.value = true;
    expect(vi.getTimerCount()).toBe(1);
  } finally {
    scope.stop();
    expect(vi.getTimerCount()).toBe(0);
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});
