import { Collapsible } from '@base-ui/react/collapsible'
import { Tabs } from '@base-ui/react/tabs'
import { IconChevronRight } from '@tabler/icons-react'
import { Fragment, useState, type CSSProperties, type ReactNode } from 'react'
import { avatarInitials } from '../../record-images'
import { ButtonControl } from '../ActionControls'
import { AttachmentControl } from '../AttachmentControl'
import { CrmField, CrmValue, type FieldControl } from '../CrmField'
import { CopyFieldValue } from '../FieldActions'
import type { InterfaceLocale } from '../InterfaceSettings'
import { Modal } from '../Modal'
import { RelationControl, RelationName, type RelationRecord } from '../RelationControl'
import { RecordLabel } from '../RelationPicker'
import { textClasses, textStyles } from '../typography'
import { ViewTab, ViewTabList } from '../ViewTabs'
import { calendarFormats } from '../calendar-values'
import { defaultAppearance } from '../control-appearance'
import { FieldLayoutGroup, FieldSet, useFieldPresentation } from '../field-presentation'
import { CardComments, type Discussion } from './CardComments'
import { CardFiles } from './CardFiles'
import { CardTasks, type RelatedTask } from './CardTasks'
import type { fileTree } from './card-files'
import { useCardEdit } from './CardFields'
import { useCardChoiceLabels } from './card-choice-messages'
import { useCardLabels, type CardLabels } from './card-labels'
import { sectionHeading, type CardLayout } from './card-layout'

type Layout = Pick<CardLayout, 'padding' | 'gap' | 'labelWidth' | 'sectionHeight' | 'rowHeight' | 'fieldColumns' | 'commentsBottom' | 'tabTone' | 'historyTab' | 'tagsFirst' | 'tagHeight'>

export type CardBodyValue = {
  owner: string | null
  board: string | null
  files: File[]
}

// Store selection keys instead of translated names so changing language preserves edits.
export function initialBody(task: boolean, files: File[]): CardBodyValue {
  return { owner: task ? null : 'anna', board: task ? 'design' : null, files }
}

export function assignSelf(value: CardBodyValue): CardBodyValue {
  return { ...value, owner: 'self' }
}

type Props = {
  task: boolean
  locale: InterfaceLocale
  dark: boolean
  tags: ((control: FieldControl) => ReactNode) | null
  editor: ReactNode
  stages: ReactNode
  layout: Layout
  discussion: Discussion
  graph: ReturnType<typeof fileTree>
  tasks: RelatedTask[]
  value: CardBodyValue
  onChange: (value: CardBodyValue) => void
}

function Section({ title, children, height, dark, expanded, thread }: {
  title: string; children: ReactNode; height?: number; dark: boolean; expanded?: boolean; thread?: boolean
}) {
  const appearance = { ...defaultAppearance, dark, size: 'sm', fontSize: textStyles[sectionHeading].size,
    variant: 'link', tone: 'content' } as const
  return (
    <Collapsible.Root render={<section />} defaultOpen={expanded}
      className={thread ? 'flex max-h-full min-h-0 flex-col' : undefined}>
      <h3 className="shrink-0">
        <Collapsible.Trigger render={
          <ButtonControl label={title} appearance={appearance} iconSize="xs"
            onMouseDown={thread ? event => event.preventDefault() : undefined}
            className={`group/section h-auto! w-full justify-start! text-start whitespace-normal! no-underline!
              ${textClasses(sectionHeading)} font-bold! leading-normal! text-content! ${dark ? 'hover:text-white!' : 'hover:text-content/85!'}`}
            style={{ minHeight: height ?? 'var(--spacing-control-sm)' }}
            leading={<IconChevronRight stroke={2.5} className="text-content group-aria-expanded/section:rotate-90" />} />
        } />
      </h3>
      <Collapsible.Panel keepMounted className={thread ? 'flex min-h-0 flex-col' : undefined}>{children}</Collapsible.Panel>
    </Collapsible.Root>
  )
}

function Activity({ author, dark, date, at, text }: {
  text: string; at: number
  author: RelationRecord; dark: boolean; date: (instant: number) => string
}) {
  return <li>
    <div className="flex flex-wrap items-center gap-x-2">
      <span className="inline-flex min-w-0 items-center gap-1.5 font-medium">
        <RecordLabel record={author} dark={dark} size="xs" />
      </span>
      <time className="text-xs text-muted" dateTime={new Date(at).toISOString()}>{date(at)}</time>
    </div>
    <p className="ms-7 whitespace-pre-wrap wrap-anywhere">{text}</p>
  </li>
}

const recordHref = (record: RelationRecord) => '#preview-' + record.id

