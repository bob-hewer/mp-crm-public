import type { Meta, StoryObj } from '@storybook/react-vite'
import { Fields } from './FieldPreview'

const meta = { title: 'Foundations/Fields', component: Fields } satisfies Meta<typeof Fields>
export default meta
type Story = StoryObj<typeof meta>
export const Russian: Story = { args: { locale: 'ru' } }
export const English: Story = { args: { locale: 'en' } }
export const Attachments: Story = { args: { locale: 'ru', attachmentsOnly: true } }
export const Relations: Story = { args: { locale: 'ru', relationsOnly: true } }
export const RestrictedRelations: Story = { args: { locale: 'ru', restricted: true } }
export const Linear: Story = { args: { locale: 'ru', linear: true } }
