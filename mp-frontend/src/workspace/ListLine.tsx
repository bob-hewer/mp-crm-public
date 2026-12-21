import { useContext, type ComponentProps } from 'react'
import type { RecordRow } from '../records'
import { recordAvatar } from '../record-images'
import { CatalogIcon } from '../ui/CatalogIcon'
import { ControlAvatar } from '../ui/ControlAvatar'
import { Hint } from '../ui/Hint'
import { Tag } from '../ui/Tag'
import { PriorityTag } from '../ui/card/CardPriority'
import { calendarFormats } from '../ui/calendar-values'
import { RecordFields } from '../ui/field-edit'
import { FieldSet } from '../ui/field-presentation'
import { defaultAppearance } from '../ui/control-appearance'
import { RecordLine } from '../ui/records/RecordLine'
import { displayValues } from './display-path'
import { localDateTime, useFieldDisplay } from './field-display'
import { listGrouping, listModel, type ListFields } from './list-model'
import { PreferencesContext } from './preferences'
import type { galleryImage, ViewSettings } from './record-view-settings'
import { useLabels } from './runtime'
import { RecordInput } from './RecordInput'
import { catalogOnly, label, options, type FieldInfo, type Schema } from './schema'
import { useCardDisplay } from './useCardRelations'

type Props = Pick<ComponentProps<typeof RecordLine>, 'layout' | 'title' | 'onOpen' | 'branch' | 'selection' | 'completion' | 'notice'> & {
  row: RecordRow
  dark: boolean
  schema?: Schema
  fields?: ListFields
  image?: ReturnType<typeof galleryImage>
  csrfToken: string
  access: 'checking' | 'granted' | 'denied'
  onTagsSaved?: () => void
}

function ListTags({ schema, name, row, dark, access, csrfToken, onTagsSaved }: Pick<Props, 'row' | 'dark' | 'csrfToken' | 'access' | 'onTagsSaved'> & {
  schema: Schema
  name: string
}) {
  const { t, i18n } = useLabels(dark)
  const checking = access === 'checking'
  const editable = useCardDisplay([schema.object, schema.revision, row.id], checking ? undefined : access === 'granted', checking)
  return <div data-list-tags="" inert={checking} className="w-full min-w-0 [&_[data-field-type]]:flex [&_[data-field-type]]:items-center [&_[data-field-controls]]:min-w-0">
    <FieldSet locale={i18n.locale} usage="card" layout="tile">
      <RecordFields object={schema.object} csrfToken={csrfToken} snapshot={row} access={access}
        error={t('error')} conflict={t('conflict')} onSaved={onTagsSaved}>
        {current => <RecordInput row={{ ...current, object: schema.object }} field={schema.fields[name]} name={name}
          dark={dark} csrfToken={csrfToken} mode="saved" cardTags="compact" hideLabel allowAdd={!!editable} />}
      </RecordFields>
    </FieldSet>
  </div>
}

export function RecordPriority({ dark, raw, field }: { dark: boolean; raw: unknown; field: FieldInfo }) {
  const { i18n } = useLabels(dark)
  // The projection omits inaccessible values. Only an explicit null is blank.
  if (raw === undefined) return null
  const choices = options(field)
  const current = choices.find(item => item.key === raw)
  const value = typeof raw === 'string' && (current || !catalogOnly(field)) ? raw : null
  const choice = value ? current : choices.find(item => item.key === 'normal')
  return <PriorityTag dark={dark} locale={i18n.locale === 'ru' ? 'ru' : 'en'} value={value}
    label={choice?.label} color={choice?.color} icon={choice?.icon} />
}

function listBadge(dark: boolean, text: string, color?: string, icon?: string) {
  return <Tag label={text} shape="badge" accent={color}
    leading={icon ? <CatalogIcon name={icon} /> : color && <span className="m-auto block size-1.5 rounded-full bg-current" />}
    appearance={{ dark, border: defaultAppearance.border, size: 'xs', variant: 'soft', tone: 'accent' }} />
}

