import { Checkbox } from '../components/ui/checkbox'
import { RadioGroup, RadioGroupItem } from '../components/ui/radio-group'
import { Switch } from '../components/ui/switch'
import { Textarea } from '../components/ui/textarea'
import { Field } from '@base-ui/react/field'
import { NumberField } from '@base-ui/react/number-field'
import { IconCheck, IconMinus, IconPlus, IconX } from '@tabler/icons-react'
import type { ComponentProps, ReactNode } from 'react'
import { InputFrame, clearAction, type ClearEntry } from './ActionControls'
import { colorTransition } from './button-preview'
import { useControlDisabled } from './ControlGroup'
import { editorMargin, editorRowVariables } from './control-size'
import { controlProps, iconClass, minimumHeight, smallerSize, type ControlAppearance } from './control-appearance'
import { textSize } from './typography'

type Control = {
  appearance: ControlAppearance
  label: string
  name?: string
  disabled?: boolean
}

type Numeric = Control & Pick<ComponentProps<typeof NumberField.Root>,
  'min' | 'max' | 'step' | 'defaultValue' | 'value' | 'onValueChange'> & {
  decrease: string
  increase: string
}

export function NumberControl({ appearance, label, decrease, increase, ...props }: Numeric) {
  const frame = controlProps(appearance, 'input')
  const disabled = useControlDisabled(props.disabled)
  const step = `text-neutral-ink field-idle:opacity-0 inline-flex h-full cursor-pointer items-center rounded ${colorTransition} enabled:hover:bg-current/10 disabled:cursor-default
    ${disabled ? '' : 'disabled:opacity-50'}`
  return (
    <NumberField.Root {...props} disabled={disabled}>
      <NumberField.Group style={frame.style} className={`${frame.className} w-full min-w-0`}>
        <NumberField.Decrement aria-label={decrease} className={step}>
          <IconMinus aria-hidden className={iconClass(appearance.size)} />
        </NumberField.Decrement>
        <NumberField.Input aria-label={label} size={4} className="h-full min-w-0 flex-1 text-center tabular-nums outline-none" />
        <NumberField.Increment aria-label={increase} className={step}>
          <IconPlus aria-hidden className={iconClass(appearance.size)} />
        </NumberField.Increment>
      </NumberField.Group>
    </NumberField.Root>
  )
}

type Multiline = Control & { clear?: ClearEntry; endContent?: ReactNode; autoRows?: number } & Pick<ComponentProps<typeof Field.Control>,
  'defaultValue' | 'value' | 'onValueChange' | 'readOnly' | 'placeholder'>

export function TextareaControl({ appearance, label, clear, endContent, autoRows, ...props }: Multiline) {
  const disabled = useControlDisabled(props.disabled)
  // The text and its action share a grid cell. Reserve the button's width
  // inside the textarea so its native resize handle stays at the outer edge.
  // Outside spacing keeps the first line fixed without exposing more text in the textarea padding.
  const sizing = autoRows ? `field-sizing-content resize-none wrap-anywhere ${editorMargin}` : 'resize-y py-1'
  const action = props.readOnly ? undefined : clearAction(clear, props.value)
  const reserve = action || endContent ? 'pe-(--spacing-editor-row)' : ''
  return (
    <InputFrame appearance={appearance} disabled={disabled} readOnly={props.readOnly} grow endContent={endContent} trailingAction={action}
      frameClassName="grid! grid-cols-1 *:col-start-1 *:row-start-1 [&>button]:mt-0.5 [&>button]:self-start [&>button]:justify-self-end">
      <Field.Control {...props} disabled={disabled} aria-label={label} render={<Textarea embedded rows={autoRows ? 1 : 2} cols={autoRows ? 1 : 8} />}
        style={{ ...editorRowVariables(appearance.size, false), maxHeight: autoRows && autoRows + 'lh' }}
        className={`min-w-0 bg-transparent outline-none placeholder:text-current/60 ${sizing} ${reserve}`} />
    </InputFrame>
  )
}

// Keep the hit area on the indicator and caption. The Maia indicator owns
// the visual states, including focus, independently of the field border.
function choiceFrame({ size, fontSize }: ControlAppearance) {
  return `control-frame ${minimumHeight[size]} ${textSize[fontSize]} w-fit min-w-0 max-w-full text-start wrap-anywhere`
}

// Shrink the glyph, keeping the whole control as the pointer and keyboard target.
function choiceSize({ size }: ControlAppearance) {
  return iconClass(size === 'xs' ? '2xs' : smallerSize(size))
}

type Checkable = Control & { pending?: boolean; indicator?: 'cross'; children?: ReactNode; checkedTone?: 'accent' | 'neutral' } & Pick<ComponentProps<typeof Checkbox>, 'defaultChecked' | 'checked' | 'indeterminate' | 'onCheckedChange'>

export function CheckboxControl({ appearance, label, children, checkedTone, indicator, pending, ...props }: Checkable) {
  const frame = choiceFrame(appearance)
  const Icon = props.indeterminate ? IconMinus : indicator === 'cross' ? IconX : IconCheck
  const disabled = useControlDisabled(props.disabled)
  return (
    <Checkbox nativeButton render={<button type="button" />} {...props} disabled={disabled} aria-busy={pending || undefined} aria-label={label}
      className={frame} mark={<Icon aria-hidden />}
      markClassName={`${choiceSize(appearance)} ${checkedTone === 'neutral'
        ? 'group-data-checked/choice:bg-muted! group-data-checked/choice:border-muted! group-data-checked/choice:text-surface!' : ''}`}>
      {children ?? label}
    </Checkbox>
  )
}

type Choice = Control & Pick<ComponentProps<typeof RadioGroup>, 'defaultValue' | 'value' | 'onValueChange'> & {
  options: readonly [string, string]
}

export function RadioControl({ appearance, label, options, ...props }: Choice) {
  const frame = choiceFrame(appearance)
  const disabled = useControlDisabled(props.disabled)
  return (
    <RadioGroup {...props} disabled={disabled} aria-label={label} className={frame}>
      {options.map(option => (
        <RadioGroupItem nativeButton render={<button type="button" />} key={option} value={option} aria-label={option}
          className={minimumHeight[appearance.size]} markClassName={choiceSize(appearance)}>
          {option}
        </RadioGroupItem>
      ))}
    </RadioGroup>
  )
}

type Toggle = Control & Pick<ComponentProps<typeof Switch>, 'defaultChecked' | 'checked' | 'onCheckedChange'>

export function SwitchControl({ appearance, label, hideLabel, ...props }: Toggle & { hideLabel?: boolean }) {
  const frame = choiceFrame(appearance)
  const disabled = useControlDisabled(props.disabled)
  return (
    <Switch nativeButton render={<button type="button" />} {...props} disabled={disabled} aria-label={label}
      className={frame} size={appearance.size === 'sm' || appearance.size === 'xs' ? 'sm' : 'default'}>
      {!hideLabel && label}
    </Switch>
  )
}
