import { useState } from 'react'
import { RecordRequestError } from '../records'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { ColorIconField } from '../ui/ColorIconField'
import { SettingsDialog, useDialogChanges } from '../ui/SettingsDialog'
import { optionKey } from '../ui/catalog-model'
import { Alert } from '../ui/feedback/Feedback'
import type { ColumnSide } from './board-model'
import { TextEntry } from './BuilderFields'
import { objectValue, type Manager } from './builder-model'
import { ColumnConditions, type ColumnRules } from './ColumnRules'
import { useColumnPublication, type ColumnPublication } from './column-publication'
import { useLabels, type Screen } from './runtime'

type Catalog = Manager['optionCatalogs'][string]
export type OptionEdit = {
  key: string; name: string; color?: string; side?: ColumnSide; inserted?: (key: string) => void
}

export function ColumnOption({ dark, schema, csrfToken, field, catalogId, list, edit, pending, error: saveError, save, close, reload }: Screen & {
  field: string; catalogId: string; list: Catalog; edit: OptionEdit; pending: boolean; error: unknown
  save: (options: Catalog['options'], inserted?: () => void, publication?: ColumnPublication) => void; close: () => void; reload: () => void
}) {
  const { i18n, primary: action, t, problem } = useLabels(dark)
  const primary = { ...action, size: 'md', fontSize: 'md' } as const
  const b = (key: string) => i18n._('board.' + key)
  const adding = !!edit.side
  const title = adding ? b(edit.side === 'left' ? 'addLeft' : 'addRight') : b('columnSettings') + ' · ' + edit.name
  const [name, rename] = useState(adding ? '' : edit.name)
  const [color, recolor] = useState(adding ? undefined : edit.color)
  const [input, changeKey] = useState(() => adding ? 'column_' + crypto.randomUUID().slice(0, 8) : edit.key)
  const [rules, setRules] = useState<ColumnRules>()
  const { source, preview, configured } = useColumnPublication({ schema, csrfToken, field, catalogId })
  const error = saveError ?? preview.error ?? source.error
  const busy = pending || preview.isPending
  const dirty = useDialogChanges(name, color, input, rules)
  const label = name.trim()
  const key = input.trim()
  const keys = list.options.map(value => typeof value === 'string' ? value : objectValue(value).key)
  const anchor = keys.indexOf(edit.key)
  const issue = !adding ? undefined : !optionKey.test(key) ? i18n._('builder.optionKeyHint') :
    keys.includes(key) ? i18n._('builder.duplicateOption') : undefined
  const tooLong = [...label].length > 120
  const stale = error instanceof RecordRequestError && [403, 409].includes(error.status)
  const disabled = !dirty || busy || !label || tooLong || !!issue || anchor < 0 || stale
  function submit() {
    if (disabled) return
    const options = [...list.options]
    // Keep the authored translations, icons and identities. The board schema
    // projects only the current language and can omit inactive choices.
    const previous = adding ? {} : objectValue(options[anchor])
    const labels = { ...objectValue(previous.labels), [i18n.locale]: label }
    const caption = i18n.locale === 'en' || !previous.label ? label : previous.label
    const option = { ...previous, key, ...adding || label !== edit.name ? { label: caption, labels } :
      typeof options[anchor] === 'string' ? { label: key } : {}, ...color && { color } }
    if (adding) {
      const index = anchor + Number(edit.side === 'right')
      options.splice(index, 0, { ...option, id: crypto.randomUUID(), order: index })
      options.forEach((value, order) => {
        const item = objectValue(value)
        if (item.order !== undefined && item.order !== order) options[order] = { ...item, order }
      })
    } else options[anchor] = option
    if (rules && !preview.data) {
      const changed = adding || label !== edit.name || color !== edit.color
      preview.mutate({ key, rules, catalogOptions: changed ? { [catalogId]: options } : undefined })
    } else {
      save(options, adding ? () => edit.inserted?.(key) : undefined, preview.data)
    }
  }
  return <SettingsDialog dark={dark} title={title} busy={busy} dirty={dirty} onClose={close}
    cancelLabel={t('cancel')} onSubmit={preview.data ? undefined : submit} onSave={rules ? undefined : submit} saveDisabled={disabled}
    actions={stale ? <ButtonControl label={t('reload')} appearance={primary} onClick={reload} /> :
      preview.data ? <>
        <ButtonControl label={t('back')} appearance={dialogSecondary(dark)} disabled={busy} onClick={() => preview.reset()} />
        <ButtonControl label={i18n._('builder.publish')} appearance={primary} disabled={disabled} onClick={submit} />
      </> : <ButtonControl type="submit" label={rules ? i18n._('builder.preview') : t('apply')} appearance={primary} disabled={disabled} />}>
    {preview.data && <h3 className="font-semibold">{i18n._('builder.review')}</h3>}
    <fieldset className="grid min-w-0 gap-3" disabled={!!preview.data}>
      <p className="text-sm text-muted">{b('catalogScope')} · {list.names?.[i18n.locale === 'ru' ? 'ru' : 'en'] ?? list.name}</p>
      <div className="flex items-end gap-2">
        <ColorIconField only="color" marker="dot" dark={dark} label={b('columnColor')} color={color}
          onChange={({ color }) => recolor(color)} />
        <TextEntry dark={dark} label={b('columnName')} value={name} change={rename}
          issue={tooLong ? i18n._('builder.optionLabelHint') : undefined} />
      </div>
      {adding && <TextEntry dark={dark} label={i18n._('builder.valueKey')} value={input} change={changeKey} issue={issue} />}
      {source.data && <ColumnConditions dark={dark} csrfToken={csrfToken} schema={schema} value={rules ?? (adding ? {} : configured(key))}
        change={setRules} />}
    </fieldset>
    {!!error && <Alert dark={dark} tone="error" title={problem(error)} />}
  </SettingsDialog>
}
