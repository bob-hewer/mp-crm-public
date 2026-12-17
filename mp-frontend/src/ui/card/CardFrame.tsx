import { useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode, type Ref } from 'react'
import { Resizable } from 'react-resizable'
import { motion, useIsPresent, useReducedMotion } from 'motion/react'
import {
  IconChevronDown, IconChevronLeft, IconChevronRight, IconChevronUp, IconLayoutSidebarRightCollapse,
  IconLayoutSidebarRightExpand, IconX,
} from '@tabler/icons-react'
import { ButtonControl } from '../ActionControls'
import { defaultAppearance } from '../control-appearance'
import { Hint } from '../Hint'
import { Modal } from '../Modal'
import type { FrameLabels } from './card-frame-labels'
import type { FieldControl } from '../CrmField'
import { FieldSet } from '../field-presentation'
import { TextareaControl } from '../ValueControls'
import { workspaceSideInset } from '../workspace-spacing'
import { cardMetrics, changeMetric, initialCardLayout, panelInset as inset, type CardLayout } from './card-layout'

type PanelProps = {
  label: string
  resizeLabel: string
  layout: CardLayout
  onResize: (width: number) => void
  expanded: boolean
  slideIn?: boolean
  children: ReactNode
}

export function CardPanel({ label, resizeLabel, children, layout, onResize, expanded, slideIn }: PanelProps) {
  const panelId = useId()
  const present = useIsPresent()
  const reduced = useReducedMotion()
  const [resizing, setResizing] = useState(false)
  const [, min, max] = cardMetrics.width
  const panel = useRef<HTMLElement>(null)
  const [available, setAvailable] = useState(window.innerWidth)
  useLayoutEffect(() => {
    const host = panel.current!.parentElement!
    // In the application the available width changes with the sidebar too.
    const observer = new ResizeObserver(([entry]) => setAvailable(Math.max(inset, Math.floor(entry.contentRect.width))))
    observer.observe(host)
    return () => observer.disconnect()
  }, [])
  const minimum = Math.min(available, min + inset)
  const maximum = Math.min(available, max + inset)
  const width = Math.min(available, layout.width + inset)
  // An end margin lets the adjoining list reclaim the space as the panel
  // slides away, without squeezing the fields into a progressively narrower box.
  const offscreen = { marginInlineEnd: -width }
  const resize = (width: number) => onResize(changeMetric('width', width))
  function keyboard(event: KeyboardEvent) {
    switch (event.key) {
      case 'ArrowLeft': resize(width - inset + 8); break
      case 'ArrowRight': resize(width - inset - 8); break
      case 'Home': resize(min); break
      case 'End': resize(max); break
      default: return
    }
    event.preventDefault()
  }
  return (
    <Resizable axis="x" width={width} height={0} minConstraints={[minimum, 0]}
      maxConstraints={[maximum, 0]} resizeHandles={expanded ? [] : ['w']}
      onResizeStart={() => setResizing(true)} onResizeStop={() => setResizing(false)}
      onResize={(_, { size }) => resize(size.width - inset)}
      handle={<div role="separator" aria-controls={panelId} aria-label={resizeLabel} aria-orientation="vertical"
        aria-valuenow={width - inset} aria-valuemin={minimum - inset} aria-valuemax={maximum - inset} tabIndex={0} onKeyDown={keyboard}
        onDoubleClick={() => resize(initialCardLayout.width)}
        className="absolute inset-y-0 -start-0.5 z-10 w-2 cursor-col-resize touch-none focus-visible:outline-accent" />}>
      <motion.section ref={panel} id={panelId} aria-label={label} data-record-panel="" inert={!present}
        initial={slideIn && !expanded && !reduced ? offscreen : false}
        animate={{ marginInlineEnd: 0 }} exit={expanded || reduced ? undefined : offscreen}
        transition={{ duration: 0.18, ease: 'easeOut' }}
        style={{ width: expanded ? '100%' : layout.width + inset, paddingInline: workspaceSideInset }}
        className={'relative ms-auto h-full max-w-full shrink-0 bg-page py-1.25 shadow-lg ring-1 ring-divider ' +
          (resizing ? '' : 'motion-safe:transition-[width] motion-safe:duration-200 motion-safe:ease-out')}>
        {children}
      </motion.section>
    </Resizable>
  )
}

