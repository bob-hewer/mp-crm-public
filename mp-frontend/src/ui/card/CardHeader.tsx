import { IconDeviceFloppy, IconStar, IconStarFilled, IconArrowBackUp, IconUserCheck } from '@tabler/icons-react'
import type { ReactNode } from 'react'
import { ToggleControl } from '../ActionControls'
import { CardHeaderButton, CardToolbar } from './CardFrame'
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
  const { layout, dark, t, locale, completion, favorite, dirty } = props
  const appearance = { ...defaultAppearance, dark, size: 'sm', fontSize: 'sm', variant: 'ghost', tone: 'content' } as const
  const star = <Hint content={t('favoriteRecord')} placement={{ side: 'bottom' }} trigger={
    <ToggleControl iconOnly label={t('favoriteRecord')} leading={favorite ? <IconStarFilled /> : <IconStar />}
      appearance={appearance} activeTone="accent" activeVariant="ghost" pressed={favorite} onPressedChange={props.toggleFavorite} />
  } />
  const timing = completion ? (compact: boolean) => (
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
  ) : undefined

  return <CardToolbar {...props} timing={timing}>
    {layout.favoriteFirst && star}
    {dirty && <CardHeaderButton dark={dark} label={t('cancelRecord')} icon={<IconArrowBackUp />} onClick={props.cancel} />}
    {dirty && <CardHeaderButton dark={dark} label={t('saveRecord')} icon={<IconDeviceFloppy />} onClick={props.save} />}
    {!layout.favoriteFirst && star}
    <ActionMenu label={t('actionSlot')} appearance={appearance} trigger={<MoreButton aria-label={t('actionSlot')} />}
      items={[{ id: 'assign', label: t('assignRecord'), icon: <IconUserCheck className="size-icon-sm" />, onClick: props.assign }]} />
  </CardToolbar>
}
