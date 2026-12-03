import { describe, expect, it } from 'vitest';
import { dashboardSchema } from '@core/analytics/dashboard-contracts';
import { widgetSchema } from '@core/layouts/widget-contracts';
import { layoutSchema } from '@core/layouts/contracts';
import { placeWidget } from '@core/layouts/widget-authoring';
import { pipelineMetricSpecSchema } from '@core/analytics/pipeline-metric-contracts';
const metric = {
  id: 'metric',
  kind: 'analytics' as const,
  x: 0,
  y: 0,
  width: 4,
  height: 2,
  analytics: { type: 'metric' as const, objectKey: 'Client', aggregate: 'count' as const },
};
describe('dashboard uses canonical widget placements', () => {
  it.each([0.5, 1.5, 2.5, 3.5])(
    'round-trips %sU analytics with shared text color on Home and a record',
    (height) => {
      const source = {
        ...metric,
        height,
        analytics: { ...metric.analytics, textColor: '#aB12Ef' },
      };
      expect(widgetSchema.parse(JSON.parse(JSON.stringify(source)))).toEqual(source);
      const dashboard = {
        tabs: [{ id: 'main', widgets: [source] }],
        startTab: 'main',
        filters: {},
      };
      expect(dashboardSchema.parse(dashboard).tabs[0]?.widgets[0]).toEqual(source);
      const layout = {
        formatVersion: 4,
        entity: 'Client',
        kind: 'detail',
        left: [],
        tabs: dashboard.tabs,
        startTab: 'main',
      };
      expect(layoutSchema.parse(layout).tabs?.[0]?.widgets[0]).toEqual(source);
    },
  );
  it('rejects non-half analytics geometry and malformed text colors', () => {
    expect(widgetSchema.safeParse({ ...metric, height: 1.25 }).success).toBe(false);
    for (const textColor of ['red', '#abc', '#12345g', '#12345678', ''])
      expect(
        widgetSchema.safeParse({ ...metric, analytics: { ...metric.analytics, textColor } })
          .success,
      ).toBe(false);
  });
  it.each([
    { kind: 'field', field: 'name' },
    { kind: 'group', children: [] },
    { kind: 'actions' },
    { kind: 'relation', field: 'orders', view: { views: ['table'] } },
  ])('keeps $kind widgets at their existing whole/inline heights', (content) => {
    expect(
      widgetSchema.safeParse({ id: 'other', x: 0, y: 0, width: 6, height: 1.5, ...content })
        .success,
    ).toBe(false);
  });
  it('keeps pipeline cohort bounds explicit and rejects empty/reversed intervals', () => {
    const source = {
      operation: 'stage_duration_avg',
      pipelineId: '11111111-1111-4111-8111-111111111111',
    };
    expect(
      pipelineMetricSpecSchema.safeParse({
        ...source,
        from: '2026-10-10T03:00:00+03:00',
        to: '2026-10-11T00:00:00Z',
      }).success,
    ).toBe(true);
    expect(
      pipelineMetricSpecSchema.safeParse({ ...source, from: '2026-10-10T00:00:00' }).success,
    ).toBe(false);
    expect(
      pipelineMetricSpecSchema.safeParse({
        ...source,
        from: '2026-10-10T00:00:00Z',
        to: '2026-10-10T00:00:00Z',
      }).success,
    ).toBe(false);
  });
  it('round-trips tabs, geometry, filters and source parameters', () => {
    const value = {
      tabs: [{ id: 'main', title: 'Основное', widgets: [metric] }],
      startTab: 'main',
      filters: { Client: [{ field: 'name', op: 'contains' as const, value: 'A' }] },
    };
    expect(dashboardSchema.parse(JSON.parse(JSON.stringify(value)))).toEqual(value);
    expect(dashboardSchema.safeParse({ ...value, startTab: 'missing' }).success).toBe(false);
  });
  it('keeps analytics configuration while resizing and displacing widgets', () => {
    const second = { ...metric, id: 'second', x: 4 };
    const moved = placeWidget([metric, second], { ...metric, width: 8, height: 3 }, true)!;
    expect(moved[0]?.analytics).toEqual(metric.analytics);
    expect(moved[1]?.y).toBe(3);
  });
  it('uses the same widget on a record layout and allows resized related tables', () => {
    expect(widgetSchema.parse(metric).analytics).toEqual(metric.analytics);
    const layout = {
      formatVersion: 4,
      entity: 'Client',
      kind: 'detail',
      left: [],
      tabs: [
        {
          id: 'main',
          widgets: [
            metric,
            {
              id: 'related',
              kind: 'relation',
              field: 'orders',
              view: { views: ['table'] },
              x: 4,
              y: 0,
              width: 8,
              height: 3,
            },
          ],
        },
      ],
      startTab: 'main',
    };
    expect(layoutSchema.safeParse(layout).success).toBe(true);
  });
  it('rejects missing settings and overlapping identities', () => {
    expect(widgetSchema.safeParse({ ...metric, analytics: undefined }).success).toBe(false);
    expect(
      dashboardSchema.safeParse({
        tabs: [{ id: 'main', widgets: [metric, { ...metric, id: 'other' }] }],
        startTab: 'main',
        filters: {},
      }).success,
    ).toBe(false);
  });
});
