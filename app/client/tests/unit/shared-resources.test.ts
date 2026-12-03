// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { defineComponent, h, type Plugin } from 'vue';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { useLabels } from '@core/i18n/use-labels';
import { useSession } from '@core/auth/use-session';
import { usePreferences } from '@core/preferences/use-preferences';
import { sessionPort, preferencesPort, resourcesPort } from '@core/runtime/ports';
import { initialAppearance } from '@core/preferences/contracts';
import type { Session } from '@core/auth/contracts';

it('shares resource observers while retaining locale, permissions and cache replacement on actor changes', async () => {
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const session = (id: string, admin: boolean): Session => ({
    authenticated: true,
    csrfToken: 'test-only',
    expiresAt: '',
    user: {
      objectKey: 'User',
      id,
      version: 1,
      createdBy: null,
      updatedBy: null,
      createdAt: '',
      updatedAt: '',
      deletedAt: null,
      values: { isSystemAdministrator: admin },
    },
  });
  cache.setQueryData(['session'], session('first', true));
  let language = 'ru';
  const get = vi.fn(async () => ({ version: 1, values: { ...initialAppearance, language } }));
  const translations = vi.fn(async (locale: string) => ({
    locale,
    common: { 'ui.title': locale },
    entities: {},
  }));
  const Probe = defineComponent({
    setup() {
      const labels = useLabels();
      const auth = useSession();
      const prefs = usePreferences();
      return () =>
        h(
          'div',
          `${auth.user.value?.id ?? 'anonymous'}:${auth.administrator.value}:${labels.t('title')}:${prefs.values.value.timeZone}`,
        );
    },
  });
  const options = {
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }] satisfies [Plugin, object]],
      provide: {
        [sessionPort as symbol]: { api: { session: vi.fn() }, coordinator: {} },
        [preferencesPort as symbol]: { get },
        [resourcesPort as symbol]: { translations },
      },
    },
  };
  const first = mount(Probe, options);
  const second = mount(Probe, options);
  try {
    await flushPromises();
    for (const key of [['session'], ['preferences'], ['translations', 'ru']])
      expect(cache.getQueryCache().find({ queryKey: key })?.getObserversCount()).toBe(1);
    expect(first.text()).toContain('first:true:ru');
    cache.setQueryData(['preferences'], {
      version: 2,
      values: { ...initialAppearance, language: 'en', timeZone: 'Asia/Tokyo' },
    });
    await flushPromises();
    expect(second.text()).toBe('first:true:en:Asia/Tokyo');
    first.unmount();
    cache.setQueryData(['session'], session('first', false));
    await flushPromises();
    expect(second.text()).toContain('first:false:en');
    // SessionCoordinator clears Query on expiration and before logging in as another actor.
    cache.clear();
    cache.setQueryData<Session>(['session'], { authenticated: false });
    await flushPromises();
    expect(second.text()).toContain('anonymous:false:');
    language = 'ru';
    cache.clear();
    cache.setQueryData(['session'], session('second', false));
    await flushPromises();
    expect(second.text()).toContain('second:false:ru');
    expect(second.text()).not.toContain('Asia/Tokyo');
  } finally {
    if (first.exists()) first.unmount();
    second.unmount();
    cache.clear();
  }
});
