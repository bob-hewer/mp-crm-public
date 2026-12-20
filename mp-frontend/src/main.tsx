import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { createBrowserRouter, RouterProvider } from 'react-router'
import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { App } from './App'
import { createI18n } from './i18n'
import './styles.css'
import './ui/overlay-scroll'

// Make the Storybook alternatives available for comparison on real screens during development.
if (import.meta.env.DEV) {
  void import('./ui/preview-fonts.css')
}

const i18n = createI18n(navigator.languages)
document.title = i18n._('app.name')
const queryClient = new QueryClient()
const router = createBrowserRouter([{ path: '*', element: <App /> }])
const container = document.getElementById('root')
if (!container) throw new Error('Missing React root element')

createRoot(container).render(
  <StrictMode>
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </I18nProvider>
  </StrictMode>,
)
