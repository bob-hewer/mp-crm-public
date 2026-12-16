import type { Meta, StoryObj } from '@storybook/react-vite'
import { useState } from 'react'
import en from '../../resources/i18n/en/workspace.json'
import ru from '../../resources/i18n/ru/workspace.json'
import type { InterfaceLocale } from './InterfaceSettings'
import { usePreviewTheme } from './preview-theme'
import { VisibleFields } from './VisibleFields'

const names = ['stage', 'tags', 'files', 'tasks'] as const

function FieldMenu({ dark = false, locale = 'ru' }: { dark?: boolean; locale?: InterfaceLocale }) {
  const { style } = usePreviewTheme(dark)
  const t = locale === 'ru' ? ru : en
  const [shown, change] = useState(['stage', 'tags'])
  return <div style={style} className="w-64 rounded-lg bg-surface p-1.5 text-content">
    <VisibleFields dark={dark} label={t['crm.visibleFields']} searchLabel={t['crm.findField']} emptyLabel={t['crm.noFields']}
      items={names.map(key => ({ key, label: t[`crm.${key}`], visible: shown.includes(key) }))}
      change={(key, visible) => change(prev => visible ? [...prev, key] : prev.filter(name => name !== key))} />
  </div>
}

const meta = { title: 'Components/Visible fields', component: FieldMenu } satisfies Meta<typeof FieldMenu>
export default meta
export const Selection: StoryObj<typeof meta> = {}
