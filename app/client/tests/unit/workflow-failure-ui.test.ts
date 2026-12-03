// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import type { IHttpClient } from '@core/http/i-http-client';
import { WorkflowsApi } from '@platform/automations/application/workflows-api';
import { OperationsApi } from '@platform/operations/application/operations-api';
import WorkflowHistory from '@platform/automations/views/WorkflowHistory.vue';
import JobDetails from '@platform/operations/views/JobDetails.vue';
import { workflowsPort } from '@platform/automations/ports';
import { operationsPort } from '@platform/operations/ports';
afterEach(() => vi.useRealTimers());

vi.mock('@core/ui/use-notifications', () => ({
  useNotifications: () => ({ error: vi.fn(), success: vi.fn() }),
}));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({ t: (key: string) => key }),
}));

const id = '00000000-0000-4000-8000-000000000001';
const message = 'Step "Создать запись" [create] (Test): Required field \'status\' is missing';
const localized = 'Операция не прошла проверку. Проверьте настройки и значения.';
const run = {
  id,
  workflowId: id,
  versionId: id,
  actorId: id,
  revision: 2,
  status: 'failed',
  transitions: 1,
  jobId: id,
  result: null,
  createdAt: '2026-10-08T17:42:05Z',
  finishedAt: null,
};
const attempt = {
  epoch: 1,
  workerId: id,
  startedAt: run.createdAt,
  endedAt: run.createdAt,
  outcome: 'failed',
  failureCode: 'validation_failed',
  failureMessage: message,
};
const job = {
  id,
  handler: 'workflow.step',
  handlerVersion: 1,
  status: 'failed' as const,
  version: 3,
  attempts: 1,
  maxAttempts: 3,
  runAt: run.createdAt,
  createdAt: run.createdAt,
  finishedAt: run.createdAt,
  failureCode: 'validation_failed',
  effectiveUserId: id,
  correlationId: id,
};
function global(provide: Record<symbol, unknown>) {
  return {
    plugins: [
      [
        VueQueryPlugin,
        {
          queryClient: new QueryClient({
            defaultOptions: { queries: { retry: false } },
          }),
        },
      ],
    ] as [typeof VueQueryPlugin, object][],
    provide,
    stubs: {
      USlideover: { template: '<section><slot name="body" /></section>' },
    },
  };
}

describe('workflow failure diagnostics', () => {
  it('localizes a workflow failure and retains the persisted reason in technical details', async () => {
    const http: IHttpClient = {
      async request(path, decoder) {
        return decoder.parse(
          path.includes('/runs')
            ? { items: [run] }
            : {
                ...run,
                hasMoreSteps: false,
                stepOffset: 0,
                steps: [
                  {
                    id,
                    jobId: id,
                    nodeId: 'create',
                    kind: 'create',
                    revision: 2,
                    transition: 1,
                    status: 'failed',
                    epoch: 1,
                    failureCode: attempt.failureCode,
                    failureMessage: message,
                    output: null,
                    config: {},
                    iteration: [],
                    startedAt: run.createdAt,
                    endedAt: run.createdAt,
                  },
                ],
              },
        );
      },
    };
    const wrapper = mount(WorkflowHistory, {
      props: { workflowId: id },
      global: global({ [workflowsPort]: new WorkflowsApi(http) }),
    });
    await flushPromises();
    await wrapper.get('tbody button').trigger('click');
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toBe(localized);
    expect(wrapper.find('pre').exists()).toBe(false);
    wrapper.get('details').element.open = true;
    await wrapper.get('details').trigger('toggle');
    expect(wrapper.get('pre').text()).toContain("Required field 'status' is missing");
    wrapper.unmount();
  });
  it('shows the job reason above collapsible technical details', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    let reads = 0;
    const http: IHttpClient = {
      async request(_path, decoder) {
        reads++;
        return decoder.parse({ items: [attempt] });
      },
    };
    const wrapper = mount(JobDetails, {
      props: { job },
      global: global({ [operationsPort]: new OperationsApi(http) }),
    });
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toBe(localized);
    expect(wrapper.get('details').attributes('open')).toBeUndefined();
    expect(wrapper.find('pre').exists()).toBe(false);
    wrapper.get('details').element.open = true;
    await wrapper.get('details').trigger('toggle');
    expect(wrapper.get('pre').text()).toContain(attempt.failureCode);
    await vi.advanceTimersByTimeAsync(15000);
    expect(reads).toBe(1);
    await wrapper.setProps({ job: { ...job, status: 'running' } });
    await vi.advanceTimersByTimeAsync(5000);
    expect(reads).toBe(2);
    await wrapper.setProps({ job });
    await flushPromises();
    expect(reads).toBe(3);
    await vi.advanceTimersByTimeAsync(15000);
    expect(reads).toBe(3);
    wrapper.unmount();
  });
  it('accepts historical attempts that have no saved message', async () => {
    const http: IHttpClient = {
      async request(_path, decoder) {
        return decoder.parse({ items: [{ ...attempt, failureMessage: null }] });
      },
    };
    const result = await new OperationsApi(http).attempts(id);
    expect(result.items[0]?.failureMessage).toBeNull();
  });
});
