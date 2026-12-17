import { useMemo, useRef, useState, type CSSProperties } from 'react'
import { RecordCard } from './CardFrame'
import { useCardSize } from './card-columns'
import { ButtonControl } from '../ActionControls'
import type { InterfaceLocale } from '../InterfaceSettings'
import type { RichTextValue } from '../RichTextControl'
import { defaultAppearance } from '../control-appearance'
import { ControlPortalContext } from '../control-portal'
import { MessageDialog } from '../feedback/Feedback'
import { FieldSet } from '../field-presentation'
import { usePreviewTheme } from '../preview-theme'
import { assignSelf, CardPreviewBody, cardPeople, initialBody, initialPreviewTabs, type CardBodyValue, type PreviewTabs } from './CardPreviewBody'
import { useCommentDraft, type CardComment } from './CardComments'
import { CardEditor, CardTitle } from './CardFields'
import { StageSample, type Stage } from './StageSample'
import { CardHeader } from './CardHeader'
import { CardPriority, type Priority } from './CardPriority'
import { CardSettings } from './CardSettings'
import { CardTags, type CardTag } from './CardTags'
import { scheduleSummary } from './CardSchedule'
import { fileTree, previewDocument, previewFileRecords } from './card-files'
import { useCardLabels, type CardLabels } from './card-labels'
import { initialCardLayout, type CardLayout } from './card-layout'
import { emptySchedule, type ScheduleValue } from './schedule'

type Sample = {
  title?: string
  priority: Priority
  complete: boolean
  schedule: ScheduleValue
  tags: string[]
  stage: Stage
  body: CardBodyValue
  description?: RichTextValue
}

const samples = ['sampleFirst', 'sampleSecond', 'sampleThird'] as const
// The company links to both tasks. The first task has the second as a child.
const relatedTasks = [[1], [], [0, 1]]
const tags = ['designTag', 'installTag', 'printTag', 'urgentTag'] as const

function examples(t: CardLabels) {
  const files = [
    previewDocument(t('measurements'), t('measurementsContent')),
    previewDocument(t('terrace'), t('terraceContent')),
    previewDocument(t('contract'), t('contractContent')),
  ]
  return samples.map((name, index) => {
    const task = name !== 'sampleThird'
    const sample: Sample = {
      complete: false, schedule: emptySchedule, priority: index === 0 ? 'high' : null,
      tags: index === 0 ? ['designTag', 'installTag'] : [],
      stage: 'activeStage', body: initialBody(task, [files[index]]),
    }
    if (index === 1) sample.body.owner = 'anna'
    return { task, favorite: false, saved: sample, draft: sample, comments: [] as CardComment[] }
  })
}

