import { useImperativeHandle, useLayoutEffect, useRef, type Ref, type RefObject } from 'react'
import { editor, languages }  from 'monaco-editor/editor/editor.api.js'
import { expressionInsertion, type ExpressionItem } from './expression'
import 'monaco-editor/editor/contrib/suggest/browser/suggestController.js'
import 'monaco-editor/editor/contrib/snippet/browser/snippetController2.js'
import 'monaco-editor/editor/contrib/wordOperations/browser/wordOperations.js'
import EditorWorker from 'monaco-editor/editor/editor.worker.js?worker'

globalThis.MonacoEnvironment ??= { getWorker: () => new EditorWorker() }

export type MonacoDraft = {
  model: editor.ITextModel
  view: editor.ICodeEditorViewState | null
}

type Props = {
  ref: Ref<{ focus(): void }>
  inputId?: string
  draft?: RefObject<MonacoDraft | null>
  onReady?: (editor: editor.IStandaloneCodeEditor | null) => void
  label: string
  value: string
  singleLine?: boolean
  code?: { language: string; dark: boolean }
  expressionItems?: readonly ExpressionItem[]
  disabled?: boolean
  onChange: (value: string) => void
}

// Monaco measures glyphs and caret positions in pixels. Read the actual
// inherited Tailwind metrics, including browser zoom and the Nunito Sans axis.
function metrics(host: HTMLElement) {
  const css = getComputedStyle(host)
  return {
    fontFamily: css.fontFamily, fontSize: parseFloat(css.fontSize), fontWeight: css.fontWeight,
    fontVariations: css.fontVariationSettings, fontLigatures: css.fontFeatureSettings, letterSpacing: parseFloat(css.letterSpacing) || 0,
    lineHeight: host.clientHeight,
  }
}

function flatten(text: string) {
  return text.replace(/\r\n|[\r\n\u2028\u2029]/g, ' ')
}

