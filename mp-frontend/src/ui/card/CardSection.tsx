import { Collapsible } from '@base-ui/react/collapsible'
import { IconChevronRight } from '@tabler/icons-react'
import { ButtonControl } from '../ActionControls'
import { textClasses, textStyles } from '../typography'
import { defaultAppearance } from '../control-appearance'
import { useState, type ReactNode } from 'react'
import { sectionHeading } from './card-layout'

export type SectionDisclosure = { open: boolean; change: (open: boolean) => void }

export function CardSection({ title, children, height, dark, expanded, thread, disclosure, actions, edit }: {
  title: string; children: ReactNode; height?: number; dark: boolean; expanded?: boolean; thread?: boolean
  disclosure?: SectionDisclosure
  actions?: ReactNode
  edit?: { label: string; rename: (name: string) => void; menu: ReactNode }
}) {
  const appearance = { ...defaultAppearance, dark, size: 'sm', fontSize: textStyles[sectionHeading].size,
    variant: 'ghost', tone: 'content' } as const
  const [name, change] = useState<string>()
  const heading = edit ? (
    <div className="flex min-w-0 items-center" style={{ minHeight: height }}>
      <Collapsible.Trigger aria-label={title} className="group/section flex size-control-sm shrink-0 cursor-pointer items-center justify-center">
        <IconChevronRight aria-hidden stroke={2.5} className="size-icon-xs group-aria-expanded/section:rotate-90" />
      </Collapsible.Trigger>
      <h3 className={`min-w-0 flex-1 ${textClasses(sectionHeading)} font-bold text-content`}>
        {name === undefined ? <button type="button" className="block max-w-full cursor-text truncate text-start"
          onClick={() => change(title)}>{title}</button> :
          <input autoFocus aria-label={edit.label} value={name} onChange={event => change(event.target.value)}
            onFocus={event => event.currentTarget.select()}
            onBlur={() => {
              if (name.trim() && name.trim() !== title) edit.rename(name.trim())
              change(undefined)
            }}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing || !['Enter', 'Escape'].includes(event.key)) return
              event.preventDefault()
              event.stopPropagation()
              if (event.key === 'Enter') event.currentTarget.blur()
              else change(undefined)
            }}
            className="w-full rounded bg-transparent outline-none focus-visible:inset-ring focus-visible:inset-ring-accent" />}
      </h3>
      {edit.menu}
    </div>
  ) : (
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
