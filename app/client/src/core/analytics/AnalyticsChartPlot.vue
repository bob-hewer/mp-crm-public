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
    <div v-if="hover && focusedWithoutMark" class="analytics-chart-library__undrawn" role="tooltip">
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
  container-type: size;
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
.analytics-chart-library__undrawn {
  position: absolute;
  inset-block-end: 4px;
  inset-inline-start: 4px;
  pointer-events: none;
}
.analytics-chart-tooltip__content {
  display: grid;
  width: max-content;
  max-width: max(0px, calc(100cqw - 16px));
  max-height: max(0px, calc(100cqh - 16px));
  box-sizing: border-box;
  overflow: hidden;
  padding: 6px 10px;
  border: 1px solid var(--ui-border);
  border-radius: 6px;
  background: var(--surface);
  color: var(--ink);
  box-shadow: var(--shadow-sm);
  font-size: 12px;
  line-height: 1.4;
  pointer-events: none;
}
.analytics-chart-tooltip__content > * {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
@container (height < 64px) {
  .analytics-chart-tooltip__content {
    grid-template-columns: minmax(0, 1fr) max-content;
    align-items: baseline;
    column-gap: 6px;
    padding-block: 1px;
  }
}
</style>
