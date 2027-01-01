import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { MoreButton } from '../MoreButton'
import { ActionMenu, commandGroups, type Command } from '../ActionMenu'
import { defaultAppearance } from '../control-appearance'
import type { CardLayout } from './card-layout'

export type CardCommandSlot = {
  position?: number
  commands: Command[]
  control: ReactNode
}

type Props = {
  dark: boolean
  label: string
  layout: CardLayout
  slots: CardCommandSlot[]
  more: Command[]
  disabled: boolean
}

export function CardCommandRow({ dark, label, layout, slots, more, disabled }: Props) {
  const row = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const moveFocus = useRef<HTMLElement | 'menu' | null>(null)
  const [count, fit] = useState(slots.length)
  const { actionGap, buttonSize } = layout
  const required = more.length > 0
  const order = slots.map(slot => slot.commands[0].id).join(' ')
  useLayoutEffect(() => {
    const target = moveFocus.current === 'menu' ? trigger.current : moveFocus.current
    moveFocus.current = null
    target?.focus({ preventScroll: true })
  }, [count])
  useLayoutEffect(() => {
    const container = row.current!
    const controls = Array.from(container.children).slice(0, slots.length)
    function measure() {
      const available = container.getBoundingClientRect().width
      if (!available) return
      let used = 0
      let visible = 0
      for (const control of controls) {
        used += (visible ? actionGap : 0) + control.getBoundingClientRect().width
        const overflow = required || visible + 1 < controls.length
        if (used + (overflow ? buttonSize + actionGap : 0) > available) break
        visible++
      }
      if (visible === count) return
      if (controls.slice(visible).some(control => control.contains(document.activeElement))) {
        moveFocus.current = 'menu'
      } else if (!required && visible === controls.length && trigger.current === document.activeElement) {
        moveFocus.current = controls[count]?.querySelector<HTMLButtonElement>('button:enabled') ?? null
      }
      fit(visible)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(container)
    for (const control of controls) observer.observe(control)
    return () => observer.disconnect()
  }, [order, count, required, buttonSize, actionGap])
  const items = commandGroups(slots.slice(count).flatMap(slot => slot.commands), more)
  const appearance = { ...defaultAppearance, dark, size: 'sm', fontSize: 'sm', variant: 'ghost', tone: 'content' } as const
  // Workflow buttons use md elsewhere. Match the header's sm controls within this row.
  return <div ref={row} className="relative flex min-w-0 flex-1 items-center justify-end overflow-clip [--spacing-control-md:var(--spacing-control-sm)]"
    style={{ gap: actionGap }} inert={disabled}>
    {/* Keep the original controls measurable even while their commands are in the menu. */}
    {slots.map(({ commands, control }, index) => <div key={commands[0].id} inert={index >= count}
      className={'flex w-max shrink-0 ' + (index >= count ? 'invisible absolute end-0' : '')}>
      {control}
    </div>)}
    {!!items.length && <ActionMenu label={label} appearance={appearance}
      items={disabled ? items.map(item => ({ ...item, disabled: true })) : items}
      ellipsis trigger={<MoreButton ref={trigger} aria-label={label} className="size-control-sm" disabled={disabled} />} />}
  </div>
}
