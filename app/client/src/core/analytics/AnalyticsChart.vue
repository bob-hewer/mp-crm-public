<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { defineAsyncComponent } from 'vue';
import { color, type ChartType, type ChartItem } from './analytics-chart-data';
const Plot = defineAsyncComponent(() => import('./AnalyticsChartPlot.vue'));
const uiText = useUiText();
withDefaults(
  defineProps<{
    items: ChartItem[];
    chart?: ChartType;
    legend?: 'hover' | 'below';
    interactive?: boolean;
  }>(),
  { chart: 'bar', legend: 'hover' },
);
const emit = defineEmits<{ select: [index: number] }>();
</script>
<template>
  <div class="analytics-chart">
    <div class="analytics-chart__plot">
      <Plot
        :items="items"
        :chart="chart"
        :hover="legend === 'hover'"
        :interactive="interactive"
        @select="emit('select', $event)"
      />
    </div>
    <ul
      v-if="legend === 'below'"
      class="analytics-chart__legend"
      :aria-label="uiText('analyticsLegend')"
    >
      <li v-for="(item, index) in items" :key="index">
        <i :style="{ background: color(index) }" />
        <span>{{ item.label }}</span
        ><strong>{{ item.text }}</strong>
      </li>
    </ul>
  </div>
</template>
<style scoped>
.analytics-chart {
  display: flex;
  flex: 1;
  align-self: stretch;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  gap: 6px;
}
.analytics-chart__plot {
  position: relative;
  flex: 1;
  min-height: 0;
  min-width: 0;
}
.analytics-chart__legend {
  flex: 0 1 auto;
  max-height: 35%;
  overflow: auto;
  display: flex;
  flex-wrap: wrap;
  gap: 4px 14px;
  padding: 0;
  margin: 0;
  list-style: none;
  font-size: 12px;
}
.analytics-chart__legend li {
  display: flex;
  align-items: baseline;
  gap: 5px;
  min-width: 0;
}
.analytics-chart__legend span {
  overflow-wrap: anywhere;
}
.analytics-chart__legend i {
  width: 8px;
  height: 8px;
  border-radius: 2px;
  flex: none;
}
</style>
