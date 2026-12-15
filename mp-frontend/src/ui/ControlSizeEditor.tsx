import { NumberField } from '@base-ui/react/number-field'
import { IconMinus, IconPlus } from '@tabler/icons-react'
import { Hint } from './Hint'
import { controlMetrics, controlSizes, controlTokens, type ControlScale } from './control-size'
import type { useTypePreview } from './type-preview'

const metrics = {
  height: { label: 'controlHeight', min: 16, max: 160 },
  font: { label: 'controlFont', min: 8, max: 96 },
  padding: { label: 'controlPadding', min: 0, max: 96 },
  icon: { label: 'controlIcon', min: 8, max: 96 },
  gap: { label: 'controlGap', min: 0, max: 64 },
} as const

const stepper = 'grid w-6 shrink-0 cursor-pointer place-items-center rounded hover:bg-current/10 disabled:cursor-default disabled:opacity-30'

export function ControlSizeEditor({ t, scale, change }: {
  t: ReturnType<typeof useTypePreview>['t']
  scale: ControlScale
  change: (value: ControlScale) => void
}) {
  return (
    <div className="min-h-0 overflow-auto overscroll-contain p-3 text-xs">
      <p className="mb-2">{t('controlHint')}</p>
      <table className="w-full min-w-[510px] table-fixed text-center">
        <thead>
          <tr>
            <th className="w-20 py-2 text-start">{t('size')}</th>
            {controlMetrics.map(metric => <th key={metric}>{t(metrics[metric].label)}</th>)}
          </tr>
        </thead>
        <tbody>
          {controlSizes.map(size => (
            <tr key={size} className="border-t border-current/10">
              <th scope="row" className="text-start">{size}
                <span className="block font-mono text-[10px] font-normal opacity-70">{controlTokens(size).font.slice(2)}</span>
              </th>
              {controlMetrics.map(metric => {
                const { label, min, max } = metrics[metric]
                const name = `${size} · ${t(label)}`
                return (
                  <Hint key={metric} content={controlTokens(size)[metric]} trigger={
                    <td className="px-0.5 py-1">
                      <NumberField.Root value={scale[size][metric]} min={min} max={max}
                        onValueChange={value => {
                          if (value !== null) change({ ...scale, [size]: { ...scale[size], [metric]: value } })
                        }}>
                        <NumberField.Group className="flex h-8 rounded-md border border-current/20">
                          <NumberField.Decrement aria-label={`${t('decreaseMetric')} ${name}`} className={stepper}>
                            <IconMinus size={13} />
                          </NumberField.Decrement>
                          <NumberField.Input aria-label={name} className="min-w-0 flex-1 text-center tabular-nums" />
                          <NumberField.Increment aria-label={`${t('increaseMetric')} ${name}`} className={stepper}>
                            <IconPlus size={13} />
                          </NumberField.Increment>
                        </NumberField.Group>
                      </NumberField.Root>
                    </td>
                  } />
                )
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
