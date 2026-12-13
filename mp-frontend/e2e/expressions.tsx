import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import labels from '../resources/i18n/ru/fields.json'
import '../src/styles.css'
import '../src/ui/overlay-scroll'
import { ExpressionSamples } from '../src/ui/ExpressionSamples'
import { primitiveMessages } from '../src/ui/primitive-preview'
import { initialThemes, themeVariables } from '../src/ui/order-theme'

const messages = { ...primitiveMessages.ru, ...labels }

createRoot(document.querySelector('main')!).render(
  <StrictMode>
    <div style={themeVariables(initialThemes.light, false)} className="flex flex-wrap items-start">
      <ExpressionSamples t={key => messages[key]} dark={false} disabled={false} showTypes={false} />
    </div>
  </StrictMode>,
)
