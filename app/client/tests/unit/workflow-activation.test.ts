// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { WorkflowsApi, type WorkflowRecord } from '@platform/automations/application/workflows-api';
import { workflowsPort } from '@platform/automations/ports';
import WorkflowActivationSwitch from '@platform/automations/views/WorkflowActivationSwitch.vue';
import type { IHttpClient } from '@core/http/i-http-client';

const state = vi.hoisted(() => ({ allowed: true, error: vi.fn() }));
vi.mock('@core/auth/use-session', () => ({
  useSession: () => ({ administrativeAccess: () => state.allowed }),
}));
vi.mock('@core/ui/use-notifications', () => ({
  useNotifications: () => ({ error: state.error }),
}));
vi.mock('@iconify/vue', () => ({ Icon: { template: '<span />' }, iconLoaded: () => true }));
vi.mock('@nuxt/ui/components/Icon.vue', () => ({ default: { template: '<span />' } }));
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const dispose of cleanup.splice(0)) dispose();
  state.allowed = true;
  vi.clearAllMocks();
});

function workflow(): WorkflowRecord {
  return {
    id: crypto.randomUUID(),
    name: 'Обработка',
    revision: 4,
    active: true,
    publishedVersionId: crypto.randomUUID(),
    draft: { name: 'Незавершённый черновик' },
  };
}

function control(
  record: WorkflowRecord,
  setActive = vi.fn(async (_id: string, revision: number, active: boolean) => ({
    ...record,
    revision: revision + 1,
    active,
  })),
) {
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  cache.setQueryData(['workflows'], { items: [record] });
  const view = mount(WorkflowActivationSwitch, {
    props: { workflow: record },
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: { [workflowsPort as symbol]: { setActive } },
    },
  });
  cleanup.push(() => {
    view.unmount();
    cache.clear();
  });
  return { view, cache, setActive };
}

it('updates live status and table cache without submitting or replacing a draft', async () => {
  const record = workflow();
  const { view, setActive, cache } = control(record);
  await view.get('[role="switch"]').trigger('click');
  await flushPromises();
  expect(setActive).toHaveBeenCalledExactlyOnceWith(record.id, record.revision, false);
  const updated = { ...record, revision: record.revision + 1, active: false };
  expect(view.emitted('updated')).toEqual([[updated]]);
  expect(view.emitted('pending')).toEqual([[true], [false]]);
  expect(cache.getQueryData(['workflows'])).toEqual({ items: [updated] });
  expect(cache.getQueryData(['workflow', record.id])).toEqual(updated);
  expect(record.active).toBe(true);
});

it.each(['unpublished', 'denied'] as const)('cannot activate %s workflows', async (reason) => {
  const record = workflow();
  if (reason === 'unpublished') {
    record.publishedVersionId = null;
    record.active = false;
  } else state.allowed = false;
  const { view, setActive } = control(record);
  expect(view.get('[role="switch"]').attributes('disabled')).toBeDefined();
  await view.get('[role="switch"]').trigger('click');
  expect(setActive).not.toHaveBeenCalled();
  if (reason === 'unpublished')
    expect(view.get('[role="switch"]').attributes('title')).toContain('Сначала опубликуйте');
});

it('keeps the current state after a revision conflict and reports the actual failure', async () => {
  const record = workflow();
  const error = new Error('Workflow was changed');
  const { view, cache } = control(
    record,
    vi.fn(async () => {
      throw error;
    }),
  );
  await view.get('[role="switch"]').trigger('click');
  await flushPromises();
  expect(view.emitted('updated')).toBeUndefined();
  expect(cache.getQueryData(['workflows'])).toEqual({ items: [record] });
  expect(view.get('[role="switch"]').attributes('aria-checked')).toBe('true');
  expect(state.error).toHaveBeenCalledWith(error, expect.any(Object));
});

it('sends the explicit activation command and requires the real active response field', async () => {
  const record = workflow();
  const requests: unknown[] = [];
  let response: unknown = { ...record, active: false, revision: record.revision + 1 };
  const http: IHttpClient = {
    async request(path, decoder, options) {
      requests.push({ path, options });
      return decoder.parse(response);
    },
  };
  const api = new WorkflowsApi(http);
  expect((await api.setActive(record.id, record.revision, false)).active).toBe(false);
  expect(requests).toEqual([
    {
      path: `/api/workflows/${record.id}/activation`,
      options: { method: 'POST', body: { expected_revision: record.revision, active: false } },
    },
  ]);
  response = { id: record.id, name: record.name, revision: 1, draft: {}, publishedVersionId: null };
  await expect(api.get(record.id)).rejects.toThrow();
});
