import { useRef, type ReactNode } from 'react'
import { CrmField, type FieldControl } from '../CrmField'
import { RichTextControl, type RichTextValue } from '../RichTextControl'
import { CardTitleControl, CardTitleFrame } from './CardFrame'
import { useFieldSession } from '../field-edit'
import { useFieldContent } from '../field-presentation'
import type { CardLabels } from './card-labels'
import type { CardLayout } from './card-layout'

type ValueProps<T> = {
  t: CardLabels
  value: T
  onChange: (value: T) => void
  dark: boolean
  layout: CardLayout
}

// The preview owns drafts across record switches. Escape rolls back just
// the current field, independently of the card's Save and Cancel actions.
export function useCardEdit<T>(value: T, onChange: (next: T) => void) {
  const session = useFieldSession()
  const original = useRef<{ value: T } | undefined>(undefined)
  return (next: T) => {
    original.current ??= { value }
    const before = original.current.value
    session?.stage({
      cancel() { original.current = undefined; onChange(before) },
      save() { original.current = undefined; return undefined },
    })
    onChange(next)
  }
}

function TitleInput({ value, onChange, control }: Pick<ValueProps<string>, 'value' | 'onChange'> & { control: FieldControl }) {
  const change = useCardEdit(value, onChange)
  useFieldContent({ filled: !!value, copyText: value })
  return <CardTitleControl control={control} value={value} onChange={change} />
}

export function CardTitle({ priority, layout, t, dark, value, onChange }: ValueProps<string> & {
  priority: ReactNode
}) {
  return (
    <CardTitleFrame layout={layout} priority={priority}>
      <CrmField widthUnits="full" fieldType="short_text" label={t('titleField')} hideLabel dark={dark}>
        {control => <TitleInput control={control} value={value} onChange={onChange} />}
      </CrmField>
    </CardTitleFrame>
  )
}

function TextEditor({ control, value, onChange, t, layout }: ValueProps<RichTextValue> & { control: FieldControl }) {
  const change = useCardEdit(value, onChange)
  return (
    <div style={{ height: layout.editorHeight }}>
      <RichTextControl {...control} t={t} value={value} onValueChange={change} fillHeight cardDescription />
    </div>
  )
}

export function CardEditor(props: ValueProps<RichTextValue>) {
  return (
    <CrmField widthUnits="full" fieldType="rich_text" label={props.t('descriptionField')} hideLabel dark={props.dark}>
      {control => <TextEditor {...props} control={control} />}
    </CrmField>
  )
}
