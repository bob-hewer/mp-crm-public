import type { Preview } from '@storybook/react-vite'
import { I18nProvider } from '@lingui/react'
import { createI18n } from '../src/i18n'
import '@fontsource-variable/nunito-sans/ytlc.css'
import '@fontsource-variable/nunito-sans/ytlc-italic.css'
import '../src/styles.css'

const i18n = createI18n(['en'])
const preview: Preview = {
  decorators: [
    (Story) => <I18nProvider i18n={i18n}><Story /></I18nProvider>,
  ],
  parameters: { layout: 'fullscreen' },
}

export default preview