function RecordPreview({ selected, dark, t, children }: {
  selected: RelationRecord | null; dark: boolean; t: CardLabels; children: ReactNode
}) {
  const [preview, show] = useState(false)
  return <>
    <div className="flex min-w-0 items-center gap-1.5" onClick={event => {
      if (!(event.target instanceof Element) || !event.target.closest('a')) return
      event.preventDefault()
      show(true)
    }}>{children}</div>
    {selected && preview && <Modal open onClose={() => show(false)} title={selected.label}>
      <div className="grid gap-2 p-3 text-sm">
        <strong className="flex min-w-0 items-center gap-1.5">
          <RecordLabel record={selected} dark={dark} size="xs" />
        </strong>
        <p className="text-muted">{selected.avatar ? t(selected.id === 'anna' ? 'designer' : 'manager') : t('board')}</p>
        <ButtonControl label={t('close')} className="justify-self-end" appearance={{ ...defaultAppearance, dark, variant: 'subtle' }}
          onClick={() => show(false)} />
      </div>
    </Modal>}
  </>
}

function LinkField({ control, records, id, change, t }: {
  control: FieldControl; records: RelationRecord[]; id: string | null; change: (id: string | null) => void; t: CardLabels
}) {
  const setId = useCardEdit(id, change)
  const selected = records.find(item => item.id === id) ?? null
  return (
    <RecordPreview selected={selected} dark={control.appearance.dark} t={t}>
      <RelationControl {...control} appearance={{ ...control.appearance, fontSize: 'sm' }} records={records} value={selected}
        onValueChange={record => setId(record?.id ?? null)} recordHref={recordHref}
        labels={{ search: t('search'), empty: t('empty'), clear: t('clear'), filters: t('filters'),
          create: t('create'), apply: t('apply'), close: t('close') }} />
    </RecordPreview>
  )
}

function Materials({ control, files, change, t }: {
  control: FieldControl; files: File[]; change: (files: File[]) => void; t: CardLabels
}) {
  const update = useCardEdit(files, change)
  return <AttachmentControl {...control} value={files} onValueChange={update} removeLabel={t('remove')} />
}

const createdAt = Date.parse('2026-12-11T09:18:00+03:00')
const updatedAt = Date.parse('2026-12-14T12:36:00+03:00')

export function cardPeople(t: CardLabels) {
  return (['anna', 'self'] as const).map(id => ({
    id, canOpen: true as const, label: t(id), avatar: { initials: avatarInitials(t(id)) },
  }))
}

