import { workspaceSideInset } from '../workspace-spacing'

// The card canvas is four half-units. The host adds its outer inset separately.
export const panelInset = 2 * workspaceSideInset
export const sectionHeading = 'h6'
export const cardMetrics = {
  width: [640, 640, 1280],
  modalHeight: [760, 300, 1200],
  padding: [5, 0, 24],
  gap: [5, 0, 24],
  headerHeight: [36, 28, 72],
  headerInset: [0, 0, 36],
  buttonSize: [28, 22, 40],
  iconSize: [16, 12, 22],
  buttonGap: [2, 0, 12],
  actionGap: [3, 0, 16],
  scheduleColumnWidth: [120, 100, 120],
  titleInset: [10, 0, 48],
  titleGap: [8, 0, 32],
  titleHeight: [32, 28, 52],
  titleSize: [18, 14, 24],
  titleWeight: [700, 400, 900],
  priorityHeight: [24, 20, 36],
  tagHeight: [24, 20, 36],
  priorityOffset: [0, -10, 10],
  rowHeight: [32, 24, 56],
  labelWidth: [160, 64, 280],
  sectionHeight: [36, 28, 64],
  editorHeight: [200, 112, 320],
} as const

export type Metric = keyof typeof cardMetrics
const cardOptions = {
  modal: false, grid: false, horizontal: false, scheduleBelow: true, navigationFirst: false,
  favoriteFirst: false, priorityInHeader: true, priorityCentered: false,
  fieldCopy: false, commentsBottom: true, tasksTab: true, historyTab: true, showStages: false, showEditor: true, showTags: true,
}
export type CardOption = keyof typeof cardOptions
export type CardLayout = Record<Metric, number> & Record<CardOption, boolean> & {
  fieldColumns: 1 | 2
  tabTone: 'primary' | 'neutral'
}

export const initialCardLayout: CardLayout = {
  ...Object.fromEntries(Object.entries(cardMetrics).map(([key, [initial]]) => [key, initial])) as Record<Metric, number>,
  ...cardOptions,
  fieldColumns: 1,
  tabTone: 'neutral',
}

export function changeMetric(key: Metric, next: number) {
  const [initial, min, max] = cardMetrics[key]
  return Number.isFinite(next) ? Math.min(max, Math.max(min, Math.round(next))) : initial
}

export function exportCardLayout(layout: CardLayout) {
  return JSON.stringify({
    ...layout, sectionHeading, scheduleWidth: layout.scheduleColumnWidth * 4,
    columns: 4, columnWidth: layout.width / 4, unitWidth: layout.width / 2,
  }, null, 2)
}
