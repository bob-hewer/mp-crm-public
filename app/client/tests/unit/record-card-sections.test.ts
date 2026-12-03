// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, nextTick, onMounted, onUnmounted, ref } from 'vue';
import { mount, type VueWrapper } from '@vue/test-utils';
import LayoutRenderer from '@core/layouts/LayoutRenderer.vue';
import type { LayoutDocument } from '@core/layouts/contracts';
import type { LayoutWidget } from '@core/layouts/widget-contracts';
import { useViewActivity } from '@core/runtime/view-activity';
import { field } from './fixtures';

vi.mock('@core/ui/AppIcon.vue', () => ({ default: { template: '<span />' } }));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({ t: (key: string) => key, field: (_object: string, key: string) => key }),
}));

const layout: LayoutDocument = {
  entity: 'Task',
  kind: 'detail',
  formatVersion: 4,
  main: {
    id: 'main',
    kind: 'group',
    x: 0,
    y: 0,
    width: 12,
    height: 1,
    children: [{ id: 'owner', kind: 'field', field: 'owner', x: 0, y: 0, width: 12, height: 1 }],
  },
  startTab: 'notes',
  tabs: [
    {
      id: 'notes',
      title: 'Notes',
      widgets: [{ id: 'note', kind: 'field', field: 'note', x: 0, y: 0, width: 12, height: 1 }],
    },
    {
      id: 'details',
      title: 'Details',
      widgets: [
        {
          id: 'details-fields',
          kind: 'group',
          x: 0,
          y: 0,
          width: 12,
          height: 1,
          children: [
            { id: 'status', kind: 'field', field: 'status', x: 0, y: 0, width: 12, height: 1 },
          ],
        },
      ],
    },
  ],
};
const wrappers: VueWrapper[] = [];
afterEach(() => wrappers.splice(0).forEach((wrapper) => wrapper.unmount()));

function render(presentation: 'full' | 'compact' | 'mobile' = 'full', objectKey = 'Task') {
  const mounted: string[] = [];
  const unmounted: string[] = [];
  const Field = defineComponent({
    props: { name: { type: String, required: true } },
    setup(props) {
      const value = ref('');
      const active = useViewActivity();
      onMounted(() => mounted.push(props.name));
      onUnmounted(() => unmounted.push(props.name));
      return () =>
        h('input', {
          'data-field': props.name,
          'data-active': active(),
          value: value.value,
          onInput: (event: Event) => (value.value = (event.target as HTMLInputElement).value),
        });
    },
  });
  const wrapper = mount(LayoutRenderer, {
    attachTo: document.body,
    props: {
      layout,
      fields: [
        ...['owner', 'note', 'status'].map((key) => field(key)),
        field('contacts', 'relation_many'),
      ],
      objectKey,
      presentation,
    },
    slots: {
      default: ({ field }: { field: { key: string } }) => h(Field, { name: field.key }),
      relation: ({ widget }: { widget: LayoutWidget }) => h(Field, { name: widget.field! }),
    },
    global: { stubs: { WidgetSurface: { template: '<div><slot :expanded="false" /></div>' } } },
  });
  wrappers.push(wrapper);
  return { wrapper, mounted, unmounted };
}