export function CardPreview({ modal = false, initialIndex = 0, priorityEnabled = false, showStages = false }: {
  modal?: boolean; initialIndex?: 0 | 1 | 2; priorityEnabled?: boolean; showStages?: boolean
}) {
  const [locale, setLocale] = useState<InterfaceLocale>('ru')
  const [dark, setDark] = useState(false)
  const { style } = usePreviewTheme(dark)
  const t = useCardLabels(locale)
  const portal = useRef<HTMLDivElement>(null)
  const [layout, setLayout] = useState({ ...initialCardLayout, modal, showStages })
  const [savedTabs, saveTabs] = useState(initialPreviewTabs)
  const [tabDraft, editTabs] = useState<PreviewTabs>()
  const [settings, toggleSettings] = useState(() => !modal && matchMedia('(min-width: 1090px)').matches)
  const [open, setOpen] = useState(true)
  const [defaultExpanded, setDefaultExpanded] = useState(false)
  const size = useCardSize()
  const [rows, setRows] = useState(() => examples(t))
  const [index, setIndex] = useState<number>(initialIndex)
  const [extraTags, addTags] = useState<CardTag[]>([])
  const [notice, setNotice] = useState('')
  const [leaving, setLeaving] = useState<number | 'close'>()
  const composer = useCommentDraft(message => update(item => ({ ...item, comments: [...item.comments, message] })))
  const row = rows[index]
  const { task, favorite, draft, saved } = row
  // Only translate untouched examples. Keep user input across language switches.
  const title = t(samples[index])
  const description = useMemo<RichTextValue>(() => ({
    schemaVersion: 1, doc: {
      type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: t(task ? 'taskText' : 'recordText') }] }],
    },
  }), [task, t])
  const dirty = (Object.keys(draft) as (keyof Sample)[]).some(key => draft[key] !== saved[key])

  function update(transform: (previous: typeof row) => typeof row) {
    setRows(previous => previous.map((item, i) => i === index ? transform(item) : item))
  }
  function edit(changes: Partial<Sample>) {
    setNotice('')
    update(item => ({ ...item, draft: { ...item.draft, ...changes } }))
  }
  function finish(save: boolean) {
    update(item => save ? { ...item, saved: item.draft } : { ...item, draft: item.saved })
    setNotice(t(save ? 'savedRecord' : 'discardedRecord'))
  }
  function change(next: CardLayout) {
    if (layout.modal !== next.modal || next.width !== layout.width || next === initialCardLayout) size.select(1)
    if (next === initialCardLayout) {
      saveTabs(initialPreviewTabs)
      editTabs(undefined)
    }
    setLayout(next)
  }
  function leave(next: number | 'close') {
    composer.reset()
    setLeaving(undefined)
    if (next === 'close') setOpen(false)
    else setIndex(next)
    setNotice('')
  }
  function move(next: number | 'close') {
    if (composer.busy || leaving !== undefined) return
    if (composer.dirty) setLeaving(next)
    else leave(next)
  }
  function createTag(name: string) {
    const tag = { id: crypto.randomUUID(), name }
    addTags(previous => [...previous, tag])
    return tag
  }

  const graph = useMemo(() => fileTree(previewFileRecords(t, rows.map((item, i) => ({
    id: samples[i], title: item.draft.title ?? t(samples[i]), task: item.task, files: item.draft.body.files,
    tasks: relatedTasks[i].map(position => samples[position]),
    commentFiles: item.comments.slice().reverse().flatMap(message => message.files),
  }))), samples[index]), [rows, index, t])
  const people = cardPeople(t)
  const tasks = relatedTasks[index].map(i => {
    const item = rows[i]
    return {
      id: samples[i], title: item.draft.title ?? t(samples[i]), complete: item.draft.complete, stage: t(item.draft.stage),
      date: scheduleSummary(item.draft.schedule, locale),
      assignee: people.find(person => person.id === item.draft.body.owner) ?? null,
      onOpen: () => move(i),
      onComplete: (complete: boolean) => setRows(current => current.map((other, position) =>
        i === position ? { ...other, draft: { ...other.draft, complete } } : other)),
    }
  })
  const context = { layout, dark, t }
  const priority = (task || priorityEnabled) && (
    <div className="shrink-0" style={{
      '--spacing-control-xs': layout.priorityHeight + 'px', transform: 'translateY(' + layout.priorityOffset + 'px)',
    } as CSSProperties}>
      <CardPriority locale={locale} dark={dark} value={draft.priority} onChange={(priority: Priority) => edit({ priority })} />
    </div>
  )
  const controls = <CardSettings locale={locale} dark={dark} onLocaleChange={setLocale} onDarkChange={setDark}
    layout={layout} change={change} open={settings} toggle={toggleSettings} />
  const close = () => move('close')
  const contents = (
    <FieldSet usage="card" locale={locale} copy={layout.fieldCopy ? {
      copy: t('copyField'), copied: t('fieldCopied'), failed: t('fieldCopyFailed'),
    } : undefined}>

        <CardHeader {...context} locale={locale} recordKey={index} priority={layout.priorityInHeader && priority}
          completion={task ? { checked: draft.complete, onCheckedChange: complete => edit({ complete }) } : undefined}
          previous={index > 0 ? () => move(index - 1) : undefined}
          next={index < rows.length - 1 ? () => move(index + 1) : undefined}
          close={close}
          favorite={favorite} toggleFavorite={favorite => update(item => ({ ...item, favorite }))}
          schedule={draft.schedule} setSchedule={schedule => edit({ schedule })}
          dirty={!!tabDraft || dirty} save={tabDraft ? () => { saveTabs(tabDraft); editTabs(undefined) } : () => finish(true)}
          cancel={tabDraft ? () => editTabs(undefined) : () => finish(false)}
          assign={() => edit({ body: assignSelf(draft.body) })} />
        <CardPreviewBody key={samples[index]} tasks={tasks} graph={graph} layout={layout} locale={locale} dark={dark} task={task}
          titleSlot={<CardTitle {...context} value={draft.title ?? title}
            onChange={next => edit({ title: next === title ? undefined : next })}
            priority={!layout.priorityInHeader && priority} />}
          tabLayout={{ value: tabDraft ?? savedTabs, editing: !!tabDraft, change: editTabs }}
          discussion={{ messages: row.comments, composer }} value={draft.body} onChange={body => edit({ body })}
          stages={layout.showStages && <StageSample dark={dark} locale={locale} value={draft.stage} onChange={stage => edit({ stage })} />}
          tags={layout.showTags ? control => <CardTags control={control} locale={locale} dark={dark} value={draft.tags} onCreate={createTag}
            options={[...tags.map(id => ({ id, name: t(id) })), ...extraTags]} onChange={tags => edit({ tags })} /> : null}
          editor={layout.showEditor && <CardEditor {...context} value={draft.description ?? description}
            onChange={next => edit({ description: next === description ? undefined : next })} />} />
        {leaving !== undefined && <MessageDialog open dark={dark} title={t('unsentComment')} tone="warning"
          onClose={() => setLeaving(undefined)} cancelLabel={t('cancel')}
          confirm={{ label: t('yes'), onClick: async () => {
            if (await composer.send()) leave(leaving)
            else setLeaving(undefined)
          } }}
          discard={{ label: t('no'), onClick: () => leave(leaving) }} />}
        <span role="status" className="sr-only">{notice}</span>
        {layout.grid && <div aria-hidden className="pointer-events-none absolute inset-0 grid grid-cols-4">
          {[0, 1, 2, 3].map(key => (
            <div key={key} className="border-x border-accent/25 bg-accent/5" style={{ paddingInline: layout.padding }}>
              <div className="h-full bg-accent/5" />
            </div>
          ))}
        </div>}

    </FieldSet>
  )

  return (
    <ControlPortalContext.Provider value={portal}>
      <main lang={locale} style={style} className={`h-dvh overflow-hidden bg-page font-sans text-content ${dark ? 'scheme-dark' : 'scheme-light'}`}>
        <div ref={portal} />
        {!open ? (
          <div className="grid h-full place-items-center">
            <ButtonControl label={t('openCard')} appearance={{ ...defaultAppearance, dark, variant: 'solid' }}
              onClick={() => { size.select(defaultExpanded ? size.last ?? 3 : 1); setOpen(true) }} />
          </div>
        ) : <RecordCard label={t('card')} resizeLabel={t('resizeCard')} layout={layout} size={size}
          defaultSize={{ expanded: defaultExpanded, change: setDefaultExpanded }} close={close} settings={settings ? 'open' : 'closed'} controls={controls}>
          {contents}
        </RecordCard>}
      </main>
    </ControlPortalContext.Provider>
  )
}
