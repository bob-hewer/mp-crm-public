import { IconFocusCentered, IconMinus, IconPlus, IconTopologyStar } from '@tabler/icons-react'
import { Panel, useReactFlow } from '@xyflow/react'
import { ButtonControl } from '../ui/ActionControls'
import { ControlGroup } from '../ui/ControlGroup'
import { usePipelineLabels } from './pipeline-labels'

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
