import { ToggleGroup } from '@base-ui/react/toggle-group'
import { useRef, type CSSProperties, type ReactNode } from 'react'
import { ToggleControl } from '../ActionControls'
import { ControlGroup } from '../ControlGroup'
import { CrmField, type FieldControl } from '../CrmField'
import { RichTextControl, type RichTextValue } from '../RichTextControl'
import { TextareaControl } from '../ValueControls'
import { defaultAppearance } from '../control-appearance'
import { useFieldSession } from '../field-edit'
import { FieldSet, useFieldContent } from '../field-presentation'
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
  return <TextareaControl {...control} appearance={{ ...control.appearance, fontSize: 'lg' }}
    autoRows={2} value={value} onValueChange={text => change(text.replace(/[\r\n]+/g, ' '))} />
}

export function CardTitle({ priority, layout, t, dark, value, onChange }: ValueProps<string> & { priority: ReactNode }) {
  return (
    <div data-card-title="" className="flex shrink-0 items-start gap-1 rounded-t-lg bg-surface" style={{
      paddingInline: layout.titleInset, paddingBlock: layout.titleGap,
    }}>
      <div className="min-w-0 flex-1 font-bold" style={{
        '--spacing-control-md': layout.titleHeight + 'px', '--text-lg': layout.titleSize + 'px',
        '--font-weight-bold': layout.titleWeight,
      } as CSSProperties}>
        <FieldSet layout="linear">
          <CrmField widthUnits="full" fieldType="short_text" label={t('titleField')} hideLabel dark={dark}>
            {control => <TitleInput control={control} value={value} onChange={onChange} />}
          </CrmField>
        </FieldSet>
      </div>
      {priority && <div className={layout.priorityCentered ? 'self-center' : ''} style={{
        marginTop: layout.priorityCentered ? 0 : (layout.titleHeight - layout.priorityHeight) / 2,
        transform: 'translateY(' + layout.priorityOffset + 'px)',
      }}>{priority}</div>}
    </div>
  )
}

function TextEditor({ control, value, onChange, t, layout }: ValueProps<RichTextValue> & { control: FieldControl }) {
  const change = useCardEdit(value, onChange)
  return (
    <div style={{ height: layout.editorHeight }}>
      <RichTextControl {...control} t={t} value={value} onValueChange={change} fillHeight />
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

const stages = ['receivedStage', 'activeStage', 'reviewStage', 'doneStage'] as const
export type Stage = typeof stages[number]

export function CardStages({ value, t, onChange, dark }: Omit<ValueProps<Stage>, 'layout'>) {
  const controls = { ...defaultAppearance, dark, size: 'sm', fontSize: 'sm', tone: 'content' } as const
  return (
    <ToggleGroup aria-label={t('stageBar')} value={[value]} className="flex max-w-full overflow-x-auto"
      onValueChange={([next], details) => {
        const stage = stages.find(key => key === next)
        if (!stage) return details.cancel()
        onChange(stage)
      }}>
      <ControlGroup appearance={controls}>
        {stages.map(stage => <ToggleControl key={stage} value={stage} label={t(stage)}
          appearance={controls} activeTone="accent" activeVariant="soft" />)}
      </ControlGroup>
    </ToggleGroup>
  )
}
