export type ChartType = 'bar' | 'column' | 'line' | 'donut';
export interface ChartItem {
  label: string;
  value: number | null;
  text: string;
}
const colors = ['#6366f1', '#06b6d4', '#f59e0b', '#10b981', '#ec4899', '#8b5cf6'];
export const color = (index: number) => colors[index % colors.length]!;
