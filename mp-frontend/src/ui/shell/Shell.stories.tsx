import type { Meta, StoryObj } from '@storybook/react-vite'
import { ShellPreview } from './ShellPreview'

const meta = { title: 'Workspace/Shell', component: ShellPreview } satisfies Meta<typeof ShellPreview>
export default meta
type Story = StoryObj<typeof meta>
export const Russian: Story = { args: { initialLocale: 'ru' } }
export const English: Story = { args: { initialLocale: 'en' } }
