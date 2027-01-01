import { IconCloudOff, IconLock } from '@tabler/icons-react'
import type { ReactNode } from 'react'
import { Empty, EmptyContent, EmptyHeader, EmptyMedia, EmptyTitle } from '../../components/ui/empty'

// Keep the recovery controls within the scrollable region even in a short pane.
export function ErrorState({ kind, title, level = 2, children }: {
  kind: 'missing' | 'denied' | 'failed'
  title: string
  level?: 1 | 2
  children?: ReactNode
}) {
  const Icon = kind === 'denied' ? IconLock : IconCloudOff
  return <div data-view-error={kind} className="flex min-h-0 min-w-0 flex-1 overflow-auto">
    <Empty role="alert" className="my-auto shrink-0 gap-5 px-4 py-6">
      <EmptyHeader className="w-full gap-3">
        {kind === 'missing' ?
          <EmptyMedia className="mb-0 text-6xl leading-none font-extrabold tracking-tighter text-role-primary">404</EmptyMedia> :
          <EmptyMedia variant="icon" className="mb-1 size-14 rounded-2xl bg-maia-muted text-muted-foreground">
            <Icon aria-hidden className="size-8" stroke={1.6} />
          </EmptyMedia>}
        <EmptyTitle role="heading" aria-level={level} className="max-w-full wrap-anywhere font-semibold text-content">{title}</EmptyTitle>
      </EmptyHeader>
      {children && <EmptyContent className="flex-row flex-wrap justify-center gap-2">{children}</EmptyContent>}
    </Empty>
  </div>
}
