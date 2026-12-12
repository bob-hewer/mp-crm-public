import { lazy, Suspense, useRef, useState } from 'react'
import { useEntryClass, InputFrame, type InputFrameProps } from './ActionControls'
import { useControlDisabled } from './ControlGroup'

const Editor = lazy(() => import('./MonacoEditor'))

type Props = InputFrameProps & {
  singleLine?: boolean
  value?: string
  defaultValue?: string
  placeholder?: string
  onValueChange?: (text: string) => void
}

export function MonacoInput({
  label, singleLine, value, defaultValue = '', placeholder, onValueChange, ...frame
}: Props) {
  const [draft, setDraft] = useState(defaultValue)
  const editor = useRef<{ focus(): void }>(null)
  const width = useEntryClass()
  const disabled = useControlDisabled(frame.disabled)
  const text = value ?? draft
  return (
    <InputFrame {...frame} disabled={disabled} grow={!singleLine} focus={() => editor.current?.focus()}>
      {/* The inert editor keeps its layout and undo history but leaves the accessibility tree. */}
      {disabled && <textarea className="sr-only" aria-label={label} value={text} disabled />}
      <div inert={disabled} className={`relative min-h-lh leading-[normal] overflow-hidden ${width}`}>
        <Suspense fallback={<span className="flex h-full items-center truncate">{text}</span>}>
          <Editor ref={editor} singleLine={singleLine} label={label} value={text} disabled={disabled}
            onChange={next => {
              if (value === undefined) setDraft(next)
              onValueChange?.(next)
            }} />
        </Suspense>
        {!text && placeholder && <span className="pointer-events-none absolute inset-0 flex items-center truncate text-current/60">
          {placeholder}
        </span>}
      </div>
    </InputFrame>
  )
}
