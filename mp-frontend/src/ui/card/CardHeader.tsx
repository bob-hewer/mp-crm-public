import { IconDeviceFloppy, IconStar, IconStarFilled, IconArrowBackUp, IconUserCheck } from '@tabler/icons-react'
import type { ReactNode, Ref } from 'react'
import { ToggleControl } from '../ActionControls'
import { CardHeaderButton, CardToolbar } from './CardFrame'
import { ActionMenu } from '../ActionMenu'
import { Hint } from '../Hint'
import type { InterfaceLocale } from '../InterfaceSettings'
import { MoreButton } from '../MoreButton'
import { CheckboxControl } from '../ValueControls'
import { defaultAppearance } from '../control-appearance'
import type { FrameLabels } from './card-frame-labels'
import type { CardLayout } from './card-layout'
import { CardSchedule, type ScheduleProps } from './CardSchedule'
import type { ScheduleValue } from './schedule'

export type TaskHeaderData = {
  recordKey: string | number
  scheduleRef?: Ref<HTMLDivElement>
  completionRef?: Ref<HTMLDivElement>
  pending?: boolean
  completion?: { checked: boolean; pending?: boolean; indicator?: 'cross'; disabled?: boolean; label?: string; onCheckedChange: (checked: boolean) => void }
  schedule?: Omit<ScheduleProps, 'dark' | 'locale' | 'compact' | 'columnWidth'>
  priority?: ReactNode
}

export type CardHeaderProps = {
  layout: CardLayout
  locale: InterfaceLocale
  t: FrameLabels
  dark: boolean
  pending?: boolean
  disableZoom?: boolean
  nested?: boolean
  previous?: () => void
  next?: () => void
  close?: () => void
  zoomLabels?: { expand: string; collapse: string }
  closeLabel?: string
} & ({
  singleRow?: boolean
  actions: ReactNode
  task?: TaskHeaderData
} | {
  recordKey: number
  completion?: TaskHeaderData['completion']
  schedule: ScheduleValue
  setSchedule: (schedule: ScheduleValue) => void
  priority: ReactNode
  favorite: boolean
  toggleFavorite: (active: boolean) => void
  dirty: boolean
  save: () => void
  cancel: () => void
  assign: () => void
})

export function CardHeader(props: CardHeaderProps) {
  const { layout, dark, t, locale } = props
  const task: TaskHeaderData | undefined = 'recordKey' in props ? {
    recordKey: props.recordKey, completion: props.completion, priority: props.priority,
    schedule: props.completion ? { value: props.schedule, onChange: props.setSchedule } : undefined,
  } : props.task
  const completion = task?.completion
  const availability = task?.schedule?.available
  const pendingStyle = task?.pending ? '[&_[data-disabled]]:opacity-100!' : ''
  const appearance = { ...defaultAppearance, dark, size: 'sm', fontSize: 'sm', variant: 'ghost', tone: 'content' } as const
  const star = 'favorite' in props && <Hint content={t('favoriteRecord')} placement={{ side: 'bottom' }} trigger={
    <ToggleControl iconOnly label={t('favoriteRecord')} leading={props.favorite ? <IconStarFilled /> : <IconStar />}
      appearance={appearance} activeTone="accent" activeVariant="ghost" pressed={props.favorite} onPressedChange={props.toggleFavorite} />
  } />
  const timing = task && (task.schedule || completion || task.priority) ? (compact: boolean) => (
    <div data-card-timing="" className={`flex min-w-0 items-center gap-1 ${compact ? 'order-last w-full' : 'flex-1'}`}
      style={{ marginBottom: layout.scheduleBelow || compact ? layout.gap : undefined }}>
      {completion && <div className="flex shrink-0 items-center"
        style={{ gap: layout.scheduleBelow || compact ? 0 : layout.buttonGap }}>
        <div ref={task.completionRef} className={`flex w-control-sm justify-center ${pendingStyle}`}>
          <CheckboxControl {...completion} checkedTone={completion.indicator ? 'neutral' : undefined} label={completion.label ?? t('completeRecord')} appearance={{ ...appearance, variant: 'none' }}>{false}</CheckboxControl>
        </div>
        <span aria-hidden data-card-divider="" className="h-icon-sm w-px shrink-0 bg-divider" />
      </div>}
      <div ref={task.scheduleRef} className={`min-w-0 flex-1 ${availability?.interval || availability?.deadline ? pendingStyle : ''}`}>
        {task.schedule && <CardSchedule key={task.recordKey} locale={locale} dark={dark} {...task.schedule}
          compact={compact} columnWidth={layout.scheduleColumnWidth} />}
      </div>
      {task.priority}
    </div>
  ) : undefined

  return <CardToolbar {...props} timing={timing}>
    {'actions' in props ? props.actions : <>
      {layout.favoriteFirst && star}
      {props.dirty && <CardHeaderButton dark={dark} label={t('cancelRecord')} icon={<IconArrowBackUp />} onClick={props.cancel} />}
      {props.dirty && <CardHeaderButton dark={dark} label={t('saveRecord')} icon={<IconDeviceFloppy />} onClick={props.save} />}
      {!layout.favoriteFirst && star}
      <ActionMenu label={t('actionSlot')} appearance={appearance} ellipsis trigger={<MoreButton aria-label={t('actionSlot')} className="size-control-sm" />}
        items={[{ id: 'assign', label: t('assignRecord'), icon: <IconUserCheck className="size-icon-sm" />, onClick: props.assign }]} />
    </>}
  </CardToolbar>
}
