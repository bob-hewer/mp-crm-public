import type { Meta, StoryObj } from '@storybook/react-vite'
import { useState } from 'react'
import type { InterfaceLocale } from '../InterfaceSettings'
import { usePreviewTheme } from '../preview-theme'
import { StageSample, type Stage } from './StageSample'

function PipelineField({ draft = false, branches = false, dark = false, locale = 'ru' }: {
  draft?: boolean; branches?: boolean; dark?: boolean; locale?: InterfaceLocale
}) {
  const { style } = usePreviewTheme(dark)
  const [stage, change] = useState<Stage>(branches || draft ? 'receivedStage' : 'activeStage')
  return <div style={style} className="max-w-[640px] bg-surface p-1.25 text-content">
    <StageSample branches={branches} dark={dark} locale={locale} value={draft ? 'receivedStage' : stage} onChange={draft ? undefined : change} />
  </div>
}

const meta = { title: 'Components/Fields/Pipeline', component: PipelineField } satisfies Meta<typeof PipelineField>
export default meta
type Story = StoryObj<typeof meta>

export const InProgress: Story = {}
export const Branches: Story = { args: { branches: true } }
export const Draft: Story = { args: { draft: true } }
