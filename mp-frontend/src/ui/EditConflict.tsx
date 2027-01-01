import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import type { ChooseEdit, EditChoice, EditConflict } from '../compare-edit'
import { interfaceMessages } from '../i18n'
import { ButtonControl, dialogSecondary } from './ActionControls'
import { useComponentLabels } from './component-labels'
import { Modal } from './Modal'
import type fields from '../../resources/i18n/en/fields.json'

type Translate = (key: string) => string

const optionLabels = new Map([
  ['label', 'valueName'], ['key', 'valueKey'], ['color', 'optionColor'], ['active', 'optionActive'],
])

function property(path: string[], t: Translate) {
  const key = path.at(-1)!
  const option = ['options', 'items', 'catalogOptions'].some(name => path.includes(name))
  const name = option ? optionLabels.get(key) ?? key :
    key === 'label' ? path.includes('fields') ? 'fieldName' : 'name' : key
  for (const id of ['builder.' + name, 'tasks.field.' + key]) {
    const messages: Record<string, string> = interfaceMessages.en
    if (Object.hasOwn(messages, id) && !messages[id].includes('{')) return t(id) + ' (' + key + ')'
  }
  return key
}

function heading(path: string[], t: Translate) {
  if (path[0] === 'catalogOptions') return [t('builder.optionCatalogs'), ...path.slice(1)].join(' · ')
  const start = path[0] === 'objects' ? 1 : 0
  return [...path.slice(start, -1), property(path, t)].join(' · ')
}

function format(value: unknown, path: string[], t: Translate, indent = ''): string {
  if (value == null || value === '') return '—'
  if (typeof value === 'boolean') return t(value ? 'crm.yes' : 'crm.no')
  if (typeof value !== 'object') return String(value)
  if (Array.isArray(value)) {
    return value.map((item, i) => indent + (i + 1) + '. ' + format(item, path, t, indent + '  ')).join('\n') || '—'
  }
  return Object.entries(value).map(([key, item]) => {
    const child = [...path, key]
    const separator = item && typeof item === 'object' ? '\n' : ' · '
    return indent + property(child, t) + separator + format(item, child, t, indent + '  ')
  }).join('\n') || '—'
}

// The writer owns the original values and rechecks them after each decision.
// Closing the editor cancels any outstanding choice without dispatching a write.
export function useEditConflict(dark: boolean, locale: string) {
  const t = useComponentLabels<keyof typeof fields>(locale, 'fields')
  const [conflict, show] = useState<EditConflict>()
  const resolve = useRef<(answer: EditChoice) => void>(undefined)
  const choose = useCallback<ChooseEdit>(next => new Promise(done => {
    resolve.current?.('cancel')
    resolve.current = done
    show(next)
  }), [])
  useLayoutEffect(() => () => resolve.current?.('cancel'), [])
  function answer(choice: EditChoice) {
    show(undefined)
    resolve.current?.(choice)
    resolve.current = undefined
  }
  const appearance = dialogSecondary(dark)
  const labels = useComponentLabels<string>(locale, 'builder', 'tasks', 'workspace')
  const path = conflict?.path ?? []
  const title = conflict?.label || (path.length ? heading(path, labels) : t('editConflict'))
  const dialog = conflict && <Modal open title={title} initialFocus="dialog" onClose={() => answer('cancel')}>
    <div className="grid w-96 max-w-full gap-3 p-3">
      <h2 className="font-semibold wrap-anywhere">{title}</h2>
      {(['remote', 'local'] as const).map(side => <div key={side} className="grid min-w-0 justify-items-start gap-1">
        <span className="text-sm text-muted">{t(side === 'remote' ? 'currentValue' : 'enteredValue')}</span>
        <p className="max-w-full whitespace-pre-wrap wrap-anywhere">{format(conflict[side], path, labels)}</p>
        <ButtonControl appearance={appearance} label={t(side === 'remote' ? 'keepCurrent' : 'replaceWithMine')}
          onClick={() => answer(side)} />
      </div>)}
      <ButtonControl appearance={{ ...appearance, variant: 'ghost' }} label={t('cancel')} onClick={() => answer('cancel')} />
    </div>
  </Modal>
  return { choose, dialog }
}
