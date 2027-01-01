import { InputControl, type InputControlProps } from './ActionControls'
import { displayUrl, urlPrefix } from './contact-value'
import { ControlGroup, useControlDisabled } from './ControlGroup'
import { controlProps } from './control-appearance'
import { checkInput } from './feedback/validation'
import { useFieldSession } from './field-edit'
import { textClasses } from './typography'

const defaultScheme = 'https://'

export function withUrlScheme(text: string, scheme = defaultScheme) {
  return !text || urlPrefix.test(text) ? text : scheme + text.trimStart()
}

// Drafts may still contain invalid input. Keep it editable without turning
// unsupported schemes, malformed hosts or credentials into navigation.
export function urlLink(value: string) {
  const href = value.trim()
  if (!/^https?:\/\//i.test(href) || !URL.canParse(href) || checkInput({ type: 'url' }, href).status === 'invalid') return
  const url = new URL(href)
  if (!url.hostname || url.username || url.password || /^https?:\/\/[^/?#]*@/i.test(href)) return
  return <a data-field-view="" className={`min-w-0 truncate ${textClasses('link')}`}
    href={href} target="_blank" rel="noopener noreferrer">{href}</a>
}

// Keep the full URL in the draft and clipboard. A protocol typed or pasted
// into the address replaces the visible segment, even if Go later rejects it.
export function UrlControl({ label, appearance, disabled, clearLabel, value, onValueChange, ...input }: Omit<InputControlProps, 'value' | 'onValueChange'> & {
  clearLabel?: string
  value: string
  onValueChange: (value: string) => void
}) {
  const viewing = useFieldSession()?.editing === false
  const inactive = useControlDisabled(disabled)
  const match = urlPrefix.exec(value)
  const scheme = match?.[1] ?? defaultScheme
  const address = value.slice(match?.[0].length ?? 0)
  const frame = controlProps({ ...appearance, variant: 'subtle' })
  const link = viewing && !inactive ? urlLink(value) : undefined
  return (
    <ControlGroup appearance={appearance} disabled={disabled} growIndex={1} label={label}>
      {!viewing && <span data-field-prefix="" style={frame.style} className={`${frame.className} pointer-events-none max-w-choice-limit`}>
        <span className="truncate text-muted">{scheme}</span>
      </span>}
      <InputControl {...input} appearance={appearance} label={label} type="text" inputMode="url"
        aria-description={viewing ? undefined : scheme} value={viewing ? link ? '' : displayUrl(value) : address}
        startContent={link} className={link ? 'w-control-md! min-w-control-md!' : input.className}
        addHint={!!input.placeholder}
        clear={clearLabel ? { label: clearLabel, onClear: () => onValueChange('') } : undefined}
        onValueChange={text => onValueChange(withUrlScheme(text, scheme))} />
    </ControlGroup>
  )
}
