import { Alert } from '../components/ui/alert'
import { Field } from '@base-ui/react/field'
import { IconCloudUpload, IconFilePlus, IconFileX, IconPaperclip, IconX } from '@tabler/icons-react'
import { useRef } from 'react'
import { Tag } from './Tag'
import type { FieldControl } from './CrmField'
import { controlProps, iconClass, minimumHeight } from './control-appearance'
import { chipRows, controlTokens, editorRowVariables } from './control-size'
import { useFileSelection } from './useFileSelection'

export function FileSelectionAlert({ id, dragging, error }: { id: string; dragging: boolean; error?: string }) {
  if (!error) return null
  return <Alert id={id} variant="destructive"
    className={dragging ? 'sr-only' : 'pointer-events-none absolute bottom-full start-0 z-10 mb-1'}>
    {error}
  </Alert>
}

export function downloadFile(file: File) {
  const link = document.createElement('a')
  link.download = file.name
  link.href = URL.createObjectURL(file)
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 0)
}

// Hosts with staged receipts keep their own file rows. Only the local
// selection is rendered here, and a single-file picker replaces it.
export function AttachmentControl({ appearance, label, disabled, value, onValueChange, removeLabel,
  multiple, sizeVariant = 'large', maxItems, storedCount = 0 }: FieldControl & {
  value: readonly File[]
  onValueChange: (files: File[]) => void
  removeLabel: string
  multiple: boolean
  maxItems?: number
  storedCount?: number
  sizeVariant?: 'large' | 'compact'
}) {
  const input = useRef<HTMLInputElement>(null)
  const { t, zone, picker, error, errorId, drag, clearError } = useFileSelection({
    multiple, disabled, count: storedCount + value.length, maxItems,
    onSelect(files) {
      input.current?.focus({ preventScroll: true })
      onValueChange(multiple ? [...value, ...files] : files)
    },
  })
  const field = <Field.Control ref={input} type="file" aria-label={label} {...picker}
    className="absolute inset-0 size-full cursor-pointer opacity-0 file:cursor-pointer disabled:cursor-default" />
  const state = drag && (drag.issue ? 'reject' : 'accept')
  const highlight = drag?.issue ? 'border-danger! bg-danger-surface! text-danger!' : drag ? 'border-accent! bg-accent/10! text-accent!' : ''
  const large = sizeVariant === 'large'
  const { size, border } = appearance
  const frame = controlProps(large ? { ...appearance, variant: 'outline', border: { ...border, line: 'dashed', alpha: 100 } } : appearance, 'input')
  const badges = value.map((file, index) => (
    <Tag key={index} label={file.name} shape="badge" appearance={{ dark: appearance.dark, border, variant: 'soft' }}
      trailingAction={disabled ? undefined : {
        label: removeLabel + ' ' + file.name, icon: <IconX />, onClick: () => {
          clearError()
          input.current?.focus()
          onValueChange(value.filter((_, n) => n !== index))
        },
      }} />
  ))
  const action = value.length || storedCount ? t(multiple ? 'fileAdd' : 'fileReplace') : t(multiple ? 'fileChooseMany' : 'fileChooseOne')
  const Icon = drag?.issue ? IconFileX : IconFilePlus
  return (
    <div {...zone} data-file-zone={sizeVariant} data-drag={state} data-disabled={disabled ? '' : undefined}
      onPointerDown={error ? clearError : undefined} onKeyDown={error ? clearError : undefined}
      style={{ ...frame.style, minHeight: large ? `calc(3 * var(${controlTokens(size).height}))` : undefined }}
      className={`${frame.className} ${minimumHeight[size]} relative h-auto! w-full min-w-0 focus-within:outline-2 focus-within:outline-accent/60
        data-drag:[&>[data-file-content]]:opacity-0
        ${large ? 'flex-col justify-center gap-1! py-2' : ''} ${highlight}`}>
      {field}
      {large ? <>
        <div data-file-content="" className="pointer-events-none flex max-w-full items-center justify-center gap-3">
          <span className="grid size-10 shrink-0 place-items-center rounded-full bg-accent/10 text-accent">
            <IconCloudUpload aria-hidden className="size-6" stroke={1.75} />
          </span>
          <div className="min-w-0 text-start">
            <span className="block font-semibold text-content">{action}</span>
            <span className="block text-sm text-muted">{t(multiple ? 'fileDragMany' : 'fileDragOne')}</span>
          </div>
        </div>
        {/* Moving focus hides the field's copy button and recenters the badges.
            Wait for click before focusing the picker so the remove target stays put. */}
        {!!value.length && <div data-file-content="" className="relative flex max-w-full flex-wrap justify-center gap-1"
          onMouseDown={event => event.preventDefault()}>{badges}</div>}
      </> : <>
        <div data-file-content="" className={chipRows} style={editorRowVariables(size, border.line !== 'solid')}>{badges}</div>
        <IconPaperclip data-file-content="" aria-hidden className={`pointer-events-none ${iconClass(size)} text-neutral-ink`} />
      </>}
      {drag && <div className="pointer-events-none absolute inset-0 flex items-center justify-center gap-2 px-2 font-semibold">
        <Icon aria-hidden className={large ? 'size-6 shrink-0' : iconClass(size)} />
        <span className={large ? 'text-center' : 'truncate'}>{drag.issue ?? t(multiple ? 'fileDropMany' : 'fileDropOne')}</span>
      </div>}
      <FileSelectionAlert id={errorId} dragging={!!drag} error={error} />
    </div>
  )
}
