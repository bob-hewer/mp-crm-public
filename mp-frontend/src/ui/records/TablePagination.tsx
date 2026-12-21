import type { setupI18n } from '@lingui/core'
import { IconChevronLeft, IconChevronRight } from '@tabler/icons-react'
import { useMemo } from 'react'
import { ButtonControl } from '../ActionControls'
import { SelectControl } from '../ChoiceControls'
import type { TableScroll } from './table-window'
import { defaultAppearance } from '../control-appearance'

export const tablePageSizes = [25, 50, 100, 200] as const
export const tablePageSize = 50
export const compactPageSize = 10
export const maxPageOffset = 2147483647
const sizes = tablePageSizes.map(String)
const compactSizes = [String(compactPageSize), ...sizes]

type Page = {
  total: number
  offset: number
  /** Cursor sources can only open cached rows and the next continuation. */
  reachable?: number
  previous?: () => void
  next?: () => void
  go?: (offset: number) => void
}

export type Pagination = {
  dark: boolean
  locale?: string
  scroll?: TableScroll
  criteria?: string
  compact?: boolean
  page?: Page
  size?: number
  onSizeChange?: (size: number) => void
}

// A direct jump does not visit every earlier page. Use its nominal predecessor
// unless the server split that page and we know a closer confirmed start.
export function pageBefore(end: number, size: number, starts: readonly number[]) {
  const last = Math.floor(Math.max(0, end - 1) / size) * size
  const pages = starts.filter(start => start < end)
  const offset = Math.max(last, pages.at(-1) ?? 0)
  if (pages.at(-1) === offset) pages.pop()
  return { offset, pages }
}

function pageNumbers(current: number, last: number) {
  // Keep the ends reachable, showing a single missing neighbour instead of an ellipsis.
  const first = last <= 7 || current <= 4 ? 1 : Math.min(current - 1, last - 2)
  const end = last <= 7 || current >= last - 3 ? last : Math.max(3, current + 1)
  return [
    ...(first > 1 ? [1, null] : []),
    ...Array.from({ length: end - first + 1 }, (_, index) => first + index),
    ...(end < last ? [null, last] : []),
  ]
}

export function TablePagination({ labels, dark, page, count, size, compact, onSizeChange, busy }: Pagination & {
  labels: ReturnType<typeof setupI18n>; page: Page; count: number; busy?: boolean
}) {
  const appearance = { ...defaultAppearance, dark, size: 'sm', fontSize: 'sm' } as const
  const action = { ...appearance, variant: 'ghost', tone: 'content' } as const
  const format = useMemo(() => new Intl.NumberFormat(labels.locale).format, [labels])
  const current = size ? Math.floor(page.offset / size) + 1 : 0
  const last = size ? Math.ceil((page.reachable ?? page.total) / size) : 0
  const firstVisible = Math.max(1, Math.min(current - 1, last - 2))
  // Only a split response needs a range in addition to the page number.
  const partial = !size || page.offset % size !== 0 || count < Math.min(size, page.total - page.offset)
  return <nav data-record-pages="" aria-label={labels._('recordPages')}
    className="@container/pager flex w-full shrink-0 flex-wrap items-center justify-between gap-x-2 border-t border-record-divider bg-surface px-2 py-1 text-sm tabular-nums">
    <span aria-live="polite">{labels._('totalRecords')} <strong>{format(page.total)}</strong></span>
    {size && onSizeChange && <span className="flex items-center gap-2 sm:ms-3">
      <span className="text-muted">{labels._('perPage')}</span>
      <SelectControl width="auto" label={labels._('recordsPerPage')} items={compact ? compactSizes : sizes}
        value={String(size)} disabled={busy} emptyLabel={labels._('recordsPerPage')} appearance={{ ...appearance, variant: 'subtle' }}
        onValueChange={value => { if (value) onSizeChange(Number(value)) }} />
    </span>}
    {partial && <span className="tabular-nums">{count ? format(page.offset + 1) + '–' + format(page.offset + count) : '0'}</span>}
    <span className="ms-auto flex max-w-full items-center gap-1">
      <ButtonControl iconOnly leading={<IconChevronLeft />} label={labels._('previousPage')}
        appearance={action} focusableWhenDisabled={busy} disabled={busy || !page.previous} onClick={page.previous} />
      {size && <span className="flex min-w-0 flex-wrap items-center justify-center @sm/pager:gap-1">
        {pageNumbers(current, last).map((number, index) => {
          if (number === null) return <span key={'gap-' + index} aria-hidden className="text-muted @max-xs/pager:hidden @sm/pager:px-1">…</span>
          const start = (number - 1) * size
          const nearby = number >= firstVisible && number < firstVisible + 3
          return <ButtonControl key={number} label={String(number)}
            className={`min-w-control-sm @max-sm/pager:px-0.5 ${nearby ? '' : '@max-xs/pager:hidden'}`}
            aria-label={labels._('page') + ' ' + number} aria-current={number === current ? 'page' : undefined}
            appearance={{ ...action, variant: number === current ? 'solid' : 'ghost' }}
            focusableWhenDisabled={busy} disabled={busy || !page.go || start > maxPageOffset} onClick={() => page.go?.(start)} />
        })}
      </span>}
      <ButtonControl iconOnly leading={<IconChevronRight />} label={labels._('nextPage')}
        appearance={action} focusableWhenDisabled={busy} disabled={busy || !page.next} onClick={page.next} />
    </span>
  </nav>
}