// The gallery supplies its comparison controls separately from the record.
export function RecordCard({ controls, settings, canvas, close, ...panel }: PanelProps & {
  controls?: ReactNode
  settings?: 'open' | 'closed'
  canvas?: Ref<HTMLDivElement>
  close: () => void
}) {
  const { label, layout, expanded, children } = panel
  const contents = <CardCanvas ref={canvas} settings={settings}>{children}</CardCanvas>
  if (layout.modal) return (
    <Modal title={label} variant="card" open initialFocus="dialog" onClose={close}>
      <div className="min-h-0 max-w-full motion-safe:transition-[width,height] motion-safe:duration-200 motion-safe:ease-out" style={{
        width: expanded ? '100dvw' : layout.width, height: expanded ? '100dvh' : layout.modalHeight - 10,
      }}>{contents}</div>
      {controls}
    </Modal>
  )
  return <>
    <CardPanel {...panel}>{contents}</CardPanel>
    {controls}
  </>
}

export function CardCanvas({ ref, children, settings }: {
  ref?: Ref<HTMLDivElement>; children: ReactNode; settings?: 'open' | 'closed'
}) {
  return <div data-card-canvas="" ref={ref} data-settings={settings} className="@container group/card relative flex size-full min-h-0 flex-col"
    onKeyDown={event => {
      // A field may have consumed Escape to restore its own value.
      if (event.key === 'Escape' && event.defaultPrevented) event.stopPropagation()
    }}>
    {children}
  </div>
}

export function CardTitleFrame({ layout, priority, children, heading, actions }: {
  layout: CardLayout; priority?: ReactNode; children: ReactNode; heading?: string; actions?: ReactNode
}) {
  return (
    <div data-card-title="" className="relative flex shrink-0 items-start gap-1 rounded-t-lg bg-surface" style={{
      paddingInline: layout.titleInset, paddingBlock: layout.titleGap,
    }}>
      <div className="min-w-0 flex-1 font-bold text-lg [&_dd]:font-bold [&_dd]:text-lg [&_dd>span]:line-clamp-2 [&_dd>span]:wrap-anywhere [&_dd>span]:whitespace-normal"
        role={heading ? 'heading' : undefined} aria-level={heading ? 2 : undefined} aria-label={heading} style={{
        '--spacing-control-md': layout.titleHeight + 'px', '--text-lg': layout.titleSize + 'px',
        '--font-weight-bold': layout.titleWeight,
      } as CSSProperties}>
        <FieldSet layout="linear">
          {children}
        </FieldSet>
      </div>
      {actions && <div className="absolute end-0 z-10">{actions}</div>}
      {priority && <div className={layout.priorityCentered ? 'self-center' : ''} style={{
        marginTop: layout.priorityCentered ? 0 : (layout.titleHeight - layout.priorityHeight) / 2,
      }}>{priority}</div>}
    </div>
  )
}

export function CardMain({ layout, children }: { layout: Pick<CardLayout, 'gap' | 'padding'>; children: ReactNode }) {
  return <div data-card-block="main" className="flex flex-col rounded-b-lg bg-surface"
    style={{ gap: layout.gap, paddingBlock: layout.padding }}>
    {children}
  </div>
}

export function CardFieldSlot({ layout = 'linear', inert, children }: {
  layout?: 'linear' | 'tile' | 'title'; inert?: boolean; children: ReactNode
}) {
  return <div inert={inert} className="flex min-w-0">
    <FieldSet layout={layout === 'tile' ? 'tile' : 'linear'} usage="card">{children}</FieldSet>
  </div>
}

