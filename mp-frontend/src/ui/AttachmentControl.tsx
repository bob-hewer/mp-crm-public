import { Field } from '@base-ui/react/field'
import { IconPaperclip, IconX } from '@tabler/icons-react'
import { useRef } from 'react'
import { Tag } from './Tag'
import type { FieldControl } from './CrmField'
import { controlProps, iconClass, minimumHeight } from './control-appearance'
import { chipRows, editorRowVariables } from './control-size'

// A selection contains local files only. The record host is responsible for
// obtaining attachment receipts before passing values to the records API.
export function AttachmentControl({ appearance, label, disabled, value, onValueChange, removeLabel }: FieldControl & {
  value: readonly File[]
  onValueChange: (files: File[]) => void
  removeLabel: string
}) {
  const input = useRef<HTMLInputElement>(null)
  const frame = controlProps(appearance, 'input')
  return (
    <div style={frame.style} data-disabled={disabled ? '' : undefined}
      className={`${frame.className} ${minimumHeight[appearance.size]} relative h-auto! w-full min-w-0`}>
      <Field.Control ref={input} type="file" multiple disabled={disabled} aria-label={label}
        onChange={event => {
          const files = Array.from(event.currentTarget.files ?? [])
          if (files.length) onValueChange([...value, ...files])
          event.currentTarget.value = ''
        }}
        className="absolute inset-0 size-full cursor-pointer opacity-0 file:cursor-pointer" />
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