export function CardBody({ task, locale, dark, tags, editor, stages, layout, discussion, graph, tasks, value, onChange }: Props) {
  const t = useCardLabels(locale)
  const choices = useCardChoiceLabels(locale)
  const date = calendarFormats[locale].format
  const { copy } = useFieldPresentation()
  const [tab, setTab] = useState('details')
  const activeTab = tab === 'history' && !layout.historyTab ? 'details' : tab
  function countedTab(key: 'files' | 'tasks', label: string, count: number) {
    return <ViewTab value={key} name={label} description={String(count)} active={activeTab === key}
      badge={<span aria-hidden className="tabular-nums">{count}</span>} />
  }
  const people = cardPeople(t)
  const [anna, self] = people
  const boards = (['design', 'production'] as const).map(id => ({ id, canOpen: true, label: t(id) }))
  const audit = [
    { date: 'createdAt', person: 'createdBy', at: createdAt, record: self },
    { date: 'updatedAt', person: 'updatedBy', at: updatedAt, record: anna },
  ] as const
  const { gap, padding, labelWidth, rowHeight, sectionHeight } = layout
  const section = { dark, height: sectionHeight }
  const dimensions = { '--spacing-control-md': rowHeight + 'px' } as CSSProperties
  const columns = task && layout.fieldColumns === 2 ? '@min-[34rem]:grid-cols-2' : ''
  const history = (
    <ol className="grid gap-2 px-2 pb-3 text-sm">
      <Activity author={anna} dark={dark} date={date} at={updatedAt}
        text={t('attached') + ' · ' + t(task ? 'measurements' : 'contract')} />
      <Activity author={self} dark={dark} date={date} at={createdAt} text={t('createdRecord')} />
    </ol>
  )
  const tagRow = tags && (
    <div className="flex items-center px-inset-md" style={{
      ...dimensions, '--spacing-control-xs': layout.tagHeight + 'px', minHeight: rowHeight, marginInline: padding,
    } as CSSProperties}>
      <CrmField fieldType="relation_many" widthUnits="full" dark={dark} label={choices('tags')} hideLabel>
        {tags}
      </CrmField>
    </div>
  )
  return (
    <div className={`@container flex min-h-0 min-w-0 flex-1 flex-col ${layout.commentsBottom ? '' : 'overflow-y-auto'}`}
      style={{ gap }} data-card-body="">
      <div className={`flex flex-col ${layout.commentsBottom ? 'max-h-[calc(100%-8rem)] overflow-y-auto' : 'shrink-0'}`} style={{ gap }}>
        <div data-card-block="main" className="flex flex-col rounded-b-lg bg-surface" style={{ gap, paddingBlock: padding }}>
          {stages && <div style={{ paddingInline: padding }}>{stages}</div>}
          {layout.tagsFirst && tagRow}
          <FieldSet layout="linear" locale={locale}>
            <div className={`grid min-w-0 ${columns}`} style={dimensions}>
              <FieldLayoutGroup labelWidth={labelWidth}>
                <CrmField fieldType="relation" label={t(task ? 'assignee' : 'relation')} dark={dark}>
                  {control => <LinkField control={control} records={people} id={value.owner}
                    t={t} change={owner => onChange({ ...value, owner })} />}
                </CrmField>
              </FieldLayoutGroup>
              {task && <FieldLayoutGroup labelWidth={labelWidth}>
                <CrmField fieldType="relation" label={t('board')} dark={dark}>
                  {control => <LinkField control={control} records={boards} id={value.board}
                    t={t} change={board => onChange({ ...value, board })} />}
                </CrmField>
              </FieldLayoutGroup>}
              <FieldLayoutGroup labelWidth={labelWidth}>
                <CrmField fieldType="attachments" dark={dark} label={t('materials')}>
                  {control => <Materials control={control} files={value.files} t={t}
                    change={files => onChange({ ...value, files })} />}
                </CrmField>
              </FieldLayoutGroup>
            </div>
          </FieldSet>
          {!layout.tagsFirst && tagRow}
          {editor && <div style={{ paddingInline: padding }}>{editor}</div>}
        </div>
        <Tabs.Root value={activeTab} onValueChange={value => { if (typeof value === 'string') setTab(value) }}
          className="grid grid-cols-1" style={{ gap }}>
          <ViewTabList label={t('cardTabs')} variant="pill" tone={layout.tabTone} dark={dark}>
            <ViewTab value="details" name={t('details')} active={activeTab === 'details'} />
            {countedTab('files', t('attachments'), graph.count)}
            {countedTab('tasks', t('tasks'), tasks.length)}
            {layout.historyTab && <ViewTab value="history" name={t('history')} active={activeTab === 'history'} />}
          </ViewTabList>
          <Tabs.Panel value="details" keepMounted className="grid grid-cols-1 *:overflow-clip *:rounded-lg *:bg-surface" style={{ gap }}>
            <Section {...section} title={t('info')} expanded={!task}>
              <FieldSet layout="tile" locale={locale}>
                <div className="grid gap-2 px-1 pb-2 @min-[26rem]:grid-cols-2">
                  {audit.map(item => (
                    <Fragment key={item.date}>
                      <CrmValue widthUnits="full" fieldType="datetime" label={t(item.date)} value={date(item.at)} copy={false}
                        trailing={copy && <CopyFieldValue value={new Date(item.at).toISOString()} labels={copy} />} />
                      <CrmValue widthUnits="full" fieldType="relation" label={t(item.person)} value={
                        <RecordPreview selected={item.record} dark={dark} t={t}>
                          <RelationName value={item.record} recordHref={recordHref} appearance={{ ...defaultAppearance, dark, fontSize: 'sm' }} />
                        </RecordPreview>
                      } />
                    </Fragment>
                  ))}
                </div>
              </FieldSet>
            </Section>
            {!layout.historyTab && <Section {...section} title={t('history')}>{history}</Section>}
          </Tabs.Panel>
          <Tabs.Panel value="files" keepMounted className="rounded-lg bg-surface">
            <CardFiles entries={graph.entries} t={t} dark={dark} locale={locale} />
          </Tabs.Panel>
          <Tabs.Panel value="tasks" className="rounded-lg bg-surface">
            <CardTasks tasks={tasks} t={t} dark={dark} />
          </Tabs.Panel>
          {layout.historyTab && <Tabs.Panel value="history" className="rounded-lg bg-surface pt-3">
            {history}
          </Tabs.Panel>}
        </Tabs.Root>
      </div>
      <div data-card-block="comments" className={`overflow-clip rounded-lg bg-surface ${layout.commentsBottom ? 'mt-auto min-h-0' : 'shrink-0'}`}>
        <Section {...section} title={t('comments')} expanded thread>
          <CardComments {...discussion} t={t} dark={dark} date={date} people={people} exampleTime={updatedAt} />
        </Section>
      </div>
    </div>
  )
}
