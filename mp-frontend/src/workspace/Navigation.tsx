import { useLingui } from '@lingui/react'
import {
  IconAdjustments, IconExternalLink, IconFolderPlus, IconLayoutRows, IconLink, IconPencil, IconPlus, IconRestore,
  IconSeparatorHorizontal, IconTable, IconTrash,
} from '@tabler/icons-react'
import { useRef, useState, type KeyboardEvent } from 'react'
import { ButtonControl } from '../ui/ActionControls'
import { ActionMenu, ActionSubmenu, commandGroups, type ActionMenuEntry, type Command } from '../ui/ActionMenu'
import { CatalogColorMenu } from '../ui/CatalogColorMenu'
import { Hint } from '../ui/Hint'
import { MoreButton } from '../ui/MoreButton'
import { MessageDialog } from '../ui/feedback/Feedback'
import { linkTarget, moveEntry, removeEntry, type NavigationEntry } from './navigation-model'
import { useLabels } from './runtime'
import type { CatalogItem } from './schema'

export type NamedEntry = Exclude<NavigationEntry, { kind: 'separator' }>
type Props = {
  dark: boolean
  rows: NavigationEntry[]
  items: CatalogItem[]
  id: string
  change: (rows: NavigationEntry[]) => void
  edit: (row: NamedEntry, before?: string) => void
  reset: () => void
  resetOnly: boolean
  disabled: boolean
  openFolder: (id: string) => void
}

const objectName = (item: CatalogItem) => item.pluralLabel || item.label || item.object

export function NavigationActions({ dark, rows, items, id, change, edit, reset, resetOnly, disabled, openFolder }: Props) {
  const { t, i18n, action } = useLabels(dark)
  const text = (name: string) => i18n._('navigation.' + name)
  const b = (name: string) => i18n._('builder.' + name)
  const [confirm, ask] = useState(false)
  const [open, show] = useState(false)
  const editing = useRef(false)
  const entry = rows.find(row => row.id === id)
  const root = id === 'objects'
  const section = root || entry?.kind === 'section'
  const parentId = entry?.kind === 'folder' ? entry.id : null
  const object = entry?.kind === 'object' && items.find(item => item.navigation && item.object === entry.objectKey)
  const title = !entry ? t('objects') : entry.kind === 'separator' ? text('separator') :
    entry.label || (object ? objectName(object) : id)

  function configure(key: string) {
    // Keep the open layout draft in this tab.
    window.open('/crm/settings/' + key, '_blank', 'noopener,noreferrer')
  }
  function begin(row: NamedEntry, before?: string) {
    editing.current = true
    edit(row, before)
  }
  function additions(): ActionMenuEntry[] {
    const restore = { id: 'reset', label: text('reset'), icon: <IconRestore />, onClick: () => ask(true) }
    if (resetOnly) return [restore]
    // Sections are root markers. A folder's children can be anywhere in the document.
    const start = rows.findIndex(row => row.id === id)
    const before = parentId ? undefined : rows.find((row, i) => i > start && row.kind === 'section')?.id
    function insert(next: NavigationEntry) {
      if (next.kind === 'object' || next.kind === 'separator') {
        const entries = [...rows.filter(row => row.id !== next.id), next]
        change(moveEntry(entries, next.id, parentId, before))
      } else begin(next, before)
      if (parentId) openFolder(parentId)
    }
    const objects = items.filter(item => item.navigation).map(item => ({
      id: item.object, label: objectName(item), onClick: () => {
        const key = 'object-' + item.object
        const current = rows.find(row => row.id === key)
        insert({ kind: 'object', id: key, objectKey: item.object, parentId,
          ...(current?.kind === 'object' && current.label ? { label: current.label } : {}) })
      },
    }))
    return [
      { id: 'object', content: <ActionSubmenu dark={dark} label={text('addObject')} icon={<IconTable />}
        items={commandGroups<Command>(objects, [
          { id: 'create', label: b('newObject'), icon: <IconExternalLink />, onClick: () => configure('new') },
        ])} /> },
      ...section ? [{ id: 'folder', label: text('addFolder'), icon: <IconFolderPlus />, onClick: () =>
        insert({ kind: 'folder', id: crypto.randomUUID(), label: text('folder'), parentId: null, icon: 'folder-open', color: 'neutral' }) }] : [],
      { id: 'link', label: text('addLink'), icon: <IconLink />, onClick: () =>
        insert({ kind: 'link', id: crypto.randomUUID(), parentId, label: text('link'), target: '' }) },
      { id: 'separator', label: text('addSeparator'), icon: <IconSeparatorHorizontal />, onClick: () =>
        insert({ kind: 'separator', id: crypto.randomUUID(), parentId }) },
      ...section ? [{ id: 'section', label: text('addSection'), icon: <IconLayoutRows />, onClick: () =>
        insert({ kind: 'section', id: crypto.randomUUID(), parentId: null, label: text('section') }) }] : [],
      ...root ? [{ ...restore, separatorBefore: true }] : [],
    ]
  }
  function commands(row: NavigationEntry) {
    const options: ActionMenuEntry[] = []
    if (row.kind !== 'separator') {
      options.push({ id: 'rename', label: t('renameView'), icon: <IconPencil />, onClick: () => begin({ ...row, label: title }) })
    }
    if (row.kind === 'folder') {
      options.push({ id: 'color', content: <CatalogColorMenu dark={dark} locale={i18n.locale === 'ru' ? 'ru' : 'en'}
        label={b('color')} value={row.color} select={color => change(rows.map(item => item.id === id ? { ...row, color } : item))} /> })
    }
    if (object) options.push({ id: 'settings', label: t('builder'), icon: <IconAdjustments />, onClick: () => configure(object.object) })
    return commandGroups<ActionMenuEntry>(row.kind === 'folder' || row.kind === 'section' ? additions() : [], options, [
      { id: 'remove', label: text(row.kind === 'object' ? 'hide' : 'delete'), icon: <IconTrash />, tone: 'danger',
        onClick: () => change(removeEntry(rows, id)) },
    ])
  }
  if (!entry && !root) return null
  const label = (root ? text('add') : t('more')) + ' · ' + title
  return <>
    <ActionMenu label={label} appearance={action} onOpenChange={next => {
      if (next) editing.current = false
      show(next)
    }} finalFocus={() => !editing.current} items={open ? entry ? commands(entry) : additions() : []}
      ellipsis={!root} trigger={root ? <ButtonControl label={label} disabled={disabled} iconOnly leading={<IconPlus />} appearance={{ ...action, size: 'xs' }} /> :
        <MoreButton aria-label={label} disabled={disabled} className="h-control-xs w-5" />} />
    {confirm && <MessageDialog open dark={dark} title={text('resetConfirm')} tone="warning"
      cancelLabel={t('cancel')} onClose={() => ask(false)}
      confirm={{ label: text('reset'), onClick: () => { ask(false); reset() } }} />}
  </>
}

