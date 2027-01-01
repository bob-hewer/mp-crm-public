import { Textarea } from '../components/ui/textarea'
import { Slider } from '../components/ui/slider'
import { IconCheck, IconCopy, IconGripVertical, IconRefresh, IconX } from '@tabler/icons-react'
import { motion, useDragControls, useMotionValue } from 'motion/react'
import { useRef, useState, type ReactNode } from 'react'
import { ButtonControl } from './ActionControls'
import { NumberControl } from './ValueControls'
import { defaultAppearance } from './control-appearance'
import { Hint } from './Hint'
import type { useTypePreview } from './type-preview'

type PanelProps = {
  t: ReturnType<typeof useTypePreview>['t']
  compact?: boolean
  start?: boolean
  dark: boolean
  close: () => void
  toolbar: ReactNode
  children: ReactNode
}

export function FloatingPreviewPanel({ t, dark, close, toolbar, children, compact, start }: PanelProps) {
  const bounds = useRef<HTMLDivElement>(null)
  const panel = useRef<HTMLElement>(null)
  const drag = useDragControls()
  const x = useMotionValue(0)
  const y = useMotionValue(0)

  function move(key: string) {
    if (!bounds.current || !panel.current) return
    const width = bounds.current.clientWidth - panel.current.offsetWidth
    const height = bounds.current.clientHeight - panel.current.offsetHeight
    const left = start ? 0 : -width
    const right = start ? width : 0
    switch (key) {
      case 'ArrowLeft': x.set(Math.max(left, x.get() - 24)); break
      case 'ArrowRight': x.set(Math.min(right, x.get() + 24)); break
      case 'ArrowUp': y.set(Math.max(-height, y.get() - 24)); break
      case 'ArrowDown': y.set(Math.min(0, y.get() + 24)); break
      case 'Home': x.set(0); y.set(0); break
    }
  }

  return (
    <div ref={bounds} className={`pointer-events-none fixed inset-2 z-10 flex items-end sm:inset-4 ${start ? 'justify-start' : 'justify-end'}`}>
      <motion.aside ref={panel} aria-label={t('settingsTitle')} drag dragControls={drag}
        dragListener={false} dragConstraints={bounds} dragMomentum={false} dragElastic={0}
        style={{ x, y }}
        className={`pointer-events-auto flex max-h-full w-full flex-col overflow-hidden rounded-xl border border-current/15 shadow-xl ${compact
          ? 'max-w-sm' : 'h-[50dvh] max-w-[610px] min-[1120px]:h-[600px]'} ${dark
          ? 'bg-slate-900 text-slate-100' : 'bg-white text-slate-950'}`}>
        <header className="flex shrink-0 flex-wrap items-center gap-1 border-b border-current/10 p-2 text-xs">
          <Hint content={t('move')} trigger={
            <button type="button" aria-label={t('move')}
              className="flex min-w-6 flex-1 cursor-default touch-none items-center self-stretch rounded hover:bg-current/10"
              onPointerDown={event => drag.start(event)}
              onKeyDown={event => {
                if (event.key.startsWith('Arrow') || event.key === 'Home') {
                  event.preventDefault()
                  move(event.key)
                }
              }}>
              <IconGripVertical size={18} />
              <span className="hidden select-none sm:inline">{t('settingsTitle')}</span>
            </button>
          } />
          {toolbar}
          <button aria-label={t('hidePanel')} className="cursor-pointer rounded p-1 hover:bg-current/10"
            onClick={close}><IconX size={18} /></button>
        </header>
        {children}
      </motion.aside>
    </div>
  )
}

export function PreviewActions({ t, dark, text, reset }: Pick<PanelProps, 't' | 'dark'> & {
  text: string
  reset: () => void
}) {
  const [copy, setCopy] = useState<{ text: string; result: 'copied' | 'manual' }>()
  const { border, radius } = defaultAppearance
  const action = { dark, border, radius }
  const result = copy?.text === text ? copy.result : undefined

  async function copyAll() {
    try {
      await navigator.clipboard.writeText(text)
      setCopy({ text, result: 'copied' })
    } catch {
      setCopy({ text, result: 'manual' })
    }
  }

  return (
    <>
      {result === 'manual' && (
        <label className="shrink-0 px-3 text-xs">{t('manual')}
          <Textarea readOnly value={text} rows={2} onFocus={event => event.target.select()}
            className="font-mono select-text" />
        </label>
      )}
      <footer className="flex shrink-0 flex-wrap justify-between gap-1 border-t border-current/10 p-2">
        <ButtonControl label={t('reset')} leading={<IconRefresh />} appearance={{ ...action, variant: 'ghost', tone: 'content' }}
          onClick={() => { reset(); setCopy(undefined) }} />
        <ButtonControl label={t(result === 'copied' ? 'copied' : 'copyAll')}
          leading={result === 'copied' ? <IconCheck /> : <IconCopy />}
          appearance={{ ...action, variant: 'solid', tone: 'accent' }} onClick={copyAll} />
      </footer>
    </>
  )
}

export function PreviewSizeRow({ t, dark, compact, label, value, bounds, change }: Pick<PanelProps, 't' | 'dark' | 'compact'> & {
  label: string
  value: number
  bounds: { min: number; max: number; step?: number }
  change: (next: number) => void
}) {
  const columns = compact ? 'grid-cols-[minmax(0,1fr)_5.5rem] gap-1' : 'grid-cols-[minmax(0,1fr)_6rem] gap-2 @sm:grid-cols-[minmax(0,11rem)_minmax(0,1fr)_6rem]'
  return (
    <div className="@container">
      <div className={`grid items-center py-1 ${columns}`}>
        <span className="wrap-anywhere">{label}</span>
        <Slider aria-label={label} {...bounds} value={value}
          onValueChange={change}
          className={`min-w-0 cursor-pointer ${compact ? 'col-start-1 row-start-2 h-3' : 'hidden @sm:block'}`} />
        <div className={compact ? 'col-start-2 row-span-2 row-start-1' : undefined}>
          <NumberControl appearance={{ ...defaultAppearance, dark, size: 'sm', fontSize: 'sm' }} label={label} {...bounds} value={value}
            increase={t('increaseMetric') + ' ' + label} decrease={t('decreaseMetric') + ' ' + label}
            onValueChange={next => { if (next !== null) change(next) }} />
        </div>
      </div>
    </div>
  )
}
