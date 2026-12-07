import type {
  ChartMark,
  ChartPoint,
  ChartValue,
  SceneNode,
  StaticChartDefinition,
} from '@tanstack/charts';
import { defineChart } from '@tanstack/charts';
import { barX, barY } from '@tanstack/charts/bar';
import { dot } from '@tanstack/charts/dot';
import { lineY } from '@tanstack/charts/line';
import { ruleX, ruleY } from '@tanstack/charts/rule';
import { tickX, tickY } from '@tanstack/charts/tick';
import { decorative } from '@tanstack/charts/mark/decorative';
import { pie, polar, radialArc } from '@tanstack/charts/polar';
import { scaleBand } from '@tanstack/charts/scales/band';
import { scalePoint } from '@tanstack/charts/scales/point';
import { scaleLinear } from '@tanstack/charts/scales/linear';
import { scaleOrdinal } from '@tanstack/charts/scales/ordinal';
import { tooltip } from '@tanstack/charts/tooltip';
import { resolveChartTooltipPlacement } from '@tanstack/charts/tooltip/model';
import {
  portal,
  type ChartTooltipPortalExtension,
  type ChartTooltipPortalExtensionInstance,
} from '@tanstack/charts/tooltip/portal';
import { color, type ChartType, type ChartItem } from './analytics-chart-data';

export type ChartDatum = ChartItem & { itemIndex: number };
const itemIndex = (row: ChartDatum) => row.itemIndex;

const tooltipPortal: ChartTooltipPortalExtension = {
  id: 'analytics-tooltip-portal',
  create(host, options) {
    const { container, element } = host;
    let floating: ChartTooltipPortalExtensionInstance | undefined;
    let floatingContent: { width: number; height: number; text: string | null } | undefined;
    let fullyVisible = true;
    const visibility = new IntersectionObserver(
      ([entry]) => {
        const visible = entry?.intersectionRatio === 1;
        if (visible === fullyVisible) return;
        fullyVisible = visible;
        host.schedulePosition();
      },
      { threshold: 1 },
    );
    visibility.observe(container);
    function returnToChart() {
      if (!floating) return;
      floating.destroy();
      floating = undefined;
      if (element.parentNode !== container) container.append(element);
      element.style.position = 'absolute';
      element.style.zIndex = '1';
    }
    return {
      update: (next) => floating?.update(next),
      hide: returnToChart,
      destroy() {
        visibility.disconnect();
        floating?.destroy();
      },
      position(context) {
        const { scene, anchor, offset, placement } = context;
        // TanStack requires an 8px inset on each edge of its placement bounds.
        const width = Math.max(0, scene.width - 16);
        const height = Math.max(0, scene.height - 16);
        const text = element.textContent;
        if (
          floating &&
          (!fullyVisible ||
            (floatingContent?.width === width &&
              floatingContent.height === height &&
              floatingContent.text === text))
        ) {
          return floating.position(context);
        }
        if (fullyVisible) {
          // Measure in the normal chart layout even if the previous popover is closed.
          returnToChart();
          element.hidden = false;
          element.style.setProperty('--analytics-tooltip-width', `${width}px`);
          element.toggleAttribute('data-analytics-tooltip-compact', scene.height < 64);
          const tooltipSize = { width: element.offsetWidth, height: element.offsetHeight };
          if (tooltipSize.width <= width && tooltipSize.height <= height) {
            const { left, top } = resolveChartTooltipPlacement(
              anchor,
              tooltipSize,
              { left: 0, top: 0, right: scene.width, bottom: scene.height },
              placement,
              offset,
            );
            element.style.left = `${left}px`;
            element.style.top = `${top}px`;
            return true;
          }
        }
        element.style.removeProperty('--analytics-tooltip-width');
        element.removeAttribute('data-analytics-tooltip-compact');
        floatingContent = fullyVisible ? { width, height, text } : undefined;
        floating = portal.create(host, options);
        return floating.position(context);
      },
    };
  },
};

function selectableZeroTick(
  mark: ChartMark<ChartDatum, number, number>,
): ChartMark<ChartDatum, number, number> {
  return {
    ...mark,
    initialize(context) {
      const tick = mark.initialize(context);
      return {
        ...tick,
        render(renderContext) {
          const scene = tick.render(renderContext);
          const points = new Map(scene.points?.map((point) => [point.key, point]));
          // Tick marks expose a point at their centers. Associate the entire painted stroke with its point.
          function attachPoint(node: SceneNode): SceneNode {
            if (node.kind === 'group') return { ...node, children: node.children.map(attachPoint) };
            const point = points.get(node.key);
            return node.kind === 'rule' && point ? { ...node, interaction: { point } } : node;
          }
          return { ...scene, nodes: scene.nodes.map(attachPoint) };
        },
      };
    },
  };
}

