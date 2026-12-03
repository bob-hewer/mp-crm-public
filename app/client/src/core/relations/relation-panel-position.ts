export function relationPanelPosition(
  cell: { left: number; right: number; top: number; bottom: number; width: number; height: number },
  viewport: { width: number; height: number },
) {
  const margin = 12;
  const width = Math.min(560, viewport.width - margin * 2);
  const leftward = viewport.width - cell.left - margin < width;
  const upward = viewport.height - cell.top - margin < Math.min(420, viewport.height / 2);
  const left = Math.max(
    margin,
    Math.min(leftward ? cell.right - width : cell.left, viewport.width - width - margin),
  );
  const edge = upward
    ? Math.min(cell.bottom, viewport.height - margin)
    : Math.max(margin, cell.top);
  return {
    left: `${left}px`,
    top: upward ? 'auto' : `${edge}px`,
    bottom: upward ? `${viewport.height - edge}px` : 'auto',
    width: `${width}px`,
    maxHeight: `${Math.max(80, upward ? edge - margin : viewport.height - edge - margin)}px`,
    transformOrigin: `${leftward ? 'right' : 'left'} ${upward ? 'bottom' : 'top'}`,
    '--relation-panel-scale-x': String(Math.min(1, cell.width / width)),
  };
}
