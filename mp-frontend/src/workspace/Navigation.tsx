import {
  IconAdjustments, IconArrowDown, IconArrowsMove, IconArrowUp, IconExternalLink, IconFolderOpen,
  IconFolderPlus, IconLayoutRows, IconLink, IconPalette, IconPencil, IconPlus, IconRestore, IconSeparatorHorizontal, IconTable, IconTrash,
} from '@tabler/icons-react'
import { useState } from 'react'
import { ButtonControl, dialogSecondary, InputControl } from '../ui/ActionControls'
import { ActionMenu, ActionSubmenu, commandGroups, type ActionMenuEntry, type Command } from '../ui/ActionMenu'
import { CrmField } from '../ui/CrmField'
import { Modal } from '../ui/Modal'
import { MoreButton } from '../ui/MoreButton'
import { MessageDialog } from '../ui/feedback/Feedback'
import { FieldSet } from '../ui/field-presentation'
import { TextEntry } from './BuilderFields'
import { canNest, linkTarget, moveEntry, removeEntry, type NavigationEntry } from './navigation-model'
import { objectIcons } from './object-icons'
import { useLabels } from './runtime'
import type { CatalogItem } from './schema'

type Props = {
  dark: boolean
  rows: NavigationEntry[]
  items: CatalogItem[]
  id: string
  change: (rows: NavigationEntry[]) => void
  reset: () => void
  resetOnly: boolean
  disabled: boolean
  openFolder: (id: string) => void
}
type NamedEntry = Exclude<NavigationEntry, { kind: 'separator' }>
type Edit = { title: string; item: NamedEntry; colorOnly?: boolean }

const defaultFolderColor = '#64748b'
const objectName = (item: CatalogItem) => item.pluralLabel || item.label || item.object

function useMenuLabels(dark: boolean) {
  const ui = useLabels(dark)
  return { ...ui, text: (name: string) => ui.i18n._('navigation.' + name), b: (name: string) => ui.i18n._('builder.' + name) }
}

function moveCommands(entry: NavigationEntry, { rows, items, change, openFolder }: Props, t: (key: string) => string) {
  const sections = rows.filter(row => row.kind === 'section')
  const allowed = new Set(items.filter(item => item.navigation).map(item => item.object))
  const peers = entry.kind === 'section' ? sections : rows.filter(row => row.parentId === entry.parentId &&
    (row.kind !== 'object' || !row.hidden && allowed.has(row.objectKey)) &&
    (row.kind !== 'link' || linkTarget(row.target, allowed)))
  const index = peers.indexOf(entry)

  function move(parent: string | null, before?: string) {
    change(moveEntry(rows, entry.id, parent, before))
    if (parent) openFolder(parent)
  }
  const order: Command[] = [
    { id: 'up', label: t('up'), icon: <IconArrowUp />, disabled: index <= 0,
      onClick: () => move(entry.parentId, peers[index - 1].id) },
    { id: 'down', label: t('down'), icon: <IconArrowDown />, disabled: index < 0 || index === peers.length - 1,
      onClick: () => move(entry.parentId, peers[index + 2]?.id) },
  ]
  if (entry.kind === 'section') return sections.length > 1 ? order : []
  const groups = [{ id: 'objects', label: t('objects') }, ...sections]
  const targets = groups.map(({ id, label }, i) => ({
    id, label, icon: <IconLayoutRows />, onClick: () => move(null, sections[i]?.id),
  }))
  const folders = rows.flatMap(row => {
    if (row.kind !== 'folder' || row.id === entry.parentId || !canNest(row, entry)) return []
    const Icon = objectIcons.get(row.icon) ?? IconFolderOpen
    return [{ id: row.id, label: row.label, icon: <Icon color={row.color} />, onClick: () => move(row.id) }]
  })
  return commandGroups(order, targets, folders)
}

