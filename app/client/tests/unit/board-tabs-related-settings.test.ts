// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import BoardTabs from '@core/layouts/BoardTabs.vue';
vi.mock('@core/i18n/use-labels', () => ({ useLabels: () => ({ t: (key: string) => key }) }));
import { widgetAuthoringControls } from '@core/layouts/widget-drag-context';

it('opens the existing related widget settings from its tab menu', () => {
  const addFields = vi.fn();
  const wrapper = mount(BoardTabs, {
    props: {
      items: [{ id: 'related', label: 'Payments' }],
      modelValue: 'related',
      customize: true,
      editableIds: ['related'],
    },
    global: {
      provide: {
        [widgetAuthoringControls as symbol]: {
          addFields,
          removeTab: vi.fn(),
          relationWidget: (id: string) => (id === 'related' ? 'payments-widget' : undefined),
        },
      },
      stubs: { AppIcon: true, UDropdownMenu: true, UButton: true, UInput: true },
    },
  });
  const menu = wrapper.getComponent({ name: 'UDropdownMenu' });
  const items = menu.props('items') as { label: string; onSelect: () => void }[];
  const settings = items.find((item) => item.label === 'widgetSettings');
  expect(settings).toBeDefined();
  settings!.onSelect();
  expect(addFields).toHaveBeenCalledWith('payments-widget');
  items.find((item) => item.label === 'fieldSelectionSettings')!.onSelect();
  expect(addFields).toHaveBeenLastCalledWith('payments-widget', true);
  wrapper.unmount();
});
