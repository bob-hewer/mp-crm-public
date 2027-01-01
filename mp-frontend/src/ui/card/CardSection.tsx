import { Collapsible } from '@base-ui/react/collapsible'
import { IconChevronRight } from '@tabler/icons-react'
import { colorAccent } from '../catalog-colors'
import { ButtonControl } from '../ActionControls'
import { textClasses, textStyles } from '../typography'
import { controlProps, defaultAppearance, iconClass } from '../control-appearance'
import { useState, type CSSProperties, type HTMLAttributes, type ReactElement, type ReactNode } from 'react'
import { sectionHeading } from './card-layout'

export type SectionEdit = {
  label: string; rename: (name: string) => void; menu: ReactNode
  move?: { label: string; wrap: (title: ReactElement<HTMLAttributes<HTMLElement>>) => ReactElement }
}
export type SectionDisclosure = { open: boolean; change: (open: boolean) => void }

// Base UI measures both ends and restores auto height. Clip immediately on
// close, then release the clip after opening so layout handles can move freely.
const panelMotion = `h-(--collapsible-panel-height) data-starting-style:h-0 data-ending-style:h-0
  data-starting-style:overflow-clip data-ending-style:overflow-clip motion-safe:transition-[height,overflow]
  motion-safe:[transition-behavior:normal,allow-discrete] motion-safe:duration-200
  ease-[ease-in-out,step-end] data-ending-style:ease-[ease-in-out,step-start]`

// Measure the thread at its natural height before flex starts fitting it to the dock.
const threadPanel = 'flex min-h-0 grow flex-col *:grow data-starting-style:*:shrink-0'

export function CardSection({ title, children, height, color, dark, expanded, thread, disclosure, actions, count, edit }: {
  title: string; children: ReactNode; height?: number; color?: string; dark: boolean; expanded?: boolean; thread?: 'column' | 'dock'
  disclosure?: SectionDisclosure
  actions?: ReactNode
  count?: ReactNode
  edit?: SectionEdit
}) {
  const accent = color !== 'neutral' && colorAccent(color)
  const appearance = { ...defaultAppearance, dark, size: 'sm', fontSize: textStyles[sectionHeading].size,
    variant: 'ghost', tone: 'content' } as const
  const [name, change] = useState<string>()
  const width = actions ? 'min-w-0 grow basis-32' : 'shrink-0'
  const frame = controlProps(appearance, 'button')
  const ink = accent ? 'text-(color:--section-ink)!' : 'text-content!'
  const classes = `h-auto! w-full justify-start! text-start whitespace-normal! bg-transparent! border-0! px-inset-sm! gap-gutter-sm!
    ${textClasses(sectionHeading)} font-bold! leading-normal! ${ink}`
  const minHeight = height ?? 'var(--spacing-control-sm)'
  const standalone = thread === 'column'
  const open = standalone || disclosure?.open
  const animate = !standalone && (disclosure || thread)
  const arrow = `${ink} group-aria-expanded/section:rotate-90` +
    (animate ? ' motion-safe:transition-transform motion-safe:duration-200 motion-safe:ease-in-out' : '')
  const counter = count != null && <span className={`shrink-0 text-sm font-normal tabular-nums ${accent ? ink : 'text-muted'}`}>
    {count}
  </span>
  const caption = <button type="button" aria-description={edit?.move?.label}
    className={'block max-w-full text-start ' + (edit?.move ? 'before:absolute before:inset-0' : 'cursor-text')}
    onClick={() => change(title)}>{title}</button>
  const hover = accent ? '' : dark ? 'hover:text-white!' : 'hover:text-content/85!'
  const heading = standalone ? (
    <h3 className={`flex items-center bg-elevated px-3 ${textClasses(sectionHeading)}`}
      style={{ minHeight }}>{title}</h3>
  ) : edit ? (
    <div className={width + ' relative'}>
      <div className={frame.className + ' ' + classes} style={{ ...frame.style, minHeight }}>
        <Collapsible.Trigger aria-label={title} className={'group/section flex cursor-pointer ' + iconClass('xs')}>
          <IconChevronRight aria-hidden stroke={2.5} className={'size-full ' + arrow} />
        </Collapsible.Trigger>
        <h3 className="relative flex min-w-0 flex-1 items-center gap-1">
          {name === undefined ? edit.move?.wrap(caption) ?? caption :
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
              className="field-sizing-content me-control-sm min-w-[1ch] max-w-full rounded bg-transparent outline-none
                focus-visible:inset-ring focus-visible:inset-ring-accent" />}
          {name === undefined && counter}
        </h3>
      </div>
      <div className="absolute end-0 top-1/2 z-10 flex -translate-y-1/2 items-center rounded">{edit.menu}</div>
    </div>
  ) : (
    <h3 className={width + (counter ? ' relative flex items-center gap-1' : '')}>
      <Collapsible.Trigger render={
        <ButtonControl label={title} appearance={appearance} iconSize="xs" data-field-view={actions ? '' : undefined}
          onMouseDown={thread ? event => event.preventDefault() : undefined}
          className={`group/section ${classes} ${counter ? 'w-auto! min-w-0 pe-0! translate-none! before:absolute before:inset-0' : ''} ${hover}`}
          style={{ minHeight }}
          leading={<IconChevronRight stroke={2.5} className={arrow} />} />
      } />
      {counter}
    </h3>
  )
  return (
    <Collapsible.Root render={<section />} defaultOpen={disclosure ? undefined : expanded}
      open={open} onOpenChange={disclosure?.change}
      aria-label={standalone ? title : undefined} data-thread={thread}
      className={thread ? 'group/thread flex max-h-full min-h-0 flex-col' : 'group/card-section'}>
      <div data-section-heading="" className={(actions ? '@container flex min-w-0 flex-wrap items-center gap-1 ' : '') +
        (open === false ? 'rounded-lg' : 'rounded-t-lg')}
        style={accent ? {
          '--section-accent': accent,
          '--section-ink': 'color-mix(in srgb, var(--section-accent) 40%, var(--color-content))',
          backgroundColor: 'color-mix(in srgb, var(--section-accent) 18%, var(--color-surface))',
        } as CSSProperties : undefined}>
        {heading}
        {open !== false && actions}
      </div>
      <Collapsible.Panel keepMounted className={(thread ? threadPanel + ' ' : '') + (standalone ? 'bg-elevated' : animate ? panelMotion : '')}>
        {children}
      </Collapsible.Panel>
    </Collapsible.Root>
  )
}
