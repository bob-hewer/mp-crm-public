import {
  IconChevronRight, IconDownload, IconFile, IconFileText, IconFileTypePdf, IconFolder, IconFolderOpen,
  IconLink, IconMessage, IconPhoto, IconTable,
} from '@tabler/icons-react'
import { useState } from 'react'
import { I18nProvider } from 'react-aria-components/I18nProvider'
import { Button, Tree, TreeItem, TreeItemContent, type Key } from 'react-aria-components/Tree'
import { ButtonControl } from '../ActionControls'
import { downloadFile } from '../AttachmentControl'
import { Hint } from '../Hint'
import type { InterfaceLocale } from '../InterfaceSettings'
import { controlProps, defaultAppearance, squareClass } from '../control-appearance'
import type { FileEntry } from './card-files'
import type { CardLabels } from './card-labels'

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

type Props = { entries: FileEntry[]; t: CardLabels; locale: InterfaceLocale; dark: boolean }

export function CardFiles({ entries, t, locale, dark }: Props) {
  const [expanded, setExpanded] = useState<Set<Key>>(() =>
    new Set(entries.filter(item => item.kind === 'attachments' && item.children.length).map(item => item.id)))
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
  function item(node: FileEntry) {
    const branch = node.kind !== 'file' && node.children.length > 0
    const action = branch ? () => toggle(node.id) : undefined
    return (
      <TreeItem key={node.id} id={node.id} textValue={node.name} aria-label={node.name} onAction={action}
        className={`rounded-md outline-none data-focus-visible:inset-ring data-focus-visible:inset-ring-accent
          ${branch ? 'cursor-pointer data-hovered:bg-elevated' : ''}`}>
        <TreeItemContent>
          {({ isExpanded, level }) => {
            const Icon = node.kind === 'file' ? fileIcon(node.file)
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
                  <span className="ms-auto shrink-0 px-2 text-xs text-muted tabular-nums">{size(node.file.size, locale)}</span>
                  <ButtonControl label={t('downloadFile') + ' ' + node.name} iconOnly leading={<IconDownload />}
                    appearance={appearance} onClick={() => downloadFile(node.file)} />
                </> : <span className="ms-2 shrink-0 text-xs text-muted tabular-nums">
                  {node.children.length || t('emptyFolder')}
                </span>}
              </div>
            )
          }}
        </TreeItemContent>
        {node.kind !== 'file' && node.children.map(item)}
      </TreeItem>
    )
  }
  return (
    <I18nProvider locale={locale}>
      <Tree aria-label={t('attachments')} expandedKeys={expanded} onExpandedChange={setExpanded}
        className="min-w-0 p-1" renderEmptyState={() => <p className="p-4 text-center text-sm text-muted">{t('emptyFolder')}</p>}>
        {entries.map(item)}
      </Tree>
    </I18nProvider>
  )
}
