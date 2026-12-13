import { IconGripVertical, IconX } from '@tabler/icons-react'
import { motion, useDragControls, useMotionValue } from 'motion/react'
import { useRef, type ReactNode } from 'react'
import { Hint } from './Hint'
import type { useTypePreview } from './type-preview'

type PanelProps = {
  t: ReturnType<typeof useTypePreview>['t']
  compact?: boolean
  dark: boolean
  close: () => void
  toolbar: ReactNode
  children: ReactNode
}

export function FloatingPreviewPanel({ t, dark, close, toolbar, children, compact }: PanelProps) {
  const bounds = useRef<HTMLDivElement>(null)
  const panel = useRef<HTMLElement>(null)
  const drag = useDragControls()
  const x = useMotionValue(0)
  const y = useMotionValue(0)

  function move(key: string) {
    if (!bounds.current || !panel.current) return
    const width = bounds.current.clientWidth - panel.current.offsetWidth
    const height = bounds.current.clientHeight - panel.current.offsetHeight
    switch (key) {
      case 'ArrowLeft': x.set(Math.max(-width, x.get() - 24)); break
      case 'ArrowRight': x.set(Math.min(0, x.get() + 24)); break
      case 'ArrowUp': y.set(Math.max(-height, y.get() - 24)); break
      case 'ArrowDown': y.set(Math.min(0, y.get() + 24)); break
      case 'Home': x.set(0); y.set(0); break
    }
  }

  return (
    <div ref={bounds} className="pointer-events-none fixed inset-2 z-10 flex items-end justify-end sm:inset-4">
      <motion.aside ref={panel} aria-label={t('settingsTitle')} drag dragControls={drag}
        dragListener={false} dragConstraints={bounds} dragMomentum={false} dragElastic={0}
        style={{ x, y }}
        className={`pointer-events-auto flex max-h-full w-full flex-col overflow-hidden rounded-xl border border-current/15 shadow-xl ${compact
          ? 'max-w-sm' : 'h-[50dvh] max-w-[610px] min-[1120px]:h-[600px]'} ${dark
          ? 'bg-slate-900 text-slate-100' : 'bg-white text-slate-950'}`}>
        <header className="flex shrink-0 flex-wrap items-center gap-1 border-b border-current/10 p-2 text-xs">
          <Hint content={t('move')} trigger={
            <button type="button" aria-label={t('move')}
              className="flex min-w-6 flex-1 cursor-grab touch-none items-center self-stretch rounded hover:bg-current/10 active:cursor-grabbing"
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
