// @vitest-environment happy-dom
import { expect, it } from 'vitest';
import { effectScope, nextTick, ref } from 'vue';
import { usePaintedSelection } from '@core/ui/use-painted-selection';

it('paints before mounting, cancels superseded selections and retains warmed state', async () => {
  const paints: (() => void)[] = [];
  const selected = ref('table');
  const scope = effectScope();
  const views = scope.run(() =>
    usePaintedSelection(
      () => selected.value,
      undefined,
      () => new Promise<void>((resolve) => paints.push(resolve)),
    ),
  )!;
  expect(views.pending.value).toBe(true);
  selected.value = 'kanban';
  await nextTick();
  paints.shift()!();
  await nextTick();
  expect(views.has('table')).toBe(false);
  paints.shift()!();
  await nextTick();
  expect(views.pending.value).toBe(false);
  const warm = views.warm('table');
  paints.shift()!();
  await warm;
  selected.value = 'table';
  await nextTick();
  expect(views.pending.value).toBe(false);
  expect(views.has('kanban')).toBe(true);
  expect(paints).toHaveLength(0);
  const abandoned = views.warm('calendar');
  scope.stop();
  paints.shift()!();
  await abandoned;
  expect(views.has('calendar')).toBe(false);
});
