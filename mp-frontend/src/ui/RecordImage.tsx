import { IconCloudUpload, IconFileX, IconPhoto, IconPhotoPlus, IconReplace, IconTrash, IconUser } from '@tabler/icons-react'
import { useEffect, useRef, useState } from 'react'
import type { Thumbnail } from '../record-images'
import { ControlAvatar } from './ControlAvatar'
import { ButtonControl } from './ActionControls'
import { coverAspect, type CoverFormat } from './CoverFormat'
import { defaultAppearance } from './control-appearance'
import { CopyFieldValue, FieldHelp } from './FieldActions'
import { useFieldPresentation } from './field-presentation'
import { Hint } from './Hint'
import { useFileSelection } from './useFileSelection'

type Labels = (key: 'addImage' | 'replaceImage' | 'removeImage' | 'invalidImage' | 'largeImage') => string
const formats = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']

// The two modes are views of one local file. The editor's host owns that
// file and any eventual upload. A browser object URL is never a receipt.
export function RecordImage({ mode, coverFormat, label, value, storedAvatar, onValueChange, disabled, dark, t }: {
  mode: 'avatar' | 'cover'
  coverFormat?: CoverFormat
  label: string
  value: File | null
  storedAvatar?: Thumbnail
  onValueChange: (next: File | null) => void
  disabled: boolean
  dark: boolean
  t: Labels
}) {
  const { admin, describe, copy } = useFieldPresentation()
  const input = useRef<HTMLInputElement>(null)
  const [preview, setPreview] = useState<{ file: File; url: string }>()
  const [error, setError] = useState<'largeImage' | 'invalidImage'>()
  const request = useRef(0)
  useEffect(() => {
    setError(undefined)
    if (!value) {
      setPreview(undefined)
      return
    }
    const url = URL.createObjectURL(value)
    setPreview({ file: value, url })
    return () => URL.revokeObjectURL(url)
  }, [value])
  useEffect(() => () => { request.current++ }, [disabled, value])

  async function pick(file: File) {
    const attempt = ++request.current
    if (!formats.includes(file.type)) return setError('invalidImage')
    if (file.size > 32 * 1024 * 1024) return setError('largeImage')
    const url = URL.createObjectURL(file)
    try {
      const image = new Image()
      image.src = url
      await image.decode()
      if (request.current !== attempt) return
      const { naturalWidth: width, naturalHeight: height } = image
      if (width > 8192 || height > 8192 || width * height > 16_000_000) return setError('largeImage')
      onValueChange(file)
    } catch {
      if (request.current === attempt) setError('invalidImage')
    } finally {
      URL.revokeObjectURL(url)
    }
  }

  const selection = useFileSelection({ multiple: false, disabled, onSelect: files => { void pick(files[0]) } })
  const issue = selection.error ?? (error && t(error))
  const avatar = mode === 'avatar'
  const Icon = avatar ? IconUser : IconPhoto
  const { border, radius } = defaultAppearance
  const action = { dark, border, radius, size: avatar ? 'xs' : 'sm', tone: 'content', variant: 'ghost' } as const
  const present = !!value || !!storedAvatar
  const chooseLabel = t(present ? 'replaceImage' : 'addImage')
  const choose = <ButtonControl label={chooseLabel} iconOnly={present} appearance={action}
    leading={present ? <IconReplace /> : avatar ? undefined : <IconPhotoPlus />} onClick={() => input.current?.click()} />
  return (
    <div role="group" aria-label={label} data-image-mode={mode} data-field-mode={admin ? 'edit' : 'view'}
      className="grid min-w-0 justify-items-start gap-2 self-start aria-disabled:opacity-50 aria-disabled:grayscale"
      aria-disabled={disabled}>
      <span className="flex w-full items-center justify-between gap-1 text-xs text-muted">
        {label}<FieldHelp description={describe?.('image')} issue={issue} />
      </span>
      <div data-field-controls="" data-image-frame="" {...selection.zone}
        className={`group/photo relative grid place-items-center overflow-clip bg-elevated text-muted inset-ring inset-ring-control-border
          ${avatar ? 'size-24 rounded-full' : `w-36 max-w-full rounded-lg ${coverAspect(coverFormat)}`}`}>
        {preview?.file === value ? <img src={preview.url} alt={label} className="absolute inset-0 size-full object-cover" />
          : storedAvatar ? <ControlAvatar avatar={{ src: storedAvatar, initials: '' }} className="size-full" />
          : <Icon aria-hidden className={`size-8 ${avatar && !disabled ? 'pointer-coarse:-translate-y-5 group-hover/photo:-translate-y-5 group-focus-within/photo:-translate-y-5 motion-safe:transition-transform' : ''}`} />}
        {!disabled && (
          <div data-image-actions=""
            className={`absolute inset-x-0 bottom-0 flex items-center justify-center gap-0.5 border-t border-divider bg-surface/90
              text-content backdrop-blur-sm motion-safe:transition-transform motion-safe:duration-200 motion-safe:ease-out
              pointer-fine:translate-y-full pointer-fine:group-hover/photo:translate-y-0 pointer-fine:group-focus-within/photo:translate-y-0
              ${avatar ? 'pt-1 pb-3.5' : 'py-1'}`}>
            {present ? <Hint content={chooseLabel} trigger={choose} /> : choose}
            {present && <Hint content={t('removeImage')} trigger={
              <ButtonControl label={t('removeImage')} iconOnly leading={<IconTrash />}
                appearance={storedAvatar ? { ...action, tone: 'danger' } : action}
                onClick={() => { request.current++; selection.clearError(); onValueChange(null) }} />
            } />}
            {!admin && value && copy && <CopyFieldValue value={value} labels={copy} />}
          </div>
        )}
        {selection.drag && <span className={`pointer-events-none absolute inset-0 grid place-items-center rounded-[inherit] border-2 border-dashed
          ${selection.drag.issue ? 'border-danger bg-danger-surface text-danger' : 'border-accent bg-accented text-accent'}`}>
          {selection.drag.issue ? <IconFileX aria-hidden /> : <IconCloudUpload aria-hidden />}
          <span className="sr-only">{selection.drag.issue ?? selection.t('fileDropOne')}</span>
        </span>}
      </div>
      <input ref={input} hidden type="file" aria-label={label} accept={formats.join(',')} {...selection.picker} />
      {issue && <span id={selection.errorId} role="alert" className="sr-only">{issue}</span>}
    </div>
  )
}
