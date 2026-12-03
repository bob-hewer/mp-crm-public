// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { h, nextTick } from 'vue';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import WidgetLayout from '@core/layouts/WidgetLayout.vue';
import WidgetCanvas from '@core/layouts/WidgetCanvas.vue';
import type { LayoutDocument } from '@core/layouts/contracts';
import { field } from './fixtures';

vi.mock('@core/ui/AppIcon.vue', () => ({ default: { template: '<span/>' } }));
vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button><slot/></button>' },
}));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (key: string) => key,
    field: (_object: string, key: string) => key,
  }),
}));

describe('main block uses the standard widget renderer', () => {
  it.each(['full', 'compact', 'mobile'] as const)(
    'renders configured Task custom and audit fields in %s mode with record styles',
    async (presentation) => {
      const style = document.createElement('style');
      style.textContent = readFileSync(resolve('client/src/styles/records.css'), 'utf8');
      document.head.append(style);
      const wrapper = mount(WidgetLayout, {
        attachTo: document.body,
        attrs: { class: 'record-workspace--task' },
        props: {
          objectKey: 'Task',
          presentation,
          fields: [
            field('customerNote'),
            field('createdAt', 'datetime', {
              storage: 'envelope',
              api: { read: true, write: false },
              uiEditable: false,
              inlineEditable: false,
            }),
          ],
          layout: {
            entity: 'Task',
            kind: 'detail',
            formatVersion: 4,
            left: [],
            startTab: 'details',
            tabs: [
              {
                id: 'details',
                widgets: ['customerNote', '$createdAt'].map((key, index) => ({
                  id: `field-${index}`,
                  kind: 'field' as const,
                  field: key,
                  x: 0,
                  y: index,
                  width: 12,
                  height: 1,
                })),
              },
            ],
          },
        },
        global: {
          stubs: {
            WidgetSurface: { template: '<div><slot :expanded="false" /></div>' },
          },
        },
        slots: {
          default: ({ field }: { field: { key: string } }) =>
            h('output', { 'data-field': field.key }, field.key),
        },
      });
      try {
        await nextTick();
        await wrapper.get('[data-card-section="details"]').trigger('click');
        const center = wrapper.get('.record-card-center');
        expect(getComputedStyle(center.element).display).not.toBe('none');
        expect(center.get('[data-field="customerNote"]').isVisible()).toBe(true);
        expect(center.get('[data-field="$createdAt"]').isVisible()).toBe(true);
      } finally {
        wrapper.unmount();
        style.remove();
      }
    },
  );

  it.each([true, false])(
    'keeps only analytics height adjustable in record cards (projection=%s)',
    (projection) => {
      const wrapper = mount(WidgetCanvas, {
        props: {
          naturalRows: true,
          projection,
          customize: true,
          widgets: [
            { id: 'note', kind: 'field', field: 'note', x: 0, y: 0, width: 12, height: 4 },
            { id: 'group', kind: 'group', x: 0, y: 4, width: 12, height: 2, children: [] },
            {
              id: 'metric',
              kind: 'analytics',
              x: 0,
              y: 6,
              width: 12,
              height: 1.5,
              analytics: { type: 'metric', objectKey: 'WorkItem', aggregate: 'count' },
            },
          ],
        },
        global: {
          stubs: {
            WidgetSurface: { template: '<div><slot /></div>' },
            UDropdownMenu: true,
            AppIcon: true,
          },
        },
      });
      for (const id of ['note', 'group']) {
        const widget = wrapper.get<HTMLElement>(`[data-widget-id="${id}"]`);
        expect(widget.element.style.height).toBe('');
        expect(widget.find('.widget-resize-edge--bottom').exists()).toBe(false);
      }
      const metric = wrapper.get<HTMLElement>('[data-widget-id="metric"]');
      expect(metric.element.style.height).toBe('154px');
      expect(metric.find('.widget-resize-edge--bottom').exists()).toBe(true);
      wrapper.unmount();
    },
  );
  it('uses canonical 1U card widgets in full mode and column controls in compact mode', async () => {
    const layout: LayoutDocument = {
      formatVersion: 4,
      entity: 'WorkItem',
      kind: 'detail',
      startTab: 'details',
      main: {
        id: 'summary',
        kind: 'group',
        x: 0,
        y: 0,
        width: 12,
        height: 1,
        children: [
          { id: 'owner', kind: 'field', field: 'owner', x: 0, y: 0, width: 12, height: 0.5 },
        ],
      },
      tabs: [
        {
          id: 'details',
          widgets: [
            { id: 'status', kind: 'field', field: 'status', x: 0, y: 0, width: 4, height: 0.5 },
          ],
        },
      ],
    };
    const wrapper = mount(WidgetLayout, {
      props: {
        layout,
        fields: [field('owner'), field('status')],
        objectKey: 'WorkItem',
        presentation: 'full',
      },
      global: {
        stubs: {
          WidgetSurface: { template: '<div><slot :expanded="false" /></div>' },
        },
      },
      slots: {
        default: ({ field, presentation }: { field: { key: string }; presentation: string }) =>
          h('output', { 'data-field': field.key }, presentation),
      },
    });
    await nextTick();
    await wrapper.get('[data-card-section="details"]').trigger('click');
    const canvas = wrapper
      .findAllComponents(WidgetCanvas)
      .find((item) => item.props('fieldGroup')?.id === 'summary')!;
    expect(canvas.props('projection')).toBe(false);
    expect(canvas.props('group')).toBeUndefined();
    expect(canvas.props('widgets')[0]).toMatchObject({ height: 1, width: 12 });
    expect(wrapper.get('[data-widget-id="owner"]').classes()).not.toContain(
      'record-field-placement',
    );
    expect(wrapper.get('[data-widget-id="owner"] output').text()).toBe('grid');
    const status = wrapper
      .findAllComponents(WidgetCanvas)
      .flatMap((item) => item.props('widgets'))
      .find((widget) => widget.id === 'status');
    expect(status?.height).toBe(1);
    expect(wrapper.get('[data-widget-id="status"] output').text()).toBe('grid');
    await wrapper.setProps({ customize: true });
    expect(canvas.props('widgets')[0]?.height).toBe(1);
    await wrapper.setProps({ presentation: 'compact', customize: false });
    expect(wrapper.get('[data-widget-id="owner"] output').text()).toBe('column');
    expect(wrapper.get('[data-widget-id="status"] output').text()).toBe('column');
    expect(layout.main?.children?.[0]?.height).toBe(0.5);
    expect(layout.tabs?.[0]?.widgets[0]?.height).toBe(0.5);
    await wrapper.setProps({ presentation: 'full', collapsibleGroups: true });
    const section = wrapper.get('[data-card-section="details"]');
    expect(section.text()).toBe('status');
    expect(section.attributes('aria-expanded')).toBe('true');
    await section.trigger('click');
    expect(section.attributes('aria-expanded')).toBe('false');
    await section.trigger('click');
    expect(section.attributes('aria-expanded')).toBe('true');
    await wrapper.setProps({ hiddenFields: new Set(['status']) });
    expect(wrapper.find('[data-card-section="details"]').exists()).toBe(false);
    wrapper.unmount();
  });
});
