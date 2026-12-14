import { Collapsible } from '@base-ui/react/collapsible'
import { Field } from '@base-ui/react/field'
import { Tabs } from '@base-ui/react/tabs'
import { IconChevronRight, IconFileTypePdf, IconFolder, IconPlus, IconSend } from '@tabler/icons-react'
import { Fragment, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { avatarInitials } from '../../record-images'
import { ButtonControl } from '../ActionControls'
import { AttachmentControl } from '../AttachmentControl'
import { CrmField, CrmValue, type FieldControl } from '../CrmField'
import { CopyFieldValue } from '../FieldActions'
import type { InterfaceLocale } from '../InterfaceSettings'
import { Modal } from '../Modal'
import { RelationControl, type RelationRecord } from '../RelationControl'
import { RecordLabel } from '../RelationPicker'
import { TextareaControl } from '../ValueControls'
import { ViewTab, ViewTabList } from '../ViewTabs'
import { calendarFormats } from '../calendar-values'
import { defaultAppearance } from '../control-appearance'
import { FieldLayoutGroup, FieldSet, useFieldPresentation } from '../field-presentation'
import { useCardEdit } from './CardFields'
import { useCardChoiceLabels } from './card-choice-messages'
import { useCardLabels, type CardLabels } from './card-labels'
import type { CardLayout } from './card-layout'

type Layout = Pick<CardLayout, 'padding' | 'gap' | 'labelWidth' | 'sectionHeight' | 'rowHeight' | 'fieldColumns' | 'commentsBottom' | 'tagsFirst' | 'tagHeight'>
type Comment = { text: string; at: number }

export type CardBodyValue = {
  owner: string | null
  board: string | null
  files: File[]
  comments: Comment[]
}

// Store selection keys instead of translated names so changing language preserves edits.
export function initialBody(task: boolean): CardBodyValue {
  return { owner: task ? null : 'anna', board: task ? 'design' : null, files: [], comments: [] }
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
  value: CardBodyValue
  onChange: (value: CardBodyValue) => void
}

function Section({ title, children, height, dark, expanded, folder }: {
  title: string; children: ReactNode; height?: number; dark: boolean; expanded?: boolean; folder?: boolean
}) {
  const appearance = { ...defaultAppearance, dark, size: 'sm', fontSize: 'sm',
    variant: 'ghost', tone: 'content' } as const
  return (
    <Collapsible.Root render={<section />} defaultOpen={expanded}>
      <h3>
        <Collapsible.Trigger render={
          <ButtonControl label={title} appearance={appearance} iconSize="xs"
            className="group/section h-auto! w-full justify-start! text-start whitespace-normal!"
            style={{ minHeight: height ?? 'var(--spacing-control-sm)' }}
            leading={<IconChevronRight className="group-aria-expanded/section:rotate-90" />}
            trailing={folder && <IconFolder />} />
        } />
      </h3>
      <Collapsible.Panel keepMounted>{children}</Collapsible.Panel>
    </Collapsible.Root>
  )
}

function Activity({ author, dark, date, at, text }: Comment & {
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

function LinkField({ control, records, id, change, t }: {
  control: FieldControl; records: RelationRecord[]; id: string | null; change?: (id: string | null) => void; t: CardLabels
}) {
  const setId = useCardEdit(id, next => change?.(next))
  const [preview, show] = useState(false)
  const selected = records.find(item => item.id === id) ?? null
  const editor = { ...control.appearance, fontSize: 'sm' } as const
  return <>
    <div className="min-w-0" onClick={event => {
      if (!(event.target instanceof Element) || !event.target.closest('a')) return
      event.preventDefault()
      show(true)
    }}>
      <RelationControl {...control} appearance={editor} records={records} value={selected} readOnly={!change}
        onValueChange={record => setId(record?.id ?? null)} recordHref={record => '#preview-' + record.id}
        labels={{ search: t('search'), empty: t('empty'), clear: t('clear'), filters: t('filters'),
          create: t('create'), apply: t('apply'), close: t('close') }} />
    </div>
    {selected && preview && <Modal open onClose={() => show(false)} title={selected.label}>
      <div className="grid gap-2 p-3 text-sm">
        <strong className="flex min-w-0 items-center gap-1.5">
          <RecordLabel record={selected} dark={editor.dark} size="xs" />
        </strong>
        <p className="text-muted">{selected.avatar ? t(id === 'anna' ? 'designer' : 'manager') : t('board')}</p>
        <ButtonControl label={t('close')} className="justify-self-end" appearance={{ ...editor, variant: 'subtle' }} onClick={() => show(false)} />
      </div>
    </Modal>}
  </>
}

function Files({ t, dark, task, files, change }: {
  t: CardLabels; dark: boolean; task: boolean; files: File[]; change: (next: File[]) => void
}) {
  const file = (name: string) => (
    <div className="flex items-center gap-2 py-1 ps-4 text-sm">
      <IconFileTypePdf aria-hidden className="size-icon-sm shrink-0 text-muted" />
      <span className="wrap-anywhere">{name}</span>
    </div>
  )
  return <div className="grid min-w-0 grid-cols-1 gap-1 px-2 pb-2">
    {file(t(task ? 'measurements' : 'contract'))}
    <CrmField fieldType="attachments" widthUnits="full" dark={dark} label={t('addFiles')} outline="always">
      {control => <AttachmentControl {...control} value={files} onValueChange={change} removeLabel={t('remove')} />}
    </CrmField>
    <Section folder dark={dark} title={t(task ? 'clientFolder' : 'orders') + ' · ' + t(task ? 'sampleThird' : 'signOrder')}>
      <div className="ps-5">{file(t(task ? 'contract' : 'measurements'))}</div>
    </Section>
  </div>
}

function Comments({ t, dark, date, anna, self, comments, add }: {
  t: CardLabels; dark: boolean; date: (instant: number) => string; anna: RelationRecord; self: RelationRecord
  comments: Comment[]; add: (comment: Comment) => void
}) {
  const [draft, setDraft] = useState<string>()
  const form = useRef<HTMLDivElement>(null)
  const button = { ...defaultAppearance, dark, size: 'sm', fontSize: 'sm', variant: 'ghost', tone: 'content' } as const
  const editing = draft !== undefined
  useLayoutEffect(() => {
    if (editing) form.current?.querySelector('textarea')?.focus()
  }, [editing])
  function send() {
    if (!draft?.trim()) return
    add({ text: draft.trim(), at: Date.now() })
    setDraft(undefined)
  }
  return <div className="grid gap-1 px-2 pb-2 text-sm">
    <ul className="grid gap-2" aria-live="polite">
      <Activity author={anna} dark={dark} date={date} text={t('commentExample')} at={updatedAt} />
      {comments.map((comment, index) => <Activity key={index} author={self} dark={dark} date={date} {...comment} />)}
    </ul>
    {!editing ? (
      <ButtonControl label={t('newComment')} leading={<IconPlus />} appearance={button}
        className="justify-self-start" onClick={() => setDraft('')} />
    ) : (
      <div className="mt-1 grid min-w-0 gap-1" ref={form} onKeyDown={event => {
        if (event.nativeEvent.isComposing) return
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          setDraft(undefined)
        }
        if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
          event.preventDefault()
          send()
        }
      }}>
        <Field.Root>
          <TextareaControl label={t('newComment')} appearance={{ ...button, variant: 'outline' }} value={draft} onValueChange={setDraft} />
        </Field.Root>
        <div className="flex flex-wrap justify-end gap-1 pe-12">
          <ButtonControl appearance={button} label={t('cancel')} onClick={() => setDraft(undefined)} />
          <ButtonControl appearance={{ ...button, variant: 'solid', tone: 'accent' }} label={t('send')}
            leading={<IconSend />} disabled={!draft.trim()} onClick={send} />
        </div>
      </div>
    )}
  </div>
}

const createdAt = Date.parse('2026-12-11T09:18:00+03:00')
const updatedAt = Date.parse('2026-12-14T12:36:00+03:00')

export function CardBody({ task, locale, dark, tags, editor, stages, layout, value, onChange }: Props) {
  const t = useCardLabels(locale)
  const choices = useCardChoiceLabels(locale)
  const date = calendarFormats[locale].format
  const { copy } = useFieldPresentation()
  const people = (['anna', 'self'] as const).map(id => ({
    id, canOpen: true, label: t(id), avatar: { initials: avatarInitials(t(id)) },
  }))
  const [anna, self] = people
  const boards = (['design', 'production'] as const).map(id => ({ id, canOpen: true, label: t(id) }))
  const audit = [
    { date: 'createdAt', person: 'createdBy', at: createdAt, id: 'self' },
    { date: 'updatedAt', person: 'updatedBy', at: updatedAt, id: 'anna' },
  ] as const
  const { gap, padding, labelWidth, rowHeight, sectionHeight } = layout
  const section = { dark, height: sectionHeight }
  const dimensions = { '--spacing-control-md': rowHeight + 'px' } as CSSProperties
  const columns = task && layout.fieldColumns === 2 ? '@min-[34rem]:grid-cols-2' : ''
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
    <div className="@container min-h-0 min-w-0 flex-1 overflow-y-auto" data-card-body="">
      <div className="flex min-h-full flex-col" style={{ gap }}>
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
            </div>
          </FieldSet>
          {!layout.tagsFirst && tagRow}
          {editor && <div style={{ paddingInline: padding }}>{editor}</div>}
        </div>
        <Tabs.Root data-card-block="details" defaultValue="details" className="overflow-clip rounded-lg">
          <ViewTabList label={t('cardTabs')}>
            <ViewTab value="details" name={t('details')} active />
          </ViewTabList>
          <Tabs.Panel value="details" className="divide-y divide-divider bg-surface">
            <Section {...section} title={t('info')} expanded={!task}>
              <FieldSet layout="tile" locale={locale}>
                <div className="grid gap-2 px-1 pb-2 @min-[26rem]:grid-cols-2">
                  {audit.map(item => (
                    <Fragment key={item.date}>
                      <CrmValue widthUnits="full" fieldType="datetime" label={t(item.date)} value={date(item.at)} copy={false}
                        trailing={copy && <CopyFieldValue value={new Date(item.at).toISOString()} labels={copy} />} />
                      <CrmField widthUnits="full" fieldType="relation" label={t(item.person)} dark={dark}>
                        {control => <LinkField control={control} records={people} id={item.id} t={t} />}
                      </CrmField>
                    </Fragment>
                  ))}
                </div>
              </FieldSet>
            </Section>
            <Section {...section} title={t('attachments') + ' ' + (value.files.length + 1)}>
              <Files task={task} t={t} dark={dark} files={value.files} change={files => onChange({ ...value, files })} />
            </Section>
            <Section {...section} title={t('history')}>
              <ol className="grid gap-2 px-2 pb-3 text-sm">
                <Activity author={anna} dark={dark} date={date} at={updatedAt}
                  text={t('attached') + ' · ' + t(task ? 'measurements' : 'contract')} />
                <Activity author={self} dark={dark} date={date} at={createdAt} text={t('createdRecord')} />
              </ol>
            </Section>
          </Tabs.Panel>
        </Tabs.Root>
        <div data-card-block="comments" className={`overflow-clip rounded-lg bg-surface ${layout.commentsBottom ? 'mt-auto' : ''}`}>
          <Section {...section} title={t('comments')} expanded>
            <Comments t={t} dark={dark} date={date} anna={anna} self={self} comments={value.comments}
              add={comment => onChange({ ...value, comments: [...value.comments, comment] })} />
          </Section>
        </div>
      </div>
    </div>
  )
}