export default function MonacoEditor({ ref, inputId, draft, onReady, label, value, singleLine, code, expressionItems, disabled, onChange }: Props) {
  const text = singleLine ? flatten(value) : value
  const wordWrap = singleLine ? 'off' : 'on'
  const ruler = useRef<HTMLDivElement>(null)
  const host = useRef<HTMLDivElement>(null)
  const instance = useRef<editor.IStandaloneCodeEditor | null>(null)
  const change = useRef(onChange)
  const syncing = useRef(false)
  const suggestions = useRef(expressionItems)
  suggestions.current = expressionItems
  useImperativeHandle(ref, () => ({ focus: () => instance.current?.focus() }), [])

  useLayoutEffect(() => {
    const element = host.current!
    const measure = ruler.current!
    // A caller-owned draft can outlive the editor when a filter switches
    // to its combobox. Ordinary inputs use Monaco's own model lifetime.
    const retained = draft && (draft.current ??= { model: editor.createModel(text, 'plaintext'), view: null })
    const control = editor.create(element, {
      ...(retained ? { model: retained.model } : { value: text, language: code?.language ?? 'plaintext' }),
      ariaLabel: label,
      readOnly: disabled, tabIndex: disabled ? -1 : 0, tabFocusMode: true, editContext: false,
      minimap: { enabled: false }, lineNumbers: code ? 'on' : 'off', glyphMargin: false, folding: false,
      lineDecorationsWidth: 0, lineNumbersMinChars: code ? 3 : 0, overviewRulerLanes: 0,
      overviewRulerBorder: false, hideCursorInOverviewRuler: true, renderLineHighlight: 'none', cursorWidth: 1,
      scrollbar: {
        vertical: 'hidden', horizontal: 'hidden', verticalScrollbarSize: 0, horizontalScrollbarSize: 0,
        handleMouseWheel: false, useShadows: false,
      },
      disableLayerHinting: true, wordWrap, wordWrapIndicator: false, wrappingStrategy: 'advanced', wrappingIndent: 'none',
      scrollBeyondLastLine: false, scrollBeyondLastColumn: 0,
      guides: { indentation: false }, renderWhitespace: 'none', contextmenu: false,
      ...(expressionItems && { fixedOverflowWidgets: true, overflowWidgetsDomNode: document.body }),
      quickSuggestions: expressionItems ? { other: true, comments: false, strings: false } : false, wordBasedSuggestions: 'off', occurrencesHighlight: 'off',
      selectionHighlight: false, links: false, dragAndDrop: false, multiCursorLimit: 1,
      ...metrics(measure),
    })
    if (retained?.view) control.restoreViewState(retained.view)
    instance.current = control
    const completion = expressionItems && languages.registerCompletionItemProvider('plaintext', {
      triggerCharacters: ['{', '.'],
      provideCompletionItems(model, position) {
        if (model !== control.getModel() || !suggestions.current || control.getRawOptions().readOnly) return { suggestions: [] }
        const source = model.getValue()
        const offset = model.getOffsetAt(position)
        const before = source.slice(0, offset)
        // Ignore quoted literals and completed field references.
        const tail = before.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '')
        if (/['"]/.test(tail)) return { suggestions: [] }
        const field = /\{([a-zA-Z0-9_.]*)$/.exec(before)
        const word = /[a-zA-Z_][a-zA-Z0-9_]*$/.exec(before)
        const start = offset - (field?.[0].length ?? word?.[0].length ?? 0)
        const after = source.slice(offset)
        const end = offset + (field ? (/^[a-zA-Z0-9_.]*\}?/.exec(after)?.[0].length ?? 0) : (/^[a-zA-Z0-9_]*/.exec(after)?.[0].length ?? 0))
        const from = model.getPositionAt(start), to = model.getPositionAt(end)
        const range = { startLineNumber: from.lineNumber, startColumn: from.column, endLineNumber: to.lineNumber, endColumn: to.column }
        const entries: languages.CompletionItem[] = []
        function visit(items: readonly ExpressionItem[]) {
          for (const item of items) {
            if (item.kind === 'group') { visit(item.items); continue }
            if (field ? item.kind !== 'field' : item.kind !== 'function') continue
            const edit = expressionInsertion(source, start, end, item)
            const insertText = item.kind === 'function'
              ? edit.text.slice(0, edit.caret - start) + '$0' + edit.text.slice(edit.caret - start)
              : edit.text
            entries.push({ label: item.key, detail: item.kind === 'function' ? item.signature : item.qualifiedLabel ?? item.label,
              documentation: item.kind === 'function' ? item.description : undefined,
              kind: item.kind === 'function' ? languages.CompletionItemKind.Function : languages.CompletionItemKind.Field,
              filterText: field ? '{' + item.key : item.key, range, insertText,
              ...(item.kind === 'function' && { insertTextRules: languages.CompletionItemInsertTextRule.InsertAsSnippet }) })
          }
        }
        visit(suggestions.current)
        return { suggestions: entries }
      },
    })
    // Monaco reports visual lines, including soft wraps. Measure one line
    // separately so resizing the editor never changes its own font metrics.
    const fit = () => element.style.setProperty('--editor-height', `${control.getContentHeight()}px`)
    const content = control.onDidContentSizeChange(fit)
    fit()
    // Layout can wrap the text and change the observed height. Finish the
    // observer delivery before updating the editor and its parent group.
    let layoutFrame: number | undefined
    const resize = new ResizeObserver(() => {
      if (layoutFrame !== undefined) return
      layoutFrame = requestAnimationFrame(() => {
        layoutFrame = undefined
        control.updateOptions(metrics(measure))
        control.layout()
        fit()
      })
    })
    resize.observe(measure)
    resize.observe(element)
    const listener = control.onDidChangeModelContent(() => {
      if (!syncing.current) change.current(control.getValue())
    })
    void document.fonts.ready.then(() => {
      if (instance.current === control) editor.remeasureFonts()
    })
    return () => {
      resize.disconnect()
      if (layoutFrame !== undefined) cancelAnimationFrame(layoutFrame)
      completion?.dispose()
      content.dispose()
      listener.dispose()
      if (retained) {
        control.pushUndoStop()
        retained.view = control.saveViewState()
      }
      control.dispose()
      instance.current = null
    }
  }, [draft])

  useLayoutEffect(() => {
    // Monaco exposes ariaLabel, but has no option for a native label id.
    const textarea = host.current?.querySelector('textarea')
    if (!textarea || !inputId) return
    textarea.id = inputId
    return () => textarea.removeAttribute('id')
  }, [inputId, draft])

  useLayoutEffect(() => {
    onReady?.(instance.current)
    return () => onReady?.(null)
  }, [onReady])

  const dark = code?.dark
  useLayoutEffect(() => {
    if (dark != null) editor.setTheme(dark ? 'vs-dark' : 'vs')
  }, [dark])

  useLayoutEffect(() => {
    change.current = onChange
    const control = instance.current!
    control.updateOptions({ ...metrics(ruler.current!), wordWrap, ariaLabel: label, readOnly: !!disabled, tabIndex: disabled ? -1 : 0 })
    if (code) {
      const model = control.getModel()
      if (model && model.getLanguageId() !== code.language) editor.setModelLanguage(model, code.language)
    }
    if (control.getValue() !== text) {
      syncing.current = true
      try { control.setValue(text) } finally { syncing.current = false }
    }
  })

  return (
    <>
      <div ref={ruler} aria-hidden className="pointer-events-none invisible absolute inset-x-0 top-0 h-lh" />
      <div ref={host}
        className="relative h-(--editor-height) min-h-lh [&_.monaco-editor]:bg-transparent! [&_.monaco-editor-background]:bg-transparent!
        [&_.monaco-editor]:text-inherit! [&_.mtk1]:text-[color:var(--color-syntax,inherit)]! [&_.cursor]:text-inherit! [&_.cursor]:bg-current!
        [&_.monaco-editor]:outline-none! [&_textarea]:outline-none! [&_textarea]:bg-transparent!"
        onKeyDownCapture={event => {
          if (event.nativeEvent.isComposing) return
          if (event.key === 'Tab') event.stopPropagation()
          if (singleLine && event.key === 'Enter') {
            event.preventDefault()
            event.stopPropagation()
          }
        }}
        onPasteCapture={event => {
          if (!singleLine || disabled) return
          const control = instance.current!
          const range = control.getSelection()
          const raw = event.clipboardData.getData('text/plain')
          if (!range || raw === flatten(raw)) return
          event.preventDefault()
          event.stopPropagation()
          control.pushUndoStop()
          control.executeEdits('paste', [{ range, text: flatten(raw) }])
          control.pushUndoStop()
        }} />
    </>
  )
}
