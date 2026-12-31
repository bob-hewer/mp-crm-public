import { IconFocusCentered, IconMinus, IconPlus, IconTopologyStar } from '@tabler/icons-react'
import { Panel, useReactFlow, type AriaLabelConfig } from '@xyflow/react'
import { componentI18n } from '../i18n'
import { ButtonControl } from '../ui/ActionControls'
import { ControlGroup } from '../ui/ControlGroup'
import { usePipelineLabels } from './pipeline-labels'

export function graphAccessibility(locale: string, nodeHelp: string, moved: string): Partial<AriaLabelConfig> {
  const labels = componentI18n(locale, 'workflows')
  return {
    'node.a11yDescription.default': nodeHelp,
    'node.a11yDescription.keyboardDisabled': nodeHelp,
    'edge.a11yDescription.default': labels._('workflows.edgeHelp'),
    'handle.ariaLabel': labels._('workflows.port'),
    'node.a11yDescription.ariaLiveMessage': ({ x, y }) => moved + ' ' + x + ', ' + y,
  }
}

export function GraphControls({ dark, reset }: { dark: boolean; reset: () => void }) {
  const { t, input } = usePipelineLabels(dark)
  const api = useReactFlow()
  return <Panel position="top-left">
    <ControlGroup appearance={input}>
      <ButtonControl label={t('zoomIn')} appearance={input} iconOnly leading={<IconPlus />} onClick={() => void api.zoomIn()} />
      <ButtonControl label={t('zoomOut')} appearance={input} iconOnly leading={<IconMinus />} onClick={() => void api.zoomOut()} />
      <ButtonControl label={t('fit')} appearance={input} iconOnly leading={<IconFocusCentered />} onClick={() => void api.fitView()} />
      <ButtonControl label={t('reset')} appearance={input} iconOnly leading={<IconTopologyStar />} onClick={reset} />
    </ControlGroup>
  </Panel>
}
