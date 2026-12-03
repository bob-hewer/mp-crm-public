import { afterEach, describe, expect, it, vi } from 'vitest';
import { DraftPreviewController, type PreviewState } from '@core/forms/draft-preview-controller';
import { ApiError } from '@core/http/errors';

afterEach(() => vi.useRealTimers());

describe('ephemeral calculation preview', () => {
  it('debounces changes and aborts in-flight requests; stale responses cannot replace newer values', async () => {
    vi.useFakeTimers();
    let state: PreviewState | undefined;
    const controller = new DraftPreviewController((next) => {
      state = next;
    });
    let resolveOld!: (value: { values: { total: string } }) => void;
    let oldSignal: AbortSignal | undefined;
    const old = vi.fn((signal: AbortSignal) => {
      oldSignal = signal;
      return new Promise<{ values: { total: string } }>((resolve) => {
        resolveOld = resolve;
      });
    });
    controller.update(old);
    await vi.advanceTimersByTimeAsync(79);
    expect(old).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    controller.update(async () => ({ values: { total: '12.30' } }));
    expect(oldSignal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(80);
    expect(state).toEqual({ status: 'ready', values: { total: '12.30' } });
    resolveOld({ values: { total: '99' } });
    await Promise.resolve();
    expect(state).toEqual({ status: 'ready', values: { total: '12.30' } });
    controller.reset();
    expect(state).toEqual({ status: 'idle', values: {} });
  });

  it('cancellation clears pending timers and invalid/errors never retain an old result', async () => {
    vi.useFakeTimers();
    const publish = vi.fn();
    const controller = new DraftPreviewController(publish);
    const request = vi.fn(async () => ({ values: { total: '3' } }));
    controller.update(request);
    controller.reset();
    await vi.advanceTimersByTimeAsync(80);
    expect(request).not.toHaveBeenCalled();
    controller.update(request);
    await vi.advanceTimersByTimeAsync(80);
    controller.update(null);
    expect(publish).toHaveBeenLastCalledWith({ status: 'incomplete', values: {} });
    const error = new ApiError(409, 'MODEL_VERSION_CONFLICT', 'Model changed', 'preview-request');
    controller.update(async () => {
      throw error;
    });
    await vi.advanceTimersByTimeAsync(80);
    expect(publish).toHaveBeenLastCalledWith({ status: 'error', values: {}, error });
    expect(publish.mock.calls.at(-1)?.[0].error).toBe(error);
  });
});

it('keeps the last successful calculation visible while the next draft is pending', async () => {
  vi.useFakeTimers();
  const publish = vi.fn();
  const controller = new DraftPreviewController(publish);
  controller.update(async () => ({ values: { total: '12' } }));
  await vi.advanceTimersByTimeAsync(80);
  controller.update(async () => ({ values: { total: '24' } }));
  expect(publish).toHaveBeenLastCalledWith({ status: 'pending', values: { total: '12' } });
  await vi.advanceTimersByTimeAsync(80);
  expect(publish).toHaveBeenLastCalledWith({ status: 'ready', values: { total: '24' } });
  controller.reset();
});
