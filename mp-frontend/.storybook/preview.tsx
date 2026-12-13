import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { Preview } from '@storybook/react-vite'
import { I18nProvider } from '@lingui/react'
import { createI18n } from '../src/i18n'
import '../src/styles.css'
import '../src/ui/overlay-scroll'

const client = new QueryClient()
const i18n = createI18n(['en'])
const preview: Preview = {
  decorators: [
    (Story) => <I18nProvider i18n={i18n}><QueryClientProvider client={client}><Story /></QueryClientProvider></I18nProvider>,
  ],
  parameters: { layout: 'fullscreen' },
}

export default preview
