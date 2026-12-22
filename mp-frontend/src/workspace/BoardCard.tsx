import { hashKey } from '@tanstack/react-query'
import { useContext, useState, type ComponentProps } from 'react'
import { recordNeedsReload, type RecordRow } from '../records'
import { recordAvatar } from '../record-images'
import { CardSchedule } from '../ui/card/CardSchedule'
import { ControlAvatar } from '../ui/ControlAvatar'
import { Alert } from '../ui/feedback/Feedback'
import { RecordFields } from '../ui/field-edit'
import { RecordCard } from '../ui/records/RecordCard'
import { textClasses } from '../ui/typography'
import { cardSchedule } from './card-schedule'
import { displayAttributes, displayValues } from './display-path'
import { useFieldDisplay } from './field-display'
import { CompactTags } from './ListLine'
import { PreferencesContext } from './preferences'
import type { galleryImage } from './record-view-settings'
import { useLabels, type Screen } from './runtime'
import { fieldVisible, label, type ScheduleParts } from './schema'
import { useHeaderSave } from './useTaskHeader'

type Props = Screen & {
  row: RecordRow
  access: 'checking' | 'granted' | 'denied'
  saved: () => void
  fields: string[]
  image?: ReturnType<typeof galleryImage>
  color?: string
  title: string
  onOpen: () => void
}

function ScheduledCard({ row, schema, dark, csrfToken, access, card, parts }: Screen & Pick<Props, 'row' | 'access'> & {
  card: ComponentProps<typeof RecordCard>
  parts: ScheduleParts
}) {
  const { i18n } = useLabels(dark)
  const { timeZone } = useContext(PreferencesContext)
  const current = { ...row, object: schema.object }
  const save = useHeaderSave({ row: current, schema, dark, csrfToken })
  const allowed = access === 'granted' && !row.bookingRestricted
  const dates = cardSchedule({ schema: { ...schema, schedule: parts }, row: current, draft: false, grants: allowed ? ['update'] : [] }, timeZone)
  if (!dates) return <RecordCard {...card} />
  const { value, available } = dates
  const disabled = save.isPending || !available.interval && !available.deadline
  return <>
    <RecordCard {...card} footer={<CardSchedule key={hashKey([row.id, value, available, parts])}
      compact dark={dark} locale={i18n.locale === 'ru' ? 'ru' : 'en'} disabled={disabled} value={value} available={available}
      onChange={next => {
        const changes = dates.changes(next)
        if (!disabled && Object.keys(changes).length) save.mutate({ changes, version: row.version })
      }} />} />
    {save.feedback(disabled, name => !!schema.fields[name]?.update && fieldVisible(schema.fields[name], 'inlineEditable') &&
      row.ruleStates?.[name]?.editable !== false && row.ruleStates?.[name]?.visible !== false)}
  </>
}

export function BoardCard({ row, schema, fields, image, dark, csrfToken, access, saved, ...card }: Props) {
  const { t, problem } = useLabels(dark)
  const [failure, fail] = useState<unknown>()
  const display = useFieldDisplay()
  const visible = (key: string) => row.ruleStates?.[key]?.visible !== false && row.ruleStates?.[key.split('.')[0]]?.visible !== false
  const tags = schema.tagField
  const showTags = tags && fields.includes(tags) && schema.fields[tags] && visible(tags) && Object.hasOwn(row.values, tags)
  const schedule = fields.find(key => !key.includes('.') && schema.fields[key]?.schedule)
  const parts = schedule && visible(schedule) ? schema.fields[schedule].schedule : undefined
  const details = fields.flatMap(key => {
    const field = schema.fields[key]
    if (key === tags || key === schedule || !field || !visible(key)) return []
    const values = displayValues(row, key, field)
    const attributes = displayAttributes(key, field)
    // Empty local fields have explicit nulls. A missing related value may
    // simply mean the user has not linked a target yet.
    if (!key.includes('.') && !attributes.some(attr => Object.hasOwn(values, attr))) return []
    const filled = attributes.some(attr => values[attr] != null)
    return [<div className="contents" key={key}>
      <dt className={'min-w-0 wrap-anywhere text-muted ' + textClasses('small')}>{label(key, field)}</dt>
      <dd className={'min-w-0 wrap-anywhere tabular-nums ' + textClasses('body', 'sm')}>
        {filled && display(field, values, key)}
      </dd>
    </div>]
  })
  const thumbnail = image && schema.fields[image.field] && visible(image.field) && row[image.mode]
  const avatar = thumbnail && recordAvatar(card.title, thumbnail)
  const content = { ...card,
    image: thumbnail && avatar && (image.mode === 'cover'
      ? <div data-image-mode="cover" style={{ aspectRatio: thumbnail.width + ' / ' + thumbnail.height }}>
        <ControlAvatar avatar={avatar} className="size-full aspect-auto! rounded-none! text-(color:--shell-avatar)" />
      </div> : <div data-image-mode="avatar" className="flex justify-center pt-3">
        <ControlAvatar avatar={avatar} className="w-1/2 text-(color:--shell-avatar)" />
      </div>),
    summary: (!!details.length || showTags) && <>
      {details.length > 0 && <dl className="grid w-full min-w-0 grid-cols-[fit-content(42%)_minmax(0,1fr)] items-baseline gap-x-3 gap-y-1.5">
        {details}
      </dl>}
      {showTags && <CompactTags schema={schema} row={row} name={tags} dark={dark} csrfToken={csrfToken} access={access} />}
    </>,
  }
  if (!showTags && !parts) return <RecordCard {...content} />
  return <RecordFields object={schema.object} snapshot={row} csrfToken={csrfToken} access={access}
    error={t('error')} conflict={t('conflict')} onSaved={saved} onFailure={reason => {
      if (recordNeedsReload(reason)) { fail(reason); saved() }
    }}>
    {parts ? <ScheduledCard schema={schema} csrfToken={csrfToken} dark={dark} row={row} access={access}
      parts={parts} card={content} /> : <RecordCard {...content} />}
    {!!failure && <Alert dark={dark} tone="error" title={problem(failure)} dismiss={{ label: t('close'), onClick: () => fail(undefined) }} />}
  </RecordFields>
}
