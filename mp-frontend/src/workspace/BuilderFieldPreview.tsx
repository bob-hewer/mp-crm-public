import { useState } from 'react'
import { ButtonControl } from '../ui/ActionControls'
import { useBuilderLabels } from './BuilderFields'
import { generated, initialValues, localField, type Manager, type Settings } from './builder-model'
import { RecordInput } from './RecordInput'
import type { FieldInfo } from './schema'

type Props = {
  dark: boolean
  csrfToken: string
  object: string
  name: string
  descriptor: Manager['fieldTypes'][number]
  settings: Settings
  targets?: string[]
}

function Sample({ dark, csrfToken, object, name, field }: Pick<Props, 'dark' | 'csrfToken' | 'object' | 'name'> & { field: FieldInfo }) {
  const [values, setValues] = useState(() => initialValues(field, name))
  const [issue, setIssue] = useState<string>()
  return <RecordInput dark={dark} mode="admin" csrfToken={csrfToken} name={name} field={field}
    row={{ object, id: '', values }} issue={issue} onInvalid={(_, next) => setIssue(next)}
    onChange={next => setValues(previous => ({ ...previous, ...next }))} />
}

export function BuilderFieldPreview({ dark, csrfToken, object, name, descriptor, settings, targets }: Props) {
  const { action, b } = useBuilderLabels(dark)
  const [open, setOpen] = useState(false)
  const type = descriptor.key
  const key = name || type
  const local = !descriptor.composition?.relation && !generated.has(type) && type !== 'image' && type !== 'attachments'
  const field = localField(descriptor, key, settings, local && settings.editability !== 'read_only' && settings.editability !== 'api_only')
  if (!field) return null
  field.targets = targets
  return <section className="grid gap-2" aria-label={b('fieldPreview')}>
    <div><ButtonControl appearance={action} label={b(open ? 'hideFieldPreview' : 'fieldPreview')}
      onClick={() => setOpen(!open)} /></div>
    {open && <>
      <p className="text-sm text-muted">{b(local ? 'previewLocal' : 'previewPublished')}</p>
      <Sample key={JSON.stringify([key, type, settings.defaultValue, settings.options, settings.currency, settings.defaultCurrency])}
        dark={dark} csrfToken={csrfToken} object={object} name={key} field={field} />
    </>}
  </section>
}
