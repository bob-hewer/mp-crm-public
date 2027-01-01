import { createContext, useContext, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode, type Ref } from 'react'
import { Resizable } from 'react-resizable'
import { motion, useIsPresent, useReducedMotion } from 'motion/react'
import {
  IconArrowLeft, IconChevronDown, IconChevronLeft, IconChevronRight, IconChevronUp, IconLayoutSidebarRightCollapse,
  IconLayoutSidebarRightExpand, IconX,
} from '@tabler/icons-react'
import { ButtonControl } from '../ActionControls'
import { defaultAppearance } from '../control-appearance'
import { Hint } from '../Hint'
import { Modal } from '../Modal'
import { CardSizeMenu } from './CardSizeMenu'
import type { FrameLabels } from './card-frame-labels'
import type { FieldControl } from '../CrmField'
import { FieldSet } from '../field-presentation'
import { TextareaControl } from '../ValueControls'
import { workspaceSideInset } from '../workspace-spacing'
import { panelInset, type CardLayout } from './card-layout'
import {
  CardColumnsContext, CardSizingContext, cardPanelWidth, fittingColumns, nearestColumns,
  type CardColumns, type CardDefault, type useCardSize,
} from './card-columns'

const snapDistance = 50

type PanelProps = {
  label: string
  resizeLabel: string
  layout: CardLayout
  size: ReturnType<typeof useCardSize>
  defaultSize?: CardDefault
  pending?: boolean
  slideIn?: boolean
  beginClose?: Ref<() => void>
  children: ReactNode
}

