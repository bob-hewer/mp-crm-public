import { expect, it } from 'vitest';
import { relatedView, setRelatedView } from '@platform/configuration/application/related-layout';
import { cloneJson } from '@platform/configuration/application/contracts';
import { bundle } from './fixtures';
import { selectCardVariant, updateCardVariant } from '@core/layouts/card-layout';
import { relationWidgetTitleHidden } from '@core/layouts/widget-contracts';

it('mirrors each relation end through its own canonical detail layout', () => {
  const original = cloneJson(bundle);
  const source = setRelatedView(
    original,
    'Order',
    'contacts',
    { views: ['table'], allowAdd: true },
    'Contacts',
  );
  const both = setRelatedView(
    source,
    'Contact',
    'orders',
    { views: ['table', 'kanban'], allowAdd: false },
    'Orders',
  );
  expect(original.layouts).toEqual(bundle.layouts);
  expect(relatedView(both, 'Order', 'contacts')).toEqual({ views: ['table'], allowAdd: true });
  expect(relatedView(both, 'Contact', 'orders')).toEqual({
    views: ['table', 'kanban'],
    allowAdd: false,
  });
  const removed = setRelatedView(both, 'Order', 'contacts', undefined, 'Contacts');
  expect(relatedView(removed, 'Order', 'contacts')).toBeUndefined();
  expect(relatedView(removed, 'Contact', 'orders')).toEqual(relatedView(both, 'Contact', 'orders'));
});

it('updates an existing widget without duplicating its tab or removing the relation field', () => {
  const initial = setRelatedView(
    cloneJson(bundle),
    'Order',
    'contacts',
    { views: ['table'], allowAdd: true },
    'Contacts',
  );
  const layout = initial.layouts.find((item) => item.entity === 'Order' && item.kind === 'detail')!;
  layout.tabs![0]!.widgets.push({
    id: 'relation-field',
    kind: 'field',
    field: 'contacts',
    x: 0,
    y: 0,
    width: 6,
    height: 1,
  });
  Object.assign(
    layout,
    updateCardVariant(layout, selectCardVariant(layout, 'standard'), 'standard'),
  );
  const tabIds = layout.tabs!.map((tab) => tab.id);
  const updated = setRelatedView(
    initial,
    'Order',
    'contacts',
    { views: ['calendar'], allowAdd: false },
    'Ignored rename',
  );
  const result = updated.layouts.find((item) => item.entity === 'Order' && item.kind === 'detail')!;
  expect(result.tabs!.map((tab) => tab.id)).toEqual(tabIds);
  expect(
    result.tabs!.flatMap((tab) => tab.widgets).filter((widget) => widget.kind === 'relation'),
  ).toHaveLength(1);
  expect(result.tabs![0]!.widgets[0]).toMatchObject({ kind: 'field', field: 'contacts' });
});

it('adds a relation to the chosen section and preserves its other widgets on update and removal', () => {
  const original = setRelatedView(
    cloneJson(bundle),
    'Order',
    'contacts',
    { views: ['table'], allowAdd: true },
    'Contacts',
  );
  const detail = original.layouts.find(
    (item) => item.entity === 'Order' && item.kind === 'detail',
  )!;
  const section = detail.tabs![0]!;
  section.widgets = [
    { id: 'subject', kind: 'field', field: 'name', width: 6, height: 2, x: 0, y: 0 },
  ];
  Object.assign(
    detail,
    updateCardVariant(detail, selectCardVariant(detail, 'standard'), 'standard'),
  );
  const placed = detail.tabs![0]!.widgets[0];
  const added = setRelatedView(
    original,
    'Order',
    'bookings',
    { views: ['table'], allowAdd: true },
    'Bookings',
    section.id,
  );
  const updated = setRelatedView(
    added,
    'Order',
    'bookings',
    { views: ['calendar'], allowAdd: false },
    'Bookings',
  );
  const authored = updated.layouts.find(
    (item) => item.entity === 'Order' && item.kind === 'detail',
  )!;
  expect(authored.tabs![0]!.widgets).toEqual([
    placed,
    expect.objectContaining({
      kind: 'relation',
      field: 'bookings',
      y: 2,
      view: { views: ['calendar'], allowAdd: false },
    }),
  ]);
  const removed = setRelatedView(updated, 'Order', 'bookings', undefined, 'Bookings').layouts.find(
    (item) => item.entity === 'Order',
  )!;
  expect(removed.tabs![0]!.widgets).toEqual([placed]);
  expect(removed.fullLayout!.tabs.flatMap((tab) => tab.widgets)).toEqual(
    detail.fullLayout!.tabs.flatMap((tab) => tab.widgets),
  );
  expect(removed.cardTabs).toEqual(detail.cardTabs);
});

it('hides generated relation titles in both variants while respecting explicit visibility', () => {
  const source = setRelatedView(
    cloneJson(bundle),
    'Order',
    'contacts',
    { views: ['table'] },
    'Contacts',
  );
  const layout = source.layouts.find((item) => item.entity === 'Order')!;

  for (const variant of ['standard', 'full'] as const) {
    const projection = selectCardVariant(layout, variant);
    const widget = projection
      .tabs!.flatMap((tab) => tab.widgets)
      .find((item) => item.kind === 'relation' && item.field === 'contacts')!;
    expect(widget.hideTitle).toBe(true);
    expect(relationWidgetTitleHidden(widget)).toBe(true);
    expect(relationWidgetTitleHidden({ ...widget, hideTitle: undefined })).toBe(true);
    expect(relationWidgetTitleHidden({ ...widget, hideTitle: false })).toBe(false);
    expect(
      relationWidgetTitleHidden({
        ...widget,
        id: 'widget-manual',
        hideTitle: undefined,
      }),
    ).toBe(false);
  }
});
