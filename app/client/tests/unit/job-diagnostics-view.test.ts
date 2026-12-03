// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin, focusManager } from '@tanstack/vue-query';
import JobDiagnostics from '@platform/operations/views/JobDiagnostics.vue';
import { OperationsApi } from '@platform/operations/application/operations-api';
import { operationsPort } from '@platform/operations/ports';
import { ApiError, ContractError } from '@core/http/errors';
import { queueSnapshot } from './job-diagnostics-fixture';

const notices = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock('@core/ui/use-notifications', () => ({ useNotifications: () => notices }));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (key: string) => key,
    locale: ref('en-GB'),
    timeZone: ref('UTC'),
  }),
}));
vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button><slot /></button>' },
}));

let view: VueWrapper | undefined;
let cache: QueryClient | undefined;
afterEach(() => {
  view?.unmount();
  cache?.clear();
  focusManager.setFocused(undefined);
  notices.error.mockClear();
});

function render(read: () => Promise<unknown>) {
  const api = new OperationsApi({
    async request(_path, decoder) {
      return decoder.parse(await read());
    },
  });
  cache = new QueryClient();
  view = mount(JobDiagnostics, {
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: { [operationsPort as symbol]: api },
    },
  });
  return { view, cache };
}

it('loads only on explicit refresh, keeps the DB observation time and bounded incompatibilities', async () => {
  const read = vi.fn().mockResolvedValue(queueSnapshot);
  const { view, cache } = render(read);
  await flushPromises();
  expect(read).not.toHaveBeenCalled();
  expect(view.text()).toContain('queue.loadHint');
  await view.get('button').trigger('click');
  await flushPromises();
  expect(read).toHaveBeenCalledTimes(1);
  expect(view.get('time').attributes('datetime')).toBe(queueSnapshot.observedAt);
  expect(view.text()).toContain('future.handler@2');
  expect(view.text()).toContain('queue.truncated');
  expect(view.text()).toContain('300 queue.seconds');
  expect(view.findAll('dd').map((item) => item.text())).toEqual([
    '55',
    '2',
    '1',
    '1',
    '51',
    '300 queue.seconds',
  ]);
  await cache.invalidateQueries({ queryKey: ['operations'] });
  focusManager.setFocused(false);
  focusManager.setFocused(true);
  await flushPromises();
  expect(read).toHaveBeenCalledTimes(1);
});

it('shows an empty due queue without presenting a fabricated age or incompatible signatures', async () => {
  const { view } = render(async () => ({
    ...queueSnapshot,
    oldestDueAt: null,
    oldestDueAgeSeconds: null,
    incompatibleJobs: 0,
    incompatible: [],
    incompatibleTruncated: false,
  }));
  await view.get('button').trigger('click');
  await flushPromises();
  expect(view.text()).toContain('queue.noOverdue');
  expect(view.find('ul').exists()).toBe(false);
  expect(view.findAll('time')).toHaveLength(1);
});

it('reports a failed refresh through notifications and retains the previous timestamp', async () => {
  const error = new Error('private diagnostic failure');
  const read = vi.fn().mockResolvedValueOnce(queueSnapshot).mockRejectedValue(error);
  const { view } = render(read);
  await view.get('button').trigger('click');
  await flushPromises();
  await view.get('button').trigger('click');
  await flushPromises();
  expect(notices.error).toHaveBeenCalledExactlyOnceWith(error);
  expect(view.text()).not.toContain(error.message);
  expect(view.get('time').attributes('datetime')).toBe(queueSnapshot.observedAt);
  expect(read).toHaveBeenCalledTimes(2);
});

it('prevents overlapping refresh requests', async () => {
  let complete: (value: unknown) => void = () => {
    throw new Error('Request not started');
  };
  const read = vi.fn(
    () =>
      new Promise<unknown>((resolve) => {
        complete = resolve;
      }),
  );
  const { view } = render(read);
  await view.get('button').trigger('click');
  expect(view.get('button').attributes('disabled')).toBeDefined();
  await view.get('button').trigger('click');
  expect(read).toHaveBeenCalledTimes(1);
  complete(queueSnapshot);
  await flushPromises();
  expect(view.get('button').attributes('disabled')).toBeUndefined();
});

it.each([
  new ApiError(403, 'forbidden', 'Jobs access was revoked'),
  new ContractError('/api/operations/jobs/diagnostics'),
])(
  'discards previously loaded diagnostics when access or its contract is invalid: %s',
  async (error) => {
    const read = vi.fn().mockResolvedValueOnce(queueSnapshot).mockRejectedValue(error);
    const { view, cache } = render(read);
    await view.get('button').trigger('click');
    await flushPromises();
    expect(view.find('time').exists()).toBe(true);
    await view.get('button').trigger('click');
    await flushPromises();
    expect(view.find('time').exists()).toBe(false);
    expect(view.find('dl').exists()).toBe(false);
    expect(cache.getQueryData(['operations', 'job-diagnostics'])).toBeUndefined();
    expect(notices.error).toHaveBeenCalledExactlyOnceWith(error);
    expect(read).toHaveBeenCalledTimes(2);
  },
);
