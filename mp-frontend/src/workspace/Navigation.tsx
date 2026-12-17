import { IconAdjustments, IconFolderOpen, IconLink, IconPencil, IconPlus, IconTable, IconTrash } from '@tabler/icons-react'
import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { ButtonControl, dialogSecondary, InputControl } from '../ui/ActionControls'
import { ActionMenu } from '../ui/ActionMenu'
import { CrmField } from '../ui/CrmField'
import { Modal } from '../ui/Modal'
import { Alert, MessageDialog } from '../ui/feedback/Feedback'
import { FieldSet } from '../ui/field-presentation'
import { RecordList } from '../ui/records/RecordList'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { Choice, TextEntry, useBuilderLabels } from './BuilderFields'
import { buildEntries, canNest, linkTarget, moveEntry, navigationDocument, removeEntry, type NavigationEntry } from './navigation-model'
import { objectIcons } from './object-icons'
import type { useWorkspacePreferences, WorkspaceSnapshot } from './preferences'
import type { CatalogItem } from './schema'

type Props = { dark: boolean; preferences: ReturnType<typeof useWorkspacePreferences>; items: CatalogItem[] }
type Draft = { rows: NavigationEntry[]; base: WorkspaceSnapshot; reset: boolean }
type Edit = { kind: NavigationEntry['kind']; item?: NavigationEntry; parentId?: string }
type Folder = Extract<NavigationEntry, { kind: 'folder' }>

function useMenuLabels(dark: boolean) {
  const ui = useBuilderLabels(dark)
  return { ...ui, text: (name: string) => ui.i18n._('navigation.' + name) }
}

export function Navigation(props: Props) {
  const { dark, preferences, items } = props
  const { i18n, text, t, action, problem } = useMenuLabels(dark)
  const { read } = preferences
  if (read.isError && !read.data) return <div className="grid justify-items-start gap-2 p-4">
    <Alert dark={dark} tone="error" title={problem(read.error)} />
    <ButtonControl label={t('retry')} appearance={action} onClick={() => void read.refetch()} />
  </div>
  if (!read.data) return <ShellLoading>{t('loading')}</ShellLoading>
  if (!read.data.canManage) return <Alert dark={dark} tone="error" title={t('denied')} />
  return <FieldSet usage="admin" locale={i18n.locale}>
    <section className="min-h-0 flex-1 overflow-auto shell-inset-x py-(--shell-gutter)" aria-label={text('title')}>
      <MenuEditor {...props} data={read.data} items={items.filter(item => item.navigation)} />
    </section>
  </FieldSet>
}

