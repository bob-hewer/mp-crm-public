import { ref, shallowRef } from 'vue';

/** Native list-folder drag used by the task workspace's navigation. */
export function useSidebarRowDrag<Row extends { id: string }>(options: {
  writable: (row: Row) => boolean;
  isGroup: (row: Row) => boolean;
  parent: (row: Row) => string;
}) {
  const dragging = shallowRef<Row>();
  const targetId = ref<string>();

  function startDrag(event: DragEvent, row?: Row) {
    if (!row || !options.writable(row) || !event.dataTransfer) return;
    dragging.value = row;
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', row.id);
  }
  function endDrag() {
    dragging.value = undefined;
    targetId.value = undefined;
  }
  function destination(over?: Row) {
    const source = dragging.value;
    if (!source || !options.writable(source) || source.id === over?.id) return;
    if (options.isGroup(source) && over && options.parent(over)) return;
    if (!options.isGroup(source) && over && options.isGroup(over))
      return { parentId: over.id, before: undefined };
    return { parentId: over ? options.parent(over) : '', before: over?.id };
  }
  function allowDrop(event: DragEvent, over?: Row) {
    if (!destination(over)) {
      targetId.value = undefined;
      return;
    }
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    targetId.value = over?.id ?? 'root';
  }
  function finishDrop(over?: Row) {
    const source = dragging.value;
    const target = destination(over);
    endDrag();
    if (source && target) return { source, target };
  }
  return { targetId, startDrag, endDrag, allowDrop, finishDrop };
}
