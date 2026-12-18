import { useContext, type ComponentProps } from 'react'
import type { RecordRow } from '../records'
import { CatalogIcon } from '../ui/CatalogIcon'
import { Tag } from '../ui/Tag'
import { PriorityTag } from '../ui/card/CardPriority'
import { calendarFormats } from '../ui/calendar-values'
import { RecordFields } from '../ui/field-edit'
import { FieldSet } from '../ui/field-presentation'
import { defaultAppearance } from '../ui/control-appearance'
import { RecordLine } from '../ui/records/RecordLine'
import { displayValues } from './display-path'
import { localDateTime, useFieldDisplay } from './field-display'
import { listModel, type ListFields } from './list-model'
import { PreferencesContext } from './preferences'
import { useLabels } from './runtime'
import { RecordInput } from './RecordInput'
import { catalogOnly, options, type FieldInfo, type Schema } from './schema'
import { useCardDisplay } from './useCardRelations'

type Props = Pick<ComponentProps<typeof RecordLine>, 'layout' | 'title' | 'onOpen' | 'branch' | 'selection' | 'completion'> & {
  row: RecordRow
  dark: boolean
  schema?: Schema
  fields?: ListFields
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

export function ListLine({ row, dark, schema, fields, csrfToken, access, onTagsSaved, ...line }: Props) {
  const { i18n } = useLabels(dark)
  const display = useFieldDisplay()
  const { timeZone } = useContext(PreferencesContext)
  const locale = i18n.locale === 'ru' ? 'ru' : 'en'
  // The task inbox can supply its fixed summary before the object schema loads.
  const model = schema ? listModel(schema, fields) : {
    status: 'status', tags: undefined, priority: undefined, top: ['assignee'], bottom: ['deadline', 'list'],
  }
  const visible = (key: string) => row.ruleStates?.[key]?.visible !== false
  function content(key: string) {
    if (!visible(key)) return null
    const field = schema?.fields[key]
    const values = displayValues(row, key, field)
    const raw = values[key]
    if (key === model.priority && field) return <RecordPriority dark={dark} field={field} raw={raw} />
    let text = field && display(field, values, key)
    if ((!schema || schema.object === 'Task' && text === raw) && key === 'status' && typeof raw === 'string' &&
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
    if (key === model.status) {
      const item = field && options(field).find(option => option.key === raw)
      return <Tag label={text} shape="badge" accent={item?.color}
        leading={item?.icon ? <CatalogIcon name={item.icon} /> : undefined}
        appearance={{ dark, border: defaultAppearance.border, size: 'xs', variant: 'soft', tone: 'accent' }} />
    }
    return key === 'deadline' && typeof raw === 'string' ? <time dateTime={raw}>{text}</time> : text
  }
  return <RecordLine {...line} status={model.status && content(model.status)}
    tags={line.layout === 'twoLines' && schema && model.tags && visible(model.tags) && Object.hasOwn(row.values, model.tags) &&
      <ListTags schema={schema} row={row} name={model.tags} dark={dark} csrfToken={csrfToken} access={access} onTagsSaved={onTagsSaved} />}
    topRight={model.top.map(content)} bottomRight={line.layout === 'twoLines' ? model.bottom.map(content) : undefined} />
}
