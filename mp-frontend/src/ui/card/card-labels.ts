import { useMemo } from 'react'
import type body from '../../../resources/i18n/en/card-body.json'
import type en from '../../../resources/i18n/en/card.json'
import type { InterfaceLocale } from '../InterfaceSettings'
import { useComponentLabels } from '../component-labels'
import type { PrimitiveKey } from '../primitive-preview'
import { frameKey, frameSources, type FrameLabels } from './card-frame-labels'

type CardKey = PrimitiveKey | Parameters<FrameLabels>[0] | keyof typeof en | keyof typeof body

export function useCardLabels(locale: InterfaceLocale) {
  const text = useComponentLabels(locale, 'type-scale', 'primitives', ...frameSources, 'card', 'card-body')
  return useMemo(() => (key: CardKey) => text(frameKey(key)), [text])
}

export type CardLabels = ReturnType<typeof useCardLabels>
