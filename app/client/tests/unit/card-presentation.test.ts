import { describe, expect, it } from 'vitest';
import { recordOpeningMode, recordOpeningParts } from '@core/records/record-opening';
import { cardPaneGeometry, mobileInterface } from '@core/layouts/card-presentation';
import { recordDetailPresentationLayout } from '@core/records/record-detail-layout';
import type { LayoutDocument } from '@core/layouts/contracts';

it('removes forbidden full-variant fields and their row references', () => {
  const main = {
    id: 'main',
    kind: 'group' as const,
    x: 0,
    y: 0,
    width: 12,
    height: 1,
    children: [],
  };
  const layout: LayoutDocument = {
    formatVersion: 5,
    entity: 'Order',
    kind: 'detail',
    main,
    startTab: 'details',
    tabs: [{ id: 'details', widgets: [] }],
    cardTabs: [{ id: 'basic', sectionIds: [] }],
    fullLayout: {
      main,
      tabs: [
        {
          id: 'details',
          widgets: [
            { id: 'secret', kind: 'field', field: 'secret', x: 0, y: 0, width: 6, height: 1 },
            { id: 'name', kind: 'field', field: 'name', x: 6, y: 0, width: 6, height: 1 },
          ],
          rows: [{ id: 'row', widgetIds: ['secret', 'name'] }],
        },
      ],
      cardTabs: [{ id: 'basic', sectionIds: ['details'] }],
      startTab: 'details',
      startCardTab: 'basic',
    },
  };
  const visible = recordDetailPresentationLayout(layout, new Set(['secret']));
  expect(visible.fullLayout?.tabs[0]?.widgets.map((widget) => widget.field)).toEqual(['name']);
  expect(visible.fullLayout?.tabs[0]?.rows?.[0]?.widgetIds).toEqual(['name']);
  expect(layout.fullLayout?.tabs[0]?.rows?.[0]?.widgetIds).toEqual(['secret', 'name']);
});

describe('card opening contexts', () => {
  it('uses modal for calendar and relations, drawers for lists and direct links', () => {
    for (const context of ['calendar', 'relation', 'relatedView'] as const)
      expect(recordOpeningMode(undefined, context)).toBe('standard_modal');
    expect(recordOpeningMode(undefined, 'table', 'create')).toBe('standard_drawer');
    expect(recordOpeningMode(undefined, 'direct')).toBe('standard_drawer');
  });
  it('inherits view for creation until creation receives an override', () => {
    expect(recordOpeningMode({ kanban: { view: 'full_drawer' } }, 'kanban', 'create')).toBe(
      'full_drawer',
    );
    expect(
      recordOpeningParts(
        recordOpeningMode(
          { kanban: { view: 'full_drawer', create: 'standard_modal' } },
          'kanban',
          'create',
        ),
      ),
    ).toEqual({ full: false, modal: true });
  });
});

describe('record card geometry', () => {
  it('keeps a full card at 1280 with a visible list on a wide workspace', () => {
    expect(cardPaneGeometry({ available: 2200, full: true })).toMatchObject({
      width: 1280,
      outerWidth: 1290,
      min: 1280,
      max: 2190,
      stacked: false,
    });
  });
  it('does not squeeze a desktop card below its authored width and caps to viewport when necessary', () => {
    expect(cardPaneGeometry({ available: 2000, full: true, width: 900 }).width).toBe(1280);
    expect(cardPaneGeometry({ available: 900, full: true })).toMatchObject({
      width: 890,
      outerWidth: 900,
      min: 890,
      stacked: true,
    });
    expect(cardPaneGeometry({ available: 1200, full: false, width: 480 }).width).toBe(640);
  });
  it('snaps at the available edge and mobile uses all available width', () => {
    expect(cardPaneGeometry({ available: 1900, full: true, width: 1890 })).toMatchObject({
      width: 1890,
      outerWidth: 1900,
      snapped: true,
    });
    expect(cardPaneGeometry({ available: 430, full: false, mobile: true })).toMatchObject({
      width: 430,
      stacked: true,
    });
  });
});

describe('mobile interface decision', () => {
  const desktop = { viewportWidth: 1440, coarsePointer: false, noHover: false };
  it('honors explicit user choices', () => {
    expect(mobileInterface({ ...desktop, preference: 'mobile' })).toBe(true);
    expect(mobileInterface({ ...desktop, mobileHint: true, preference: 'desktop' })).toBe(false);
  });
  it('uses mobile hints independently of physical screen pixels', () => {
    expect(mobileInterface({ ...desktop, mobileHint: true })).toBe(true);
    expect(
      mobileInterface({
        ...desktop,
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)',
      }),
    ).toBe(true);
  });
  it('identifies devices rather than narrow or touch-enabled desktop windows', () => {
    expect(mobileInterface({ viewportWidth: 390, coarsePointer: true, noHover: true })).toBe(false);
    expect(mobileInterface({ ...desktop, viewportWidth: 500 })).toBe(false);
    expect(mobileInterface({ ...desktop, coarsePointer: true })).toBe(false);
    expect(
      mobileInterface({
        ...desktop,
        platform: 'MacIntel',
        maxTouchPoints: 5,
        coarsePointer: true,
        noHover: true,
      }),
    ).toBe(true);
    expect(
      mobileInterface({
        ...desktop,
        userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel Tablet) AppleWebKit/537.36',
      }),
    ).toBe(true);
  });
});
