import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter } from 'react-router'
import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { App } from './App'
import { createI18n } from './i18n'
import '@fontsource-variable/nunito-sans/wght.css'
import '@fontsource-variable/nunito-sans/wght-italic.css'
import './styles.css'

// Make the Storybook alternatives available for comparison on real screens during development.
if (import.meta.env.DEV) {
  void import('./ui/preview-fonts.css')
}

const i18n = createI18n(navigator.languages)
document.documentElement.lang = i18n.locale
const queryClient = new QueryClient()
const container = document.getElementById('root')
if (!container) throw new Error('Missing React root element')

createRoot(container).render(
  <StrictMode>
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={queryClient}>
        <BrowserRouter>
          <App />
        </BrowserRouter>
      </QueryClientProvider>
    </I18nProvider>
  </StrictMode>,
)
