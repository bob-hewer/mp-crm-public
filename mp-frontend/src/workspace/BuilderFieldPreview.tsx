import { useState } from 'react'
import { Temporal } from 'temporal-polyfill'
import type { RecordValues } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { useBuilderLabels } from './BuilderFields'
import { generated, objectValue, type Manager, type Settings } from './builder-model'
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

function initialValues(field: FieldInfo, name: string): RecordValues {
  const value = field.settings?.defaultValue
  if (value == null) return {}
  if (field.multiple) return { [name]: value }
  if (field.type === 'datetime' && typeof value === 'string') {
    // The form can contain an unfinished timestamp while the preview is open.
    try { Temporal.Instant.from(value) } catch { return {} }
  }
  const values: RecordValues = {}
  for (const { key, role } of field.attributes) {
    const part = field.type === 'currency' ? objectValue(value)[role] : role === 'value' ? value : undefined
    if (part != null) values[key] = part
  }
  return values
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
  const { key: type, composition } = descriptor
  if (!composition || !composition.attributes.length || composition.attributes.some(attr => !attr.role)) return null
  const key = name || type
  const local = !composition.relation && !generated.has(type) && type !== 'image' && type !== 'attachments'
  const field: FieldInfo = {
    type, settings, component: composition.component, multiple: !!composition.collection,
    create: false, update: local && settings.editability !== 'read_only' && settings.editability !== 'api_only',
    relation: composition.relation, targets,
    attributes: composition.attributes.map(attr => ({
      key: key + attr.suffix, kind: attr.kind, role: attr.role!, sortable: false,
    })),
  }
  return <section className="grid gap-2" aria-label={b('fieldPreview')}>
    <div><ButtonControl appearance={action} label={b(open ? 'hideFieldPreview' : 'fieldPreview')}
      onClick={() => setOpen(!open)} /></div>
    {open && <>
      <p className="text-sm text-muted">{b(local ? 'previewLocal' : 'previewPublished')}</p>
      <Sample key={JSON.stringify([key, type, settings.defaultValue, settings.options, settings.currency])}
        dark={dark} csrfToken={csrfToken} object={object} name={key} field={field} />
    </>}
  </section>
}
