export interface NodeBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface ConnectionGeometry {
  sourceX: number;
  sourceY: number;
  targetX: number;
  targetY: number;
  sourceBounds?: NodeBounds;
  targetBounds?: NodeBounds;
  targetPosition?: 'top' | 'left';
}
// Both the preview and persisted edge use the same geometry. Only a curve that
// enters either endpoint's node switches to a rounded route around their bounds.
export function connectionPath(g: ConnectionGeometry): string {
  const { sourceX: sx, sourceY: sy, targetX: tx, targetY: ty } = g;
  if (g.targetPosition === 'left') {
    const side = Math.min(sx, tx, g.sourceBounds?.x ?? sx, g.targetBounds?.x ?? tx) - 44;
    const bottom = sy + 32;
    return `M ${sx} ${sy} L ${sx} ${bottom - 12} Q ${sx} ${bottom} ${sx - 12} ${bottom} L ${side + 12} ${bottom} Q ${side} ${bottom} ${side} ${bottom - 12} L ${side} ${ty + 12} Q ${side} ${ty} ${side + 12} ${ty} L ${tx} ${ty}`;
  }
  const bend = ty >= sy ? Math.max(1, (ty - sy) / 2) : Math.max(32, (sy - ty) / 2);
  const c1 = sy + bend,
    c2 = ty - bend;
  const bounds = [g.sourceBounds, g.targetBounds].filter((b): b is NodeBounds => !!b);
  let collision = false;
  for (let i = 1; i < 80; i++) {
    const t = i / 80,
      u = 1 - t;
    const x = u * u * u * sx + 3 * u * u * t * sx + 3 * u * t * t * tx + t * t * t * tx;
    const y = u * u * u * sy + 3 * u * u * t * c1 + 3 * u * t * t * c2 + t * t * t * ty;
    if (
      bounds.some(
        (b) => x > b.x + 1 && x < b.x + b.width - 1 && y > b.y + 1 && y < b.y + b.height - 1,
      )
    ) {
      collision = true;
      break;
    }
  }
  if (!collision) return `M ${sx} ${sy} C ${sx} ${c1}, ${tx} ${c2}, ${tx} ${ty}`;
  const left = Math.min(sx, tx, ...bounds.map((b) => b.x)) - 36;
  const right = Math.max(sx, tx, ...bounds.map((b) => b.x + b.width)) + 36;
  const side =
    Math.abs(sx - left) + Math.abs(tx - left) < Math.abs(sx - right) + Math.abs(tx - right)
      ? left
      : right;
  const points = [
    [sx, sy],
    [sx, sy + 32],
    [side, sy + 32],
    [side, ty - 32],
    [tx, ty - 32],
    [tx, ty],
  ] as const;
  let path = `M ${sx} ${sy}`;
  for (let i = 1; i < points.length - 1; i++) {
    const previous = points[i - 1]!,
      current = points[i]!,
      next = points[i + 1]!;
    const before = Math.hypot(current[0] - previous[0], current[1] - previous[1]);
    const after = Math.hypot(next[0] - current[0], next[1] - current[1]);
    const radius = Math.min(18, before / 2, after / 2);
    const ax = current[0] + ((previous[0] - current[0]) * radius) / (before || 1);
    const ay = current[1] + ((previous[1] - current[1]) * radius) / (before || 1);
    const bx = current[0] + ((next[0] - current[0]) * radius) / (after || 1);
    const by = current[1] + ((next[1] - current[1]) * radius) / (after || 1);
    path += ` L ${ax} ${ay} Q ${current[0]} ${current[1]} ${bx} ${by}`;
  }
  return `${path} L ${tx} ${ty}`;
}
