import type { Meta, StoryObj } from '@storybook/react-vite'
import { useState } from 'react'
import { ColorIconField, colorIconLabels, type ColorIconValue } from './ColorIconField'
import { FieldSet } from './field-presentation'
import { Showcase } from './Showcase'

function Examples() {
  const [standard, setStandard] = useState<ColorIconValue>({ color: 'rose', icon: 'heart' })
  const [wide, setWide] = useState<ColorIconValue>({ color: 'primary' })
  return <Showcase title={locale => colorIconLabels(locale)('title')}>
    {({ dark, locale }) => {
      const t = colorIconLabels(locale)
      return <FieldSet usage="admin" locale={locale}>
        <div className="flex flex-wrap gap-8 rounded-xl bg-surface p-5">
          <div className="grid justify-items-start gap-2">
            <h2 className="font-semibold">{t('standard')}</h2>
            <ColorIconField {...standard} label={t('standard')} dark={dark} onChange={setStandard} />
            <output className="text-sm text-muted">{[standard.color, standard.icon].filter(Boolean).join(' · ')}</output>
          </div>
          <div className="grid justify-items-start gap-2">
            <h2 className="font-semibold">{t('wide')}</h2>
            <ColorIconField {...wide} wide label={t('wide')} dark={dark} onChange={setWide} />
            <output className="text-sm text-muted">{[wide.color, wide.icon].filter(Boolean).join(' · ')}</output>
          </div>
          <div className="ms-auto grid content-start justify-items-end gap-2">
            <h2 className="font-semibold">{t('disabled')}</h2>
            <ColorIconField disabled label={t('disabled')} dark={dark} color="#64748b" icon="star-filled" onChange={() => {}} />
          </div>
        </div>
      </FieldSet>
    }}
  </Showcase>
}

const meta = { title: 'Components/Color and icon', component: Examples } satisfies Meta<typeof Examples>
export default meta
type Story = StoryObj<typeof meta>
export const Default: Story = {}
