// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { mount } from '@vue/test-utils';
import ui from '@nuxt/ui/vue-plugin';
import RecordActionBar from '@core/records/views/RecordActionBar.vue';
import { recordActionsPort, type RecordAction } from '@core/records/action-port';

const catalogue = ref<{ items: RecordAction[] }>({ items: [] });
vi.mock('@core/ui/use-notifications', () => ({ useNotifications: () => ({ error: vi.fn() }) }));
vi.mock('@core/records/use-record-action-catalogue', () => ({
  useRecordActionCatalogue: () => ({ data: catalogue, error: ref(), refetch: vi.fn() }),
}));

it('loads a newly selected optional icon without reload and replaces it with exactly one loading icon', async () => {
  const action: RecordAction = {
    workflowId: 'workflow',
    versionId: 'version',
    key: 'start',
    label: 'Start',
    icon: 'i-lucide-air-balloon',
    color: '#efb100',
    variant: 'solid',
    iconOnly: true,
    scope: 'object',
    target: 'entity',
    position: 10,
  };
  catalogue.value = { items: [action] };
  let finish: (() => void) | undefined;
  const invoke = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  const wrapper = mount(RecordActionBar, {
    props: { objectKey: 'Item', surface: 'object' },
    global: { plugins: [ui], provide: { [recordActionsPort as symbol]: { invoke } } },
  });
  const button = wrapper.get<HTMLButtonElement>('button[aria-label="Start"]');
  await vi.waitFor(() =>
    expect(button.get('svg.tabler-icon-air-balloon path').attributes('d')).toMatch(/^M9 21/),
  );
  catalogue.value = { items: [{ ...action, icon: 'i-tabler-zodiac-aquarius' }] };
  await vi.waitFor(() =>
    expect(button.find('svg.tabler-icon-zodiac-aquarius').exists()).toBe(true),
  );
  button.element.click();
  await vi.waitFor(() => {
    expect(invoke).toHaveBeenCalledOnce();
    expect(button.find('svg.tabler-icon-loader-2.animate-spin').exists()).toBe(true);
    expect(button.findAll('svg')).toHaveLength(1);
  });
  expect(button.find('svg.tabler-icon-zodiac-aquarius').exists()).toBe(false);
  finish?.();
  await vi.waitFor(() => {
    expect(button.findAll('svg')).toHaveLength(1);
    expect(button.find('svg.tabler-icon-zodiac-aquarius').exists()).toBe(true);
  });
  wrapper.unmount();
});
