import { Checkbox } from '@base-ui/react/checkbox'
import { Field } from '@base-ui/react/field'
import { NumberField } from '@base-ui/react/number-field'
import { Radio } from '@base-ui/react/radio'
import { RadioGroup } from '@base-ui/react/radio-group'
import { Switch } from '@base-ui/react/switch'
import { IconCheck, IconLoader2, IconMinus, IconPlus, IconX } from '@tabler/icons-react'
import type { ComponentProps, ReactNode } from 'react'
import { InputFrame, clearAction, type ClearEntry } from './ActionControls'
import { colorTransition } from './button-preview'
import { useControlDisabled } from './ControlGroup'
import { editorMargin, editorRowVariables } from './control-size'
import { controlProps, iconClass, minimumHeight, smallerSize, type ControlAppearance } from './control-appearance'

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
      <Field.Control {...props} disabled={disabled} aria-label={label} render={<textarea rows={autoRows ? 1 : 2} cols={autoRows ? 1 : 8} />}
        style={{ ...editorRowVariables(appearance.size, false), maxHeight: autoRows && autoRows + 'lh' }}
        className={`min-w-0 bg-transparent outline-none placeholder:text-current/60 ${sizing} ${reserve}`} />
    </InputFrame>
  )
}

// A field can supply an explicit border even in its idle state. Only the
// indicator and its caption belong to the hit target, in every field mode.
function choiceFrame(appearance: ControlAppearance) {
  const frame = controlProps({ ...appearance, variant: 'none', border: { line: 'solid', width: 0, alpha: 0 } })
  return {
    style: frame.style,
    className: `${frame.className} ${minimumHeight[appearance.size]} h-auto! w-fit min-w-0 max-w-full px-0! text-start wrap-anywhere`,
  }
}

// Shrink the glyph, keeping the whole control as the pointer and keyboard target.
function choiceSize({ size }: ControlAppearance) {
  return iconClass(size === 'xs' ? '2xs' : smallerSize(size))
}

function mark(tone: 'accent' | 'neutral' = 'accent') {
  const checked = tone === 'neutral'
    ? 'group-data-checked/choice:bg-muted group-data-checked/choice:inset-ring-muted'
    : 'group-data-checked/choice:bg-accent group-data-checked/choice:inset-ring-accent'
  return `grid place-items-center bg-surface inset-ring inset-ring-control-border ${checked}
    group-data-indeterminate/choice:bg-accent group-data-indeterminate/choice:inset-ring-accent ${colorTransition}`
}

type Checkable = Control & { pending?: boolean; indicator?: 'cross'; children?: ReactNode; checkedTone?: 'accent' | 'neutral' } & Pick<ComponentProps<typeof Checkbox.Root>, 'defaultChecked' | 'checked' | 'indeterminate' | 'onCheckedChange'>

export function CheckboxControl({ appearance, label, children, checkedTone, indicator, pending, ...props }: Checkable) {
  const frame = choiceFrame(appearance)
  const Icon = props.indeterminate ? IconMinus : indicator === 'cross' ? IconX : IconCheck
  const disabled = useControlDisabled(props.disabled)
  return (
    <Checkbox.Root nativeButton render={<button type="button" />} {...props} disabled={disabled} aria-busy={pending || undefined} aria-label={label} style={frame.style}
      className={`${frame.className} group/choice cursor-pointer`}>
      {pending ? <IconLoader2 aria-hidden className={`${choiceSize(appearance)} motion-safe:animate-spin`} /> :
        <span className={`${choiceSize(appearance)} ${mark(checkedTone)} rounded-sm`}>
          <Checkbox.Indicator className="grid size-full place-items-center text-surface">
            <Icon aria-hidden stroke={2.5} className="size-full" />
          </Checkbox.Indicator>
        </span>}
      {children ?? label}
    </Checkbox.Root>
  )
}

type Choice = Control & Pick<RadioGroup.Props<string>, 'defaultValue' | 'value' | 'onValueChange'> & {
  options: readonly [string, string]
}

export function RadioControl({ appearance, label, options, ...props }: Choice) {
  const frame = choiceFrame(appearance)
  const disabled = useControlDisabled(props.disabled)
  return (
    <RadioGroup {...props} disabled={disabled} aria-label={label} style={frame.style}
      className={`${frame.className} flex-wrap gap-x-3! gap-y-0!`}>
      {options.map(option => (
        <Radio.Root nativeButton render={<button type="button" />} key={option} value={option} aria-label={option}
          className={`group/choice inline-flex cursor-pointer items-center gap-1.5 focus-visible:outline-1 focus-visible:outline-current ${minimumHeight[appearance.size]}`}>
          <span className={`${choiceSize(appearance)} ${mark()} rounded-full`}>
            <Radio.Indicator className="size-1/2 rounded-full bg-surface" />
          </span>
          {option}
        </Radio.Root>
      ))}
    </RadioGroup>
  )
}

type Toggle = Control & Pick<ComponentProps<typeof Switch.Root>, 'defaultChecked' | 'checked' | 'onCheckedChange'>

export function SwitchControl({ appearance, label, hideLabel, ...props }: Toggle & { hideLabel?: boolean }) {
  const frame = choiceFrame(appearance)
  const disabled = useControlDisabled(props.disabled)
  return (
    <Switch.Root nativeButton render={<button type="button" />} {...props} disabled={disabled} aria-label={label} style={frame.style}
      className={`${frame.className} group/choice cursor-pointer`}>
      <span className={`${choiceSize(appearance)} inline-grid w-auto! grid-cols-2 rounded-full bg-control-border p-0.5
        group-data-checked/choice:bg-accent ${colorTransition}`}>
        <Switch.Thumb className="aspect-square h-full rounded-full bg-surface shadow-xs motion-safe:transition-transform data-checked:translate-x-full" />
      </span>
      {!hideLabel && label}
    </Switch.Root>
  )
}
