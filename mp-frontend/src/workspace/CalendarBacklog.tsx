import { Draggable } from '@fullcalendar/react/interaction'
import { IconChevronLeft, IconChevronRight, IconGripVertical } from '@tabler/icons-react'
import { useEffect, useRef, type ReactNode, type RefObject } from 'react'
import { ButtonControl } from '../ui/ActionControls'
import { RecordLine } from '../ui/records/RecordLine'
import type { EventPage, Source } from './calendar-model'
import { usePlanningLabels } from './planning-labels'

type Item = EventPage['items'][number] & { editable: boolean }

export function CalendarBacklog({ dark, panel, expanded, toggle, sources, items, open, children }: {
  dark: boolean; panel: RefObject<HTMLElement | null>; expanded: boolean; toggle: () => void
  sources: Source[]; items: Item[]; open: (object: string, id: string) => void; children: ReactNode
}) {
  const { t, input } = usePlanningLabels(dark)
  const body = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!expanded || !body.current) return
    const drag = new Draggable(body.current, {
      itemSelector: '[data-calendar-record]', eventData: () => ({ create: false }),
    })
    return () => drag.destroy()
  }, [expanded])
  const title = t('calendarBacklog')
  return <aside ref={panel} aria-label={title}
    className={'flex min-h-0 shrink-0 flex-col rounded-md border border-record-divider bg-record-row ' +
      (expanded ? 'w-64 max-w-[45%] resize-x overflow-auto' : 'w-9')}>
    <ButtonControl label={title} aria-expanded={expanded} appearance={{ ...input, size: 'sm' }}
      className={expanded ? 'w-full justify-start' : 'h-full! w-full flex-col [writing-mode:vertical-rl]'}
      leading={expanded ? <IconChevronLeft /> : <IconChevronRight />} onClick={toggle} />
    {expanded && <div ref={body} className="min-h-0 overflow-auto p-2">
      {sources.map((source, index) => {
        const rows = items.filter(item => item.source === index)
        if (!rows.length) return null
        return <details key={source.taskScope ?? source.object} open className="mb-2">
          <summary className="cursor-pointer truncate font-medium">{source.label ?? source.object} · {rows.length}</summary>
          {rows.map(({ row, editable }) => {
            const field = source.titleField
            const name = field && row.ruleStates?.[field]?.visible !== false ? row.values[field] : undefined
            return <div key={row.id} data-calendar-record={editable ? row.id : undefined} data-source={index}
              className="flex min-w-0 items-center gap-1 border-b border-record-divider py-1 select-none data-calendar-record:cursor-grab">
              {editable && <IconGripVertical aria-hidden className="size-icon-sm shrink-0 text-muted" />}
              <RecordLine layout="singleLine" title={typeof name === 'string' && name || source.label || source.object}
                onOpen={() => open(source.object, row.id)} />
            </div>
          })}
        </details>
      })}
      {children}
    </div>}
  </aside>
}
