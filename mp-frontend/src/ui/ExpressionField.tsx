import { IconMathFunction } from '@tabler/icons-react'
import type { editor } from 'monaco-editor/editor/editor.api.js'
import { useId, useLayoutEffect, useState } from 'react'
import { ToggleControl } from './ActionControls'
import { ControlGroup } from './ControlGroup'
import { ExpressionMenu } from './ExpressionMenu'
import { useExpressionView } from './ExpressionView'
import { MonacoInput } from './MonacoInput'
import { buttonTone } from './button-preview'
import { TiledField, type TileControl } from './TiledField'
import { expressionInsertion, type ExpressionItem, type ExpressionLeaf } from './expression'

type Props = {
  value: string
  onValueChange: (source: string) => void
  fields: readonly ExpressionItem[]
  formulas: ExpressionItem
  insertLabel: string
  fxLabel: string
  filter?: { fx: boolean; onFxChange: (active: boolean) => void }
}

export function ExpressionField({ fieldType, label, dark, disabled, ...props }: Props & {
  fieldType: string
  label: string
  dark: boolean
  disabled?: boolean
}) {
  const inputId = useId()
  return (
    <TiledField outline="always" controlId={inputId} fieldType={fieldType} label={label} dark={dark} disabled={disabled}>
      {control => <ExpressionControl {...control} inputId={inputId} {...props} />}
    </TiledField>
  )
}

function ExpressionControl({
  appearance, disabled, inputId, label, value, onValueChange, fields, formulas, insertLabel, fxLabel, filter,
}: Props & TileControl & { inputId: string }) {
  const [control, setControl] = useState<editor.IStandaloneCodeEditor | null>(null)
  const [hover, setHover] = useState(false)
  const fx = filter?.fx ?? true
  const items = fx ? [formulas, ...fields] : fields
  const projection = useExpressionView(control, value, items, appearance.dark)
  const activeTone = buttonTone(appearance.dark, 'teal')

  useLayoutEffect(() => {
    const model = control?.getModel()
    if (control && model) control.setPosition(model.getFullModelRange().getEndPosition())
  }, [control, fx])

  function insert(item: ExpressionLeaf) {
    const model = control?.getModel()
    if (!control || !model || disabled) return
    const selection = fx ? control.getSelection() : model.getFullModelRange()
    if (!selection) return
    const change = expressionInsertion(model.getValue(),
      model.getOffsetAt(selection.getStartPosition()), model.getOffsetAt(selection.getEndPosition()), item)
    const start = model.getPositionAt(change.start)
    const end = model.getPositionAt(change.end)
    const range = {
      startLineNumber: start.lineNumber, startColumn: start.column,
      endLineNumber: end.lineNumber, endColumn: end.column,
    }
    control.pushUndoStop()
    control.executeEdits('expression', [{ range, text: change.text }])
    control.setPosition(model.getPositionAt(change.caret))
    control.pushUndoStop()
    control.focus()
  }

  return (
    <ControlGroup label={label} appearance={appearance} disabled={disabled} growIndex={0} segmentBorders>
      <MonacoInput inputId={inputId} label={label} appearance={appearance} value={value}
        onReady={setControl} projection={projection} onValueChange={onValueChange} />
      <ExpressionMenu label={insertLabel} appearance={appearance} items={items} disabled={!control} onPick={insert} />
      <ToggleControl label={fxLabel} leading={<IconMathFunction />} iconOnly pressed={fx}
        appearance={{ ...appearance, variant: 'subtle', tone: hover && !disabled ? activeTone : 'content' }}
        activeTone={activeTone} activeVariant="subtle"
        onPointerEnter={event => setHover(event.pointerType !== 'touch')} onPointerLeave={() => setHover(false)}
        onPressedChange={next => {
          filter?.onFxChange(next)
          control?.focus()
        }} />
    </ControlGroup>
  )
}
