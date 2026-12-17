import { Tabs } from '@base-ui/react/tabs'
import { useCallback, useRef, type ComponentProps, type CSSProperties, type ReactNode } from 'react'
import { SortableViewTab, SortableViewTabs } from '../SortableViewTab'
import { ViewTab, ViewTabList } from '../ViewTabs'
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

type Tab = {
  id: string
  name: string
  count?: number
  content: ReactNode
  keepMounted?: boolean
  surface?: boolean
}
type Props = {
  layout: Pick<CardLayout, 'padding' | 'gap' | 'sectionHeight' | 'commentsBottom' | 'tabTone' | 'tagHeight' | 'rowHeight'>
  dark: boolean
  label: string
  stages?: ReactNode
  tags?: ReactNode
  editor?: ReactNode
  children?: ReactNode
  tabs: Tab[]
  active: string
  select: (id: string) => void
  commands?: ReactNode
  add?: ComponentProps<typeof ViewTabList>['add']
  reserveAdd?: boolean
  reorder?: { first: number; keys: string[]; moveTab: (id: string, index: number) => void }
  commentsLabel: string
  commentsDisclosure?: SectionDisclosure
  comments?: ReactNode
}

export function CardBody({ layout, dark, label, stages, tags, editor, children, tabs, active, select, commands, add, reserveAdd, reorder,
  commentsLabel, commentsDisclosure, comments }: Props) {
  const { gap, padding } = layout
  const docked = comments && layout.commentsBottom
  // The card yields space to the dock as the draft grows. Long conversations
  // scroll independently so the fields above them stay reachable.
  const scroll = docked ? 'min-h-0 overflow-y-auto' : 'shrink-0'
  const thread = docked ? 'mt-auto shrink-0 max-h-3/5' : 'shrink-0'
  // Mounting the sort provider replaces the tab list. Keep the viewport of
  // an overflowing strip, including partially visible neighbouring tabs.
  const offset = useRef(0)
  const keepScroll = useCallback((list: HTMLDivElement | null) => {
    if (!list) return
    list.scrollLeft = offset.current
    return () => { offset.current = list.scrollLeft }
  }, [])
  const headers = <ViewTabList ref={keepScroll} label={label} variant="pill" tone={layout.tabTone} dark={dark}
    reveal={active} add={add} reserveAdd={reserveAdd}>
    {tabs.map(({ id, name, count }, index) => {
      const props = { value: id, name, active: active === id, actions: commands,
        description: count === undefined ? undefined : String(count),
        badge: count === undefined ? undefined : <span aria-hidden className="tabular-nums">{count}</span> }
      return reorder && index >= reorder.first ?
        <SortableViewTab key={reorder.keys[index]} {...props} index={index - reorder.first} moveTab={reorder.moveTab} /> :
        <ViewTab key={id} {...props} />
    })}
  </ViewTabList>
  return (
    <div className={`@container flex min-h-0 min-w-0 flex-1 flex-col ${docked ? '' : 'overflow-y-auto'}`}
      style={{ gap }} data-card-body="">
      <div data-card-scroll="" className={`flex flex-col ${scroll}`} style={{ gap }}>
        <CardMain layout={layout}>
          {children}
          {editor && <div style={{ paddingInline: padding }}>{editor}</div>}
          {tags && <div data-card-tags="" className="grid min-w-0 items-center px-inset-md" style={{
            '--spacing-control-md': layout.rowHeight + 'px', '--spacing-control-xs': layout.tagHeight + 'px',
            minHeight: layout.rowHeight, marginInline: padding,
          } as CSSProperties}>{tags}</div>}
          {stages && <div data-card-stages="" style={{ paddingInline: padding }} className="has-[>div:only-child:empty]:hidden">{stages}</div>}
        </CardMain>
        {tabs.length || add ? <Tabs.Root value={active} onValueChange={value => { if (typeof value === 'string') select(value) }}
          className="grid grid-cols-1" style={{ gap }}>
          {reorder ? <SortableViewTabs moveTab={reorder.moveTab}>{headers}</SortableViewTabs> : headers}
          {tabs.map(({ id, keepMounted, content, surface }) => <Tabs.Panel key={id} value={id} keepMounted={keepMounted}
            className={surface ? 'rounded-lg bg-surface' : 'grid grid-cols-1 *:rounded-lg *:bg-surface' +
              (reorder ? '' : ' *:overflow-clip')} style={{ gap }}>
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
