import { Button } from '@base-ui/react/button'
import type { ReactNode } from 'react'
import { coverAspect, type CoverFormat } from '../CoverFormat'
import { colorTransition } from '../button-preview'
import { textClasses } from '../typography'

type CardProps = {
  title: string
  color?: string
  subtitle: ReactNode
  reference: ReactNode
  action?: ReactNode
  summary: ReactNode
  footer: ReactNode
  onOpen: () => void
}

export function RecordCard({ title, color, subtitle, reference, action, summary, footer, onOpen }: CardProps) {
  return (
    <article style={color ? { backgroundColor: 'color-mix(in srgb, ' + color + ' 14%, var(--color-surface))' } : undefined}
      className={`flex h-full min-w-0 flex-col gap-3 rounded-lg border-card border-outline bg-surface p-3 hover:border-control-border ${colorTransition}`}>
      <header className="flex items-center justify-between gap-2">
        <span className={`min-w-0 truncate text-muted ${textClasses('small')}`}>{reference}</span>
        {action}
      </header>
      <div className="grow">
        <h3 className={textClasses('h6')}>
          <Button type="button" data-record-title="" onClick={onOpen} className={`cursor-pointer text-start wrap-anywhere hover:text-record-link ${colorTransition}`}>
            {title}
          </Button>
        </h3>
        <div className={`mt-0.5 wrap-anywhere text-muted ${textClasses('body', 'sm')}`}>{subtitle}</div>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">{summary}</div>
      <footer className={`flex min-w-0 items-center justify-between gap-2 border-t border-divider pt-2 text-muted ${textClasses('body', 'sm')}`}>
        {footer}
      </footer>
    </article>
  )
}

type Detail = { key: string; label: string; value: ReactNode }

type GalleryProps = Pick<CardProps, 'title' | 'reference' | 'action' | 'onOpen'> & {
  image: ReactNode
  mode: 'avatar' | 'cover'
  coverFormat?: CoverFormat
  fields: readonly Detail[]
}

export function GalleryCard({ title, reference, action, image, mode, coverFormat, fields, onOpen }: GalleryProps) {
  return (
    <article className={`relative flex min-w-0 flex-col overflow-hidden rounded-lg border-card border-outline
      bg-surface hover:border-control-border focus-within:border-accent ${colorTransition}`}>
      <div data-image-mode={mode} className={`relative shrink-0 overflow-hidden bg-elevated ${mode === 'cover'
        ? coverAspect(coverFormat) : 'mx-auto mt-4 size-28 rounded-full'}`}>
        <div className="absolute inset-0 [&_img]:size-full [&_img]:object-cover">{image}</div>
      </div>
      <div className="flex grow flex-col gap-2 p-4">
        <header className="flex items-center justify-between gap-2">
          <span className={`min-w-0 truncate text-muted ${textClasses('small')}`}>{reference}</span>
          {action}
        </header>
        <h3 className={`grow ${textClasses('h6')}`}>
          <Button type="button" className="cursor-pointer text-start wrap-anywhere after:absolute after:inset-0 hover:text-record-link"
            onClick={onOpen}>{title}</Button>
        </h3>
        <dl className="mt-1 grid grid-cols-2 gap-3 border-t border-divider pt-3">
          {fields.map(field => (
            <div className="min-w-0" key={field.key}>
              <dt className={`text-muted ${textClasses('small')}`}>{field.label}</dt>
              <dd className={`mt-1 wrap-anywhere ${textClasses('body', 'sm')}`}>{field.value}</dd>
            </div>
          ))}
        </dl>
      </div>
    </article>
  )
}

export function RecordGrid({ label, children }: { label: string; children: ReactNode }) {
  return (
    <section aria-label={label} className="@container">
      <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,var(--container-xs)),1fr))] gap-3">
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
