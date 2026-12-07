import { GridStackEngine } from 'gridstack/dist/gridstack-engine.js';
import { vacatedWidgetPosition, type WidgetPlacement } from '@core/layouts/widget-authoring';
import { overlaps, type LayoutWidget } from '@core/layouts/widget-contracts';

// Dashboard documents store half units. GridStack uses whole grid cells.
function gridPosition(widget: LayoutWidget) {
  return { id: widget.id, x: widget.x, y: widget.y * 2, w: widget.width, h: widget.height * 2 };
}

/** Use a disposable engine for each explicit preview or committed keyboard placement. */
export const placeDashboardWidget: WidgetPlacement = (source, moved, resizing = false) => {
  const original = source.find(({ id }) => id === moved.id);
  if (!original || moved.x < 0 || moved.x + moved.width > 12 || moved.y > 9999) return;

  const other = source.filter(({ id }) => id !== moved.id);
  const displaced = other.filter((widget) => overlaps(widget, moved));
  const stationary = other.filter((widget) => !overlaps(widget, moved));
  const first = displaced[0];
  const vacated = first && !resizing ? vacatedWidgetPosition(original, first) : undefined;
  const swap =
    vacated && !overlaps(vacated, moved) && !stationary.some((widget) => overlaps(widget, vacated))
      ? vacated
      : undefined;

  const grid = new GridStackEngine({ column: 12, mode: 'float' }).batchUpdate();
  function lockPlacement(widget: LayoutWidget) {
    grid.addNode(gridPosition(widget)).locked = true;
  }
  stationary.forEach(lockPlacement);
  const active = grid.addNode(gridPosition(original));
  const partner =
    swap &&
    first &&
    first.width === original.width &&
    first.height === original.height &&
    first.x === moved.x &&
    first.y === moved.y
      ? grid.addNode(gridPosition(first))
      : undefined;
  if (partner && grid.swap(active, partner)) partner.locked = true;
  else {
    if (partner) grid.removeNode(partner, false);
    grid.moveNode(active, { ...gridPosition(moved), pack: false });
    if (swap) lockPlacement(swap);
  }
  active.locked = true;

  // Place overlaps in document order. Locked nodes keep their rows while GridStack
  // finds room below them for each displaced widget.
  for (const widget of swap ? displaced.slice(1) : displaced)
    lockPlacement(resizing ? { ...widget, y: moved.y + moved.height } : widget);
  grid.batchUpdate(false, false);
  if (grid.nodes.some(({ y }) => y! / 2 > 9999)) return;
  const placements = new Map(grid.nodes.map((node) => [node.id, node]));
  return source.map((widget) => {
    const item = widget.id === moved.id ? moved : widget;
    const { x, y, w, h } = placements.get(item.id)!;
    return x === item.x && y === item.y * 2 && w === item.width && h === item.height * 2
      ? item
      : { ...item, x: x!, y: y! / 2, width: w!, height: h! / 2 };
  });
};
