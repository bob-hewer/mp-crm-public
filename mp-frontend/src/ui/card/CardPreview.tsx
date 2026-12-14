import { useEffect, useId, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react'
import { Resizable } from 'react-resizable'
import { ButtonControl } from '../ActionControls'
import type { InterfaceLocale } from '../InterfaceSettings'
import { Modal } from '../Modal'
import type { RichTextValue } from '../RichTextControl'
import { defaultAppearance } from '../control-appearance'
import { ControlPortalContext } from '../control-portal'
import { FieldSet } from '../field-presentation'
import { usePreviewTheme } from '../preview-theme'
import { assignSelf, CardBody, initialBody, type CardBodyValue } from './CardBody'
import { CardEditor, CardStages, CardTitle, type Stage } from './CardFields'
import { CardHeader } from './CardHeader'
import { CardPriority, type Priority } from './CardPriority'
import { CardSettings } from './CardSettings'
import { CardTags, type CardTag } from './CardTags'
import { useCardLabels } from './card-labels'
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
const tags = ['designTag', 'installTag', 'printTag', 'urgentTag'] as const

function examples() {
  return samples.map((name, index) => {
    const task = name !== 'sampleThird'
    const sample: Sample = {
      complete: false, schedule: emptySchedule, priority: index === 0 ? 'high' : null,
      tags: index === 0 ? ['designTag', 'installTag'] : [],
      stage: 'activeStage', body: initialBody(task),
    }
    return { task, favorite: false, saved: sample, draft: sample }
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
  const inset = layout.padding * 2
  const [available, setAvailable] = useState(window.innerWidth)
  useEffect(() => {
    const measure = () => setAvailable(window.innerWidth)
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [])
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
    <Resizable axis="x" width={width} height={0} minConstraints={[min + inset, 0]}
      maxConstraints={[Math.max(min + inset, Math.min(available, max + inset)), 0]} resizeHandles={expanded ? [] : ['w']}
      onResize={(_, { size }) => resize(size.width - inset)}
      handle={<div role="separator" aria-controls={panelId} aria-label={resizeLabel} aria-orientation="vertical"
        aria-valuenow={Math.max(min, width - inset)} aria-valuemin={min} aria-valuemax={max} tabIndex={0} onKeyDown={keyboard}
        onDoubleClick={() => resize(initialCardLayout.width)}
        className="absolute inset-y-0 -start-0.5 z-10 w-2 cursor-col-resize touch-none hover:bg-accent/15 focus-visible:outline-accent" />}>
      <aside id={panelId} aria-label={label} data-record-panel=""
        style={{ width: expanded ? '100%' : width, padding: layout.padding }}
        className="relative ms-auto h-full max-w-full rounded-lg bg-page shadow-lg ring-1 ring-divider">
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
  const [rows, setRows] = useState(examples)
  const [index, setIndex] = useState<number>(initialIndex)
  const [extraTags, addTags] = useState<CardTag[]>([])
  const [notice, setNotice] = useState('')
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
  function move(next: number) {
    setIndex(next)
    setNotice('')
  }
  function createTag(name: string) {
    const tag = { id: crypto.randomUUID(), name }
    addTags(previous => [...previous, tag])
    return tag
  }

  const context = { layout, dark, t }
  const priority = task && (
    <div style={{ '--spacing-control-xs': layout.priorityHeight + 'px' } as CSSProperties}>
      <CardPriority locale={locale} dark={dark} value={draft.priority} onChange={priority => edit({ priority })} />
    </div>
  )
  const controls = <CardSettings locale={locale} dark={dark} onLocaleChange={setLocale} onDarkChange={setDark}
    layout={layout} change={change} open={settings} toggle={toggleSettings} />
  const close = () => setOpen(false)
  const contents = (
    <FieldSet usage="card" locale={locale} copy={layout.fieldCopy ? {
      copy: t('copyField'), copied: t('fieldCopied'), failed: t('fieldCopyFailed'),
    } : undefined}>
      <div data-card-canvas="" className="@container relative flex size-full min-h-0 flex-col"
        onKeyDown={event => {
          // A field may have consumed Escape to restore its own value.
          if (event.key === 'Escape' && event.defaultPrevented) event.stopPropagation()
        }}>
        <CardHeader {...context} locale={locale} task={task} recordKey={index} priority={layout.priorityInHeader && priority}
          previous={index > 0 ? () => move(index - 1) : undefined}
          next={index < rows.length - 1 ? () => move(index + 1) : undefined}
          expanded={expanded} expand={() => setExpanded(!expanded)} close={close}
          favorite={favorite} toggleFavorite={favorite => update(item => ({ ...item, favorite }))}
          complete={draft.complete} toggleComplete={complete => edit({ complete })}
          schedule={draft.schedule} setSchedule={schedule => edit({ schedule })}
          dirty={dirty} save={() => finish(true)} cancel={() => finish(false)}
          assign={() => edit({ body: assignSelf(draft.body) })} />
        <CardTitle key={index} {...context} value={draft.title ?? title}
          onChange={next => edit({ title: next === title ? undefined : next })}
          priority={!layout.priorityInHeader && priority} />
        <CardBody key={samples[index]} layout={layout} locale={locale} dark={dark} task={task}
          value={draft.body} onChange={body => edit({ body })}
          stages={layout.showStages && <CardStages dark={dark} t={t} value={draft.stage} onChange={stage => edit({ stage })} />}
          tags={layout.showTags ? control => <CardTags control={control} locale={locale} dark={dark} value={draft.tags} onCreate={createTag}
            options={[...tags.map(id => ({ id, name: t(id) })), ...extraTags]} onChange={tags => edit({ tags })} /> : null}
          editor={layout.showEditor && <CardEditor {...context} value={draft.description ?? description}
            onChange={next => edit({ description: next === description ? undefined : next })} />} />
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
          <Modal title={t('card')} open initialFocus="dialog" onClose={close}>
            <div className="-m-1.25 rounded-[inherit] bg-page max-h-[calc(100dvh-10px)] max-w-[calc(100dvw-10px)]" style={{
              padding: layout.padding,
              width: expanded ? '100dvw' : layout.width + 2 * layout.padding, height: expanded ? '100dvh' : layout.modalHeight,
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
