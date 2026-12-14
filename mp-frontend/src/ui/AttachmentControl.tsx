import { Field } from '@base-ui/react/field'
import { IconPaperclip, IconX } from '@tabler/icons-react'
import { useRef } from 'react'
import { ButtonControl } from './ActionControls'
import { Tag } from './Tag'
import type { FieldControl } from './CrmField'
import { controlProps, iconClass, minimumHeight } from './control-appearance'
import { chipRows, editorRowVariables } from './control-size'

export function downloadFile(file: File) {
  const link = document.createElement('a')
  link.download = file.name
  link.href = URL.createObjectURL(file)
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 0)
}

// A selection contains local files only. The record host is responsible for
// obtaining attachment receipts before passing values to the records API.
export function AttachmentControl({ appearance, label, disabled, value, onValueChange, removeLabel, iconOnly }: FieldControl & {
  value: readonly File[]
  onValueChange: (files: File[]) => void
  removeLabel: string
  iconOnly?: boolean
}) {
  const input = useRef<HTMLInputElement>(null)
  const picker = (
    <Field.Control ref={input} type="file" multiple disabled={disabled} aria-label={label}
      onChange={event => {
        const files = Array.from(event.currentTarget.files ?? [])
        if (files.length) onValueChange([...value, ...files])
        event.currentTarget.value = ''
      }}
      className={iconOnly ? 'hidden' : 'absolute inset-0 size-full cursor-pointer opacity-0 file:cursor-pointer'} />
  )
  if (iconOnly) return <>
    {picker}
    <ButtonControl label={label} disabled={disabled} iconOnly leading={<IconPaperclip />}
      appearance={{ ...appearance, variant: 'ghost', tone: 'content' }} onClick={() => input.current?.click()} />
  </>
  const frame = controlProps(appearance, 'input')
  return (
    <div style={frame.style} data-disabled={disabled ? '' : undefined}
      className={`${frame.className} ${minimumHeight[appearance.size]} relative h-auto! w-full min-w-0`}>
      {picker}
      <div className={chipRows} style={editorRowVariables(appearance.size, appearance.border.line !== 'solid')}>
        {value.map((file, index) => (
          <Tag key={index} label={file.name} shape="badge" appearance={{ dark: appearance.dark, border: appearance.border, variant: 'soft' }}
            trailingAction={disabled ? undefined : {
              label: removeLabel + ' ' + file.name, icon: <IconX />, onClick: () => {
                input.current?.focus()
                onValueChange(value.filter((_, n) => n !== index))
              },
            }} />
        ))}
      </div>
      <IconPaperclip aria-hidden className={`pointer-events-none ${iconClass(appearance.size)} text-neutral-ink field-idle:opacity-0`} />
    </div>
  )
}
