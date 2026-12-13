import { Checkbox } from '@base-ui/react/checkbox'
import { Field } from '@base-ui/react/field'
import { NumberField } from '@base-ui/react/number-field'
import { Radio } from '@base-ui/react/radio'
import { RadioGroup } from '@base-ui/react/radio-group'
import { Switch } from '@base-ui/react/switch'
import { IconCheck, IconMinus, IconPlus } from '@tabler/icons-react'
import type { ComponentProps, ReactNode } from 'react'
import { colorTransition } from './button-preview'
import { useControlDisabled } from './ControlGroup'
import { controlProps, iconClass, minimumHeight, type ControlAppearance } from './control-appearance'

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

type Multiline = Control & Pick<ComponentProps<typeof Field.Control>,
  'defaultValue' | 'value' | 'onValueChange' | 'readOnly' | 'placeholder'>

export function TextareaControl({ appearance, label, placeholder = label, ...props }: Multiline) {
  const frame = controlProps(appearance, 'input')
  const disabled = useControlDisabled(props.disabled)
  return (
    <Field.Control {...props} disabled={disabled} aria-label={label} placeholder={placeholder} render={<textarea rows={2} cols={8} />}
      style={frame.style} className={`${frame.className} ${minimumHeight[appearance.size]} h-auto! w-full min-w-0 resize-y py-1 placeholder:text-current/60`} />
  )
}

type ChoiceControl = Omit<Control, 'appearance'> & { appearance: ControlAppearance<'ghost' | 'none'> }

type Checkable = ChoiceControl & { children?: ReactNode } & Pick<ComponentProps<typeof Checkbox.Root>, 'defaultChecked' | 'checked' | 'onCheckedChange'>

export function CheckboxControl({ appearance, label, children, ...props }: Checkable) {
  const frame = controlProps(appearance)
  const disabled = useControlDisabled(props.disabled)
  return (
    <Checkbox.Root nativeButton render={<button type="button" />} {...props} disabled={disabled} aria-label={label} style={frame.style}
      className={`${frame.className} w-full min-w-0 cursor-pointer whitespace-nowrap`}>
      <span className={`${iconClass(appearance.size)} grid place-items-center rounded-sm border border-current text-accent`}>
        <Checkbox.Indicator className="size-full">
          <IconCheck aria-hidden className="size-full" />
        </Checkbox.Indicator>
      </span>
      {children ?? label}
    </Checkbox.Root>
  )
}

type Choice = ChoiceControl & Pick<RadioGroup.Props<string>, 'defaultValue' | 'value' | 'onValueChange'> & {
  options: readonly [string, string]
}

export function RadioControl({ appearance, label, options, ...props }: Choice) {
  const frame = controlProps(appearance)
  const disabled = useControlDisabled(props.disabled)
  return (
    <RadioGroup {...props} disabled={disabled} aria-label={label} style={frame.style}
      className={`${frame.className} w-full justify-evenly whitespace-nowrap`}>
      {options.map(option => (
        <Radio.Root nativeButton render={<button type="button" />} key={option} value={option} aria-label={option}
          className="inline-flex cursor-pointer items-center gap-1">
          <span className={`${iconClass(appearance.size)} grid place-items-center rounded-full border border-current text-accent`}>
            <Radio.Indicator className="size-3/5 rounded-full bg-current" />
          </span>
          {option}
        </Radio.Root>
      ))}
    </RadioGroup>
  )
}

type Toggle = ChoiceControl & Pick<ComponentProps<typeof Switch.Root>, 'defaultChecked' | 'checked' | 'onCheckedChange'>

export function SwitchControl({ appearance, label, ...props }: Toggle) {
  const frame = controlProps(appearance)
  const disabled = useControlDisabled(props.disabled)
  return (
    <Switch.Root nativeButton render={<button type="button" />} {...props} disabled={disabled} aria-label={label} style={frame.style}
      className={`${frame.className} w-full cursor-pointer whitespace-nowrap`}>
      <span className="inline-grid shrink-0 grid-cols-2 rounded-full bg-current/20 p-0.5 text-accent">
        <Switch.Thumb className={`${iconClass(appearance.size)} rounded-full bg-current motion-safe:transition-transform data-checked:translate-x-full`} />
      </span>
      {label}
    </Switch.Root>
  )
}
