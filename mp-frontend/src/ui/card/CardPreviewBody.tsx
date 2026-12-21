import { IconFolderPlus, IconLayoutDashboard, IconStar, IconTrash } from '@tabler/icons-react'
import { Activity, activityTabs, CardBody } from './CardBody'
import type { CardTabMenu } from './CardTabs'
import { nextViewName } from '../ViewTabs'
import { Fragment, useState, type CSSProperties, type ReactNode } from 'react'
import { avatarInitials } from '../../record-images'
import { ButtonControl } from '../ActionControls'
import { defaultAppearance } from '../control-appearance'
import { AttachmentControl } from '../AttachmentControl'
import { CrmField, CrmValue, type FieldControl } from '../CrmField'
import { CopyFieldValue } from '../FieldActions'
import type { InterfaceLocale } from '../InterfaceSettings'
import { Modal } from '../Modal'
import { RelationControl, RelationName, type RelationRecord } from '../RelationControl'
import { RecordLabel } from '../RelationPicker'
import { calendarFormats } from '../calendar-values'
import { FieldLayoutGroup, FieldSet, useFieldPresentation } from '../field-presentation'
import { CardComments, type Discussion } from './CardComments'
import { CardFiles } from './CardFiles'
import { CardFieldSlot } from './CardFrame'
import { CardTasks, type RelatedTask } from './CardTasks'
import type { fileTree } from './card-files'
import { useCardEdit } from './CardFields'
import { useCardChoiceLabels } from './card-choice-messages'
import { useCardLabels, type CardLabels } from './card-labels'
import type { CardLayout } from './card-layout'
import { CardSection as Section } from './CardSection'

type Layout = Pick<CardLayout, 'padding' | 'gap' | 'labelWidth' | 'sectionHeight' | 'rowHeight' | 'fieldColumns' | 'commentsBottom' | 'editorHeight' | 'tabTone' | 'tasksTab' | 'historyTab' | 'tagHeight'>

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

export type PreviewTabs = { order: string[]; names: Record<string, string>; start: string }
export const initialPreviewTabs: PreviewTabs = { order: ['details', ...activityTabs], names: {}, start: 'details' }

type Props = {
  titleSlot?: ReactNode
  tabLayout?: { value: PreviewTabs; editing: boolean; change: (next: PreviewTabs) => void }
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
  return <AttachmentControl {...control} multiple value={files} onValueChange={update} removeLabel={t('remove')} />
}

const createdAt = Date.parse('2026-12-11T09:18:00+03:00')
const updatedAt = Date.parse('2026-12-14T12:36:00+03:00')

export function cardPeople(t: CardLabels) {
  return (['anna', 'self'] as const).map(id => ({
    id, canOpen: true as const, label: t(id), avatar: { initials: avatarInitials(t(id)) },
  }))
}

