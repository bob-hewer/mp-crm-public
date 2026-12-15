import {
  IconChevronRight, IconDownload, IconFile, IconFileText, IconFileTypePdf, IconFolder, IconFolderOpen,
  IconLink, IconMessage, IconPhoto, IconTable, IconX,
} from '@tabler/icons-react'
import { useState, type ReactNode } from 'react'
import { I18nProvider } from 'react-aria-components/I18nProvider'
import { Button, Tree, TreeItem, TreeItemContent, type Key } from 'react-aria-components/Tree'
import { ButtonControl } from '../ActionControls'
import { downloadFile } from '../AttachmentControl'
import { Hint } from '../Hint'
import type { InterfaceLocale } from '../InterfaceSettings'
import { controlProps, defaultAppearance, squareClass } from '../control-appearance'
import type { FileEntry } from './card-files'

// The same comment attachment row also displays stored record files.
// Only the host can supply an authorized URL or allow removal.
export function AttachmentRow({ name, dark, download, remove }: {
  name: string
  dark: boolean
  download?: { label: string; source: File | string }
  remove?: { label: string; disabled: boolean; onClick: () => void }
}) {
  const action = { ...defaultAppearance, dark, variant: 'ghost', tone: 'content', size: 'xs', fontSize: 'xs' } as const
  const source = download?.source
  const label = download && download.label + ' ' + name
  return <div className="flex min-w-0 items-center gap-2">
    <span className="wrap-anywhere">{name}</span>
    {label && source && <Hint content={label} trigger={
      <ButtonControl label={label} appearance={action} iconOnly leading={<IconDownload />}
        {...(typeof source === 'string' ? { nativeButton: false, render: <a data-field-view="" href={source} download={name} /> }
          : { onClick: () => downloadFile(source) })} />
    } />}
    {remove && <ButtonControl {...remove} iconOnly leading={<IconX />} appearance={action} />}
  </div>
}

function fileIcon(file: File) {
  if (file.type.startsWith('image/')) return IconPhoto
  if (file.type === 'application/pdf') return IconFileTypePdf
  if (file.type.startsWith('text/')) return IconFileText
  return IconFile
}

function size(bytes: number, locale: InterfaceLocale) {
  const scale = bytes < 1024 ? 0 : bytes < 1024 ** 2 ? 1 : bytes < 1024 ** 3 ? 2 : 3
  return new Intl.NumberFormat(locale, {
    style: 'unit', unit: ['byte', 'kilobyte', 'megabyte', 'gigabyte'][scale], maximumFractionDigits: 1,
  }).format(bytes / 1024 ** scale)
}

type RemoteEntry = { id: string; name: string } & (
  | { kind: 'file'; size: number; href: string }
  | { kind: Exclude<FileEntry['kind'], 'file'>; branch: ReactNode }
  | { kind: 'feedback'; content: ReactNode }
)
export type RenderFile = (entry: RemoteEntry) => ReactNode
type Props = {
  entries: FileEntry[] | ((render: RenderFile) => ReactNode)
  t: (key: 'attachments' | 'emptyFolder' | 'downloadFile') => string
  locale: InterfaceLocale
  dark: boolean
}

export function CardFiles({ entries, t, locale, dark }: Props) {
  const [expanded, setExpanded] = useState<Set<Key>>(() =>
    new Set(Array.isArray(entries) ? entries.filter(item => item.kind === 'attachments' && item.children.length).map(item => item.id) : []))
  const appearance = { ...defaultAppearance, dark, tone: 'content', variant: 'ghost', size: 'xs', fontSize: 'xs' } as const
  const arrow = controlProps(appearance, 'button')

  function toggle(id: string) {
    setExpanded(previous => {
      const next = new Set(previous)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }
  function item(node: FileEntry | RemoteEntry) {
    if (node.kind === 'feedback') return <TreeItem key={node.id} id={node.id} textValue={node.name} aria-label={node.name}>
      <TreeItemContent>{node.content}</TreeItemContent>
    </TreeItem>
    const branch = 'branch' in node || 'children' in node && node.children.length > 0
    const action = branch ? () => toggle(node.id) : undefined
    return (
      <TreeItem key={node.id} id={node.id} textValue={node.name} aria-label={node.name} onAction={action} hasChildItems={branch}
        className={`rounded-md outline-none data-focus-visible:inset-ring data-focus-visible:inset-ring-accent
          ${branch ? 'cursor-pointer data-hovered:bg-elevated' : ''}`}>
        <TreeItemContent>
          {({ isExpanded, level }) => {
            const Icon = node.kind === 'file' ? 'file' in node ? fileIcon(node.file) : IconFile
              : node.kind === 'record' ? IconTable : node.kind === 'relation' ? IconLink
              : node.kind === 'comments' ? IconMessage : node.kind === 'image' ? IconPhoto : isExpanded ? IconFolderOpen : IconFolder
            return (
              <div className="flex min-h-control-md min-w-0 items-center pe-2 text-sm">
                {Array.from({ length: level - 1 }, (_, index) =>
                  <span key={index} aria-hidden className="flex h-control-md w-3 shrink-0 justify-center @min-[26rem]:w-5">
                    <span className="w-px bg-divider" />
                  </span>)}
                {branch ? <Button slot="chevron" style={arrow.style}
                  className={`${arrow.className} ${squareClass('xs')} cursor-pointer justify-center text-muted`}>
                  <IconChevronRight aria-hidden stroke={2.25}
                    className={`size-icon-xs motion-safe:transition-transform ${isExpanded ? 'rotate-90' : ''}`} />
                </Button> : <span aria-hidden className="w-control-xs shrink-0" />}
                <Icon aria-hidden className={`me-2 size-icon-sm shrink-0 ${node.kind === 'file' ? 'text-muted' : 'text-accent'}`} />
                <Hint onlyOverflow content={node.name} trigger={
                  <span className={`truncate ${node.kind === 'file' ? '' : 'font-semibold'}`}>{node.name}</span>
                } />
                {node.kind === 'file' ? <>
                  <span className="ms-auto shrink-0 px-2 text-xs text-muted tabular-nums">{size('file' in node ? node.file.size : node.size, locale)}</span>
                  <ButtonControl label={t('downloadFile') + ' ' + node.name} iconOnly leading={<IconDownload />}
                    appearance={appearance} {...('file' in node ? { onClick: () => downloadFile(node.file) }
                      : { nativeButton: false, render: <a href={node.href} download /> })} />
                </> : 'children' in node && <span className="ms-2 shrink-0 text-xs text-muted tabular-nums">
                  {node.children.length || t('emptyFolder')}
                </span>}
              </div>
            )
          }}
        </TreeItemContent>
        {'children' in node && node.children.map(item)}
        {'branch' in node && expanded.has(node.id) && node.branch}
      </TreeItem>
    )
  }
  return (
    <I18nProvider locale={locale}>
      <Tree aria-label={t('attachments')} expandedKeys={expanded} onExpandedChange={setExpanded}
        className="min-w-0 p-1" renderEmptyState={() => <p className="p-4 text-center text-sm text-muted">{t('emptyFolder')}</p>}>
        {Array.isArray(entries) ? entries.map(item) : entries(item)}
      </Tree>
    </I18nProvider>
  )
}
