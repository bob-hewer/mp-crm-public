import { Collapsible } from '@base-ui/react/collapsible'
import { IconChevronRight } from '@tabler/icons-react'
import { ButtonControl } from '../ActionControls'
import { textClasses, textStyles } from '../typography'
import { controlProps, defaultAppearance, iconClass } from '../control-appearance'
import { useState, type ReactNode } from 'react'
import { sectionHeading } from './card-layout'

export type SectionEdit = { label: string; rename: (name: string) => void; menu: ReactNode }
export type SectionDisclosure = { open: boolean; change: (open: boolean) => void }

export function CardSection({ title, children, height, dark, expanded, thread, disclosure, actions, edit }: {
  title: string; children: ReactNode; height?: number; dark: boolean; expanded?: boolean; thread?: boolean
  disclosure?: SectionDisclosure
  actions?: ReactNode
  edit?: SectionEdit
}) {
  const appearance = { ...defaultAppearance, dark, size: 'sm', fontSize: textStyles[sectionHeading].size,
    variant: 'ghost', tone: 'content' } as const
  const [name, change] = useState<string>()
  const width = actions ? 'min-w-0 grow basis-32' : 'shrink-0'
  const frame = controlProps(appearance, 'button')
  const classes = `h-auto! w-full justify-start! text-start whitespace-normal! bg-transparent!
    ${textClasses(sectionHeading)} font-bold! leading-normal! text-content!`
  const minHeight = height ?? 'var(--spacing-control-sm)'
  const heading = edit ? (
    <div className={width + ' relative'}>
      <div className={frame.className + ' ' + classes} style={{ ...frame.style, minHeight }}>
        <Collapsible.Trigger aria-label={title} className={'group/section flex cursor-pointer ' + iconClass('xs')}>
          <IconChevronRight aria-hidden stroke={2.5} className="size-full group-aria-expanded/section:rotate-90" />
        </Collapsible.Trigger>
        <h3 className="min-w-0 flex-1">
          {name === undefined ? <button type="button" className="block max-w-full cursor-text text-start"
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
      </div>
      <div className="absolute end-0 top-1/2 z-10 -translate-y-1/2 rounded bg-surface">{edit.menu}</div>
    </div>
  ) : (
    <h3 className={width}>
      <Collapsible.Trigger render={
        <ButtonControl label={title} appearance={appearance} iconSize="xs" data-field-view={actions ? '' : undefined}
          onMouseDown={thread ? event => event.preventDefault() : undefined}
          className={`group/section ${classes} ${dark ? 'hover:text-white!' : 'hover:text-content/85!'}`}
          style={{ minHeight }}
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
