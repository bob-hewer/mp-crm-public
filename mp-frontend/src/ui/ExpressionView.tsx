import { Fragment, useEffectEvent, useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import type { editor, IKeyboardEvent } from 'monaco-editor/editor/editor.api.js'
import { alignCaret, linePosition, type VisualPosition } from './expression-layout'
import { Hint } from './Hint'
import { Tag } from './Tag'
import { editorInset } from './control-size'
import { buttonTone } from './button-preview'
import { colorName } from './order-theme'
import {
  expressionPresentation, expressionShortcut,
  type ExpressionEdit, type ExpressionHighlight, type ExpressionItem, type ExpressionToken,
} from './expression'

type Editor = editor.IStandaloneCodeEditor
type Cursor = {
  caret: number | null | 'native'
  opened?: ExpressionToken
  editingEnd?: boolean
}

function syntaxClass(highlight: ExpressionHighlight, dark: boolean) {
  return `syntax-${colorName(buttonTone(dark, highlight.palette))}`
}

function sourceRange(model: editor.ITextModel, span: { start: number; end: number }) {
  const start = model.getPositionAt(span.start)
  const end = model.getPositionAt(span.end)
  return {
    startLineNumber: start.lineNumber, startColumn: start.column,
    endLineNumber: end.lineNumber, endColumn: end.column,
  }
}

export function applyExpressionEdit(control: Editor, change: ExpressionEdit) {
  const model = control.getModel()
  if (!model) return
  const range = sourceRange(model, change)
  control.pushUndoStop()
  control.executeEdits('expression', [{ range, text: change.text }])
  control.setPosition(model.getPositionAt(change.caret))
  control.pushUndoStop()
}

// Monaco owns editing, the clipboard and undo. A separate inline layout keeps
// the hidden source from contributing to line breaks alongside its replacement.
export function useExpressionView(
  control: Editor | null, source: string, items: readonly ExpressionItem[], dark: boolean, template = false,
) {
  const selecting = useRef(false)
  const insertedEnd = useRef<number | null>(null)
  const [{ caret, opened, editingEnd }, setCursor] = useState<Cursor>({ caret: null })
  const { tokens: candidates, highlights } = expressionPresentation(source, items, caret === 'native' ? null : caret, editingEnd, template)
  const tokens = caret === 'native' ? [] : candidates
    .filter(token => !opened || token.end <= opened.start || token.start >= opened.end)

  // Monaco paints the native source, including selections and IME. When tags
  // are visible, FoldedSource consumes the same ranges between the badges.
  useLayoutEffect(() => {
    const model = control?.getModel()
    if (!control || !model || tokens.length || !highlights.length) return
    const colors = control.createDecorationsCollection(highlights.map(highlight => ({
      range: sourceRange(model, highlight),
      options: { inlineClassName: syntaxClass(highlight, dark) },
    })))
    return () => colors.clear()
  }, [control, dark, highlights, tokens.length])

  function beginSelection(event: MouseEvent<HTMLDivElement>) {
    // Keep the text runs under the pointer stable when pressing on them
    // blurs Monaco. The drag endpoints must refer to the same projection.
    const host = event.currentTarget
    selecting.current = true
    window.addEventListener('mouseup', release => {
      selecting.current = false
      // Opening one of several badges can remove the target before mouseup
      // reaches window. The original propagation path still includes the host.
      if (!release.composedPath().includes(host)) setCursor({ caret: null })
    }, { once: true })
  }

  const syncCursor = useEffectEvent((editor: Editor, restoring = false) => {
    if (selecting.current && !editor.hasTextFocus()) return
    const selection = editor.getSelection()
    const model = editor.getModel()
    if (!editor.hasTextFocus() || !model) {
      setCursor({ caret: null })
    } else if (!selection?.isEmpty() || editor.inComposition) {
      setCursor({ caret: 'native' })
    } else {
      const offset = model.getOffsetAt(selection.getPosition())
      if (insertedEnd.current !== offset) insertedEnd.current = null
      const inside = (token: ExpressionToken) => token.start < offset && offset < token.end
      const unchanged = model.getValue() === source
      const entered = unchanged ? tokens.find(inside) : undefined
      // Blur can leave Monaco's saved position inside a now folded badge.
      // Restore a visible caret beside it without entering the hidden source.
      if (restoring && entered) {
        editor.setPosition(model.getPositionAt(entered.end))
        return
      }
      const editingEnd = insertedEnd.current === offset
      setCursor(previous => {
        // Monaco can report the same position again after a click. Keep the
        // explicitly opened source until the caret actually leaves it.
        const active = previous.opened
        const keep = unchanged && active && (inside(active) || (offset === active.end && previous.caret === offset))
        return { caret: offset, opened: keep ? active : entered, editingEnd }
      })
    }
  })

  const handleShortcut = useEffectEvent((editor: Editor, event: IKeyboardEvent) => {
    if (!event.ctrlKey || event.altKey || event.shiftKey || event.metaKey || event.browserEvent.isComposing) return
    if (!tokens.length || editor.inComposition || editor.getRawOptions().readOnly) return
    const selections = editor.getSelections()
    const model = editor.getModel()
    if (!model || selections?.length !== 1 || !selections[0].isEmpty()) return
    const offset = model.getOffsetAt(selections[0].getPosition())
    const action = expressionShortcut(tokens, offset, event.browserEvent.key)
    if (!action || model.getValue() !== source) return

    event.preventDefault()
    event.stopPropagation()
    if ('text' in action) applyExpressionEdit(editor, action)
    else editor.setPosition(model.getPositionAt(action.caret))
  })

  useLayoutEffect(() => {
    if (!control) return
    const update = () => syncCursor(control)
    const listeners = [
      control.onKeyDown(event => handleShortcut(control, event)),
      control.onDidChangeModelContent(event => {
        // Menu insertions also edit the model while focus is still in the menu.
        const change = event.changes[0]
        const fresh = !event.isFlush && !event.isUndoing && !event.isRedoing
        insertedEnd.current = fresh && change?.text ? change.rangeOffset + change.text.length : null
      }),
      control.onDidFocusEditorText(() => syncCursor(control, true)),
      control.onDidBlurEditorText(() => {
        insertedEnd.current = null
        update()
      }),
      control.onDidChangeCursorSelection(update), control.onDidCompositionStart(update),
      control.onDidCompositionEnd(update),
    ]
    update()
    return () => listeners.forEach(item => item.dispose())
  }, [control])

  return control && caret !== 'native' && tokens.length > 0
    ? <FoldedSource beginSelection={beginSelection} control={control} source={source} tokens={tokens} highlights={highlights} caret={caret} dark={dark}
        open={token => setCursor({ caret: token.end, opened: token })} />
    : null
}

// A badge represents a whole source range. Its caption never participates in
// browser text selection, so resolve both ends of a drag in source coordinates.
function pointerSpan(event: MouseEvent<HTMLDivElement>) {
  const token = (event.target as Element).closest<HTMLElement>('[data-token-start]')
  if (token) return { start: Number(token.dataset.tokenStart), end: Number(token.dataset.tokenEnd) }
  const point = linePosition(event.currentTarget, event.clientX, event.clientY)
  if (point) return { start: point.offset, end: point.offset, point }
}

function FoldedSource({ control, source, tokens, highlights, caret, dark, beginSelection, open }: {
  open: (token: ExpressionToken) => void
  beginSelection: (event: MouseEvent<HTMLDivElement>) => void
  control: Editor
  source: string
  tokens: ExpressionToken[]
  highlights: ExpressionHighlight[]
  caret: number | null
  dark: boolean
}) {
  const host = useRef<HTMLDivElement>(null)
  const anchor = useRef<ReturnType<typeof pointerSpan>>(undefined)
  const marker = useRef<HTMLSpanElement>(null)
  const [target, setTarget] = useState<VisualPosition>()

  useLayoutEffect(() => {
    const element = marker.current
    if (!element || !host.current || !target || target.offset !== caret) return
    const align = () => alignCaret(element, target.edge)
    align()
    const resize = new ResizeObserver(align)
    resize.observe(host.current)
    return () => {
      resize.disconnect()
      element.style.removeProperty('--caret-x')
      element.style.removeProperty('--caret-y')
    }
  }, [caret, target, source])

  const navigate = useEffectEvent((event: IKeyboardEvent) => {
    const key = event.browserEvent.key
    if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(key) || event.ctrlKey || event.shiftKey
      || event.altKey || event.metaKey || event.browserEvent.isComposing || control.inComposition) return
    const element = host.current
    const stroke = marker.current?.firstElementChild
    if (!element || !stroke || !control.getSelection()?.isEmpty() || control.getValue() !== source) return
    const cursor = stroke.getBoundingClientRect()
    const position = linePosition(element, cursor.left, cursor.top + cursor.height / 2, key)
    if (!position) return
    event.preventDefault()
    event.stopPropagation()
    setTarget(position)
    edit(position.offset)
  })

  useLayoutEffect(() => {
    const listener = control.onKeyDown(event => navigate(event))
    return () => listener.dispose()
  }, [control])

  function edit(start: number, end = start) {
    const model = control.getModel()
    if (!model) return
    const anchor = model.getPositionAt(start)
    const cursor = model.getPositionAt(end)
    control.setSelection({
      selectionStartLineNumber: anchor.lineNumber, selectionStartColumn: anchor.column,
      positionLineNumber: cursor.lineNumber, positionColumn: cursor.column,
    })
    control.focus()
  }

  function select(event: MouseEvent<HTMLDivElement>) {
    if (event.button !== 0) return
    const from = anchor.current
    anchor.current = undefined
    const to = pointerSpan(event)
    if (!from || !to) return
    const selection = window.getSelection()
    if (from.start !== to.start || from.end !== to.end) {
      selection?.removeAllRanges()
      if (from.end <= to.start) edit(from.start, to.end)
      else edit(from.end, to.start)
      return
    }
    if (to.point) {
      // Preserve the browser's word boundaries on a double click in a text run.
      const text = selection?.anchorNode
      const start = text?.parentElement?.dataset.sourceStart
      if (selection && !selection.isCollapsed && start !== undefined && selection.focusNode === text &&
        event.currentTarget.contains(text)) {
        const base = Number(start)
        const anchor = base + selection.anchorOffset
        const focus = base + selection.focusOffset
        selection.removeAllRanges()
        edit(anchor, focus)
        return
      }
      setTarget(to.point)
      edit(to.point.offset)
      return
    }
    const token = tokens.find(item => item.end === to.end)
    if (token) {
      edit(token.end)
      // The caret may already be here, so no selection event is guaranteed.
      open(token)
    }
  }

  // Runs are emitted in source order. Skip ranges consumed by a badge and
  // split a colored run at the caret without changing its source coordinates.
  let index = 0
  function text(start: number, end: number) {
    if (start >= end) return null
    const spans: ReactNode[] = []
    function append(to: number, highlight?: ExpressionHighlight) {
      if (start >= to) return
      const color = highlight && `${syntaxClass(highlight, dark)} text-(color:--color-syntax)`
      spans.push(<span key={start} data-source-start={start} className={`select-text ${color ?? ''}`}>{source.slice(start, to)}</span>)
      start = to
    }
    while (index < highlights.length && highlights[index].start < end) {
      const current = highlights[index]
      append(current.start)
      append(Math.min(current.end, end), current)
      if (current.end > end) break
      index++
    }
    append(end)
    return spans
  }
  function part(start: number, end: number) {
    if (caret === null || caret < start || caret > end) return text(start, end)
    return <>
      {text(start, caret)}
      <span ref={marker} className="relative"><span data-expression-caret className="pointer-events-none absolute
        inset-y-0 start-0 translate-x-(--caret-x) translate-y-(--caret-y) border-s border-current" /></span>
      {text(caret, end)}
    </>
  }

  return (
    <div ref={host} aria-hidden className={`${editorInset} cursor-text whitespace-pre-wrap wrap-anywhere leading-(--spacing-control-sm)`}
      onMouseDown={event => {
        if (event.button !== 0) return
        anchor.current = pointerSpan(event)
        beginSelection(event)
      }} onMouseUp={select}>
      {tokens.map(({ start, end, palette, label }, index) => (
        <Fragment key={start}>
          {part(tokens[index - 1]?.end ?? 0, start)}
          <Hint content={source.slice(start, end)} trigger={
            <span data-token-start={start} data-token-end={end}
              className="inline-flex h-control-sm max-w-full items-center align-top [&_span]:cursor-pointer">
              <Tag shape="badge" label={label}
                appearance={{ dark, variant: 'soft', tone: buttonTone(dark, palette), border: { line: 'solid' } }} />
            </span>
          } />
        </Fragment>
      ))}
      {part(tokens.at(-1)!.end, source.length)}
    </div>
  )
}
