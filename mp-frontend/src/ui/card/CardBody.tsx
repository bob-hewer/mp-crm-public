import { Tabs } from '@base-ui/react/tabs'
import { useRef, type CSSProperties, type ReactNode } from 'react'
import { useDescriptionScroll } from './useDescriptionScroll'
import { CardTabs, type CardTab, type CardTabControls } from './CardTabs'
import { CardMain } from './CardFrame'
import { CardSection, type SectionDisclosure } from './CardSection'
import type { CardLayout } from './card-layout'

export function Activity({ items, date }: {
  items: { eventId: number; at: number; author?: ReactNode; text: string }[]
  date: (instant: number) => string
}) {
  return <ol className="grid gap-2 px-2 pb-3 text-sm">
    {items.map(({ eventId, author, at, text }) => <li key={eventId}>
      <div className="flex flex-wrap items-center gap-x-2">
        {author && <span className="inline-flex min-w-0 items-center gap-1.5 font-medium">{author}</span>}
        <time className="text-xs text-muted" dateTime={new Date(at).toISOString()}>{date(at)}</time>
      </div>
      <p className="ms-7 whitespace-pre-wrap wrap-anywhere">{text}</p>
    </li>)}
  </ol>
}

export const activityTabs = ['tasks', 'files', 'history'] as const

type Tab = CardTab & {
  content: ReactNode
  keepMounted?: boolean
  surface?: boolean
}
type Props = CardTabControls & {
  layout: Pick<CardLayout, 'padding' | 'gap' | 'sectionHeight' | 'commentsBottom' | 'editorHeight' | 'tabTone' | 'tagHeight' | 'rowHeight'>
  stages?: ReactNode
  tags?: ReactNode
  checklist?: ReactNode
  editor?: ReactNode
  afterEditor?: ReactNode
  children?: ReactNode
  tabs: Tab[]
  commentsLabel: string
  commentsDisclosure?: SectionDisclosure
  comments?: ReactNode
}

export function CardBody({ layout, dark, locale, label, stages, tags, checklist, editor, afterEditor, children, tabs, active, select, tabMenu, reorderTabs,
  commentsLabel, commentsDisclosure, comments }: Props) {
  const { gap, padding } = layout
  const docked = !!comments && layout.commentsBottom
  const body = useRef<HTMLDivElement>(null)
  const scrollArea = useRef<HTMLDivElement>(null)
  const description = useRef<HTMLDivElement>(null)
  const strip = useRef<HTMLDivElement>(null)
  const hasTabs = tabs.length > 0 || !!tabMenu
  useDescriptionScroll({
    view: docked ? scrollArea : body, area: editor ? description : null, strip: hasTabs ? strip : null,
    gap, minimum: layout.editorHeight,
  })
  // The card yields space to the dock as the draft grows. Long conversations
  // scroll independently so the fields above them stay reachable.
  const scroll = docked ? 'min-h-0 flex-1 overflow-y-auto' : 'shrink-0'
  const thread = docked ? 'mt-auto shrink-0 max-h-3/5' : 'shrink-0'
  return (
    <div ref={body} className={`@container flex min-h-0 min-w-0 flex-1 flex-col ${docked ? '' : 'overflow-y-auto'}`}
      style={{ gap }} data-card-body="">
      <div ref={scrollArea} data-card-scroll="" className={`flex flex-col *:shrink-0 ${editor ? '[overflow-anchor:none]' : ''} ${scroll}`} style={{ gap }}>
        <CardMain layout={layout}>
          {children}
          {checklist && <div data-card-checklist="" className={`min-w-0 border-divider ${editor ? 'border-t-rule' : 'border-y-rule'}`}
            style={{ marginInline: padding, paddingTop: gap }}>{checklist}</div>}
          {editor && <div ref={description} data-card-description="" className="min-w-0 border-y-rule border-divider" style={{
            marginInline: padding, '--description-min': layout.editorHeight + 'px',
          } as CSSProperties}>{editor}</div>}
          {afterEditor}
          {tags && <div data-card-tags="" className="grid min-w-0 items-center px-inset-md" style={{
            '--spacing-control-md': layout.rowHeight + 'px', '--spacing-control-xs': layout.tagHeight + 'px',
            minHeight: layout.rowHeight, marginInline: padding,
          } as CSSProperties}>{tags}</div>}
          {stages && <div data-card-stages="" style={{ paddingInline: padding }} className="has-[>div:only-child:empty]:hidden">{stages}</div>}
        </CardMain>
        {hasTabs ? <Tabs.Root value={active} onValueChange={value => { if (typeof value === 'string') select(value) }}
          className="grid grid-cols-1" style={{ gap }}>
          <div ref={strip} className="sticky top-0 z-10 min-w-0 bg-page">
            <CardTabs dark={dark} locale={locale} label={label} tabs={tabs} active={active} select={select}
              tabMenu={tabMenu} reorderTabs={reorderTabs} tone={layout.tabTone} />
          </div>
          {tabs.map(({ id, keepMounted, content, surface }) => <Tabs.Panel key={id} value={id} keepMounted={keepMounted}
            className={surface ? 'rounded-lg bg-surface' : 'grid grid-cols-1 *:rounded-lg *:bg-surface' +
              (reorderTabs ? '' : ' *:overflow-clip')} style={{ gap }}>
            {content}
          </Tabs.Panel>)}
        </Tabs.Root> : null}
      </div>
      {comments && <div data-card-block="comments" className={`relative overflow-clip rounded-lg bg-surface ${thread}`}>
        <CardSection dark={dark} height={layout.sectionHeight} title={commentsLabel} expanded thread disclosure={commentsDisclosure}>
          {comments}
        </CardSection>
      </div>}
    </div>
  )
}
