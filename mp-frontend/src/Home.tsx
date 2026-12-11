import { useLingui } from '@lingui/react'

export function Home() {
  const { i18n } = useLingui()
  return (
    <main className="grid min-h-screen place-content-center gap-2 bg-slate-50 p-8 text-center text-slate-900">
      <h1 className="text-4xl font-semibold tracking-tight">{i18n._('app.name')}</h1>
      <p className="text-base text-slate-600">{i18n._('home.description')}</p>
    </main>
  )
}
