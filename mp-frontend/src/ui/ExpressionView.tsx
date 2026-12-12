import { Fragment, useEffectEvent, useLayoutEffect, useRef, useState, type MouseEvent } from 'react'
import type { editor } from 'monaco-editor/editor/editor.api.js'
import { Tag } from './Tag'
import { editorInset } from './control-size'
import { buttonTone } from './button-preview'
import { expressionTokens, type ExpressionItem, type ExpressionToken } from './expression'

type Editor = editor.IStandaloneCodeEditor
type Cursor = {
  caret: number | null | 'native'
  opened?: ExpressionToken
}

// Monaco owns editing, the clipboard and undo. A separate inline layout keeps
// the hidden source from contributing to line breaks alongside its replacement.
export function useExpressionView(
  control: Editor | null, source: string, items: readonly ExpressionItem[], dark: boolean,
) {
  const selecting = useRef(false)
  const [{ caret, opened }, setCursor] = useState<Cursor>({ caret: null })
  const tokens = caret === 'native' ? [] : expressionTokens(source, items, caret)
    .filter(token => !opened || token.end <= opened.start || token.start >= opened.end)

  function beginSelection(event: MouseEvent<HTMLDivElement>) {
    if (event.button !== 0) return
    // Keep the text runs under the pointer stable when pressing on them
    // blurs Monaco. The browser selects them until mouseup.
    const host = event.currentTarget
    selecting.current = true
    window.addEventListener('mouseup', release => {
      selecting.current = false
      if (!host.contains(release.target as Node)) setCursor({ caret: null })
    }, { once: true })
  }

  const syncCursor = useEffectEvent((editor: Editor) => {
    if (selecting.current && !editor.hasTextFocus()) return
    const selection = editor.getSelection()
    const model = editor.getModel()
    if (!editor.hasTextFocus() || !model) {
      setCursor({ caret: null })
    } else if (!selection?.isEmpty() || editor.inComposition) {
      setCursor({ caret: 'native' })
    } else {
      const offset = model.getOffsetAt(selection.getPosition())
      const contains = (token: ExpressionToken) => token.start < offset && offset <= token.end
      // Returning to a folded call opens its entire original text. While building
      // a new call, completed arguments can still fold independently.
      const entered = opened && contains(opened) ? opened : tokens.find(contains)
      setCursor({ caret: offset, opened: model.getValue() === source ? entered : undefined })
    }
  })

  useLayoutEffect(() => {
    if (!control) return
    const update = () => syncCursor(control)
    const listeners = [
      control.onDidFocusEditorText(update), control.onDidBlurEditorText(update),
      control.onDidChangeCursorSelection(update), control.onDidCompositionStart(update),
      control.onDidCompositionEnd(update),
    ]
    update()
    return () => listeners.forEach(item => item.dispose())
  }, [control])

  return control && caret !== 'native' && tokens.length > 0
    ? <FoldedSource beginSelection={beginSelection} control={control} source={source} tokens={tokens} caret={caret} dark={dark} />
    : null
}

function sourceOffset(node: Node | null, offset: number) {
  const element = node instanceof HTMLElement ? node : node?.parentElement
  const run = element?.closest<HTMLElement>('[data-source-start]')
  if (run) return Number(run.dataset.sourceStart) + offset
  const token = element?.closest<HTMLElement>('[data-token-end]')
  if (token) return Number(offset ? token.dataset.tokenEnd : token.dataset.tokenStart)
}

function FoldedSource({ control, source, tokens, caret, dark, beginSelection }: {
  beginSelection: (event: MouseEvent<HTMLDivElement>) => void
  control: Editor
  source: string
  tokens: ExpressionToken[]
  caret: number | null
  dark: boolean
}) {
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
    const range = window.getSelection()
    if (range && !range.isCollapsed && event.currentTarget.contains(range.anchorNode)
      && event.currentTarget.contains(range.focusNode)) {
      const start = sourceOffset(range.anchorNode, range.anchorOffset)
      const end = sourceOffset(range.focusNode, range.focusOffset)
      if (start !== undefined && end !== undefined) {
        range.removeAllRanges()
        edit(start, end)
        return
      }
    }
    const token = (event.target as HTMLElement).closest<HTMLElement>('[data-token-end]')
    const point = document.caretPositionFromPoint?.(event.clientX, event.clientY)
    edit(token ? Number(token.dataset.tokenEnd)
      : (point && sourceOffset(point.offsetNode, point.offset)) ?? source.length)
  }

  function text(start: number, end: number) {
    return start < end && <span data-source-start={start}>{source.slice(start, end)}</span>
  }
  function part(start: number, end: number) {
    if (caret === null || caret < start || caret > end) return text(start, end)
    return <>
      {text(start, caret)}
      <span className="relative"><span className="absolute inset-y-0 start-0 border-s border-current" /></span>
      {text(caret, end)}
    </>
  }

  return (
    <div aria-hidden className={`${editorInset} cursor-text whitespace-pre-wrap wrap-anywhere leading-(--spacing-control-sm)`}
      onMouseDown={beginSelection} onMouseUp={select}>
      {tokens.map(({ start, end, palette, label }, index) => (
        <Fragment key={start}>
          {part(tokens[index - 1]?.end ?? 0, start)}
          <span data-token-start={start} data-token-end={end} title={source.slice(start, end)}
            className="inline-flex h-control-sm max-w-full items-center align-top [&_span]:cursor-pointer">
            <Tag shape="badge" label={label}
              appearance={{ dark, variant: 'soft', tone: buttonTone(dark, palette), border: { line: 'solid' } }} />
          </span>
        </Fragment>
      ))}
      {part(tokens.at(-1)!.end, source.length)}
    </div>
  )
}
