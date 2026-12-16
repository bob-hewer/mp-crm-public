import type { Meta, StoryObj } from '@storybook/react-vite'
import { CardPreview } from './CardPreview'

const meta = { title: 'Components/Record Card', component: CardPreview } satisfies Meta<typeof CardPreview>
export default meta
type Story = StoryObj<typeof meta>

export const Panel: Story = {}
export const Dialog: Story = { args: { modal: true } }
export const WithPipeline: Story = { args: { showStages: true } }
export const Company: Story = { args: { initialIndex: 2 } }
export const CompanyWithPriority: Story = { args: { initialIndex: 2, priorityEnabled: true } }
