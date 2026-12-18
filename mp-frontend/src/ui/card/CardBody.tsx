import { Collapsible } from '@base-ui/react/collapsible'
import { Tabs } from '@base-ui/react/tabs'
import { IconChevronRight } from '@tabler/icons-react'
import { useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { ButtonControl } from '../ActionControls'
import { defaultAppearance } from '../control-appearance'
import { useDescriptionScroll } from './useDescriptionScroll'
import { CardTabs, type CardTab, type CardTabControls } from './CardTabs'
import { CardMain } from './CardFrame'
import { CardSection, type SectionDisclosure } from './CardSection'
import type { CardLayout } from './card-layout'
import { useCardColumns } from './card-columns'

type FieldChange = { name: string; label: string; before: string; after: string }

export function Activity({ items, date, dark }: {
  items: { eventId: number; at: number; author?: ReactNode; text: string; changes?: FieldChange[] }[]
  date: (instant: number) => string
  dark: boolean
}) {
  const appearance = { ...defaultAppearance, dark, size: 'sm', fontSize: 'sm', variant: 'ghost', tone: 'content' } as const
  return <ol className="grid gap-2 px-2 pb-3 text-sm">
    {items.map(({ eventId, author, at, text, changes }) => <li key={eventId} className="min-w-0">
      <div className="flex flex-wrap items-center gap-x-2">
        {author && <span className="inline-flex min-w-0 items-center gap-1.5 font-medium">{author}</span>}
        <time className="text-xs text-muted" dateTime={new Date(at).toISOString()}>{date(at)}</time>
      </div>
      <div className="ms-7 flex flex-wrap items-center gap-x-1 wrap-anywhere">
        <span>{text}</span>
        {changes?.map(({ name, label, before, after }) => <Collapsible.Root key={name} className="contents">
          <Collapsible.Trigger render={
            <ButtonControl label={label} appearance={appearance} iconSize="xs"
              className="group/change h-auto! min-h-control-sm max-w-full text-start whitespace-normal!"
              leading={<IconChevronRight className="group-aria-expanded/change:rotate-90" />} />
          } />
          <Collapsible.Panel className="min-w-0 basis-full whitespace-pre-wrap">{before} → {after}</Collapsible.Panel>
        </Collapsible.Root>)}
      </div>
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
  titleSlot?: ReactNode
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

export function CardBody({ layout, dark, locale, label, titleSlot, stages, tags, checklist, editor, afterEditor, children,
  tabs, active, select, tabMenu, reorderTabs, commentsLabel, commentsDisclosure, comments }: Props) {
  const { gap, padding } = layout
  const hasTabs = tabs.length > 0 || !!tabMenu
  const columns = useCardColumns(hasTabs && comments ? 3 : hasTabs || comments ? 2 : 1)
  const split = columns > 1
  const threadBelowTabs = columns === 2 && hasTabs && !!comments
  const threadColumn = split && !threadBelowTabs
  // The preview has no saved disclosure. Remember its dock choice too,
  // independently of the always-open discussion in a separate column.
  const [commentsOpen, setCommentsOpen] = useState(true)
  const docked = !!comments && layout.commentsBottom
  const body = useRef<HTMLDivElement>(null)
  const scrollArea = useRef<HTMLDivElement>(null)
  const mainScroll = useRef<HTMLDivElement>(null)
  const description = useRef<HTMLDivElement>(null)
  const strip = useRef<HTMLDivElement>(null)
  const revealTab = useDescriptionScroll({
    view: split ? mainScroll : docked ? scrollArea : body,
    area: editor ? description : null, strip: !split && hasTabs ? strip : null,
    gap, minimum: layout.editorHeight,
  })

  // Keep the editors and their DOM nodes mounted. In one column the body
  // owns the dock. In wider cards the title, main block, tabs and discussion
  // participate directly in the same grid through display: contents.
  const grid = split ? {
    columnGap: gap,
    gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
    gridTemplateRows: (titleSlot ? 'auto ' : '') + 'minmax(0, 1fr)' + (threadBelowTabs ? ' auto' : ''),
  } : undefined
  const threadPlacement = split ? {
    gridColumn: columns,
    gridRow: threadBelowTabs ? '-2 / -1' : '1 / -1',
    marginBlockStart: threadBelowTabs ? gap : 0,
  } : undefined
  // Limit a shared discussion to the same fraction of the available
  // height as the dock. A dedicated column fills the entire grid instead.
  const scroll = docked ? 'min-h-0 flex-1 overflow-y-auto' : 'shrink-0'
  const thread = threadBelowTabs ? '@container max-h-[60cqh]'
    : threadColumn ? '@container min-h-0 *:h-full'
    : docked ? 'mt-auto shrink-0 max-h-3/5' : 'shrink-0'
  const column = '@container min-h-0 min-w-0 overflow-y-auto'
  return (
    <div className={'min-h-0 min-w-0 flex-1 w-(--card-content-width) ' +
      (split ? 'grid [container-type:size]' : 'flex flex-col')} style={grid}>
      {titleSlot}
      <div ref={body} data-card-body="" className={split ? 'contents' :
        `@container flex min-h-0 min-w-0 flex-1 flex-col ${docked ? '' : 'overflow-y-auto'}`} style={{ gap }}>
        <div ref={scrollArea} data-card-scroll={split ? undefined : ''} style={{ gap }} className={split ? 'contents'
          : `flex flex-col *:shrink-0 ${editor ? '[overflow-anchor:none]' : ''} ${scroll}`}>
          <div ref={mainScroll} data-card-scroll={split ? '' : undefined} className={split
            ? column + ' col-start-1 [overflow-anchor:none]' : 'contents *:shrink-0'}
            style={split ? { gridRow: titleSlot ? '2 / -1' : '1 / -1' } : undefined}>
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
          </div>
          {hasTabs ? <Tabs.Root value={active} onValueChange={value => { if (typeof value === 'string') select(value) }}
            data-card-tabs="" className={'grid grid-cols-1 content-start ' + (split ? column + ' col-start-2' : '')}
            style={{ gap, gridRow: threadBelowTabs ? '1 / -2' : split ? '1 / -1' : undefined }}>
            <div ref={strip} className="sticky top-0 z-10 min-w-0 bg-page">
              <CardTabs dark={dark} locale={locale} label={label} tabs={tabs} active={active} select={select} reveal={revealTab}
                tabMenu={tabMenu} reorderTabs={reorderTabs} tone={layout.tabTone} />
            </div>
            {tabs.map(({ id, keepMounted, content, surface }) => <Tabs.Panel key={id} value={id} keepMounted={keepMounted}
              className={surface ? 'rounded-lg bg-surface' : 'grid grid-cols-1 *:rounded-lg *:bg-surface' +
                (reorderTabs ? '' : ' *:overflow-clip')} style={{ gap }}>
              {content}
            </Tabs.Panel>)}
          </Tabs.Root> : null}
        </div>
        {comments && <div data-card-block="comments" className={`relative min-w-0 overflow-clip rounded-lg bg-surface ${thread}`}
          style={threadPlacement}>
          <CardSection dark={dark} height={layout.sectionHeight} title={commentsLabel} thread={threadColumn ? 'column' : 'dock'}
            disclosure={commentsDisclosure ?? { open: commentsOpen, change: setCommentsOpen }}>
            {comments}
          </CardSection>
        </div>}
      </div>
    </div>
  )
}