function CardPanel({ label, resizeLabel, children, layout, size, defaultSize, pending, slideIn, beginClose, hidden }: PanelProps & { hidden?: boolean }) {
  const panelId = useId()
  const present = useIsPresent()
  const reduced = useReducedMotion()
  const panel = useRef<HTMLElement>(null)
  const [available, setAvailable] = useState(window.innerWidth)
  const [limit, setLimit] = useState<CardColumns>(3)
  const [gesture, setGesture] = useState<{ pointer: number; snap?: number } | 'settling'>()
  const drag = gesture === 'settling' ? undefined : gesture
  const snapAnimation = useRef<Animation | null>(null)
  const { modal } = layout
  useLayoutEffect(() => {
    // A docked card shares the work area with the sidebar. A dialog is
    // centred in the viewport, so measuring the dialog itself would lock it.
    const host = modal ? document.documentElement : panel.current!.parentElement!
    setAvailable(host.clientWidth)
    const observer = new ResizeObserver(([entry]) => setAvailable(Math.floor(entry.contentRect.width)))
    observer.observe(host)
    return () => observer.disconnect()
  }, [modal])

  const maximum = fittingColumns(layout, available, limit)
  const preferred = size.expanded ? size.last ?? maximum : 1
  const resting = preferred > maximum ? maximum : preferred
  const minWidth = Math.min(available, cardPanelWidth(layout, 1))
  const maxWidth = Math.min(available, cardPanelWidth(layout, maximum))
  const width = Math.min(maxWidth, drag?.snap ?? drag?.pointer ?? cardPanelWidth(layout, resting))
  // A centred dialog grows equally on both sides. Measure the 50 px zone
  // at the dragged edge and keep the raw pointer independent of the frame.
  const scale = modal ? 0.5 : 1
  function animateEdge() {
    const element = panel.current
    if (!element || reduced) return
    // On a reversal start at the painted edge. The implicit end keyframe
    // tracks the live width as the pointer continues moving.
    const start = getComputedStyle(element).width
    snapAnimation.current?.cancel()
    snapAnimation.current = element.animate([{ offset: 0, width: start }], {
      duration: 150, easing: 'ease-out',
    })
  }
  function resize(pointer: number) {
    const target = cardPanelWidth(layout, nearestColumns(layout, pointer, maximum))
    const inside = (value: number) => Math.abs(value - target) * scale <= snapDistance
    // Follow the pointer immediately on pickup. Only latch on entering a
    // zone, then hold until the pointer leaves it in either direction.
    const snap = inside(pointer) && (drag?.snap === target || !inside(drag?.pointer ?? width)) ? target : undefined
    if (snap !== drag?.snap) animateEdge()
    setGesture({ pointer, snap })
  }
  function release(pointer: number) {
    const nearest = nearestColumns(layout, pointer, maximum)
    if (nearest !== resting) size.select(nearest)
    if (width !== cardPanelWidth(layout, nearest)) animateEdge()
    const animation = snapAnimation.current
    if (animation?.playState !== 'running') return setGesture(undefined)
    setGesture('settling')
    animation.onfinish = () => {
      if (snapAnimation.current === animation) setGesture(undefined)
    }
  }
  // Keep the current arrangement through the first few pixels of a pull
  // back from a stop, just as when crossing it in a continuous gesture.
  const columns = fittingColumns(layout, drag ? width + snapDistance / scale : width, maximum)
  const controls = useMemo(() => ({
    setLimit, defaultSize,
    toggle: maximum === 1 ? undefined : () => size.select(columns > 1 ? 1 : size.last ?? maximum),
  }), [defaultSize, size, maximum, columns])

  function keyboard(event: KeyboardEvent) {
    switch (event.key) {
      case 'ArrowLeft': if (columns < maximum) size.select(columns === 1 ? 2 : 3); break
      case 'ArrowRight': size.select(columns === 3 ? 2 : 1); break
      case 'Home': size.select(1); break
      case 'End': size.select(maximum); break
      default: return
    }
    event.preventDefault()
  }
  const compact = !modal && !size.expanded && !reduced
  const [entering, setEntering] = useState(!!slideIn && compact)
  // Give an approved close the priority of the click. Route transitions
  // can take longer than a frame, especially when the list is expensive.
  const [closing, setClosing] = useState(false)
  useImperativeHandle(beginClose, () => () => { if (compact) setClosing(true) }, [compact])
  // A quick return to the same record can reclaim the exiting panel.
  useLayoutEffect(() => { if (present) setClosing(false) }, [present])
  // Start the slide on the first frame the browser can paint. Starting its
  // clock at render time can spend the whole duration mounting the fields.
  useLayoutEffect(() => {
    if (pending || !entering) return
    if (!compact || closing || !present) return setEntering(false)
    const slide = panel.current!.animate([{ transform: 'translateX(100%)' }, { transform: 'translateX(0)' }], {
      duration: 180, easing: 'ease-out',
    })
    // Closing or expanding during entry cancels the animation and rejects
    // its completion promise. Only a completed slide reserves the dock.
    void slide.finished.then(() => setEntering(false), () => {})
    return () => slide.cancel()
  }, [pending, entering, compact, closing, present])
  // Slide over the full list and reserve the dock width only at rest.
  // On exit the list fills the workspace before the panel starts moving.
  const overlay = compact && (entering || closing || !present)
  const offscreen = { x: '100%' }
  // During a gesture the grid fills the actual frame on every animation
  // frame. Button toggles reveal fixed-width columns without reflow.
  const contentWidth = Math.max(0, width - panelInset)
  const frameStyle = {
    ...(modal ? { width: contentWidth, height: layout.modalHeight - 10 } : { width, paddingInline: workspaceSideInset }),
    ...(overlay && { marginInlineStart: -width, zIndex: 10 }),
    '--card-content-width': gesture ? '100%' : contentWidth + 'px',
  }
  const transition = gesture ? '' : 'motion-safe:transition-[width,height] motion-safe:duration-200 motion-safe:ease-out'
  return (
    <Resizable axis="x" width={drag?.pointer ?? width} height={0} minConstraints={[minWidth, 0]}
      maxConstraints={[maxWidth, 0]} resizeHandles={['w']} transformScale={scale}
      onResizeStart={() => {
        snapAnimation.current?.cancel()
        snapAnimation.current = null
        setGesture({ pointer: width })
      }}
      onResize={(_, { size }) => resize(size.width)}
      onResizeStop={(_, { size }) => release(size.width)}
      handle={<div role="separator" aria-controls={panelId} aria-label={resizeLabel} aria-orientation="vertical"
        aria-valuenow={columns} aria-valuemin={1} aria-valuemax={maximum} aria-disabled={maximum === 1}
        tabIndex={maximum > 1 ? 0 : -1} onKeyDown={keyboard} onDoubleClick={() => size.select(1)}
        className={'absolute inset-y-0 z-10 w-2 touch-none focus-visible:outline-accent ' +
          (modal ? '-start-2.5 ' : '-start-0.5 ') + (maximum > 1 ? 'cursor-col-resize' : 'pointer-events-none')} />}>
      <motion.section ref={panel} id={panelId} hidden={pending || hidden} aria-label={modal ? undefined : label}
        data-record-panel={modal || pending ? undefined : ''} data-card-columns={columns} inert={closing || !present}
        initial={false}
        animate={closing ? offscreen : { x: 0 }} exit={compact ? offscreen : undefined}
        transition={{ duration: 0.18, ease: 'easeOut' }}
        style={frameStyle}
        className={'relative min-h-0 max-w-full ' + transition +
          (modal ? '' : ' ms-auto h-full shrink-0 bg-page py-1.25 shadow-lg ring-1 ring-divider')}>
        <CardSizingContext.Provider value={controls}>
          <CardColumnsContext.Provider value={columns}>{children}</CardColumnsContext.Provider>
        </CardSizingContext.Provider>
      </motion.section>
    </Resizable>
  )
}

// Keep the current editor and its write queue mounted. A child panel
// belongs next to the list, outside the parent canvas and any modal trap.
const PanelSlot = createContext<((panel: ReactNode) => void) | null>(null)

// A covered route must retain its subscriptions, private draft and scroll
// containers. Only the most recent panel stays visible behind a dialog.
export const CardVisibility = createContext<'foreground' | 'background' | 'hidden'>('foreground')

export function NestedPanel({ children }: { children: ReactNode }) {
  const show = useContext(PanelSlot)
  useLayoutEffect(() => {
    if (!show) return
    show(children)
    return () => show(null)
  }, [show, children])
  return show ? null : children
}

