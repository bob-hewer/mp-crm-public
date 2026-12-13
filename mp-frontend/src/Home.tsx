import { useLingui } from '@lingui/react'
import { defaultGap, gaps, textClasses } from './ui/typography'

export function Home() {
  const { i18n } = useLingui()
  return (
    <main className={`grid min-h-screen place-content-center ${gaps[defaultGap]} bg-page p-8 text-center text-content`}>
      <h1 className={textClasses('h1')}>{i18n._('app.name')}</h1>
      <p className={`${textClasses('body')} text-muted`}>{i18n._('home.description')}</p>
    </main>
  )
}
