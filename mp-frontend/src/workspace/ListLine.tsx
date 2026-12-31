import type { ComponentProps, ReactNode } from 'react'
import type { RecordRow } from '../records'
import { CatalogIcon } from '../ui/CatalogIcon'
import { Tag } from '../ui/Tag'
import { PriorityTag } from '../ui/card/CardPriority'
import { RecordFields } from '../ui/field-edit'
import { FieldSet } from '../ui/field-presentation'
import { defaultAppearance } from '../ui/control-appearance'
import { RecordLine } from '../ui/records/RecordLine'
import { CardSchedule } from '../ui/card/CardSchedule'
import { useTaskTiming } from './useTaskHeader'
import { listGrouping } from './list-model'
import type { ViewSettings } from './record-view-settings'
import { useLabels } from './runtime'
import { RecordInput } from './RecordInput'
import { catalogOnly, label, options, type FieldInfo, type Schema } from './schema'
import { useCardDisplay } from './useCardRelations'

type Props = Pick<ComponentProps<typeof RecordLine>, 'layout' | 'title' | 'onOpen' | 'branch' | 'selection' | 'completion' | 'notice'> & {
  row: RecordRow
  dark: boolean
  schema?: Schema
  csrfToken: string
  access: 'checking' | 'granted' | 'denied'
  onTagsSaved?: () => void
}

export function CompactTags({ schema, name, row, dark, access, csrfToken }: Pick<Props, 'row' | 'dark' | 'csrfToken' | 'access'> & {
  schema: Schema
  name: string
}) {
  const { i18n } = useLabels(dark)
  const checking = access === 'checking'
  const editable = useCardDisplay([schema.object, schema.revision, row.id], checking ? undefined : access === 'granted', checking)
  return <div data-list-tags="" inert={checking} className="w-full min-w-0 [&_[data-field-type]]:flex [&_[data-field-type]]:items-center [&_[data-field-controls]]:min-w-0">
    <FieldSet locale={i18n.locale} usage="card" layout="tile">
      <RecordInput row={{ ...row, object: schema.object }} field={schema.fields[name]} name={name}
        dark={dark} csrfToken={csrfToken} mode="saved" cardTags="compact" hideLabel allowAdd={!!editable} />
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

function TaskLine({ row, schema, dark, csrfToken, access, tags, ...line }: Omit<Props, 'onTagsSaved' | 'schema'> & {
  schema: Schema
  tags: ReactNode
}) {
  const { i18n } = useLabels(dark)
  const locale = i18n.locale === 'ru' ? 'ru' : 'en'
  const { task, feedback } = useTaskTiming({
    row: { ...row, object: schema.object }, schema, dark, csrfToken, locale, draft: false, pending: access === 'checking',
    grants: access === 'granted' && !row.bookingRestricted ? ['update'] : [], disabled: false, onChange: () => {},
  })
  return <>
    <RecordLine {...line} workspace tags={tags}
      date={task?.schedule && <CardSchedule key={task.recordKey} dark={dark} locale={locale} compact {...task.schedule} />}
      status={task?.priority} />
    {feedback}
  </>
}

export function ListLine({ row, dark, schema, csrfToken, access, onTagsSaved, ...line }: Props) {
  const { t } = useLabels(dark)
  const name = schema?.tagField
  const tags = name && schema.fields[name]?.type === 'multi_enum' && row.ruleStates?.[name]?.visible !== false &&
    Object.hasOwn(row.values, name)
  if (!schema || !tags && schema.object !== 'Task') return <RecordLine {...line} workspace />
  return <RecordFields object={schema.object} csrfToken={csrfToken} snapshot={row} access={access}
    error={t('error')} conflict={t('conflict')} onSaved={onTagsSaved}>
    {current => {
      const editor = tags && <CompactTags schema={schema} row={current} name={name} dark={dark} csrfToken={csrfToken} access={access} />
      return schema.object === 'Task'
        ? <TaskLine {...line} schema={schema} row={current} dark={dark} csrfToken={csrfToken} access={access} tags={editor} />
        : <RecordLine {...line} workspace tags={editor} />
    }}
  </RecordFields>
}
