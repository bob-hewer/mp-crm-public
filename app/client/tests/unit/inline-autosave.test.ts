// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { effectScope, type EffectScope } from 'vue';
import { useInlineAutosave } from '@core/forms/use-inline-autosave';

let scope: EffectScope | undefined;
afterEach(() => {
  scope?.stop();
  vi.useRealTimers();
});

function setup(save: () => Promise<boolean>) {
  vi.useFakeTimers();
  scope = effectScope();
  return scope.run(() => useInlineAutosave(save))!;
}

it('debounces edits and stops pending timers on departure', async () => {
  const save = vi.fn(async () => true);
  const state = setup(save);
  state.changed();
  await vi.advanceTimersByTimeAsync(700);
  state.changed();
  await vi.advanceTimersByTimeAsync(700);
  expect(save).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(100);
  expect(save).toHaveBeenCalledTimes(1);
  expect(state.status.value).toBe('saved');
  state.changed();
  scope?.stop();
  await vi.advanceTimersByTimeAsync(800);
  expect(save).toHaveBeenCalledTimes(1);
});

it('keeps a newer edit pending until the in-flight write finishes', async () => {
  let complete!: (success: boolean) => void;
  const save = vi.fn(() => new Promise<boolean>((resolve) => (complete = resolve)));
  const state = setup(save);
  state.changed();
  await vi.advanceTimersByTimeAsync(800);
  expect(state.saving.value).toBe(true);
  state.changed();
  await vi.advanceTimersByTimeAsync(1200);
  expect(save).toHaveBeenCalledTimes(1);
  complete(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(state.status.value).toBe('pending');
  await vi.advanceTimersByTimeAsync(800);
  expect(save).toHaveBeenCalledTimes(2);
  complete(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(state.status.value).toBe('saved');
});

it('pauses after failure until an explicit retry', async () => {
  const save = vi.fn(async () => false);
  const state = setup(save);
  state.changed();
  await vi.advanceTimersByTimeAsync(800);
  expect(state.status.value).toBe('error');
  state.changed();
  await vi.advanceTimersByTimeAsync(1600);
  expect(save).toHaveBeenCalledTimes(1);
  save.mockResolvedValue(true);
  expect(await state.flush()).toBe(true);
  expect(state.status.value).toBe('saved');
});