export function NavigationActions(props: Props) {
  const { dark, rows, items, id, change, reset, disabled, openFolder } = props
  const { t, text, b, action } = useMenuLabels(dark)
  const [editor, edit] = useState<Edit | 'reset'>()
  const [open, show] = useState(false)
  const entry = rows.find(row => row.id === id)
  const section = id === 'objects' || entry?.kind === 'section'
  const parentId = entry?.kind === 'folder' ? entry.id : null
  const object = entry?.kind === 'object' && items.find(item => item.navigation && item.object === entry.objectKey)
  const title = !entry ? t('objects') : entry.kind === 'separator' ? text('separator') :
    entry.label || (object ? objectName(object) : id)

  function replace(next: NavigationEntry) {
    change(rows.map(row => row.id === next.id ? next : row))
  }
  function insert(next: NavigationEntry) {
    // Sections are root markers. A folder's children can be anywhere in the document.
    const start = rows.findIndex(row => row.id === id)
    const before = parentId ? undefined : rows.find((row, i) => i > start && row.kind === 'section')?.id
    const entries = [...rows.filter(row => row.id !== next.id), next]
    change(moveEntry(entries, next.id, parentId, before))
    if (parentId) openFolder(parentId)
  }
  function configure(key: string) {
    // Keep the open layout draft in this tab.
    window.open('/crm/settings/' + key, '_blank', 'noopener,noreferrer')
  }
  function additions(): ActionMenuEntry[] {
    const restore = { id: 'reset', label: text('reset'), icon: <IconRestore />, onClick: () => edit('reset') }
    if (props.resetOnly) return [restore]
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
        edit({ title: text('addFolder'), item: { kind: 'folder', id: crypto.randomUUID(), label: '', parentId: null,
          icon: 'folder', color: defaultFolderColor } }) }] : [],
      { id: 'link', label: text('addLink'), icon: <IconLink />, onClick: () =>
        edit({ title: text('addLink'), item: { kind: 'link', id: crypto.randomUUID(), parentId, label: '', target: '' } }) },
      { id: 'separator', label: text('addSeparator'), icon: <IconSeparatorHorizontal />, onClick: () =>
        insert({ kind: 'separator', id: crypto.randomUUID(), parentId }) },
      ...section ? [{ id: 'section', label: text('addSection'), icon: <IconLayoutRows />, onClick: () =>
        edit({ title: text('addSection'), item: { kind: 'section', id: crypto.randomUUID(), parentId: null, label: '' } }) }] : [],
      ...id === 'objects' ? [{ ...restore, separatorBefore: true }] : [],
    ]
  }
  function commands(row: NavigationEntry) {
    const options: ActionMenuEntry[] = []
    if (row.kind !== 'separator') {
      options.push({ id: 'rename', label: t('renameView'), icon: <IconPencil />, onClick: () =>
        edit({ title: t('renameView'), item: { ...row, label: title } }) })
    }
    if (row.kind === 'folder') {
      const Icon = objectIcons.get(row.icon) ?? IconFolderOpen
      options.push(
        { id: 'icon', content: <ActionSubmenu dark={dark} label={b('icon')} icon={<Icon color={row.color} />}
          items={Array.from(objectIcons, ([icon, Glyph]) => ({
            id: icon, label: b('icon.' + icon), icon: <Glyph color={row.color} />, onClick: () => replace({ ...row, icon }),
          }))} /> },
        { id: 'color', label: b('color'), icon: <IconPalette color={row.color} />, onClick: () =>
          edit({ title: b('color'), item: row, colorOnly: true }) },
      )
    }
    if (object) options.push({ id: 'settings', label: t('builder'), icon: <IconAdjustments />, onClick: () => configure(object.object) })
    const moves = moveCommands(row, props, t)
    if (moves.length) options.push({ id: 'move', content:
      <ActionSubmenu dark={dark} label={text('move')} icon={<IconArrowsMove />} items={moves} /> })
    return commandGroups<ActionMenuEntry>(row.kind === 'folder' ? additions() : [], options, [
      { id: 'remove', label: text(row.kind === 'object' ? 'hide' : 'delete'), icon: <IconTrash />, tone: 'danger',
        onClick: () => change(removeEntry(rows, id)) },
    ])
  }
  const add = text('add') + ' · ' + title
  const more = t('more') + ' · ' + title
  // Build catalog and movement choices only for the open menu.
  return <>
    {section && <ActionMenu label={add} appearance={action} onOpenChange={show} items={open ? additions() : []}
      trigger={<ButtonControl label={add} disabled={disabled} iconOnly leading={<IconPlus />} appearance={{ ...action, size: 'xs' }} />} />}
    {entry && <ActionMenu label={more} appearance={action} onOpenChange={show} items={open ? commands(entry) : []}
      trigger={<MoreButton aria-label={more} disabled={disabled} className="h-control-xs w-5" />} />}
    {editor === 'reset' ? <MessageDialog open dark={dark} title={text('resetConfirm')} tone="warning"
      cancelLabel={t('cancel')} onClose={() => edit(undefined)}
      confirm={{ label: text('reset'), onClick: () => { edit(undefined); reset() } }} /> :
      editor && <MenuEntryForm dark={dark} editor={editor} items={items} disabled={disabled} close={() => edit(undefined)}
      apply={next => {
        if (next.id === id) replace(next)
        else insert(next)
        edit(undefined)
      }} />}
  </>
}

function MenuEntryForm({ dark, editor, items, apply, close, disabled }: Pick<Props, 'dark' | 'items' | 'disabled'> & {
  editor: Edit; apply: (next: NamedEntry) => void; close: () => void
}) {
  const { t, text, primary, i18n } = useMenuLabels(dark)
  const { item, title, colorOnly } = editor
  const [label, caption] = useState(item.label ?? '')
  const [color, setColor] = useState(item.kind === 'folder' ? item.color : defaultFolderColor)
  const [target, setTarget] = useState(item.kind === 'link' ? item.target : '')
  const invalid = item.kind === 'link' && !linkTarget(target.trim(), new Set(items.filter(i => i.navigation).map(i => i.object)))
  const blocked = disabled || invalid || !label.trim()
  return <Modal title={title} open onClose={close}>
    <FieldSet usage="admin" locale={i18n.locale}>
      <form className="grid w-sm max-w-full grid-cols-1 gap-3 p-3" onSubmit={event => {
        event.preventDefault()
        if (blocked) return
        const name = label.trim()
        if (item.kind === 'link') apply({ ...item, label: name, target: target.trim() })
        else if (item.kind === 'folder') apply({ ...item, label: name, color })
        else apply({ ...item, label: name })
      }}>
        <h2 className="font-semibold">{title}</h2>
        {colorOnly ? <CrmField dark={dark} standalone widthUnits="full" fieldType="text" label={title}>
          {control => <InputControl {...control} type="color" value={color} onValueChange={setColor} />}
        </CrmField> : <TextEntry dark={dark} label={text('label')} value={label} change={caption} />}
        {item.kind === 'link' && <>
          <TextEntry dark={dark} label={text('target')} value={target} change={setTarget}
            description={text('linkHint')} issue={target && invalid ? text('badTarget') : undefined} />
          <p className="text-sm text-muted">{text('scope')}</p>
        </>}
        <footer className="flex justify-end gap-2">
          <ButtonControl label={t('cancel')} appearance={dialogSecondary(dark)} onClick={close} />
          <ButtonControl type="submit" label={t('apply')} appearance={{ ...primary, size: 'md' }} disabled={blocked} />
        </footer>
      </form>
    </FieldSet>
  </Modal>
}
