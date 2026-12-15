import { useId, useState, type ChangeEvent, type DragEvent } from 'react'
import { feedbackLabels } from './feedback/messages'
import { useFieldPresentation } from './field-presentation'

const messages = { en: feedbackLabels('en'), ru: feedbackLabels('ru') }
type Issue = 'fileOneOnly' | 'fileLimit' | 'fileFolder'

type Options = {
  multiple: boolean
  disabled?: boolean
  maxItems?: number
  count?: number
  onSelect: (files: File[]) => void
}

// Native pickers enforce "multiple" only while the dialog is open. The
// drop path and programmatic changes must check the same batch before any
// upload starts. During dragover browsers may expose only the item kinds.
export function useFileSelection({ multiple, disabled, count = 0, maxItems, onSelect }: Options) {
  const { locale } = useFieldPresentation()
  const t = messages[locale === 'ru' ? 'ru' : 'en']
  const errorId = useId()
  const [error, setError] = useState<Issue>()
  const [drag, setDrag] = useState<{ issue?: Issue }>()
  function message(issue?: Issue) {
    return issue && t(issue, maxItems === undefined ? undefined : { maxItems })
  }
  function validate(length: number): Issue | undefined {
    if (!multiple && length > 1) return 'fileOneOnly'
    if (maxItems !== undefined && length + (multiple ? count : 0) > maxItems) return 'fileLimit'
  }
  function select(files: File[]) {
    if (disabled || !files.length) return
    const issue = validate(files.length)
    setError(issue)
    if (!issue) onSelect(files)
  }
  function fileDrag(event: DragEvent) {
    const data = event.dataTransfer
    if (!Array.from(data.types ?? []).includes('Files') && !data.files?.length &&
      !Array.from(data.items ?? []).some(item => item.kind === 'file')) return false
    event.preventDefault()
    event.stopPropagation()
    return true
  }
  function over(event: DragEvent) {
    if (!fileDrag(event)) return
    const items = Array.from(event.dataTransfer.items ?? []).filter(item => item.kind === 'file')
    const issue = validate(items.length || event.dataTransfer.files?.length || 0)
    event.dataTransfer.dropEffect = disabled || issue ? 'none' : 'copy'
    if (!disabled && (!drag || drag.issue !== issue)) setDrag({ issue })
  }
  const zone = {
    onDragEnter: over,
    onDragOver: over,
    onDragLeave(event: DragEvent) {
      if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return
      setDrag(undefined)
    },
    onDrop(event: DragEvent) {
      setDrag(undefined)
      if (!fileDrag(event) || disabled) return
      const data = event.dataTransfer
      if (Array.from(data.items ?? []).some(item => item.webkitGetAsEntry?.()?.isDirectory)) {
        setError('fileFolder')
        return
      }
      select(Array.from(data.files ?? []))
    },
  }
  const picker = {
    multiple, disabled,
    'aria-invalid': error ? true : undefined,
    'aria-describedby': error ? errorId : undefined,
    onChange(event: ChangeEvent<HTMLInputElement>) {
      const files = Array.from(event.currentTarget.files ?? [])
      event.currentTarget.value = ''
      select(files)
    },
  }
  return {
    t, zone, picker, error: message(error), errorId, clearError: () => setError(undefined),
    drag: !disabled && drag ? { issue: message(drag.issue) } : undefined,
  }
}
