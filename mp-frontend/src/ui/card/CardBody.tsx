import { Tabs } from '@base-ui/react/tabs'
import type { ReactNode } from 'react'
import { ViewTab, ViewTabList } from '../ViewTabs'
import { CardMain } from './CardFrame'
import { CardSection } from './CardSection'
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

type Tab = {
  id: string
  name: string
  count?: number
  content: ReactNode
  keepMounted?: boolean
  surface?: boolean
}
type Props = {
  layout: Pick<CardLayout, 'padding' | 'gap' | 'sectionHeight' | 'commentsBottom' | 'tabTone' | 'tagsFirst'>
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
  commentsLabel: string
  comments?: ReactNode
}

export function CardBody({ layout, dark, label, stages, tags, editor, children, tabs, active, select, commands,
  commentsLabel, comments }: Props) {
  const { gap, padding } = layout
  const docked = comments && layout.commentsBottom
  return (
    <div className={`@container flex min-h-0 min-w-0 flex-1 flex-col ${docked ? '' : 'overflow-y-auto'}`}
      style={{ gap }} data-card-body="">
      <div data-card-scroll="" className={`flex flex-col ${docked ? 'max-h-[calc(100%-8rem)] overflow-y-auto' : 'shrink-0'}`} style={{ gap }}>
        <CardMain layout={layout}>
          {stages && <div style={{ paddingInline: padding }} className="has-[>div:only-child:empty]:hidden">{stages}</div>}
          {layout.tagsFirst && tags}
          {children}
          {!layout.tagsFirst && tags}
          {editor && <div style={{ paddingInline: padding }}>{editor}</div>}
        </CardMain>
        <Tabs.Root value={active} onValueChange={value => { if (typeof value === 'string') select(value) }}
          className="grid grid-cols-1" style={{ gap }}>
          <div className={commands ? 'relative pe-10' : 'contents'}>
            {commands}
            <ViewTabList label={label} variant="pill" tone={layout.tabTone} dark={dark}>
              {tabs.map(({ id, name, count }) => <ViewTab key={id} value={id} name={name} active={active === id}
                description={count === undefined ? undefined : String(count)}
                badge={count === undefined ? undefined : <span aria-hidden className="tabular-nums">{count}</span>} />)}
            </ViewTabList>
          </div>
          {tabs.map(({ id, keepMounted, content, surface }) => <Tabs.Panel key={id} value={id} keepMounted={keepMounted}
            className={surface ? 'rounded-lg bg-surface' : 'grid grid-cols-1 *:rounded-lg *:bg-surface' +
              (commands ? '' : ' *:overflow-clip')} style={{ gap }}>
            {content}
          </Tabs.Panel>)}
        </Tabs.Root>
      </div>
      {comments && <div data-card-block="comments" className={`relative overflow-clip rounded-lg bg-surface ${docked ? 'mt-auto min-h-0' : 'shrink-0'}`}>
        <CardSection dark={dark} height={layout.sectionHeight} title={commentsLabel} expanded thread>
          {comments}
        </CardSection>
      </div>}
    </div>
  )
}
