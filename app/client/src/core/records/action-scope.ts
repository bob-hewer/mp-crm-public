export type ActionScope = 'object' | 'record' | 'selection';

/** Presentation names are compatibility inputs, never independent catalogues. */
export function actionScope(surface: string): string {
  if (['list', 'kanban', 'calendar'].includes(surface)) return 'object';
  if (['compact', 'modal'].includes(surface)) return 'record';
  if (surface === 'bulk') return 'selection';
  return surface;
}
