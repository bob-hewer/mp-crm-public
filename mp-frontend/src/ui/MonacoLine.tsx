import { useImperativeHandle, useLayoutEffect, useRef, type Ref } from 'react'
import { editor } from 'monaco-editor/editor/editor.api.js'
import EditorWorker from 'monaco-editor/editor/editor.worker.js?worker'

globalThis.MonacoEnvironment ??= { getWorker: () => new EditorWorker() }

type Props = {
  ref: Ref<{ focus(): void }>
  label: string
  value: string
  disabled?: boolean
  onChange: (value: string) => void
}

function singleLine(text: string) {
  return text.replace(/\r\n|[\r\n\u2028\u2029]/g, ' ')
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

export default function MonacoLine({ ref, label, value, disabled, onChange }: Props) {
  const host = useRef<HTMLDivElement>(null)
  const instance = useRef<editor.IStandaloneCodeEditor | null>(null)
  const change = useRef(onChange)
  const syncing = useRef(false)
  useImperativeHandle(ref, () => ({ focus: () => instance.current?.focus() }), [])

  useLayoutEffect(() => {
    const element = host.current!
    const line = editor.create(element, {
      value: singleLine(value), language: 'plaintext', ariaLabel: label,
      readOnly: disabled, tabIndex: disabled ? -1 : 0, tabFocusMode: true, editContext: false,
      minimap: { enabled: false }, lineNumbers: 'off', glyphMargin: false, folding: false,
      lineDecorationsWidth: 0, lineNumbersMinChars: 0, overviewRulerLanes: 0,
      overviewRulerBorder: false, hideCursorInOverviewRuler: true, renderLineHighlight: 'none', cursorWidth: 1,
      scrollbar: { vertical: 'hidden', horizontal: 'hidden', handleMouseWheel: false, useShadows: false },
      disableLayerHinting: true, wordWrap: 'off', scrollBeyondLastLine: false, scrollBeyondLastColumn: 0,
      guides: { indentation: false }, renderWhitespace: 'none', contextmenu: false,
      quickSuggestions: false, wordBasedSuggestions: 'off', occurrencesHighlight: 'off',
      selectionHighlight: false, links: false, dragAndDrop: false, multiCursorLimit: 1,
      ...metrics(element),
    })
    instance.current = line
    const resize = new ResizeObserver(() => {
      line.updateOptions(metrics(element))
      line.layout()
    })
    resize.observe(element)
    const listener = line.onDidChangeModelContent(() => {
      if (syncing.current) return
      const raw = line.getValue()
      const next = singleLine(raw)
      if (next !== raw) {
        line.setValue(next)
        return
      }
      change.current(next)
    })
    void document.fonts.ready.then(() => {
      if (instance.current === line) editor.remeasureFonts()
    })
    return () => {
      resize.disconnect()
      listener.dispose()
      line.dispose()
      instance.current = null
    }
  }, [])

  useLayoutEffect(() => {
    change.current = onChange
    const line = instance.current!
    line.updateOptions({ ...metrics(host.current!), ariaLabel: label, readOnly: !!disabled, tabIndex: disabled ? -1 : 0 })
    const next = singleLine(value)
    if (line.getValue() !== next) {
      syncing.current = true
      try { line.setValue(next) } finally { syncing.current = false }
    }
  })

  return (
    <div ref={host}
      className="absolute inset-0 [&_.monaco-editor]:bg-transparent! [&_.monaco-editor-background]:bg-transparent!
        [&_.monaco-editor]:text-inherit! [&_.mtk1]:text-inherit! [&_.cursor]:text-inherit! [&_.cursor]:bg-current!
        [&_.monaco-editor]:outline-none! [&_textarea]:outline-none! [&_textarea]:bg-transparent!"
      onKeyDownCapture={event => {
        if (event.nativeEvent.isComposing) return
        if (event.key === 'Enter' || event.key === 'Tab') {
          event.stopPropagation()
          if (event.key === 'Enter') event.preventDefault()
        }
      }}
      onPasteCapture={event => {
        if (disabled) return
        const line = instance.current!
        const range = line.getSelection()
        const text = event.clipboardData.getData('text/plain')
        if (!range || !text) return
        event.preventDefault()
        event.stopPropagation()
        line.pushUndoStop()
        line.executeEdits('paste', [{ range, text: singleLine(text) }])
        line.pushUndoStop()
      }} />
  )
}
