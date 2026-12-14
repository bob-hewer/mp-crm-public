import { useEffect, useId, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react'
import { Resizable } from 'react-resizable'
import { ButtonControl } from '../ActionControls'
import type { InterfaceLocale } from '../InterfaceSettings'
import { Modal } from '../Modal'
import type { RichTextValue } from '../RichTextControl'
import { defaultAppearance } from '../control-appearance'
import { ControlPortalContext } from '../control-portal'
import { MessageDialog } from '../feedback/Feedback'
import { FieldSet } from '../field-presentation'
import { usePreviewTheme } from '../preview-theme'
import { assignSelf, CardBody, cardPeople, initialBody, type CardBodyValue } from './CardBody'
import { useCommentDraft, type CardComment } from './CardComments'
import { CardEditor, CardStages, CardTitle, type Stage } from './CardFields'
import { CardHeader } from './CardHeader'
import { CardPriority, type Priority } from './CardPriority'
import { CardSettings } from './CardSettings'
import { CardTags, type CardTag } from './CardTags'
import { scheduleSummary } from './CardSchedule'
import { fileTree, previewDocument, previewFileRecords } from './card-files'
import { useCardLabels, type CardLabels } from './card-labels'
import { cardMetrics, changeMetric, initialCardLayout, type CardLayout } from './card-layout'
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

type PanelProps = {
  label: string
  resizeLabel: string
  layout: CardLayout
  change: (layout: CardLayout) => void
  expanded: boolean
  children: ReactNode
}

function SidePanel({ label, resizeLabel, children, layout, change, expanded }: PanelProps) {
  const panelId = useId()
  const [, min, max] = cardMetrics.width
  const inset = 10
  const [available, setAvailable] = useState(window.innerWidth)
  useEffect(() => {
    const measure = () => setAvailable(window.innerWidth)
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [])
  const minimum = Math.min(available, min + inset)
  const maximum = Math.min(available, max + inset)
  const width = Math.min(available, layout.width + inset)
  const resize = (width: number) => change({ ...layout, width: changeMetric('width', width) })
  function keyboard(event: KeyboardEvent) {
    switch (event.key) {
      case 'ArrowLeft': resize(width - inset + 8); break
      case 'ArrowRight': resize(width - inset - 8); break
      case 'Home': resize(min); break
      case 'End': resize(max); break
      default: return
    }
    event.preventDefault()
  }
  return (
    <Resizable axis="x" width={width} height={0} minConstraints={[minimum, 0]}
      maxConstraints={[maximum, 0]} resizeHandles={expanded ? [] : ['w']}
      onResize={(_, { size }) => resize(size.width - inset)}
      handle={<div role="separator" aria-controls={panelId} aria-label={resizeLabel} aria-orientation="vertical"
        aria-valuenow={width - inset} aria-valuemin={minimum - inset} aria-valuemax={maximum - inset} tabIndex={0} onKeyDown={keyboard}
        onDoubleClick={() => resize(initialCardLayout.width)}
        className="absolute inset-y-0 -start-0.5 z-10 w-2 cursor-col-resize touch-none focus-visible:outline-accent" />}>
      <aside id={panelId} aria-label={label} data-record-panel=""
        style={{ width: expanded ? '100%' : width }}
        className="relative ms-auto h-full max-w-full rounded-lg bg-page p-1.25 shadow-lg ring-1 ring-divider">
        {children}
      </aside>
    </Resizable>
  )
}

export function CardPreview({ modal = false, initialIndex = 0 }: { modal?: boolean; initialIndex?: 0 | 1 | 2 }) {
  const [locale, setLocale] = useState<InterfaceLocale>('ru')
  const [dark, setDark] = useState(false)
  const { style } = usePreviewTheme(dark)
  const t = useCardLabels(locale)
  const portal = useRef<HTMLDivElement>(null)
  const [layout, setLayout] = useState({ ...initialCardLayout, modal })
  const [settings, toggleSettings] = useState(() => !modal && matchMedia('(min-width: 1090px)').matches)
  const [open, setOpen] = useState(true)
  const [expanded, setExpanded] = useState(false)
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
    if (layout.modal !== next.modal || next.width !== layout.width || next === initialCardLayout) setExpanded(false)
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
  const priority = task && (
    <div className="shrink-0" style={{
      '--spacing-control-xs': layout.priorityHeight + 'px', transform: 'translateY(' + layout.priorityOffset + 'px)',
    } as CSSProperties}>
      <CardPriority locale={locale} dark={dark} value={draft.priority} onChange={priority => edit({ priority })} />
    </div>
  )
  const controls = <CardSettings locale={locale} dark={dark} onLocaleChange={setLocale} onDarkChange={setDark}
    layout={layout} change={change} open={settings} toggle={toggleSettings} />
  const close = () => move('close')
  const contents = (
    <FieldSet usage="card" locale={locale} copy={layout.fieldCopy ? {
      copy: t('copyField'), copied: t('fieldCopied'), failed: t('fieldCopyFailed'),
    } : undefined}>
      <div data-card-canvas="" data-settings={settings ? 'open' : 'closed'} className="@container group/card relative flex size-full min-h-0 flex-col"
        onKeyDown={event => {
          // A field may have consumed Escape to restore its own value.
          if (event.key === 'Escape' && event.defaultPrevented) event.stopPropagation()
        }}>
        <CardHeader {...context} locale={locale} recordKey={index} priority={layout.priorityInHeader && priority}
          completion={task ? { checked: draft.complete, onCheckedChange: complete => edit({ complete }) } : undefined}
          previous={index > 0 ? () => move(index - 1) : undefined}
          next={index < rows.length - 1 ? () => move(index + 1) : undefined}
          expanded={expanded} expand={() => setExpanded(!expanded)} close={close}
          favorite={favorite} toggleFavorite={favorite => update(item => ({ ...item, favorite }))}
          schedule={draft.schedule} setSchedule={schedule => edit({ schedule })}
          dirty={dirty} save={() => finish(true)} cancel={() => finish(false)}
          assign={() => edit({ body: assignSelf(draft.body) })} />
        <CardTitle key={index} {...context} value={draft.title ?? title}
          onChange={next => edit({ title: next === title ? undefined : next })}
          priority={!layout.priorityInHeader && priority} />
        <CardBody key={samples[index]} tasks={tasks} graph={graph} layout={layout} locale={locale} dark={dark} task={task}
          discussion={{ messages: row.comments, composer }} value={draft.body} onChange={body => edit({ body })}
          stages={layout.showStages && <CardStages dark={dark} t={t} value={draft.stage} onChange={stage => edit({ stage })} />}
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
      </div>
    </FieldSet>
  )

  return (
    <ControlPortalContext.Provider value={portal}>
      <main lang={locale} style={style} className={`h-dvh overflow-hidden bg-page font-sans text-content ${dark ? 'scheme-dark' : 'scheme-light'}`}>
        <div ref={portal} />
        {!open ? (
          <div className="grid h-full place-items-center">
            <ButtonControl label={t('openCard')} appearance={{ ...defaultAppearance, dark, variant: 'solid' }}
              onClick={() => setOpen(true)} />
          </div>
        ) : layout.modal ? (
          <Modal title={t('card')} variant="card" open initialFocus="dialog" onClose={close}>
            <div className="min-h-0 max-w-full" style={{
              width: expanded ? '100dvw' : layout.width, height: expanded ? '100dvh' : layout.modalHeight - 10,
            }}>{contents}</div>
            {controls}
          </Modal>
        ) : <>
          <SidePanel label={t('card')} resizeLabel={t('resizeCard')} {...{ layout, change, expanded }}>
            {contents}
          </SidePanel>
          {controls}
        </>}
      </main>
    </ControlPortalContext.Provider>
  )
}
