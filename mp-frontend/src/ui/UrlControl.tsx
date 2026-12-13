import { InputControl, type InputControlProps } from './ActionControls'
import { ControlGroup } from './ControlGroup'
import { controlProps } from './control-appearance'

const prefix = /^\p{White_Space}*([a-z][a-z0-9+.-]*:\/\/)/iu

const defaultScheme = 'https://'

export function withUrlScheme(text: string, scheme = defaultScheme) {
  return !text || prefix.test(text) ? text : scheme + text.trimStart()
}

// Keep the full URL in the draft and clipboard. A protocol typed or pasted
// into the address replaces the visible segment, even if Go later rejects it.
export function UrlControl({ label, appearance, disabled, clearLabel, value, onValueChange, ...input }: Omit<InputControlProps, 'value' | 'onValueChange'> & {
  clearLabel?: string
  value: string
  onValueChange: (value: string) => void
}) {
  const match = prefix.exec(value)
  const scheme = match?.[1] ?? defaultScheme
  const address = value.slice(match?.[0].length ?? 0)
  const frame = controlProps({ ...appearance, variant: 'subtle' })
  return (
    <ControlGroup appearance={appearance} disabled={disabled} growIndex={1} label={label}>
      <span style={frame.style} className={`${frame.className} pointer-events-none max-w-choice-limit text-neutral-ink`}>
        <span className="truncate">{scheme}</span>
      </span>
      <InputControl {...input} appearance={appearance} label={label} type="text" inputMode="url"
        aria-description={scheme} value={address} addHint={!!input.placeholder}
        clear={clearLabel ? { label: clearLabel, onClear: () => onValueChange('') } : undefined}
        onValueChange={text => onValueChange(withUrlScheme(text, scheme))} />
    </ControlGroup>
  )
}
