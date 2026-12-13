import { StrictMode, useRef } from 'react'
import { createRoot } from 'react-dom/client'
import labels from '../resources/i18n/ru/fields.json'
import '../src/styles.css'
import { RelationSamples } from '../src/ui/RelationSamples'
import { ControlPortalContext } from '../src/ui/control-portal'
import { initialThemes, themeVariables } from '../src/ui/order-theme'
import { primitiveMessages } from '../src/ui/primitive-preview'

const messages = { ...primitiveMessages.ru, ...labels }

function Fixture() {
  const portal = useRef<HTMLDivElement>(null)
  return (
    <ControlPortalContext.Provider value={portal}>
      <div style={themeVariables(initialThemes.light, false)} className="font-sans text-content">
        <div className="flex flex-wrap items-start">
          <RelationSamples t={key => messages[key]} dark={false} disabled={false} showTypes={false} />
        </div>
        <div ref={portal} />
      </div>
    </ControlPortalContext.Provider>
  )
}

createRoot(document.querySelector('main')!).render(<StrictMode><Fixture /></StrictMode>)
