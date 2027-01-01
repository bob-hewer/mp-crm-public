import { Button } from '@base-ui/react/button'
import { Field } from '@base-ui/react/field'
import { IconAlertTriangle, IconCheck, IconCopy, IconExclamationCircle, IconInfoCircle } from '@tabler/icons-react'
import { useContext, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { Hint } from './Hint'
import { FieldPanels, FieldContent, useFieldPresentation, type FieldCopyLabels } from './field-presentation'

type HelpProps = {
  description?: string
  issue?: string
  warning?: string
  beside?: RefObject<HTMLElement | null>
}

function useExplanation(anchor: RefObject<HTMLElement | null>, message?: string) {
  const button = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const group = useContext(FieldPanels)
  const update = group?.update
  const [focus, setFocus] = useState(false)
  const [hover, setHover] = useState(false)
  const [touch, setTouch] = useState(false)
  const [dismissed, dismiss] = useState(false)
  useLayoutEffect(() => {
    if (!message || !button.current) return
    // Entry forms portal the button after Submit. Observe both the field
    // around its inline anchor and the independent portalled action.
    const action = button.current
    const field = (anchor.current ?? action).closest<HTMLElement>('[data-field-type]') ?? action
    const targets = field.contains(action) ? [field] : [field, action]
    const inside = (node: Node | null) => targets.some(target => target.contains(node))
    const doc = field.ownerDocument
    update?.(count => count + 1)
    dismiss(false)
    setFocus(inside(doc.activeElement))
    setHover(targets.some(target => target.matches(':hover')))
    setTouch(false)
    function enter() { setHover(true); dismiss(false) }
    function leave(event: MouseEvent) { setHover(!!panel.current?.contains(event.relatedTarget as Node | null)) }
    function activate() { setFocus(true); dismiss(false) }
    function blur(event: FocusEvent) { setFocus(inside(event.relatedTarget as Node | null)) }
    function press(event: PointerEvent) {
      if (panel.current?.contains(event.target as Node)) return
      const pressed = inside(event.target as Node)
      setTouch(pressed && event.pointerType === 'touch')
      if (pressed) dismiss(false)
    }
    function escape(event: KeyboardEvent) { if (event.key === 'Escape' && !event.isComposing) dismiss(true) }
    for (const target of targets) {
      target.addEventListener('mouseenter', enter)
      target.addEventListener('mouseleave', leave)
      target.addEventListener('focusin', activate)
      target.addEventListener('focusout', blur)
    }
    doc.addEventListener('pointerdown', press, true)
    doc.addEventListener('keydown', escape, true)
    return () => {
      update?.(count => count - 1)
      for (const target of targets) {
        target.removeEventListener('mouseenter', enter)
        target.removeEventListener('mouseleave', leave)
        target.removeEventListener('focusin', activate)
        target.removeEventListener('focusout', blur)
      }
      doc.removeEventListener('pointerdown', press, true)
      doc.removeEventListener('keydown', escape, true)
    }
  }, [anchor, message, update])
  return { button, panel, setHover, open: !dismissed && ((group?.count ?? 1) === 1 || focus || hover || touch) }
}

function useHelpActivation(gap: RefObject<HTMLElement | null>, button: RefObject<HTMLElement | null>,
  panel: RefObject<HTMLElement | null>, content: string | undefined, showOnFocus: boolean) {
  const [activation, activate] = useState<'pointer' | 'keyboard' | 'focus'>()
  useLayoutEffect(() => {
    activate(undefined)
    const anchor = gap.current ?? button.current
    if (!content || !anchor) return
    const field = anchor.closest<HTMLElement>('[data-field-type]') ?? button.current ?? anchor
    // Tapped text inputs can match :focus-visible. Only keyboard navigation
    // opens help automatically. Shift+F1 also enables panel scrolling.
    let pointing = false
    function press() { pointing = true }
    function reset() { pointing = false }
    function focus(event: FocusEvent) {
      const target = event.target as HTMLElement
      if (!showOnFocus || pointing || target.closest('[data-field-type]') !== field || target.closest('[data-field-view]')) return
      if (target.matches(':focus-visible')) activate('focus')
    }
    function shortcut(event: KeyboardEvent) {
      if (event.key !== 'F1' || !event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return
      event.preventDefault()
      event.stopPropagation()
      activate('keyboard')
    }
    function leave() { activate(current => current === 'pointer' ? current : undefined) }
    field.addEventListener('pointerdown', press, true)
    field.addEventListener('pointercancel', reset, true)
    field.addEventListener('click', reset, true)
    field.addEventListener('focusin', focus)
    field.addEventListener('keydown', shortcut)
    field.addEventListener('focusout', leave)
    return () => {
      field.removeEventListener('pointerdown', press, true)
      field.removeEventListener('pointercancel', reset, true)
      field.removeEventListener('click', reset, true)
      field.removeEventListener('focusin', focus)
      field.removeEventListener('keydown', shortcut)
      field.removeEventListener('focusout', leave)
    }
  }, [button, content, gap, showOnFocus])
  useEffect(() => {
    if (!activation) return
    const action = button.current
    function outside(event: PointerEvent) {
      if (!action?.contains(event.target as Node) && !panel.current?.contains(event.target as Node)) activate(undefined)
    }
    function navigate(event: KeyboardEvent) {
      if (event.key === 'Escape' && !event.isComposing) {
        event.preventDefault()
        event.stopPropagation()
        activate(undefined)
        return
      }
      // Moving focus into the portal would commit a pending card edit.
      const popup = panel.current
      if (activation !== 'keyboard' || !popup || popup.scrollHeight <= popup.clientHeight ||
          event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return
      const step = popup.clientHeight * 0.9
      if (event.key === 'PageUp') popup.scrollTop -= step
      else if (event.key === 'PageDown') popup.scrollTop += step
      else if (event.key === 'Home') popup.scrollTop = 0
      else if (event.key === 'End') popup.scrollTop = popup.scrollHeight
      else return
      event.preventDefault()
      event.stopPropagation()
    }
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('keydown', navigate, true)
    return () => {
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('keydown', navigate, true)
    }
  }, [button, panel, activation])
  return { active: !!activation, toggle: () => activate(current => current === 'pointer' ? undefined : 'pointer') }
}

export function FieldHelp({ description, issue, warning, beside, side = 'inline-end', pinMessage = true, focusable }: HelpProps & {
  side?: 'inline-end' | 'bottom'
  pinMessage?: boolean
  focusable?: boolean
}) {
  const gap = useRef<HTMLSpanElement>(null)
  const { placeAction } = useFieldPresentation()
  const content = issue || warning || description
  const managed = pinMessage && !!(issue || warning)
  const { button, panel, setHover, open } = useExplanation(gap, managed ? content : undefined)
  const { active, toggle } = useHelpActivation(gap, button, panel, content, !!description && !managed && !focusable)
  if (!content) return null
  const tone = issue ? 'danger' : warning ? 'warning' : 'neutral'
  const Icon = issue ? IconExclamationCircle : warning ? IconAlertTriangle : IconInfoCircle
  const color = issue ? 'text-danger' : warning ? 'text-warning' : 'text-muted hover:text-content'
  const pinned = managed && open
  // Fit short errors between the caption and its icon. In linear rows
  // anchor them after the control, away from the value being corrected.
  const help = (
    <Hint immediate hoverable closeOnClick={false} content={content} tone={tone} managed={managed} pinned={pinned || active}
      popup={{
        ref: panel, className: 'max-h-[min(20rem,var(--available-height))] overflow-y-auto overscroll-contain',
        onMouseDown: event => event.preventDefault(),
        onMouseLeave: managed ? () => setHover(false) : undefined,
      }}
      placement={!pinned ? undefined : beside ? {
        anchor: beside, side, collisionAvoidance: { fallbackAxisSide: 'none' },
      } : {
        anchor: gap, align: 'end', sideOffset: ({ anchor }) => 2 - anchor.height,
      }}
      trigger={
        <Button ref={button} type="button" tabIndex={tone === 'neutral' && !focusable ? -1 : undefined}
          aria-keyshortcuts="Shift+F1"
          onPointerDown={event => {
            if (event.button !== 0) return
            event.preventDefault()
            if (!managed) toggle()
          }}
          onClick={event => event.stopPropagation()}
          data-field-view="" data-field-help={issue ? 'issue' : warning ? 'warning' : 'info'} aria-label={content}
          className={`inline-grid size-icon-sm shrink-0 cursor-default place-items-center rounded-full ${color}`}>
          <Icon aria-hidden className="size-icon-xs" />
        </Button>
      } />
  )
  return (
    <>
      {managed && !beside ? <span aria-hidden ref={gap} className="min-w-0 flex-1 self-stretch" /> :
        placeAction && <span hidden ref={gap} />}
      {placeAction ? placeAction('help', 'size-icon-sm', help) : help}
    </>
  )
}

// Base UI links the message to the control even while the tooltip is closed.
// Keep it out of the layout so errors cannot resize a row or tile.
export function FieldControlHelp(props: HelpProps) {
  const description = props.warning || props.description
  return (
    <>
      <FieldHelp {...props} />
      {props.issue ? (
        <Field.Error match role="alert" className="sr-only">{props.issue}</Field.Error>
      ) : description && (
        <Field.Description className="sr-only">{description}</Field.Description>
      )}
    </>
  )
}

// A compact choice without a clear button would otherwise lose the width
// of Copy on pointer-down, moving its arrow out from under the pointer.
export function useInlineCopy(value?: string, keepSpace = false) {
  const field = useContext(FieldContent)
  if (!value) return
  if (field?.copy) return <CopyFieldValue value={value} labels={field.copy} />
  if (keepSpace && field?.reserveCopy) return <span aria-hidden className="size-control-sm shrink-0" />
}

export function CopyFieldValue({ value, labels }: { value: string | File; labels: FieldCopyLabels }) {
  const [result, setResult] = useState<'copied' | 'failed'>()
  useEffect(() => {
    if (!result) return
    const timeout = window.setTimeout(() => setResult(undefined), 1800)
    return () => clearTimeout(timeout)
  }, [result])
  async function copy() {
    try {
      if (typeof value === 'string') await navigator.clipboard.writeText(value)
      else await navigator.clipboard.write([new ClipboardItem({ 'image/png': png(value) })])
      setResult('copied')
    } catch {
      setResult('failed')
    }
  }
  const Icon = result === 'copied' ? IconCheck : result === 'failed' ? IconExclamationCircle : IconCopy
  return (
    <Hint content={labels[result ?? 'copy']} closeOnClick={false} trigger={
      <Button type="button" data-field-view="" data-copy-field="" aria-label={labels.copy}
        onClick={copy} className={`relative inline-grid size-control-sm shrink-0 cursor-pointer place-items-center rounded-md
          field-idle:opacity-0 hover:bg-current/10 motion-safe:transition-colors ${result ? 'text-accent' : 'text-neutral-ink'}`}>
        <Icon aria-hidden className="size-icon-sm" />
        <span className="sr-only" role="status">{result && labels[result]}</span>
      </Button>
    } />
  )
}

// PNG is the shared image clipboard format. Decode only on explicit copy.
async function png(file: File) {
  if (file.type === 'image/png') return file
  const image = await createImageBitmap(file)
  const canvas = document.createElement('canvas')
  canvas.width = image.width
  canvas.height = image.height
  const context = canvas.getContext('2d')
  try {
    if (!context) throw new Error('Image conversion unavailable')
    context.drawImage(image, 0, 0)
  } finally {
    image.close()
  }
  return new Promise<Blob>((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(), 'image/png'))
}
