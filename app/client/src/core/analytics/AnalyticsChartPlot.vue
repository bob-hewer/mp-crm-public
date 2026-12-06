<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, shallowRef, useTemplateRef, ref } from 'vue';
import { useUiText } from '@core/i18n/ui-text';
import type { ChartRenderContext } from '@tanstack/charts';
import { Chart, type ChartPoint } from '@tanstack/charts/vue';
import type { ChartType, ChartItem } from './analytics-chart-data';
import { createAnalyticsChartDefinition, type ChartDatum } from './analytics-chart-definition';

const props = defineProps<{
  items: ChartItem[];
  chart: ChartType;
  hover: boolean;
  interactive: boolean;
}>();
const emit = defineEmits<{ select: [index: number] }>();
const uiText = useUiText();
const title = computed(() =>
  uiText(
    {
      bar: 'analyticsHorizontalBarChart',
      column: 'analyticsVerticalBarChart',
      line: 'analyticsLineChart',
      donut: 'analyticsDoughnutChart',
    }[props.chart],
  ),
);
const plot = useTemplateRef<HTMLElement>('plot');
const size = shallowRef<{ width: number; height: number }>();
let observer: ResizeObserver | undefined;
let frame = 0;
onMounted(() => {
  observer = new ResizeObserver(([entry]) => {
    if (!entry) return;
    const width = Math.max(1, entry.contentRect.width);
    const height = Math.max(1, entry.contentRect.height);
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      if (width !== size.value?.width || height !== size.value.height) {
        size.value = { width, height };
      }
    });
  });
  if (plot.value) observer.observe(plot.value);
});
onBeforeUnmount(() => {
  observer?.disconnect();
  cancelAnimationFrame(frame);
});
const definition = computed(() => {
  if (!size.value) return undefined;
  const { width, height } = size.value;
  return createAnalyticsChartDefinition(
    props.items,
    props.chart,
    props.hover,
    Math.min(6, width / 10, height / 10),
  );
});

const points = shallowRef<ReadonlyMap<number, ChartPoint<ChartDatum>>>(new Map());
const focusedIndex = ref<number>();
let interaction: ChartRenderContext<ChartDatum>['interaction'] | undefined;
const focusedWithoutMark = computed(() => {
  const index = focusedIndex.value;
  return index !== undefined && !points.value.has(index) ? props.items[index] : undefined;
});
function chartRendered(context: ChartRenderContext<ChartDatum>) {
  interaction = context.interaction;
  points.value = new Map(context.scene.points.map((point) => [point.datum.itemIndex, point]));
  if (focusedIndex.value !== undefined) {
    interaction.setControlledFocus(points.value.get(focusedIndex.value) ?? null);
  }
}
function focus(event: FocusEvent, index: number) {
  if (!(event.currentTarget as HTMLElement).matches(':focus-visible')) return;
  focusedIndex.value = index;
  interaction?.setControlledFocus(points.value.get(index) ?? null);
}
function blur() {
  focusedIndex.value = undefined;
  interaction?.setControlledFocus(null);
}
function select(index: number) {
  if (props.interactive) emit('select', index);
}
function selectPoint(point: ChartPoint<ChartDatum> | null) {
  if (point) select(point.datum.itemIndex);
}
</script>
<template>
  <div
    ref="plot"
    class="analytics-chart-library"
    :class="{ 'analytics-chart-library--interactive': interactive }"
  >
    <Chart
      v-if="size && definition"
      :definition="definition"
      :width="size.width"
      :height="size.height"
      :aria-label="title"
      :on-render="chartRendered"
      :on-select="selectPoint"
    >
      <template #tooltipBody="{ primaryPoint }">
        <div v-if="primaryPoint" class="analytics-chart-tooltip__content">
          <span>{{ primaryPoint.datum.label }}</span>
          <strong>{{ primaryPoint.datum.text }}</strong>
        </div>
      </template>
    </Chart>
    <!-- Source groups remain reachable even when their measures have no drawable mark. -->
    <component
      :is="interactive ? 'button' : 'span'"
      v-for="(item, index) in items"
      :key="index"
      class="analytics-chart-library__target"
      :type="interactive ? 'button' : undefined"
      :role="interactive ? undefined : 'img'"
      tabindex="0"
      :aria-label="`${item.label}: ${item.text}`"
      @focus="focus($event, index)"
      @blur="blur"
      @click="select(index)"
    />
    <div v-if="focusedWithoutMark" class="analytics-chart-library__undrawn" role="tooltip">
      <div class="analytics-chart-tooltip__content">
        <span>{{ focusedWithoutMark.label }}</span>
        <strong>{{ focusedWithoutMark.text }}</strong>
      </div>
    </div>
  </div>
</template>
<style scoped>
.analytics-chart-library {
  position: absolute;
  inset: 0;
  overflow: hidden;
  --analytics-chart-tooltip-border: 1px solid var(--ui-border);
  --analytics-chart-tooltip-padding: 4px 8px;
  --analytics-chart-tooltip-radius: 6px;
  --analytics-chart-tooltip-font: 12px/1.35 var(--font-sans, sans-serif);
}
.analytics-chart-library--interactive :deep(svg) {
  cursor: pointer;
}
.analytics-chart-library__target {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  pointer-events: none;
  border: 0;
  background: transparent;
  padding: 0;
}
.analytics-chart-library__target:focus-visible {
  outline: 1px solid var(--ui-primary);
  outline-offset: -1px;
}
.analytics-chart-library :deep(.analytics-chart-library-tooltip) {
  --ts-chart-tooltip-max-width: calc(100% - 16px);
  --ts-chart-tooltip-padding: var(--analytics-chart-tooltip-padding);
  --ts-chart-tooltip-border: var(--analytics-chart-tooltip-border);
  --ts-chart-tooltip-border-radius: var(--analytics-chart-tooltip-radius);
  --ts-chart-tooltip-background: var(--surface);
  --ts-chart-tooltip-color: var(--ink);
  --ts-chart-tooltip-shadow: var(--shadow-sm);
  --ts-chart-tooltip-font: var(--analytics-chart-tooltip-font);
  max-height: calc(100% - 16px);
  overflow: hidden;
}
.analytics-chart-library__undrawn {
  position: absolute;
  inset-block-end: 4px;
  inset-inline-start: 4px;
  max-width: calc(100% - 8px);
  max-height: calc(100% - 8px);
  overflow: hidden;
  padding: var(--analytics-chart-tooltip-padding);
  border: var(--analytics-chart-tooltip-border);
  border-radius: var(--analytics-chart-tooltip-radius);
  background: var(--surface);
  color: var(--ink);
  box-shadow: var(--shadow-sm);
  font: var(--analytics-chart-tooltip-font);
  pointer-events: none;
}
.analytics-chart-tooltip__content {
  display: grid;
  pointer-events: none;
}
.analytics-chart-tooltip__content > * {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
