import {
  IconArrowsMaximize, IconArrowsMinimize, IconChevronDown, IconChevronLeft, IconChevronRight, IconChevronUp,
  IconDeviceFloppy, IconStar, IconStarFilled, IconArrowBackUp, IconUserCheck, IconX,
} from '@tabler/icons-react'
import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { ButtonControl, ToggleControl } from '../ActionControls'
import { ActionMenu } from '../ActionMenu'
import { Hint } from '../Hint'
import type { InterfaceLocale } from '../InterfaceSettings'
import { MoreButton } from '../MoreButton'
import { CheckboxControl } from '../ValueControls'
import { defaultAppearance } from '../control-appearance'
import type { CardLabels } from './card-labels'
import type { CardLayout } from './card-layout'
import { CardSchedule } from './CardSchedule'
import type { ScheduleValue } from './schedule'

type Props = {
  layout: CardLayout
  locale: InterfaceLocale
  t: CardLabels
  dark: boolean
  expanded: boolean
  expand: () => void
  previous?: () => void
  next?: () => void
  close: () => void
  recordKey: number
  completion?: { checked: boolean; onCheckedChange: (checked: boolean) => void }
  favorite: boolean
  toggleFavorite: (active: boolean) => void
  schedule: ScheduleValue
  setSchedule: (schedule: ScheduleValue) => void
  priority: ReactNode
  dirty: boolean
  save: () => void
  cancel: () => void
  assign: () => void
}

export function CardHeader(props: Props) {
  const { layout, dark, t, locale, expanded, completion, favorite, dirty } = props
  const ref = useRef<HTMLElement>(null)
  const [compact, setCompact] = useState(false)
  const appearance = { ...defaultAppearance, dark, size: 'sm', fontSize: 'sm', variant: 'ghost', tone: 'content' } as const
  const button = (label: string, icon: ReactNode, onClick?: () => void) => (
    <Hint content={label} placement={{ side: 'bottom' }} trigger={
      <ButtonControl label={label} appearance={appearance} iconOnly leading={icon} focusableWhenDisabled disabled={!onClick} onClick={onClick} />
    } />
  )

  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => setCompact(entry.contentRect.width < 500))
    observer.observe(ref.current!)
    return () => observer.disconnect()
  }, [])

  const zoom = button(t(expanded ? 'restoreCard' : 'expandCard'),
    expanded ? <IconArrowsMinimize /> : <IconArrowsMaximize />, props.expand)
  const navigation = <>
    {button(t('prevRecord'), layout.horizontal ? <IconChevronLeft /> : <IconChevronUp />, props.previous)}
    {button(t('nextRecord'), layout.horizontal ? <IconChevronRight /> : <IconChevronDown />, props.next)}
  </>
  const star = <Hint content={t('favoriteRecord')} placement={{ side: 'bottom' }} trigger={
    <ToggleControl iconOnly label={t('favoriteRecord')} leading={favorite ? <IconStarFilled /> : <IconStar />}
      appearance={appearance} activeTone="accent" activeVariant="ghost" pressed={favorite} onPressedChange={props.toggleFavorite} />
  } />
  const timing = completion && (
    <div data-card-timing="" className={`flex min-w-0 items-center gap-1 ${compact ? 'order-last w-full' : 'flex-1'}`}
      style={{ marginBottom: layout.scheduleBelow || compact ? layout.gap : undefined }}>
      <div className="w-control-sm shrink-0">
        <CheckboxControl {...completion} label={t('completeRecord')} appearance={appearance}>{false}</CheckboxControl>
      </div>
      <span aria-hidden data-card-divider="" className="h-icon-sm w-px shrink-0 bg-divider" />
      <div className="min-w-0 flex-1">
        <CardSchedule key={props.recordKey} locale={locale} dark={dark} value={props.schedule} onChange={props.setSchedule}
          compact={compact} columnWidth={layout.scheduleColumnWidth} />
      </div>
      {props.priority}
    </div>
  )

  return (
    <header ref={ref} className="shrink-0" style={{
      '--spacing-control-sm': layout.buttonSize + 'px', '--spacing-icon-sm': layout.iconSize + 'px',
      paddingInline: layout.headerInset,
    } as CSSProperties}>
      <div className="flex flex-wrap items-center" style={{ gap: layout.buttonGap, minHeight: layout.headerHeight }}>
        <div className="flex items-center" style={{ gap: layout.buttonGap }}>
          {!layout.navigationFirst && zoom}{navigation}{layout.navigationFirst && zoom}
        </div>
        {!layout.scheduleBelow && timing}
        <div className="ms-auto flex max-w-full flex-wrap items-center justify-end" style={{ gap: layout.buttonGap }}>
          <div role="group" aria-label={t('actionSlot')} className="flex flex-wrap items-center justify-end"
            style={{ gap: layout.actionGap }}>
            {layout.favoriteFirst && star}
            {dirty && button(t('cancelRecord'), <IconArrowBackUp />, props.cancel)}
            {dirty && button(t('saveRecord'), <IconDeviceFloppy />, props.save)}
            {!layout.favoriteFirst && star}
            <ActionMenu label={t('actionSlot')} appearance={appearance} trigger={<MoreButton aria-label={t('actionSlot')} />}
              items={[{ id: 'assign', label: t('assignRecord'), icon: <IconUserCheck className="size-icon-sm" />, onClick: props.assign }]} />
          </div>
          {button(t('closeCard'), <IconX />, props.close)}
        </div>
      </div>
      {layout.scheduleBelow && timing}
    </header>
  )
}
