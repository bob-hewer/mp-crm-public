// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import { createChartScene, type SceneNode } from '@tanstack/charts';
import { createAnalyticsChartDefinition } from '@core/analytics/analytics-chart-definition';
import MetricValue from '@core/analytics/MetricValue.vue';

afterEach(() => vi.restoreAllMocks());

it('fits measured glyph bounds and updates the fit for a new formatted value', async () => {
  const bounds = vi.fn().mockReturnValue({ x: 0, y: -75, width: 55, height: 76 });
  Object.defineProperty(SVGGraphicsElement.prototype, 'getBBox', {
    configurable: true,
    value: bounds,
  });
  const view = mount(MetricValue, { props: { text: '3', alignment: 'right' } });
  await nextTick();
  expect(view.get('svg').attributes('viewBox')).toBe('-1 -76 57 78');
  expect(view.get('svg').attributes('preserveAspectRatio')).toBe('xMaxYMid meet');
  bounds.mockReturnValue({ x: 0, y: -75, width: 250, height: 76 });
  await view.setProps({ text: '12345', alignment: 'center' });
  expect(view.get('svg').attributes('viewBox')).toBe('-1 -76 252 78');
  expect(view.get('svg').attributes('aria-label')).toBe('12345');
  expect(view.get('svg').attributes('preserveAspectRatio')).toBe('xMidYMid meet');
  view.unmount();
  Reflect.deleteProperty(SVGGraphicsElement.prototype, 'getBBox');
});

const items = [
  { label: 'Positive', value: 10, text: '10,00 EUR' },
  { label: 'Smaller', value: 5, text: '5,00 EUR' },
  { label: 'Missing', value: null, text: 'Нет данных' },
  { label: 'Zero', value: 0, text: '0,00 EUR' },
  { label: 'Negative', value: -5, text: '−5,00 EUR' },
];

function members(nodes: readonly SceneNode[]): readonly SceneNode[] {
  return nodes.flatMap((node) => (node.kind === 'group' ? members(node.children) : [node]));
}

it('splits the line at missing measures and retains the original item indices', () => {
  const definition = createAnalyticsChartDefinition(items, 'line', true, 6);
  const scene = createChartScene(definition, { width: 300, height: 160 });
  const marks = members(scene.nodes);
  expect(marks.some((mark) => mark.kind === 'rect')).toBe(false);
  expect(marks.filter((mark) => mark.kind === 'polyline')).toHaveLength(2);
  expect(scene.points.map((point) => point.datum.itemIndex)).toEqual([0, 1, 3, 4]);
  expect(scene.points.map((point) => point.datum.text)).toEqual([
    '10,00 EUR',
    '5,00 EUR',
    '0,00 EUR',
    '−5,00 EUR',
  ]);
});

it.each(['bar', 'column'] as const)(
  'draws %s around a shared zero including negative values',
  (chart) => {
    const definition = createAnalyticsChartDefinition(items, chart, true, 6);
    const scene = createChartScene(definition, { width: 300, height: 160 });
    const marks = members(scene.nodes);
    const bars = marks.filter((mark) => mark.kind === 'rect');
    const dimension = chart === 'bar' ? 'width' : 'height';
    expect(bars).toHaveLength(3);
    expect(bars[0]![dimension]).toBeCloseTo(2 * bars[2]![dimension]);
    expect(marks.filter((mark) => mark.kind === 'rule')).toHaveLength(2);
    expect(scene.points.map((point) => point.datum.itemIndex).sort()).toEqual([0, 1, 3, 4]);
    expect(scene.points.find((point) => point.datum.itemIndex === 3)?.datum.value).toBe(0);
  },
);

it('draws doughnut segments only for positives and preserves their source indices', () => {
  const definition = createAnalyticsChartDefinition([items[2]!, ...items], 'donut', false, 6);
  const scene = createChartScene(definition, { width: 300, height: 160 });
  expect(scene.points.map((point) => point.datum.itemIndex)).toEqual([1, 2]);
  expect(scene.points.map((point) => point.datum.value)).toEqual([10, 5]);
});

it.each(['bar', 'column', 'line', 'donut'] as const)(
  'has no drawable %s points for empty data',
  (chart) => {
    const definition = createAnalyticsChartDefinition([], chart, true, 1);
    const scene = createChartScene(definition, { width: 45, height: 25 });
    expect(scene.points).toHaveLength(0);
  },
);
