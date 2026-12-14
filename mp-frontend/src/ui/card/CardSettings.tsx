import { Tabs } from '@base-ui/react/tabs'
import { IconAdjustments } from '@tabler/icons-react'
import { ButtonControl } from '../ActionControls'
import { FloatingPreviewPanel, PreviewActions, PreviewSizeRow } from '../FloatingPreviewPanel'
import { Hint } from '../Hint'
import { InterfaceSettings, type InterfaceLocale } from '../InterfaceSettings'
import { RadioControl, SwitchControl } from '../ValueControls'
import { defaultAppearance } from '../control-appearance'
import { useCardLabels } from './card-labels'
import {
  cardMetrics, changeMetric, exportCardLayout, initialCardLayout, type CardLayout, type CardOption, type Metric,
} from './card-layout'

const groups = [
  { tab: 'sheet', sizes: ['width', 'modalHeight', 'padding', 'gap'], options: ['modal', 'grid'] },
  { tab: 'bar', sizes: ['headerHeight', 'headerInset', 'buttonSize', 'iconSize', 'buttonGap', 'actionGap', 'scheduleColumnWidth'],
    options: ['horizontal', 'navigationFirst', 'scheduleBelow', 'favoriteFirst'] },
  { tab: 'titleLine', sizes: ['titleHeight', 'titleSize', 'titleWeight', 'titleInset', 'titleGap', 'priorityHeight', 'priorityOffset'],
    options: ['priorityInHeader', 'priorityCentered'] },
  { tab: 'blocks', sizes: ['rowHeight', 'labelWidth', 'tagHeight', 'sectionHeight', 'editorHeight'],
    options: ['fieldCopy', 'twoColumns', 'showStages', 'showTags', 'tagsFirst', 'showEditor', 'historyTab', 'commentsBottom'] },
] as const

type Props = {
  locale: InterfaceLocale
  dark: boolean
  onLocaleChange: (locale: InterfaceLocale) => void
  onDarkChange: (dark: boolean) => void
  layout: CardLayout
  change: (next: CardLayout) => void
  open: boolean
  toggle: (open: boolean) => void
}

export function CardSettings({ locale, dark, onLocaleChange, onDarkChange, layout, change, open, toggle }: Props) {
  const t = useCardLabels(locale)
  const { border, radius } = defaultAppearance
  const action = { border, radius, dark }
  const compact = { ...defaultAppearance, dark, size: 'sm', fontSize: 'sm' } as const
  const toolbar = <InterfaceSettings {...{ locale, dark, onLocaleChange, onDarkChange }} />

  function metric(key: Metric) {
    const [, min, max] = cardMetrics[key]
    return <PreviewSizeRow key={key} t={t} dark={dark} compact label={t(key)} value={layout[key]}
      bounds={{ min, max, step: key === 'titleWeight' ? 50 : 1 }}
      change={next => change({ ...layout, [key]: changeMetric(key, next) })} />
  }

  function option(key: CardOption | 'twoColumns') {
    if (key === 'priorityCentered' && layout.priorityInHeader) return null
    return <SwitchControl key={key} label={t(key)} appearance={{ ...compact, variant: 'none' }}
      checked={key === 'twoColumns' ? layout.fieldColumns === 2 : layout[key]}
      onCheckedChange={next => change(key === 'twoColumns'
        ? { ...layout, fieldColumns: next ? 2 : 1 } : { ...layout, [key]: next })} />
  }

  if (!open) return (
    <Hint content={t('openPanel')} trigger={
      <ButtonControl label={t('openPanel')} iconOnly leading={<IconAdjustments />}
        appearance={{ ...action, variant: 'outline', tone: 'content', size: 'lg' }}
        className="fixed right-3 bottom-3 z-10 shadow-md" onClick={() => toggle(true)} />
    } />
  )

  return (
    <FloatingPreviewPanel start compact t={t} dark={dark} close={() => toggle(false)} toolbar={toolbar}>
      <Tabs.Root defaultValue="sheet" className="flex min-h-0 flex-col text-xs">
        <Tabs.List aria-label={t('settingsTitle')} activateOnFocus className="flex shrink-0 flex-wrap gap-0.5 border-b border-current/10 p-2">
          {groups.map(({ tab }) => (
            <Tabs.Tab key={tab} value={tab} render={(props, state) => (
              <ButtonControl {...props} label={t(tab)} appearance={{
                ...compact, fontSize: 'xs', variant: state.active ? 'soft' : 'ghost',
                tone: state.active ? 'accent' : 'content',
              }} />
            )} />
          ))}
        </Tabs.List>
        {groups.map(({ tab, sizes, options }) => (
          <Tabs.Panel key={tab} value={tab} className="min-h-0 overflow-auto overscroll-contain px-3 py-1">
            {tab === 'sheet' && (
              <div className="mb-1 flex justify-between border-b border-current/10 py-2 font-semibold tabular-nums">
                <span>4 × {layout.width / 4} px</span><span>1U = {layout.width / 2} px</span>
              </div>
            )}
            {tab === 'blocks' && (
              <div className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-2 px-1">
                <span>{t('tabTone')}</span>
                <RadioControl label={t('tabTone')} appearance={{ ...compact, variant: 'none' }}
                  options={[t('tabPrimary'), t('tabNeutral')]}
                  value={layout.tabTone === 'primary' ? t('tabPrimary') : t('tabNeutral')}
                  onValueChange={name => change({ ...layout, tabTone: name === t('tabPrimary') ? 'primary' : 'neutral' })} />
              </div>
            )}
            {options.map(option)}
            <div className="mt-1 divide-y divide-current/10 border-t border-current/10">{sizes.map(metric)}</div>
          </Tabs.Panel>
        ))}
      </Tabs.Root>
      <PreviewActions t={t} dark={dark} text={exportCardLayout(layout)} reset={() => change(initialCardLayout)} />
    </FloatingPreviewPanel>
  )
}
