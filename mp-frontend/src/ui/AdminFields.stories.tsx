import type { Meta, StoryObj } from '@storybook/react-vite'
import { Fields } from './FieldPreview'

const meta = { title: 'Foundations/Admin Fields', component: Fields, args: { admin: true, locale: 'ru' } } satisfies Meta<typeof Fields>
export default meta
type Story = StoryObj<typeof meta>
export const Russian: Story = {}
export const English: Story = { args: { locale: 'en' } }
export const Linear: Story = { args: { linear: true } }
