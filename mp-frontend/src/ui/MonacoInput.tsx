import { lazy, Suspense, useRef, useState, type ReactNode } from 'react'
import type { editor as Monaco } from 'monaco-editor/editor/editor.api.js'
import { useEntryClass, InputFrame, type InputFrameProps } from './ActionControls'
import { editorInset, editorRowVariables } from './control-size'
import { useControlDisabled } from './ControlGroup'

const Editor = lazy(() => import('./MonacoEditor'))

type Props = InputFrameProps & {
  inputId?: string
  /** Controlled drafts retain their Monaco history until the input unmounts. */
  draftKey?: string
  onReady?: (editor: Monaco.IStandaloneCodeEditor | null) => void
  projection?: ReactNode
  singleLine?: boolean
  value?: string
  defaultValue?: string
  placeholder?: string
  onValueChange?: (text: string) => void
}

export function MonacoInput({
  label, inputId, draftKey, singleLine, projection, onReady, value, defaultValue = '', placeholder, onValueChange, ...frame
}: Props) {
  const [draft, setDraft] = useState(defaultValue)
  const editor = useRef<{ focus(): void }>(null)
  const width = useEntryClass()
  const disabled = useControlDisabled(frame.disabled)
  const text = value ?? draft
  const row = editorRowVariables(frame.appearance.size, frame.appearance.border.line !== 'solid')
  const layout = projection ? 'pointer-events-none absolute inset-x-0 top-0 opacity-0' : singleLine ? 'contents' : editorInset
  return (
    <InputFrame {...frame} disabled={disabled} grow={!singleLine} focus={() => editor.current?.focus()}>
      {/* The inert editor keeps its layout and undo history but leaves the accessibility tree. */}
      {disabled && <textarea className="sr-only" aria-label={label} value={text} disabled />}
      <div inert={disabled} style={row} className={`relative min-h-lh leading-[normal] overflow-hidden ${width}`}>
        {projection}
        <div className={layout}>
          <Suspense fallback={<span className="flex h-full items-center truncate">{text}</span>}>
            <Editor ref={editor} inputId={inputId} draftKey={draftKey} onReady={onReady}
              singleLine={singleLine} label={label} value={text} disabled={disabled}
              onChange={next => {
                if (value === undefined) setDraft(next)
                onValueChange?.(next)
              }} />
          </Suspense>
        </div>
        {!text && placeholder && <span className="pointer-events-none absolute inset-0 flex items-center truncate text-current/60">
          {placeholder}
        </span>}
      </div>
    </InputFrame>
  )
}
