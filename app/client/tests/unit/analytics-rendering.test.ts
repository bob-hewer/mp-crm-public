// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import AnalyticsChart from '@core/analytics/AnalyticsChart.vue';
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
  { label: 'Missing', value: null, text: 'Нет данных' },
  { label: 'Negative', value: -5, text: '-5,00 EUR' },
];
it('renders line points and gaps without a second bar chart, with hover/focus values', async () => {
  const view = mount(AnalyticsChart, { props: { items, chart: 'line' } });
  expect(view.findAll('rect')).toHaveLength(0);
  expect(view.find('title').exists()).toBe(false);
  expect(view.findAll('circle')).toHaveLength(2);
  expect(view.findAll('polyline')).toHaveLength(2);
  expect(view.find('[aria-label="Легенда"]').exists()).toBe(false);
  await view.findAll('g')[0]!.trigger('pointermove', { clientX: 70, clientY: 40 });
  expect(view.get('[role="tooltip"]').attributes('style')).toContain('left: 82px');
  expect(view.get('[role="tooltip"]').attributes('style')).toContain('top: 52px');
  await view.findAll('g')[0]!.trigger('pointermove', { clientX: 290, clientY: 155 });
  expect(view.get('[role="tooltip"]').attributes('style')).toContain('left: 278px');
  expect(view.get('[role="tooltip"]').attributes('style')).toContain('top: 143px');
  await view.findAll('g')[0]!.trigger('focus');
  expect(view.get('[role="tooltip"]').text()).toContain('10,00 EUR');
  await view.findAll('g')[0]!.trigger('blur');
  expect(view.get('[role="tooltip"]').attributes('style')).toContain('display: none');
  await view.setProps({ legend: 'below' });
  expect(view.findAll('li')).toHaveLength(3);
  view.unmount();
});
it.each(['bar', 'column'] as const)(
  'draws %s around a shared zero including negative values',
  (chart) => {
    const view = mount(AnalyticsChart, { props: { items, chart, legend: 'below' } });
    expect(view.findAll('line')).toHaveLength(1);
    const bars = view.findAll('rect');
    const dimension = chart === 'bar' ? 'width' : 'height';
    expect(Number(bars[0]!.attributes(dimension))).toBeCloseTo(
      2 * Number(bars[2]!.attributes(dimension)),
    );
    expect(Number(bars[1]!.attributes(dimension))).toBe(0);
    expect(view.get('[aria-label="Легенда"]').text()).toContain('Нет данных');
    view.unmount();
  },
);
