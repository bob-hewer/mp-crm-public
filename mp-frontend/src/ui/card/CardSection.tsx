import { Collapsible } from '@base-ui/react/collapsible'
import { IconChevronRight } from '@tabler/icons-react'
import { ButtonControl } from '../ActionControls'
import { textClasses, textStyles } from '../typography'
import { defaultAppearance } from '../control-appearance'
import type { ReactNode } from 'react'
import { sectionHeading } from './card-layout'

export type SectionDisclosure = { open: boolean; change: (open: boolean) => void }

export function CardSection({ title, children, height, dark, expanded, thread, disclosure, actions }: {
  title: string; children: ReactNode; height?: number; dark: boolean; expanded?: boolean; thread?: boolean
  disclosure?: SectionDisclosure
  actions?: ReactNode
}) {
  const appearance = { ...defaultAppearance, dark, size: 'sm', fontSize: textStyles[sectionHeading].size,
    variant: 'ghost', tone: 'content' } as const
  const heading = (
    <h3 className={actions ? 'min-w-0 grow basis-32' : 'shrink-0'}>
      <Collapsible.Trigger render={
        <ButtonControl label={title} appearance={appearance} iconSize="xs" data-field-view={actions ? '' : undefined}
          onMouseDown={thread ? event => event.preventDefault() : undefined}
          className={`group/section h-auto! w-full justify-start! text-start whitespace-normal! bg-transparent!
            ${textClasses(sectionHeading)} font-bold! leading-normal! text-content! ${dark ? 'hover:text-white!' : 'hover:text-content/85!'}`}
          style={{ minHeight: height ?? 'var(--spacing-control-sm)' }}
          leading={<IconChevronRight stroke={2.5} className="text-content group-aria-expanded/section:rotate-90" />} />
      } />
    </h3>
  )
  return (
    <Collapsible.Root render={<section />} defaultOpen={disclosure ? undefined : expanded}
      open={disclosure?.open} onOpenChange={disclosure?.change}
      className={thread ? 'flex max-h-full min-h-0 flex-col' : undefined}>
      {actions ? <div className="flex min-w-0 flex-wrap items-center gap-1">
        {heading}
        {disclosure?.open !== false && actions}
      </div> : heading}
      <Collapsible.Panel keepMounted className={thread ? 'flex min-h-0 flex-col' : undefined}>{children}</Collapsible.Panel>
    </Collapsible.Root>
  )
}
