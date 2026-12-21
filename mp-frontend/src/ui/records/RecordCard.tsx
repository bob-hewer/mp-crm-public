import { Button } from '@base-ui/react/button'
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { coverAspect, type CoverFormat } from '../CoverFormat'
import { colorTransition } from '../button-preview'
import { textClasses } from '../typography'

type CardProps = {
  title: string
  image?: ReactNode
  color?: string
  subtitle?: ReactNode
  reference?: ReactNode
  action?: ReactNode
  summary?: ReactNode
  footer?: ReactNode
  onOpen: () => void
}

export function RecordCard({ title, image, color, subtitle, reference, action, summary, footer, onOpen }: CardProps) {
  return (
    <article style={color ? { backgroundColor: 'color-mix(in srgb, ' + color + ' 14%, var(--color-surface))' } : undefined}
      className={`flex h-full min-w-0 flex-col gap-3 rounded-lg border-card border-outline bg-surface p-3 hover:border-control-border ${colorTransition}`}>
      {image && <div className="-mx-3 -mt-3 overflow-hidden rounded-t-lg">{image}</div>}
      {(reference || action) && <header className="flex items-center justify-between gap-2">
        <span className={`min-w-0 truncate text-muted ${textClasses('small')}`}>{reference}</span>
        {action}
      </header>}
      <div className="grow">
        <h3 className={textClasses('h6')}>
          <Button type="button" data-record-title="" onClick={onOpen} className={`cursor-pointer text-start wrap-anywhere crm-link ${colorTransition}`}>
            {title}
          </Button>
        </h3>
        {subtitle && <div className={`mt-0.5 wrap-anywhere text-muted ${textClasses('body', 'sm')}`}>{subtitle}</div>}
      </div>
      {summary && <div className="flex flex-wrap items-center justify-between gap-2">{summary}</div>}
      {footer && <footer className={`flex min-w-0 items-center justify-between gap-2 border-t border-divider pt-2 text-muted ${textClasses('body', 'sm')}`}>
        {footer}
      </footer>}
    </article>
  )
}

type Detail = { key: string; label: string; value: ReactNode }

type GalleryProps = Pick<CardProps, 'title' | 'action' | 'onOpen'> & {
  current?: boolean
  image?: ReactNode
  mode?: 'avatar' | 'cover'
  coverFormat?: CoverFormat
  fields: readonly Detail[]
}

export function GalleryCard({ title, action, current, image, mode, coverFormat, fields, onOpen }: GalleryProps) {
  // The theme can hide card borders. An inset outline survives that setting
  // without changing the tile's dimensions when the record opens.
  return (
    <article aria-current={current || undefined}
      className={`relative flex min-w-0 flex-col overflow-hidden rounded-lg border-card bg-surface hover:bg-record-hover
        ${current ? 'border-accent outline-2 -outline-offset-2 outline-accent' : 'border-outline focus-within:border-accent'} ${colorTransition}`}>
      {mode && image && <div data-image-mode={mode} className={`relative shrink-0 overflow-hidden bg-elevated ${mode === 'cover'
        ? coverAspect(coverFormat) : 'mx-auto mt-4 size-28 rounded-full'}`}>
        <div className="absolute inset-0 [&_img]:size-full [&_img]:object-cover">{image}</div>
      </div>}
      <div className="flex grow flex-col gap-2 p-4">
        <header className="flex items-start justify-between gap-2">
          <h3 className={`min-w-0 ${textClasses('h6')}`}>
            <Button type="button" className="cursor-pointer text-start wrap-anywhere after:absolute after:inset-0 crm-link"
              onClick={onOpen}>{title}</Button>
          </h3>
          {action}
        </header>
        {fields.length > 0 && <dl className="mt-1 grid grid-cols-1 gap-3 border-t border-divider pt-3">
          {fields.map(field => (
            <div className="min-w-0" key={field.key}>
              <dt className={`wrap-anywhere text-muted ${textClasses('small')}`}>{field.label}</dt>
              <dd className={`mt-1 min-h-lh wrap-anywhere ${textClasses('body', 'sm')}`}>{field.value}</dd>
            </div>
          ))}
        </dl>}
      </div>
    </article>
  )
}

type GalleryPanel = { width: number; open: boolean }

export function galleryColumns(available: number, panel?: GalleryPanel) {
  const gap = 12
  const target = 320
  const minimum = 250
  const count = (space: number) => Math.max(1, Math.min(
    Math.round((space + gap) / (target + gap)), Math.floor((space + gap) / (minimum + gap))))
  const track = (space: number, columns: number) => (space + gap) / columns - gap
  const columns = count(available)
  const other = panel ? available + (panel.open ? panel.width : -panel.width) : 0
  if (!panel || Math.min(available, other) < minimum) return { columns, width: track(available, columns), gap }

  // Rounding each layout independently can leave very wide gutters when
  // their column counts change at different breakpoints. Compare adjacent
  // counts in pairs, balancing extra gutter width against the target size.
  function candidates(space: number) {
    const n = count(space)
    return [n - 1, n, n + 1].filter(size => size > 0 && track(space, size) >= minimum)
  }
  const full = Math.max(available, other)
  const narrow = Math.min(available, other)
  const spare = (space: number, n: number, width: number) =>
    (track(space, n) - width) * n / Math.max(1, n - 1)
  let best = { columns, width: track(available, columns), gap }
  let score = Infinity
  for (const wide of candidates(full)) for (const docked of candidates(narrow)) {
    const width = Math.min(track(full, wide), track(narrow, docked))
    const extra = Math.max(spare(full, wide, width), spare(narrow, docked, width))
    const cost = Math.abs(width - target) + extra
    if (cost >= score) continue
    const n = panel.open ? docked : wide
    best = { columns: n, width, gap: n > 1 ? gap + spare(available, n, width) : gap }
    score = cost
  }
  return best
}

export function RecordGrid({ label, children, panel }: { label: string; children: ReactNode; panel?: GalleryPanel }) {
  const grid = useRef<HTMLDivElement>(null)
  const [available, setAvailable] = useState(0)
  useLayoutEffect(() => {
    const node = grid.current!
    const measure = () => setAvailable(node.clientWidth)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [panel?.open])
  const { columns, width, gap } = galleryColumns(available, panel)
  return (
    <section aria-label={label} className="@container">
      <div ref={grid} className="grid auto-rows-fr justify-center gap-y-3"
        style={{ gridTemplateColumns: `repeat(${columns}, min(100%, ${width}px))`, columnGap: gap }}>
        {children}
      </div>
    </section>
  )
}

export function RecordDetails({ fields }: { fields: readonly Detail[] }) {
  return (
    <div className="@container">
      <dl className="grid gap-x-6 gap-y-3 @md:grid-cols-2">
        {fields.map(field => (
          <div className="min-w-0" key={field.key}>
            <dt className={`text-muted ${textClasses('small')}`}>{field.label}</dt>
            <dd className={`mt-1 wrap-anywhere ${textClasses('body')}`}>{field.value}</dd>
          </div>
        ))}
      </dl>
    </div>
  )
}