export function CardPreviewBody({ task, titleSlot, locale, dark, tags, editor, stages, layout, discussion, graph, tasks, value, onChange, tabLayout }: Props) {
  const t = useCardLabels(locale)
  const choices = useCardChoiceLabels(locale)
  const date = calendarFormats[locale].format
  const { copy } = useFieldPresentation()
  const pages = tabLayout?.value ?? initialPreviewTabs
  const [tab, setTab] = useState(pages.start)
  const people = cardPeople(t)
  const [anna, self] = people
  const boards = (['design', 'production'] as const).map(id => ({ id, canOpen: true, label: t(id) }))
  const audit = [
    { date: 'createdAt', person: 'createdBy', at: createdAt, record: self },
    { date: 'updatedAt', person: 'updatedBy', at: updatedAt, record: anna },
  ] as const
  const { labelWidth, rowHeight, sectionHeight } = layout
  const section = { dark, height: sectionHeight }
  const dimensions = { '--spacing-control-md': rowHeight + 'px' } as CSSProperties
  const columns = task && layout.fieldColumns === 2 ? '@min-[34rem]:grid-cols-2' : ''
  const history = [
    { eventId: 2, at: updatedAt, author: <RecordLabel record={anna} dark={dark} size="xs" />,
      text: t('attached') + ' · ' + t(task ? 'measurements' : 'contract') },
    { eventId: 1, at: createdAt, author: <RecordLabel record={self} dark={dark} size="xs" />, text: t('createdRecord') },
  ]
  const views = {
    tasks: layout.tasksTab && { name: t('tasks'), count: tasks.length, content: <CardTasks tasks={tasks} t={t} dark={dark} /> },
    files: { name: t('attachments'), count: graph.count, keepMounted: true,
      content: <CardFiles entries={graph.entries} t={t} dark={dark} locale={locale} /> },
    history: layout.historyTab && { name: t('history'), count: history.length,
      content: <div className="pt-3"><Activity date={date} items={history} dark={dark} /></div> },
  }
  const details = (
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
  )
  const tabs = pages.order.filter(id => !activityTabs.some(key => key === id && !views[key])).map(id => {
    const service = activityTabs.find(key => key === id)
    if (service && views[service]) return { id, surface: true, ...views[service] }
    return { id, name: pages.names[id] ?? t('details'), keepMounted: true, content: id === 'details' ? details : null }
  })
  const activeTab = tabs.some(view => view.id === tab) ? tab : pages.start
  const service = activityTabs.some(id => id === activeTab)
  const tabMenu: CardTabMenu | undefined = !tabLayout ? undefined : !tabLayout.editing ? {
    commands: [{ id: 'layout', label: t('layoutSettings'), icon: <IconLayoutDashboard />, onClick: () => tabLayout.change(pages) }],
  } : {
    add: [{ id: 'tab', label: t('addTab'), icon: <IconFolderPlus />, onClick: () => {
      const id = crypto.randomUUID()
      const name = nextViewName(t('newTab'), tabs.map(tab => tab.name))
      tabLayout.change({ ...pages, order: [...pages.order, id], names: { ...pages.names, [id]: name } })
      setTab(id)
    } }],
    rename: service ? undefined : name => tabLayout.change({ ...pages, names: { ...pages.names, [activeTab]: name } }),
    commands: service ? [] : [
      { id: 'start', label: t('startTab'), icon: <IconStar />, disabled: pages.start === activeTab,
        onClick: () => tabLayout.change({ ...pages, start: activeTab }) },
      { id: 'remove', label: t('removeTab'), tone: 'danger', icon: <IconTrash />, separatorBefore: true, disabled: activeTab === 'details',
        onClick: () => {
          const names = { ...pages.names }
          delete names[activeTab]
          tabLayout.change({ names, order: pages.order.filter(id => id !== activeTab),
            start: pages.start === activeTab ? 'details' : pages.start })
          setTab('details')
        } },
    ],
  }
  function reorderTabs(ids: string[]) {
    const shown = new Set(ids)
    let index = 0
    tabLayout?.change({ ...pages, order: pages.order.map(id => shown.has(id) ? ids[index++] : id) })
  }
  const tagRow = tags && (
    <CrmField fieldType="multi_enum" widthUnits="full" dark={dark} label={choices('tags')} hideLabel>
      {tags}
    </CrmField>
  )
  return <CardBody layout={layout} titleSlot={titleSlot} dark={dark} locale={locale} stages={stages} tags={tagRow} editor={editor}
    label={t('cardTabs')} active={activeTab} select={setTab} commentsLabel={t('comments')}
    comments={<CardComments composer={discussion.composer} t={t} dark={dark} date={date} people={people}
      messages={[
        { id: 'example', at: updatedAt, own: false, content: t('commentExample'), replyLabel: anna.label,
          author: <RecordLabel record={anna} dark={dark} size="xs" /> },
        ...discussion.messages.map(message => ({ ...message, own: true, replyLabel: self.label,
          author: <RecordLabel record={self} dark={dark} size="xs" /> })),
      ]} />}
    tabs={tabs} tabMenu={tabMenu} reorderTabs={tabLayout?.editing ? reorderTabs : undefined}>
          <FieldSet layout="linear" locale={locale}>
            <div className={`grid min-w-0 ${columns}`} style={dimensions}>
              <FieldLayoutGroup labelWidth={labelWidth}>
                <CardFieldSlot>
                  <CrmField fieldType="relation" label={t(task ? 'assignee' : 'relation')} dark={dark}>
                    {control => <LinkField control={control} records={people} id={value.owner}
                      t={t} change={owner => onChange({ ...value, owner })} />}
                  </CrmField>
                </CardFieldSlot>
              </FieldLayoutGroup>
              {task && <FieldLayoutGroup labelWidth={labelWidth}>
                <CardFieldSlot>
                  <CrmField fieldType="relation" label={t('board')} dark={dark}>
                    {control => <LinkField control={control} records={boards} id={value.board}
                      t={t} change={board => onChange({ ...value, board })} />}
                  </CrmField>
                </CardFieldSlot>
              </FieldLayoutGroup>}
              <FieldLayoutGroup labelWidth={labelWidth}>
                <CardFieldSlot>
                  <CrmField fieldType="attachments" dark={dark} label={t('materials')}>
                    {control => <Materials control={control} files={value.files} t={t}
                      change={files => onChange({ ...value, files })} />}
                  </CrmField>
                </CardFieldSlot>
              </FieldLayoutGroup>
            </div>
          </FieldSet>
  </CardBody>
}
