import type { Meta, StoryObj } from '@storybook/react-vite'
import { fn } from 'storybook/test'
import { ShellPreview } from './ShellPreview'

const meta = { title: 'Workspace/Shell', component: ShellPreview, args: { onCommand: fn() } } satisfies Meta<typeof ShellPreview>
export default meta
type Story = StoryObj<typeof meta>
export const Russian: Story = { args: { initialLocale: 'ru' } }
export const English: Story = { args: { initialLocale: 'en' } }
