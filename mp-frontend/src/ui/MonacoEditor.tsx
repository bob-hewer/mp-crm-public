import { useImperativeHandle, useLayoutEffect, useRef, type Ref } from 'react'
import { editor } from 'monaco-editor/editor/editor.api.js'
import 'monaco-editor/editor/contrib/wordOperations/browser/wordOperations.js'
import EditorWorker from 'monaco-editor/editor/editor.worker.js?worker'

globalThis.MonacoEnvironment ??= { getWorker: () => new EditorWorker() }

type Draft = {
  model: editor.ITextModel
  view: editor.ICodeEditorViewState | null
}

type Props = {
  ref: Ref<{ focus(): void }>
  inputId?: string
  draftKey?: string
  onReady?: (editor: editor.IStandaloneCodeEditor | null) => void
  label: string
  value: string
  singleLine?: boolean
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

export default function MonacoEditor({ ref, inputId, draftKey, onReady, label, value, singleLine, disabled, onChange }: Props) {
  const text = singleLine ? flatten(value) : value
  const wordWrap = singleLine ? 'off' : 'on'
  const ruler = useRef<HTMLDivElement>(null)
  const host = useRef<HTMLDivElement>(null)
  const instance = useRef<editor.IStandaloneCodeEditor | null>(null)
  const drafts = useRef(new Map<string | undefined, Draft>())
  const change = useRef(onChange)
  const syncing = useRef(false)
  useImperativeHandle(ref, () => ({ focus: () => instance.current?.focus() }), [])

  useLayoutEffect(() => {
    const element = host.current!
    const measure = ruler.current!
    const control = editor.create(element, {
      // An implicit Monaco model would be disposed on the first switch.
      model: null, ariaLabel: label,
      readOnly: disabled, tabIndex: disabled ? -1 : 0, tabFocusMode: true, editContext: false,
      minimap: { enabled: false }, lineNumbers: 'off', glyphMargin: false, folding: false,
      lineDecorationsWidth: 0, lineNumbersMinChars: 0, overviewRulerLanes: 0,
      overviewRulerBorder: false, hideCursorInOverviewRuler: true, renderLineHighlight: 'none', cursorWidth: 1,
      scrollbar: {
        vertical: 'hidden', horizontal: 'hidden', verticalScrollbarSize: 0, horizontalScrollbarSize: 0,
        handleMouseWheel: false, useShadows: false,
      },
      disableLayerHinting: true, wordWrap, wordWrapIndicator: false, wrappingStrategy: 'advanced', wrappingIndent: 'none',
      scrollBeyondLastLine: false, scrollBeyondLastColumn: 0,
      guides: { indentation: false }, renderWhitespace: 'none', contextmenu: false,
      quickSuggestions: false, wordBasedSuggestions: 'off', occurrencesHighlight: 'off',
      selectionHighlight: false, links: false, dragAndDrop: false, multiCursorLimit: 1,
      ...metrics(measure),
    })
    instance.current = control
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
      content.dispose()
      listener.dispose()
      control.dispose()
      for (const draft of drafts.current.values()) draft.model.dispose()
      drafts.current.clear()
      instance.current = null
    }
  }, [])

  useLayoutEffect(() => {
    const control = instance.current!
    let draft = drafts.current.get(draftKey)
    if (!draft) {
      draft = { model: editor.createModel(text, 'plaintext'), view: null }
      drafts.current.set(draftKey, draft)
    }
    const switching = control.getModel() !== null
    control.setModel(draft.model)
    if (draft.view) control.restoreViewState(draft.view)
    else if (switching) control.setPosition(draft.model.getFullModelRange().getEndPosition())
    return () => {
      if (instance.current !== control) return
      control.pushUndoStop()
      draft.view = control.saveViewState()
    }
  }, [draftKey])

  useLayoutEffect(() => {
    // Monaco recreates its textarea on each model switch. It exposes its
    // accessible name via ariaLabel, but has no option for a native label id.
    const textarea = host.current?.querySelector('textarea')
    if (!textarea || !inputId) return
    textarea.id = inputId
    return () => textarea.removeAttribute('id')
  }, [inputId, draftKey])

  useLayoutEffect(() => {
    onReady?.(instance.current)
    return () => onReady?.(null)
  }, [onReady])

  useLayoutEffect(() => {
    change.current = onChange
    const control = instance.current!
    control.updateOptions({ ...metrics(ruler.current!), wordWrap, ariaLabel: label, readOnly: !!disabled, tabIndex: disabled ? -1 : 0 })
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