describe('record card sections', () => {
  it.each(['full', 'compact', 'mobile'] as const)(
    'renders every saved container as an independently expandable section in %s cards',
    async (presentation) => {
      const { wrapper } = render(presentation);
      await nextTick();
      expect(wrapper.find('[role="tablist"]').exists()).toBe(false);
      expect(wrapper.find('[role="tabpanel"]').exists()).toBe(false);
      expect(wrapper.findAll('[data-card-section]').map((item) => item.text())).toEqual([
        'Notes',
        'Details',
      ]);
      expect(wrapper.get('[data-field="owner"]').isVisible()).toBe(true);
      expect(wrapper.find('[data-field="note"]').exists()).toBe(false);

      await wrapper.get('[data-card-section="notes"]').trigger('click');
      await wrapper.get('[data-card-section="details"]').trigger('click');
      expect(wrapper.get('[data-field="note"]').isVisible()).toBe(true);
      expect(wrapper.get('[data-field="status"]').isVisible()).toBe(true);
      expect(wrapper.findAll('[role="region"]').filter((item) => item.isVisible())).toHaveLength(2);
      expect(wrapper.get('[data-widget-region="notes"]').attributes('id')).toBe(
        wrapper.get('[data-card-section="notes"]').attributes('aria-controls'),
      );
      expect(wrapper.emitted('visible-sections')?.at(-1)).toEqual([['notes', 'details']]);

      await wrapper.setProps({ collapsibleGroups: false });
      expect(wrapper.find('[role="tablist"]').exists()).toBe(false);
      expect(wrapper.get('[data-field="note"]').isVisible()).toBe(true);
      expect(wrapper.get('[data-field="status"]').isVisible()).toBe(true);
    },
  );

  it('retains field drafts while collapsing one section and keeps other sections active', async () => {
    const { wrapper, mounted, unmounted } = render();
    await wrapper.get('[data-card-section="notes"]').trigger('click');
    const note = wrapper.get<HTMLInputElement>('[data-field="note"]');
    await note.setValue('Unsaved draft');
    await wrapper.get('[data-card-section="details"]').trigger('click');
    await wrapper.get('[data-card-section="notes"]').trigger('click');

    expect(note.isVisible()).toBe(false);
    expect(note.attributes('data-active')).toBe('false');
    expect(wrapper.get('[data-field="status"]').isVisible()).toBe(true);
    expect(wrapper.get('[data-field="status"]').attributes('data-active')).toBe('true');
    expect(wrapper.emitted('visible-sections')?.at(-1)).toEqual([['details']]);
    expect(unmounted).toEqual([]);

    await wrapper.get('[data-card-section="notes"]').trigger('click');
    expect(wrapper.get('[data-field="note"]').element).toBe(note.element);
    expect(note.element.value).toBe('Unsaved draft');
    expect(note.attributes('data-active')).toBe('true');
    expect(mounted.filter((name) => name === 'note')).toHaveLength(1);
  });

  it('reveals validation fields without closing an already expanded section', async () => {
    const { wrapper } = render();
    await wrapper.get('[data-card-section="notes"]').trigger('click');
    await wrapper.setProps({ revealFields: ['status'] });
    expect(wrapper.get('[data-field="status"]').isVisible()).toBe(true);
    expect(wrapper.get('[data-field="note"]').isVisible()).toBe(true);
    expect(wrapper.emitted('visible-sections')?.at(-1)).toEqual([['notes', 'details']]);
  });

  it('reopens an invalid relation widget section without remounting drafts or closing other sections', async () => {
    const { wrapper, mounted, unmounted } = render();
    const related: LayoutDocument = {
      ...layout,
      tabs: [
        ...layout.tabs!,
        {
          id: 'contacts',
          title: 'Contacts',
          widgets: [
            {
              id: 'contacts-view',
              kind: 'relation',
              field: 'contacts',
              view: { views: ['table'] },
              x: 0,
              y: 0,
              width: 12,
              height: 1,
            },
          ],
        },
      ],
    };
    await wrapper.setProps({ layout: related });
    await wrapper.get('[data-card-section="notes"]').trigger('click');
    const note = wrapper.get<HTMLInputElement>('[data-field="note"]');
    await note.setValue('Unsaved note');
    await wrapper.get('[data-card-section="contacts"]').trigger('click');
    const contacts = wrapper.get<HTMLInputElement>('[data-field="contacts"]');
    await contacts.setValue('Unresolved relation draft');
    await wrapper.get('[data-card-section="contacts"]').trigger('click');
    expect(contacts.isVisible()).toBe(false);

    await wrapper.setProps({ revealFields: ['contacts'] });
    expect(wrapper.get('[data-card-section="contacts"]').attributes('aria-expanded')).toBe('true');
    expect(contacts.isVisible()).toBe(true);
    expect(contacts.element.value).toBe('Unresolved relation draft');
    expect(note.isVisible()).toBe(true);
    expect(note.element.value).toBe('Unsaved note');
    expect(unmounted).toEqual([]);
    expect(mounted.filter((name) => name === 'contacts')).toHaveLength(1);

    await wrapper.get('[data-card-section="contacts"]').trigger('click');
    await wrapper.setProps({
      layout: { ...related, tabs: related.tabs!.map((section) => ({ ...section })) },
    });
    expect(wrapper.get('[data-card-section="contacts"]').attributes('aria-expanded')).toBe('false');
    await wrapper.setProps({ revealFields: ['contacts'] });
    expect(contacts.isVisible()).toBe(true);
    expect(wrapper.get('[data-field="contacts"]').element).toBe(contacts.element);
  });

  it.each(['section', 'field'] as const)(
    'honors a pending %s reveal when its configured container arrives',
    async (request) => {
      const { wrapper } = render();
      await wrapper.setProps({ layout: { ...layout, tabs: [layout.tabs![0]!] } });
      await wrapper.get('[data-card-section="notes"]').trigger('click');
      await wrapper.setProps(
        request === 'section' ? { revealSection: 'details' } : { revealFields: ['status'] },
      );
      await wrapper.setProps({ layout });
      expect(wrapper.get('[data-card-section="details"]').attributes('aria-expanded')).toBe('true');
      expect(wrapper.get('[data-field="status"]').isVisible()).toBe(true);
      expect(wrapper.get('[data-field="note"]').isVisible()).toBe(true);

      await wrapper.get('[data-card-section="details"]').trigger('click');
      await wrapper.setProps({
        layout: { ...layout, tabs: layout.tabs!.map((section) => ({ ...section })) },
      });
      expect(wrapper.get('[data-card-section="details"]').attributes('aria-expanded')).toBe(
        'false',
      );
    },
  );
});