export function createAnalyticsChartDefinition(
  items: readonly ChartItem[],
  chart: ChartType,
  hover: boolean,
  margin: number,
): StaticChartDefinition<ChartDatum, ChartValue, ChartValue, 'dom'> {
  const values = items.map((item, itemIndex): ChartDatum => ({ ...item, itemIndex }));
  const domain = values.map(itemIndex);
  const min = Math.min(0, ...values.map((row) => row.value ?? 0));
  const max = Math.max(0, ...values.map((row) => row.value ?? 0));
  // A nondegenerate domain keeps the baseline and zero marks visible in all-zero plots.
  const extent = [min, max === min ? min + 1 : max];
  const linear = { scale: scaleLinear().domain(extent), axis: false as const };
  const band = {
    scale: scaleBand<number>().domain(domain).paddingInner(0.3).paddingOuter(0.15),
    axis: false as const,
  };
  const point = {
    scale: scalePoint<number>().domain(domain).padding(0.5),
    axis: false as const,
  };
  const stroke = 'var(--ui-border)';
  const zeros = values.filter((row) => row.value === 0);
  const nonzero = values.filter((row) => row.value !== 0);
  const visual = {
    margin,
    guides: false,
    clip: false,
    theme: { background: 'transparent' },
    color: { scale: scaleOrdinal<number>().domain(domain).range(domain.map(color)) },
  };
  const behavior = {
    maxFocusDistance: 1,
    keyboard: false,
    tooltip: hover
      ? {
          use: tooltip,
          portal: tooltipPortal,
          anchor: 'pointer' as const,
          sticky: false,
          offset: 12,
          className: 'analytics-chart-library-tooltip',
          content: (points: readonly ChartPoint<ChartDatum>[]) => {
            const item = points[0]?.datum;
            return { rows: item ? [{ label: item.label, value: item.text }] : [] };
          },
        }
      : (false as const),
  };
  if (chart === 'bar') {
    return defineChart({
      ...visual,
      ...behavior,
      marks: [
        decorative(ruleX([0], { stroke })),
        barX(nonzero, { x: 'value', y: itemIndex, key: itemIndex, color: itemIndex }),
        selectableZeroTick(
          tickX(zeros, {
            x: () => 0,
            y: itemIndex,
            key: itemIndex,
            color: itemIndex,
            strokeWidth: 1,
          }),
        ),
      ],
      scales: { x: linear, y: band },
    });
  }
  if (chart === 'column') {
    return defineChart({
      ...visual,
      ...behavior,
      marks: [
        decorative(ruleY([0], { stroke })),
        barY(nonzero, { x: itemIndex, y: 'value', key: itemIndex, color: itemIndex }),
        selectableZeroTick(
          tickY(zeros, {
            x: itemIndex,
            y: () => 0,
            key: itemIndex,
            color: itemIndex,
            strokeWidth: 1,
          }),
        ),
      ],
      scales: { x: band, y: linear },
    });
  }
  if (chart === 'donut') {
    return defineChart({
      ...visual,
      ...behavior,
      marks: [
        polar({
          marks: [
            radialArc(
              pie(
                values.filter((row) => (row.value ?? 0) > 0),
                { value: 'value' },
              ),
              {
                key: itemIndex,
                color: itemIndex,
                innerRadius: ({ radius }) => radius * 0.47,
                outerRadius: ({ radius }) => radius * 0.97,
              },
            ),
          ],
          scales: { angle: null, radius: null },
        }),
      ],
      scales: { x: null, y: null },
    });
  }
  return defineChart({
    ...visual,
    ...behavior,
    marks: [
      decorative(ruleY([0], { stroke })),
      decorative(
        lineY(values, { x: itemIndex, y: 'value', stroke: 'var(--ui-primary)', strokeWidth: 2 }),
      ),
      dot(values, {
        x: itemIndex,
        y: 'value',
        key: itemIndex,
        color: itemIndex,
        r: Math.min(4, margin),
      }),
    ],
    scales: { x: point, y: linear },
  });
}