export function useListGrouping(dark: boolean, schema: Schema | undefined,
  { listGroupBy, listGroupSum }: Pick<ViewSettings, 'listGroupBy' | 'listGroupSum'>, partial: boolean) {
  const { t, i18n } = useLabels(dark)
  if (!schema) return
  const groups = listGrouping(schema, listGroupBy, i18n._('board.emptyValue'), t('listGroupUnavailable'),
    listGroupSum ? { field: listGroupSum, locale: i18n.locale } : undefined)
  if (!groups) return
  const caption = groups.summary && listGroupSum ? label(listGroupSum, schema.fields[listGroupSum]) : undefined
  return {
    ...groups, expandAllLabel: t('expandGroups'), collapseAllLabel: t('collapseGroups'),
    heading: (row: RecordRow) => listBadge(dark, groups.heading(row), groups.color(row)),
    summary: (rows: readonly RecordRow[]) => {
      const sum = groups.summary?.(rows)
      return <>
        {partial && <span className="text-xs font-normal whitespace-normal text-muted">{t('listLoadedOnly')}</span>}
        {sum && <span className="truncate" title={caption}>{sum}</span>}
      </>
    },
  }
}

export function ListLine({ row, dark, schema, fields, image, csrfToken, access, onTagsSaved, ...line }: Props) {
  const { i18n } = useLabels(dark)
  const display = useFieldDisplay()
  const { timeZone } = useContext(PreferencesContext)
  const locale = i18n.locale === 'ru' ? 'ru' : 'en'
  // The task inbox can supply its fixed summary before the object schema loads.
  const model = schema ? listModel(schema, fields) : {
    status: 'status', endBadge: undefined, detail: undefined, tags: undefined, priority: undefined,
    top: ['assignee'], bottom: ['deadline', 'list'],
  }
  const visible = (key: string) => row.ruleStates?.[key]?.visible !== false && row.ruleStates?.[key.split('.')[0]]?.visible !== false
  function content(key?: string | null, badge = false) {
    if (!key || !visible(key)) return null
    const field = schema?.fields[key]
    const values = displayValues(row, key, field)
    const raw = values[key]
    let text = field && display(field, values, key)
    if (field && model.priority === key && raw === null) {
      text = options(field).find(item => item.key === 'normal')?.label ?? i18n._('tasks.normal')
    } else if ((!schema || schema.object === 'Task' && text === raw) && key === 'status' && typeof raw === 'string' &&
      ['open', 'in_progress', 'completed', 'cancelled'].includes(raw)) {
      text = i18n._('tasks.' + raw)
    } else if (!schema) {
      if (key === 'deadline' && typeof raw === 'string' && Number.isFinite(Date.parse(raw))) {
        text = calendarFormats[locale].display(localDateTime(new Date(raw).toISOString(), timeZone))
      } else {
        const name = row.values[key + 'Name']
        if (typeof name === 'string') text = name
      }
    }
    if (!text) return null
    if (badge) {
      const item = field && options(field).find(option => option.key === (model.priority === key && raw === null ? 'normal' : raw))
      return listBadge(dark, text, item?.color, item?.icon)
    }
    const caption = field ? label(key, field) : i18n._('tasks.field.' + key)
    return <Hint onlyOverflow content={caption + ' ' + text} trigger={
      <span className="flex min-w-0 items-baseline gap-1.5 leading-5">
        <span className="max-w-1/2 truncate text-xs text-muted">{caption}</span>
        <span className="min-w-0 truncate font-medium text-record-ink tabular-nums">
          {key === 'deadline' && typeof raw === 'string' ? <time dateTime={raw}>{text}</time> : text}
        </span>
      </span>
    } />
  }
  const showTags = line.layout === 'twoLines' && model.detail === model.tags
  const thumbnail = image && fields?.image && fields.image !== 'none' && visible(image.field)
    ? recordAvatar(line.title, row[image.mode]) : undefined
  return <RecordLine {...line} workspace status={content(model.status, true)} endBadge={model.endBadge && content(model.endBadge, true)}
    icon={thumbnail && <ControlAvatar avatar={thumbnail}
      className={`size-[36px] text-(color:--shell-avatar) ${fields?.image === 'cover' ? 'rounded-md!' : ''}`} />}
    detail={!showTags && line.layout === 'twoLines' && content(model.detail)}
    tags={showTags && schema && model.tags && visible(model.tags) && Object.hasOwn(row.values, model.tags) &&
      <ListTags schema={schema} row={row} name={model.tags} dark={dark} csrfToken={csrfToken} access={access} onTagsSaved={onTagsSaved} />}
    topRight={model.top.map(key => content(key))} bottomRight={line.layout === 'twoLines' ? model.bottom.map(key => content(key)) : undefined} />
}
