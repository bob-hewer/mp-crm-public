import type { Meta, StoryObj } from '@storybook/react-vite'
import { useState } from 'react'
import type en from '../../resources/i18n/en/workspace.json'
import { useComponentLabels } from './component-labels'
import type { InterfaceLocale } from './InterfaceSettings'
import { usePreviewTheme } from './preview-theme'
import { VisibleFields } from './VisibleFields'

const names = ['stage', 'tags', 'files', 'tasks'] as const

function FieldMenu({ dark = false, locale = 'ru' }: { dark?: boolean; locale?: InterfaceLocale }) {
  const { style } = usePreviewTheme(dark)
  const t = useComponentLabels<keyof typeof en>(locale, 'workspace')
  const [shown, change] = useState(['stage', 'tags', 'task.tags'])
  const [active, expand] = useState<string>()
  const children = names.map(name => ({
    key: 'task.' + name, label: t(`crm.${name}`), visible: shown.includes('task.' + name),
  }))
  const related = children.filter(item => item.visible).map(item => ({ ...item, label: t('crm.taskOverview') + '.' + item.label }))
  return <div style={style} className="w-64 rounded-lg bg-surface p-1.5 text-content">
    <VisibleFields dark={dark} label={t('crm.visibleFields')} searchLabel={t('crm.findField')} emptyLabel={t('crm.noFields')}
      relations={{ groups: [{ key: 'task', label: t('crm.taskOverview') }], active, expand, children }}
      items={[...names.map(key => ({ key, label: t(`crm.${key}`), visible: shown.includes(key) })), ...related]}
      change={(key, visible) => change(prev => visible ? [...prev, key] : prev.filter(name => name !== key))} />
  </div>
}

const meta = { title: 'Components/Visible fields', component: FieldMenu } satisfies Meta<typeof FieldMenu>
export default meta
export const Selection: StoryObj<typeof meta> = {}