export function CardTitleControl({ control, value, onChange }: {
  control: FieldControl; value: string; onChange: (value: string) => void
}) {
  return <TextareaControl {...control} appearance={{ ...control.appearance, fontSize: 'lg' }}
    autoRows={2} placeholder={control.label} value={value} onValueChange={text => onChange(text.replace(/[\r\n]+/g, ' '))} />
}

export function CardHeaderButton({ dark, label, icon, onClick, pending }: {
  dark: boolean; label: string; icon: ReactNode; onClick?: () => void; pending?: boolean
}) {
  const appearance = { ...defaultAppearance, dark, size: 'sm', fontSize: 'sm', variant: 'ghost', tone: 'content' } as const
  return <Hint content={label} placement={{ side: 'bottom' }} trigger={
    <ButtonControl label={label} appearance={appearance} iconOnly leading={icon} focusableWhenDisabled disabled={!onClick || pending}
      className={pending && onClick ? 'data-disabled:opacity-100!' : undefined} onClick={onClick} />
  } />
}

export function CardToolbar({ layout, t, dark, expanded, pending, expand, previous, next, close, children, timing, zoomLabel, closeLabel }: {
  layout: CardLayout
  t: FrameLabels
  dark: boolean
  expanded: boolean
  pending?: boolean
  expand?: () => void
  previous?: () => void
  next?: () => void
  close?: () => void
  children: ReactNode
  timing?: (compact: boolean) => ReactNode
  zoomLabel?: string
  closeLabel?: string
}) {
  const ref = useRef<HTMLElement>(null)
  const [compact, setCompact] = useState(false)
  useLayoutEffect(() => {
    if (!timing) return
    const observer = new ResizeObserver(([entry]) => setCompact(entry.contentRect.width < 500))
    observer.observe(ref.current!)
    return () => observer.disconnect()
  }, [!!timing])
  const extra = timing?.(compact)
  const zoom = <CardHeaderButton dark={dark} pending={pending} label={zoomLabel ?? t(expanded ? 'restoreCard' : 'expandCard')}
    icon={expanded ? <IconLayoutSidebarRightCollapse /> : <IconLayoutSidebarRightExpand />} onClick={expand} />
  const navigation = <>
    <CardHeaderButton dark={dark} pending={pending} label={t('prevRecord')} onClick={previous}
      icon={layout.horizontal ? <IconChevronLeft /> : <IconChevronUp />} />
    <CardHeaderButton dark={dark} pending={pending} label={t('nextRecord')} onClick={next}
      icon={layout.horizontal ? <IconChevronRight /> : <IconChevronDown />} />
  </>
  return (
    <header ref={ref} className="shrink-0" style={{
      '--spacing-control-sm': layout.buttonSize + 'px', '--spacing-icon-sm': layout.iconSize + 'px',
      paddingInline: layout.headerInset,
    } as CSSProperties}>
      <div className="flex flex-wrap items-center" style={{ gap: layout.buttonGap, minHeight: layout.headerHeight }}>
        <div className="flex items-center" style={{ gap: layout.buttonGap }}>
          {!layout.navigationFirst && zoom}{navigation}{layout.navigationFirst && zoom}
        </div>
        {!layout.scheduleBelow && extra}
        <div className="ms-auto flex max-w-full flex-wrap items-center justify-end" style={{ gap: layout.buttonGap }}>
          <div role="group" aria-label={t('actionSlot')} className="flex flex-wrap items-center justify-end"
            style={{ gap: layout.actionGap }}>
            {children}
          </div>
          <CardHeaderButton dark={dark} pending={pending} label={closeLabel ?? t('closeCard')} icon={<IconX />} onClick={close} />
        </div>
      </div>
      {layout.scheduleBelow && extra}
    </header>
  )
}
