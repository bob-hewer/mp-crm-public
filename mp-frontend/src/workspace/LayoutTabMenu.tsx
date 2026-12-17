import { IconChartBar, IconLayoutList, IconLink, IconFolderPlus, IconLayoutRows, IconPencil, IconStar, IconTrash } from '@tabler/icons-react'
import { useRef, useState } from 'react'
import { InputControl } from '../ui/ActionControls'
import { ActionMenu } from '../ui/ActionMenu'
import { MoreButton } from '../ui/MoreButton'
import { nextViewName, viewTabButton } from '../ui/ViewTabs'
import { orderedLayout, removeLayoutTab, type LayoutTab } from './card-layout-model'
import { tiles } from './layout-rows'
import { useLabels } from './runtime'
import type { Layout } from './schema'

type Options = {
  layout: Layout
  tabs: LayoutTab[]
  selected?: LayoutTab
  apply: (next: Layout, index: number) => void
}

export type AddSectionKind = 'linear' | 'relation' | 'analytics'

export function tabAddMenu({ layout, tabs, selected, apply }: Options, addSection: () => void, t: (key: string) => string,
  special?: { add: (kind: AddSectionKind) => void; relations: boolean }) {
  const disabled = !selected || !!selected.service
  return {
    label: t('addTabOrSection'),
    items: [
      { id: 'tab', label: t('addTab'), icon: <IconFolderPlus />, onClick: () => {
        const next = orderedLayout(layout, tabs)
        const title = nextViewName(t('newTab'), tabs.map(tab => tab.name))
        next.push({ title, groups: [tiles(0)] })
        apply(next, next.length - 1)
      } },
      { id: 'section', label: t('addSection'), icon: <IconLayoutRows />, disabled, onClick: addSection },
      ...special ? [
        { id: 'linear', label: t('linearBlock'), icon: <IconLayoutList />, disabled, onClick: () => special.add('linear') },
        ...special.relations ? [{ id: 'relation', label: t('addToManyRelation'), icon: <IconLink />,
          disabled, onClick: () => special.add('relation') }] : [],
        { id: 'analytics', label: t('analytics'), icon: <IconChartBar />, disabled, onClick: () => special.add('analytics') },
      ] : [],
    ],
  }
}

export function LayoutTabMenu({ dark, pinned, layout, tabs, selected, apply, initial }: Options & {
  dark: boolean; pinned: boolean; initial: boolean
}) {
  const { t, action, input } = useLabels(dark)
  const [name, rename] = useState<string>()
  const editor = useRef<HTMLInputElement>(null)
  if (!selected || selected.service) return null
  const { index } = selected
  function finish() {
    const title = name?.trim()
    if (title && title !== selected?.name) {
      const next = structuredClone(layout)
      next[index].title = title
      delete next[index].titleKey
      apply(next, index)
    }
    rename(undefined)
  }
  return <>
    <ActionMenu label={t('tabOptions')} appearance={action} finalFocus={() => editor.current ?? true}
      trigger={<MoreButton {...viewTabButton} aria-label={t('tabOptions')} />} items={[
        { id: 'rename', label: t('renameView'), icon: <IconPencil />, onClick: () => rename(selected.name) },
        { id: 'start', label: t('startTab'), icon: <IconStar />, disabled: initial, onClick: () => {
          const next = structuredClone(layout)
          for (const page of next) delete page.start
          next[index].start = true
          apply(next, index)
        } },
        { id: 'remove', label: t('removeTab'), icon: <IconTrash />, separatorBefore: true,
          disabled: pinned && index === 0 || !tabs.some(tab => !tab.service && tab.index !== index),
          onClick: () => {
            const result = removeLayoutTab(layout, tabs, index, pinned)
            if (result) apply(result.layout, result.index)
          } },
      ]} />
    {name !== undefined && <div className="absolute inset-0 z-10 rounded-md bg-surface">
      <InputControl ref={editor} label={t('tabName')} appearance={{ ...input, size: 'sm', fontSize: 'sm' }}
        value={name} onValueChange={rename} onFocus={event => event.currentTarget.select()} onBlur={finish}
        onKeyDown={event => {
          event.stopPropagation()
          if (event.nativeEvent.isComposing || !['Enter', 'Escape'].includes(event.key)) return
          event.preventDefault()
          if (event.key === 'Enter') finish()
          else rename(undefined)
        }} />
    </div>}
  </>
}