export function NavigationEditor({ row, items, finish }: {
  row: NamedEntry; items: CatalogItem[]; finish: (row?: NamedEntry) => void
}) {
  const { i18n } = useLingui()
  const text = (name: string) => i18n._('navigation.' + name)
  const [name, rename] = useState(row.label ?? '')
  const [target, setTarget] = useState(row.kind === 'link' ? row.target : '')
  const address = useRef<HTMLInputElement>(null)
  const label = name.trim()
  const url = target.trim()
  const invalid = row.kind === 'link' && !!url && !linkTarget(url, new Set(items.filter(item => item.navigation).map(item => item.object)))
  function apply() {
    if (!label || row.kind === 'link' && !url) return finish()
    if (invalid) return
    finish(row.kind === 'link' ? { ...row, label, target: url } : { ...row, label })
  }
  function keyboard(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.key !== 'Enter' && event.key !== 'Escape') return
    event.preventDefault()
    event.stopPropagation()
    if (event.key === 'Escape') finish()
    else if (label && address.current && event.currentTarget !== address.current && (!url || invalid)) address.current.focus()
    else apply()
  }
  const input = 'min-w-0 w-full cursor-text bg-transparent p-0 text-inherit outline-none selection:bg-accent/40'
  const caption = <input autoFocus aria-label={text('label')} value={name} onChange={event => rename(event.currentTarget.value)}
    style={{ font: 'inherit' }} className={input} onFocus={event => event.currentTarget.select()} onKeyDown={keyboard}
    onBlur={row.kind === 'link' ? undefined : apply} />
  if (row.kind !== 'link') return caption
  return <div className="grid min-w-0 flex-1 grid-cols-1" onBlur={event => {
    if (!event.currentTarget.contains(event.relatedTarget)) apply()
  }}>
    {caption}
    <Hint pinned placement={{ side: 'right' }} tone={invalid ? 'danger' : 'neutral'}
      content={(invalid ? text('badTarget') + ' ' : '') + text('linkHint') + ' ' + text('scope')} trigger={
        <input ref={address} aria-label={text('target')} placeholder={text('target')} aria-invalid={invalid || undefined}
          value={target} onChange={event => setTarget(event.currentTarget.value)} onKeyDown={keyboard}
          className={input + ' text-sm'} />
      } />
  </div>
}
