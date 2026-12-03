import { afterEach, expect, it, vi } from 'vitest';
import { createCommandKey } from '@core/http/idempotency-key';

afterEach(() => vi.useRealTimers());

it('uses a versioned timestamp and a fresh nonce for each intentional command', () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-10-16T12:00:00.999Z'));
  const key = createCommandKey();
  expect(key).toMatch(/^v1\.1792152000\.[a-f0-9]{32}$/);
  expect(createCommandKey()).not.toBe(key);
});