function MenuEditor({ dark, preferences, items, data }: Props & { data: WorkspaceSnapshot }) {
  const { text, b, t, action, primary, problem } = useMenuLabels(dark)
  const navigate = useNavigate()
  const { read, save } = preferences
  const [draft, update] = useState<Draft>()
  const [editor, edit] = useState<Edit>()
  const [confirm, prompt] = useState<{ title: string; label: string; run: () => void }>()
  const [saved, mark] = useState(false)
  const parent = useRef<{ id: string; parentId: string | null }>(undefined)
  const source = data.workspace.values.navigation
  const parsed = navigationDocument.safeParse(source === undefined ? [] : source)
  const rows = draft?.rows ?? buildEntries(parsed.data ?? [], items)
  const labels = new Map(items.map(item => [item.object, item.pluralLabel || item.label || item.object]))
  const folders = rows.filter((entry): entry is Folder => entry.kind === 'folder')
  const hidden = rows.flatMap(entry => entry.kind === 'object' && entry.hidden && labels.has(entry.objectKey) ? [entry.objectKey] : [])
  const visible = rows.filter(entry => entry.kind !== 'object' || !entry.hidden && labels.has(entry.objectKey))
  const unavailable = rows.some(entry => entry.kind === 'object' && !labels.has(entry.objectKey))
  const title = (entry: NavigationEntry) => entry.kind === 'object' ? entry.label ?? labels.get(entry.objectKey) ?? entry.objectKey : entry.label
  const busy = save.isPending || read.isFetching
  const conflict = !!draft && (draft.base.workspace.revision !== data.workspace.revision || preferences.conflict)
  useEffect(() => {
    if (!draft && !editor) return
    const warn = (event: BeforeUnloadEvent) => event.preventDefault()
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [draft, editor])

  function change(next: NavigationEntry[], reset = false) {
    if (busy) return
    mark(false)
    update({ rows: next, reset, base: draft?.base ?? data })
  }
  function apply(entry: NavigationEntry) {
    const index = rows.findIndex(row => row.id === entry.id)
    const next = [...rows]
    if (index < 0) next.push(entry)
    else next[index] = entry
    change(next)
    edit(undefined)
  }
  function publish() {
    if (!draft || conflict || busy) return
    save.mutate({ base: draft.base, layer: 'workspace', patch: { navigation: draft.reset ? undefined : draft.rows } }, {
      onSuccess: () => { mark(true); update(undefined) },
      onError: () => { void read.refetch() },
    })
  }
  function leave(run: () => void) {
    if (draft) prompt({ title: b('discardTitle'), label: b('discard'), run })
    else run()
  }
  async function reload() {
    const refreshed = await read.refetch()
    if (refreshed.isError) return
    update(undefined)
    save.reset()
    mark(false)
  }
  function configure(key: string) {
    leave(() => void navigate('/crm/settings/' + key))
  }
  const canEdit = parsed.success || !!draft
  return <div className="mx-auto grid max-w-3xl grid-cols-1 gap-3">
    <header className="grid gap-2">
      <h1 className="text-xl font-semibold">{text('title')}</h1>
      <p>{text('scope')}</p>
      <p className="text-sm text-muted">{text('help')} {text('keyboard')}</p>
    </header>
    {unavailable && <Alert dark={dark} tone="info" title={text('unavailable')} />}
    {!canEdit && <Alert dark={dark} tone="warning" title={text('invalid')} />}
    {canEdit && <div inert={busy} className="grid min-w-0 grid-cols-1 gap-2">
      <div className="flex flex-wrap gap-2">
        <ButtonControl label={text('addFolder')} leading={<IconPlus />} appearance={action} onClick={() => edit({ kind: 'folder' })} />
        <ButtonControl label={text('addSection')} appearance={action} onClick={() => edit({ kind: 'section' })} />
        <ButtonControl label={text('addLink')} appearance={action} onClick={() => edit({ kind: 'link' })} />
        {!!hidden.length && <ButtonControl label={text('addObject')} appearance={action} onClick={() => edit({ kind: 'object' })} />}
        <ButtonControl label={b('newObject')} appearance={action} onClick={() => configure('new')} />
      </div>
      <RecordList label={text('title')} emptyLabel={text('empty')} data={visible} rowId={entry => entry.id}
        moveLabel={entry => text('move') + ' · ' + title(entry)}
        hierarchy={{
          parentId: entry => entry.parentId ?? undefined, maxDepth: 1, canAccept: canNest,
          countLabel: text('count'), toggleLabel: (entry, open) => text(open ? 'collapse' : 'expand') + ' · ' + title(entry),
          collapseAllLabel: text('collapseAll'), expandAllLabel: text('expandAll'), rootLabel: text('root'),
          onParentChange: (entry, next) => { parent.current = { id: entry.id, parentId: next?.id ?? null } },
        }}
        onReorder={(entry, siblings, index) => {
          // SortableOutline reports the parent and slot separately on one drop.
          const target = parent.current?.id === entry.id ? parent.current.parentId : entry.parentId
          parent.current = undefined
          const before = siblings.filter(item => item.id !== entry.id)[index]
          change(moveEntry(rows, entry.id, target, before?.id))
        }}>
        {(entry, branch) => {
          const folder = entry.kind === 'folder'
          const Icon = folder ? objectIcons.get(entry.icon) ?? IconFolderOpen : entry.kind === 'link' ? IconLink : IconTable
          const suffix = ' · ' + title(entry)
          return <>
            {entry.kind !== 'section' && <Icon aria-hidden className="size-icon-md shrink-0" color={folder ? entry.color : undefined} />}
            {branch}
            <span className="min-w-16 flex-1 truncate font-semibold">{title(entry)}</span>
            <span className="hidden text-sm text-muted sm:inline">{text(entry.kind)}</span>
            {folder && <ActionMenu label={text('addToFolder') + suffix} appearance={action} items={[
              { id: 'object', label: text('moveObject'), disabled: !items.length, onClick: () => edit({ kind: 'object', parentId: entry.id }) },
              { id: 'link', label: text('addLink'), onClick: () => edit({ kind: 'link', parentId: entry.id }) },
            ]} />}
            {entry.kind === 'object' && <ButtonControl label={t('builder') + suffix} appearance={action} iconOnly
              leading={<IconAdjustments />} onClick={() => configure(entry.objectKey)} />}
            <ButtonControl label={t('edit') + suffix} appearance={action} iconOnly leading={<IconPencil />}
              onClick={() => edit({ kind: entry.kind, item: entry })} />
            <ButtonControl label={t('remove') + suffix} appearance={action} iconOnly leading={<IconTrash />}
              onClick={() => change(removeEntry(rows, entry.id))} />
          </>
        }}
      </RecordList>
    </div>}
    {saved && <Alert tone="success" dark={dark} title={text('saved')} />}
    {(save.isError || read.isError || conflict) && <Alert tone="error" dark={dark}
      title={conflict ? t('conflict') : problem(save.error ?? read.error)} />}
    <footer className="flex flex-wrap items-center justify-end gap-2">
      <ButtonControl label={text('reset')} appearance={action} disabled={busy || !draft && source === undefined}
        onClick={() => prompt({ title: text('resetConfirm'), label: text('reset'), run: () => change(buildEntries([], items), true) })} />
      {(draft || save.isError || read.isError) && <ButtonControl label={text('reload')} disabled={busy} appearance={action}
        onClick={() => leave(() => void reload())} />}
      <ButtonControl label={text('save')} appearance={primary} disabled={!draft || busy || conflict || read.isError} onClick={publish} />
    </footer>
    {editor && <MenuEntryForm dark={dark} folders={folders} labels={labels} editor={editor} hidden={hidden}
      apply={apply} close={() => edit(undefined)} />}
    {confirm && <MessageDialog open dark={dark} tone="warning" size="md" title={confirm.title} cancelLabel={t('cancel')}
      onClose={() => prompt(undefined)} confirm={{ label: confirm.label, onClick: () => { prompt(undefined); confirm.run() } }} />}
  </div>
}

function MenuEntryForm({ dark, folders, labels, editor, hidden, apply, close }: {
  dark: boolean; folders: Folder[]; labels: Map<string, string>; editor: Edit; hidden: string[]
  apply: (next: NavigationEntry) => void; close: () => void
}) {
  const { b, t, text, primary } = useMenuLabels(dark)
  const { item, kind } = editor
  const [label, caption] = useState(item && item.kind !== 'object' ? item.label : '')
  const [icon, setIcon] = useState(item?.kind === 'folder' ? item.icon : 'folder')
  const [color, setColor] = useState(item?.kind === 'folder' ? item.color : '#64748b')
  const [target, setTarget] = useState(item?.kind === 'link' ? item.target : '')
  const objects = editor.parentId ? [...labels.keys()] : hidden
  const [object, choose] = useState(item?.kind === 'object' ? item.objectKey : objects[0])
  const [parent, move] = useState(item?.parentId ?? editor.parentId ?? '$root')
  const parentId = parent === '$root' ? null : parent
  const title = text(kind)
  const invalid = kind === 'link' && !linkTarget(target.trim(), new Set(labels.keys()))
  const disabled = invalid || (kind === 'object' ? !object || !labels.has(object) : !label.trim())
  const Icon = objectIcons.get(icon) ?? IconFolderOpen
  function accept() {
    if (disabled) return
    const id = item?.id ?? crypto.randomUUID()
    const name = label.trim()
    if (kind === 'folder') apply({ kind, id, label: name, icon, color, parentId: null })
    if (kind === 'section') apply({ kind, id, label: name, parentId: null })
    if (kind === 'link') apply({ kind, id, label: name, target: target.trim(), parentId })
    if (kind === 'object') apply({ kind, id: 'object-' + object, objectKey: object, parentId,
      ...(item?.kind === 'object' && item.objectKey === object && item.label ? { label: item.label } : {}) })
  }
  return <Modal title={title} open onClose={close}>
    <div className="grid w-md max-w-full grid-cols-1 gap-3 p-4">
      <h2 className="font-semibold">{title}</h2>
      {kind === 'object' ? item ? <p>{labels.get(object)}</p> :
        <Choice dark={dark} label={b('object')} value={object} change={choose} items={objects}
          display={key => labels.get(key) ?? key} /> :
        <TextEntry dark={dark} label={text('label')} value={label} change={caption} />}
      {kind === 'object' && editor.parentId && <p className="text-sm text-muted">{text('moveHint')}</p>}
      {kind === 'folder' && <>
        <div className="flex items-center gap-2">
          <Icon aria-hidden className="size-icon-lg shrink-0" color={color} />
          <div className="min-w-0 flex-1">
            <Choice dark={dark} label={b('icon')} value={icon} items={[...objectIcons.keys()]}
              display={key => b('icon.' + key)} change={setIcon} />
          </div>
        </div>
        <CrmField dark={dark} standalone widthUnits="full" fieldType="text" label={b('color')}>
          {control => <InputControl {...control} type="color" value={color} onValueChange={setColor} />}
        </CrmField>
      </>}
      {kind === 'link' && <TextEntry dark={dark} label={text('target')} value={target} change={setTarget}
        description={text('linkHint')} issue={target && invalid ? text('badTarget') : undefined} />}
      {(kind === 'object' || kind === 'link') && <Choice dark={dark} label={text('parent')} value={parent}
        items={['$root', ...folders.map(folder => folder.id)]} change={move}
        display={value => folders.find(folder => folder.id === value)?.label ?? text('root')} />}
      <footer className="flex justify-end gap-2">
        <ButtonControl label={t('cancel')} appearance={dialogSecondary(dark)} onClick={close} />
        <ButtonControl label={t('apply')} appearance={primary} onClick={accept} disabled={disabled} />
      </footer>
    </div>
  </Modal>
}
