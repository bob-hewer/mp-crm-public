// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { createMemoryHistory, createRouter } from 'vue-router';
import {
  createNavigationFeedback,
  installNavigationFeedback,
} from '@core/routing/navigation-feedback';

it('shows before work, retains the latest transition and clears after its painted result', async () => {
  const paints: (() => void)[] = [];
  const paint = vi.fn(() => new Promise<void>((resolve) => paints.push(resolve)));
  const feedback = createNavigationFeedback(paint);
  const first = feedback.begin();
  expect(feedback.pending.value).toBe(true);
  let ready = false;
  void first.ready.then(() => {
    ready = true;
  });
  await Promise.resolve();
  expect(ready).toBe(false);
  paints.shift()!();
  await first.ready;
  const second = feedback.begin();
  // A newly mounted destination needs its own paint, even when the route's
  // indicator has already painted on the previous screen.
  expect(second.ready).not.toBe(first.ready);
  paints.shift()!();
  await second.ready;
  const oldFinish = first.finish();
  paints.shift()!();
  await oldFinish;
  expect(feedback.pending.value).toBe(true);
  const finish = second.finish();
  paints.shift()!();
  await finish;
  expect(feedback.pending.value).toBe(false);
});

it.each(['success', 'cancel', 'error'] as const)(
  'finishes router feedback on %s',
  async (outcome) => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', component: {} },
        { path: '/next', component: {} },
      ],
    });
    await router.push('/');
    const feedback = installNavigationFeedback(
      router,
      createNavigationFeedback(async () => {}),
    );
    router.beforeEach(() => {
      expect(feedback.pending.value).toBe(true);
      if (outcome === 'error') throw new Error('Test navigation error');
      return outcome !== 'cancel';
    });
    await router.push('/next').catch(() => undefined);
    await Promise.resolve();
    expect(feedback.pending.value).toBe(false);
    expect(router.currentRoute.value.path).toBe(outcome === 'success' ? '/next' : '/');
  },
);
