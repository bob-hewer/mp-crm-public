import { IconChartBar, IconLayoutList, IconLink, IconFolderPlus, IconLayoutRows, IconStar, IconTrash } from '@tabler/icons-react'
import type { CardTabMenu } from '../ui/card/CardTabs'
import { nextViewName } from '../ui/ViewTabs'
import { orderedLayout, removeLayoutTab, type LayoutTab } from './card-layout-model'
import { tiles } from './layout-rows'
import type { Layout } from './schema'

type Options = {
  layout: Layout
  tabs: LayoutTab[]
  selected?: LayoutTab
  pinned: boolean
  initial: boolean
  apply: (next: Layout, index: number) => void
}

export type AddSectionKind = 'linear' | 'relation' | 'analytics'

export function layoutTabMenu({ layout, tabs, selected, apply, pinned, initial }: Options, addSection: () => void, t: (key: string) => string,
  special?: { add: (kind: AddSectionKind) => void; relations: boolean }): CardTabMenu {
  const disabled = !selected || !!selected.service
  const add = [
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
  ]
  if (!selected || selected.service) return { add }
  const { index } = selected
  return {
    add,
    rename(title) {
      const next = structuredClone(layout)
      next[index].title = title
      delete next[index].titleKey
      apply(next, index)
    },
    commands: [
      { id: 'start', label: t('startTab'), icon: <IconStar />, disabled: initial, onClick: () => {
        const next = structuredClone(layout)
        for (const page of next) delete page.start
        next[index].start = true
        apply(next, index)
      } },
      { id: 'remove', label: t('removeTab'), tone: 'danger', icon: <IconTrash />, separatorBefore: true,
        disabled: pinned && index === 0 || !tabs.some(tab => !tab.service && tab.index !== index),
        onClick: () => {
          const result = removeLayoutTab(layout, tabs, index, pinned)
          if (result) apply(result.layout, result.index)
        } },
    ],
  }
}