// The gallery supplies its comparison controls separately from the record.
export function RecordCard({ controls, settings, canvas, close, ...panel }: PanelProps & {
  controls?: ReactNode
  settings?: 'open' | 'closed'
  canvas?: Ref<HTMLDivElement>
  close: () => void
}) {
  const [nested, show] = useState<ReactNode>()
  // A panel opened several dialogs deep still needs the workspace's dock.
  const dock = useContext(PanelSlot) ?? show
  const visibility = useContext(CardVisibility)
  const hidden = !!nested || visibility === 'hidden' || visibility === 'background' && panel.layout.modal
  const contents = <>
    <CardPanel {...panel} hidden={hidden}>
      <CardCanvas ref={canvas} settings={settings}>{panel.children}</CardCanvas>
    </CardPanel>
    {controls}
  </>
  return <>
    <PanelSlot value={dock}>
      <CardVisibility value={hidden ? 'hidden' : visibility}>
        {panel.layout.modal
          ? <Modal title={panel.label} variant="card" open={!hidden} keepMounted initialFocus="dialog" onClose={close}>
            {contents}
          </Modal>
          : contents}
      </CardVisibility>
    </PanelSlot>
    {nested}
  </>
}

export function CardCanvas({ ref, children, settings }: {
  ref?: Ref<HTMLDivElement>; children: ReactNode; settings?: 'open' | 'closed'
}) {
  return <div data-card-canvas="" ref={ref} data-settings={settings} className="@container group/card relative flex size-full min-h-0 flex-col overflow-clip"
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
  // The card grid owns tile width. Grow the field frame inside its existing
  // margins, leaving the value and the detached actions to share that space.
  return <div inert={inert} className="flex min-w-0 [&>[data-field-layout=tile]]:grow">
    <FieldSet layout={layout === 'tile' ? 'tile' : 'linear'} usage="card">{children}</FieldSet>
  </div>
}

export function CardTitleControl({ control, value, onChange }: {
  control: FieldControl; value: string; onChange: (value: string) => void
}) {
  return <TextareaControl {...control} appearance={{ ...control.appearance, fontSize: 'lg' }}
    autoRows={2} placeholder={control.label} value={value} onValueChange={text => onChange(text.replace(/[\r\n]+/g, ' '))} />
}

export function CardHeaderButton({ dark, label, icon, onClick, pending, tone = 'content' }: {
  dark: boolean; label: string; icon: ReactNode; onClick?: () => void; pending?: boolean; tone?: 'content' | 'danger'
}) {
  const appearance = { ...defaultAppearance, dark, size: 'sm', fontSize: 'sm', variant: 'ghost', tone } as const
  return <Hint content={label} placement={{ side: 'bottom' }} trigger={
    <ButtonControl label={label} appearance={appearance} iconOnly leading={icon} focusableWhenDisabled disabled={!onClick || pending}
      className={pending && onClick ? 'data-disabled:opacity-100!' : undefined} onClick={onClick} />
  } />
}

export function CardToolbar({ layout, t, dark, pending, disableZoom, nested, previous, next, close, children, timing, zoomLabels, closeLabel, singleRow }: {
  layout: CardLayout
  t: FrameLabels
  dark: boolean
  pending?: boolean
  disableZoom?: boolean
  nested?: boolean
  previous?: () => void
  next?: () => void
  close?: () => void
  children: ReactNode
  singleRow?: boolean
  timing?: (compact: boolean) => ReactNode
  zoomLabels?: { expand: string; collapse: string }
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
  const group = singleRow ? 'flex min-w-0 flex-1 items-center justify-end' : 'flex flex-wrap items-center justify-end'
  const actions = singleRow ? group : group + ' ms-auto max-w-full'
  const expanded = useContext(CardColumnsContext) > 1
  const toggle = useContext(CardSizingContext)?.toggle
  const zoom = <CardSizeMenu t={t} dark={dark} disabled={disableZoom || pending}>
    <CardHeaderButton dark={dark} pending={pending}
      label={expanded ? zoomLabels?.collapse ?? t('restoreCard') : zoomLabels?.expand ?? t('expandCard')}
      icon={expanded ? <IconLayoutSidebarRightCollapse /> : <IconLayoutSidebarRightExpand />} onClick={disableZoom ? undefined : toggle} />
  </CardSizeMenu>
  const navigation = nested ? !layout.modal &&
    <CardHeaderButton dark={dark} pending={pending} label={t('back')} icon={<IconArrowLeft />} onClick={close} /> : <>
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
      <div className={singleRow ? 'flex items-center' : 'flex flex-wrap items-center'} style={{ gap: layout.buttonGap, minHeight: layout.headerHeight }}>
        <div className="flex items-center" style={{ gap: layout.buttonGap }}>
          {nested || layout.navigationFirst ? <>{navigation}{zoom}</> : <>{zoom}{navigation}</>}
        </div>
        {!layout.scheduleBelow && extra}
        <div className={actions} style={{ gap: layout.buttonGap }}>
          <div role="group" aria-label={t('actionSlot')} className={group}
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
