// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from 'vitest';
import { flushPromises, shallowMount } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { ref } from 'vue';
import SmartFilterBar from '@core/filters/SmartFilterBar.vue';
import { recordsPort, resourcesPort } from '@core/runtime/ports';
import type { Filter } from '@core/records/contracts';
import { field, object } from './fixtures';

const now = ref(0);
const favorite = ref({ favoriteOverdue: false });
vi.mock('@core/ui/use-minute-signal', () => ({ useMinuteSignal: () => now }));
vi.mock('@core/ui/use-notifications', () => ({ useNotifications: () => ({}) }));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({ t: (key: string) => key, timeZone: ref('Europe/Moscow') }),
}));
vi.mock('@core/preferences/use-preferences', () => ({
  usePreferences: () => ({ values: ref({ taskDayStart: '09:00' }) }),
}));
vi.mock('@core/preferences/use-record-preferences', () => ({
  useRecordPreferences: () => ({
    values: favorite,
    ready: ref(true),
    patch: (value: typeof favorite.value) => {
      favorite.value = value;
    },
  }),
}));
beforeEach(() => {
  favorite.value = { favoriteOverdue: false };
  now.value = Date.parse('2026-11-20T08:59:00+03:00');
});
it('uses a single filter entry point, favorites the built-in preset and advances its active workday cutoff', async () => {
  const chips = document.createElement('div');
  document.body.append(chips);
  const manual: Filter[] = [{ field: 'name', op: 'eq', value: 'Manual' }];
  const wrapper = shallowMount(SmartFilterBar, {
    props: {
      chipsTarget: chips,
      modelValue: manual,
      metadata: {
        ...object([
          field(),
          field('completed', 'boolean'),
          ...['dueAt', 'scheduledEndAt'].map((key) =>
            field(key, 'datetime', { filterOperators: ['lt', 'is_null'] }),
          ),
        ]),
        key: 'Task',
      },
    },
    global: {
      plugins: [[VueQueryPlugin, { queryClient: new QueryClient() }]],
      provide: {
        [resourcesPort as symbol]: { presets: async () => ({ items: [], canManageShared: false }) },
        [recordsPort as symbol]: {},
      },
      stubs: {
        teleport: false,
        UButton: { template: '<button><slot /></button>' },
        UModal: {
          props: ['open'],
          template: '<section v-if="open"><slot name="body" /></section>',
        },
      },
    },
  });
  try {
    await flushPromises();
    expect(wrapper.findAll('button')).toHaveLength(1);
    await wrapper.get('button').trigger('click');
    expect(wrapper.find('filter-builder-stub').exists()).toBe(true);
    await wrapper.get('[aria-label="В избранное"]').trigger('click');
    const chip = chips.querySelector('button')!;
    expect(chip.textContent).toBe('taskFilterOverdue');
    chip.click();
    await flushPromises();
    const latest = () => wrapper.emitted<[Filter[]]>('update:modelValue')!.at(-1)![0];
    expect(latest()[0]).toEqual(manual[0]);
    expect(JSON.stringify(latest())).toContain('2026-11-18T21:00:00Z');
    expect(chip.getAttribute('aria-pressed')).toBe('true');
    now.value += 60_000;
    await flushPromises();
    expect(JSON.stringify(latest())).toContain('2026-11-19T21:00:00Z');
    chip.click();
    await flushPromises();
    expect(latest()).toEqual(manual);
    expect(chip.getAttribute('aria-pressed')).toBe('false');
  } finally {
    wrapper.unmount();
    chips.remove();
  }
});
