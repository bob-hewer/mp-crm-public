// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import CardLayout from '@core/layouts/CardLayout.vue';
import { widgetAuthoringControls } from '@core/layouts/widget-drag-context';
import { initialLayout, owner } from '../fixtures/card-layout-data';
import { selectCardVariant, updateCardVariant } from '@core/layouts/card-layout';
import type { LayoutWidget } from '@core/layouts/widget-contracts';

vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({ t: (key: string) => key, field: (_: string, key: string) => key }),
}));

it.each(['standard', 'full'] as const)(
  'opens independent settings commands on every field-bearing widget in the %s card',
  async (variant) => {
    const saved = selectCardVariant(initialLayout, variant);
    const group: LayoutWidget = {
      id: 'group',
      kind: 'group',
      x: 0,
      y: 0,
      width: 12,
      height: 1,
      children: [],
    };
    const layout = updateCardVariant(
      initialLayout,
      {
        ...saved,
        tabs: (saved.tabs ?? []).map((tab) =>
          tab.id === 'collections'
            ? { ...tab, widgets: [group], rows: [{ id: 'collection-row', widgetIds: ['group'] }] }
            : tab,
        ),
      },
      variant,
    );
    const addFields = vi.fn();
    const view = mount(CardLayout, {
      props: { layout, objectKey: owner.key, fields: owner.fields, customize: true, variant },
      global: {
        provide: { [widgetAuthoringControls as symbol]: { addFields, removeWidget: vi.fn() } },
        stubs: {
          AppIcon: true,
          UButton: true,
          BoardTabs: true,
          RecordSectionSummary: true,
          WidgetSurface: { template: '<div><slot :expanded="true" /></div>' },
          UDropdownMenu: {
            props: ['items'],
            template:
              '<div><button v-for="action in items" :data-menu-command="action.label" @click="action.onSelect?.()" /></div>',
          },
        },
      },
    });
    try {
      for (const id of ['main', 'group', 'services-table']) {
        const area = view.get('[data-widget-id="' + id + '"]');
        const command = (name: string) =>
          area
            .findAll('[data-menu-command="' + name + '"]')
            .find(
              (button) =>
                button.element.closest('[data-widget-id]')?.getAttribute('data-widget-id') === id,
            )!;
        await command('widgetSettings').trigger('click');
        expect(addFields).toHaveBeenLastCalledWith(id);
        await command('fieldSelectionSettings').trigger('click');
        expect(addFields).toHaveBeenLastCalledWith(id, true);
      }
    } finally {
      view.unmount();
    }
  },
);
