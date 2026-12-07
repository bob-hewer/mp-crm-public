// @vitest-environment happy-dom
import { onlineManager, QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { flushPromises, mount } from '@vue/test-utils';
import { effectScope, ref } from 'vue';
import { afterEach, expect, it, vi } from 'vitest';
import ApplicationUpdate from '@core/ui/ApplicationUpdate.vue';
import { useDraftUnloadGuard } from '@core/forms/use-draft-unload-guard';

const cleanups = new Set<() => void>();

function setRevisionMeta(revision: string) {
  const meta = document.createElement('meta');
  meta.name = 'mp-crm-revision';
  meta.content = revision;
  document.head.append(meta);
  cleanups.add(() => meta.remove());
}

function stubFetch() {
  const fetch = vi.fn<typeof globalThis.fetch>(async () =>
    Response.json({ revision: 'installed' }),
  );
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

function deferredResponse() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

function mountUpdate(queryClient = new QueryClient()) {
  const wrapper = mount(ApplicationUpdate, {
    global: {
      plugins: [[VueQueryPlugin, { queryClient }]],
      stubs: {
        UModal: {
          name: 'UModal',
          props: ['open'],
          template: '<section v-if="open"><slot name="footer" /></section>',
        },
        UButton: { props: ['label'], template: '<button>{{ label }}</button>' },
      },
    },
  });
  const unmount = () => {
    cleanups.delete(unmount);
    wrapper.unmount();
  };
  cleanups.add(unmount);
  cleanups.add(() => queryClient.clear());
  return { wrapper, queryClient, unmount };
}

function fakePollingClock() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
}

afterEach(() => {
  for (const cleanup of cleanups) cleanup();
  cleanups.clear();
  onlineManager.setOnline(true);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('requires reload on a revision change after dismissal and session-cache clearing', async () => {
  setRevisionMeta('installed');
  const fetch = stubFetch().mockResolvedValueOnce(Response.json({ revision: 'Next:rev/2' }));
  const { wrapper, queryClient } = mountUpdate();
  await flushPromises();

  expect(wrapper.findAll('button').map((button) => button.text())).toEqual(['Перезагрузить']);
  wrapper.getComponent({ name: 'UModal' }).vm.$emit('update:open', false);
  queryClient.clear();
  window.dispatchEvent(new Event('focus'));
  window.dispatchEvent(new Event('pageshow'));
  await flushPromises();

  expect(wrapper.get('button').text()).toBe('Перезагрузить');
  expect(fetch).toHaveBeenCalledOnce();
});

it('uses the installed QueryClient and shares an active request across simultaneous triggers', async () => {
  setRevisionMeta('installed');
  const fetch = stubFetch();
  const next = deferredResponse();
  const { queryClient, wrapper } = mountUpdate();
  expect(queryClient.isFetching()).toBe(1);
  expect(fetch).toHaveBeenCalledWith(
    '/client-revision.json',
    expect.objectContaining({ cache: 'no-store', signal: expect.any(AbortSignal) }),
  );
  await flushPromises();
  expect(wrapper.find('button').exists()).toBe(false);

  fetch.mockReturnValueOnce(next.promise);
  window.dispatchEvent(new Event('focus'));
  window.dispatchEvent(new Event('pageshow'));
  await flushPromises();

  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch.mock.calls[1]?.[1]?.signal?.aborted).toBe(false);
  next.resolve(Response.json({ revision: 'next' }));
  await flushPromises();
  expect(wrapper.get('button').text()).toBe('Перезагрузить');
});

it('keeps one polling owner for multiple mounts using the same client', async () => {
  fakePollingClock();
  setRevisionMeta('installed');
  const fetch = stubFetch();
  const first = mountUpdate();
  const second = mountUpdate(first.queryClient);
  await flushPromises();
  expect(fetch).toHaveBeenCalledOnce();

  first.unmount();
  await vi.advanceTimersByTimeAsync(15000);
  expect(fetch).toHaveBeenCalledTimes(2);

  second.unmount();
  await vi.advanceTimersByTimeAsync(15000);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('polls every 15 seconds while visible and checks immediately on visibility restoration', async () => {
  fakePollingClock();
  setRevisionMeta('installed');
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  const fetch = stubFetch();
  mountUpdate();

  window.dispatchEvent(new Event('focus'));
  window.dispatchEvent(new Event('pageshow'));
  await vi.advanceTimersByTimeAsync(45000);
  expect(fetch).not.toHaveBeenCalled();

  hidden.mockReturnValue(false);
  document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
  await flushPromises();
  expect(fetch).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(14999);
  expect(fetch).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  expect(fetch).toHaveBeenCalledTimes(2);

  hidden.mockReturnValue(true);
  document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
  await vi.advanceTimersByTimeAsync(45000);
  expect(fetch).toHaveBeenCalledTimes(2);

  hidden.mockReturnValue(false);
  document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
  await flushPromises();
  expect(fetch).toHaveBeenCalledTimes(3);
});

it.each(['focus', 'pageshow', 'online'])(
  'checks on %s after the session clears the cache',
  async (event) => {
    setRevisionMeta('installed');
    const fetch = stubFetch();
    const { queryClient, wrapper } = mountUpdate();
    await flushPromises();
    queryClient.clear();

    if (event === 'online') {
      window.dispatchEvent(new Event('offline'));
      await flushPromises();
    }
    fetch.mockResolvedValueOnce(Response.json({ revision: 'next' }));
    window.dispatchEvent(new Event(event));
    await flushPromises();

    expect(fetch).toHaveBeenCalledTimes(2);
    expect(wrapper.get('button').text()).toBe('Перезагрузить');
  },
);

it('waits for connectivity and rechecks on reconnection without a retry loop', async () => {
  fakePollingClock();
  setRevisionMeta('installed');
  const fetch = stubFetch().mockRejectedValueOnce(new TypeError('Network unavailable'));
  const { wrapper } = mountUpdate();
  await flushPromises();
  expect(fetch).toHaveBeenCalledOnce();

  window.dispatchEvent(new Event('offline'));
  window.dispatchEvent(new Event('pageshow'));
  await vi.advanceTimersByTimeAsync(45000);
  expect(fetch).toHaveBeenCalledOnce();
  expect(wrapper.find('button').exists()).toBe(false);

  window.dispatchEvent(new Event('online'));
  window.dispatchEvent(new Event('focus'));
  await flushPromises();
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('checks on reconnect if the shared online manager was offline on mount', async () => {
  setRevisionMeta('installed');
  onlineManager.setOnline(false);
  const fetch = stubFetch();
  mountUpdate();
  window.dispatchEvent(new Event('focus'));
  await flushPromises();
  expect(fetch).not.toHaveBeenCalled();

  window.dispatchEvent(new Event('online'));
  await flushPromises();
  expect(fetch).toHaveBeenCalledOnce();
});

it('checks a reachable origin despite an initially false browser network hint', async () => {
  setRevisionMeta('installed');
  const connection = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  const fetch = stubFetch().mockResolvedValueOnce(Response.json({ revision: 'new' }));
  try {
    const { wrapper } = mountUpdate();
    await flushPromises();
    expect(fetch).toHaveBeenCalledOnce();
    expect(wrapper.get('button').text()).toBe('Перезагрузить');
  } finally {
    connection.mockRestore();
  }
});

it('aborts on unmount and starts a fresh check on remount using the same client', async () => {
  fakePollingClock();
  setRevisionMeta('installed');
  const pending = deferredResponse();
  const fetch = stubFetch().mockReturnValueOnce(pending.promise);
  const { queryClient, unmount } = mountUpdate();
  const signal = fetch.mock.calls[0]?.[1]?.signal;
  expect(signal?.aborted).toBe(false);

  unmount();
  expect(signal?.aborted).toBe(true);
  window.dispatchEvent(new Event('focus'));
  window.dispatchEvent(new Event('pageshow'));
  pending.resolve(Response.json({ revision: 'stale' }));
  await vi.advanceTimersByTimeAsync(45000);
  expect(fetch).toHaveBeenCalledOnce();

  const { wrapper } = mountUpdate(queryClient);
  await flushPromises();
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(wrapper.find('button').exists()).toBe(false);
  await vi.advanceTimersByTimeAsync(15000);
  expect(fetch).toHaveBeenCalledTimes(3);
});

it('bounds a slow request by 10 seconds and can check again after a timeout', async () => {
  fakePollingClock();
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((delay) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException('Timed out', 'TimeoutError')), delay);
    return controller.signal;
  });
  setRevisionMeta('installed');
  const fetch = stubFetch().mockImplementationOnce(
    (_url, init) =>
      new Promise((_resolve, reject) => {
        const signal = init?.signal;
        signal?.addEventListener('abort', () => reject(signal.reason));
      }),
  );
  const { wrapper } = mountUpdate();
  const signal = fetch.mock.calls[0]?.[1]?.signal;

  await vi.advanceTimersByTimeAsync(9999);
  expect(signal?.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(signal?.reason).toMatchObject({ name: 'TimeoutError' });
  expect(wrapper.find('button').exists()).toBe(false);

  window.dispatchEvent(new Event('pageshow'));
  await flushPromises();
  expect(fetch).toHaveBeenCalledTimes(2);
});

it.each([null, ''])(
  'does not request a revision with missing or empty initial metadata (%j)',
  async (revision) => {
    if (revision !== null) setRevisionMeta(revision);
    const fetch = stubFetch();
    mountUpdate();
    window.dispatchEvent(new Event('focus'));
    window.dispatchEvent(new Event('pageshow'));
    await flushPromises();
    expect(fetch).not.toHaveBeenCalled();
  },
);

it('requires a valid revision from a successful response before prompting for reload', async () => {
  setRevisionMeta('installed');
  const fetch = stubFetch()
    .mockResolvedValueOnce(Response.json({ revision: 'next' }, { status: 503 }))
    .mockResolvedValueOnce(new Response('invalid json'))
    .mockResolvedValueOnce(Response.json(null))
    .mockResolvedValueOnce(Response.json({ revision: 42 }));
  const { wrapper } = mountUpdate();
  for (let count = 1; count <= 4; count++) {
    await flushPromises();
    expect(fetch).toHaveBeenCalledTimes(count);
    expect(wrapper.find('button').exists()).toBe(false);
    window.dispatchEvent(new Event('pageshow'));
  }
  await flushPromises();
  expect(fetch).toHaveBeenCalledTimes(5);
  expect(wrapper.find('button').exists()).toBe(false);
});

it('requests browser confirmation while any mounted draft is active', () => {
  const dirty = ref(false);
  const scope = effectScope();
  scope.run(() => useDraftUnloadGuard(() => dirty.value));
  const allowsUnload = () => window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
  expect(allowsUnload()).toBe(true);
  dirty.value = true;
  expect(allowsUnload()).toBe(false);
  dirty.value = false;
  expect(allowsUnload()).toBe(true);
  dirty.value = true;
  scope.stop();
  expect(allowsUnload()).toBe(true);
});
