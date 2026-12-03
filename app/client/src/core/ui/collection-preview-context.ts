import { ref, type InjectionKey, type Ref } from 'vue';
export interface CollectionPreviewContext {
  limit: Ref<number | undefined>;
  more: Ref<number>;
  /** The same mounted collection is shown in its full dialog. */
  expanded?: Ref<boolean>;
  /** Child overlays of a stable, teleported editor suspend its physical dialog. */
  overlaySuspended?: Ref<boolean>;
  /** The host clips this passive preview to a fixed row height. */
  fixedHeight?: Readonly<Ref<boolean>>;
  open?(event: MouseEvent): Promise<void>;
}
/** Shared by the physical surface and its stable, teleported field editor. */
export const collectionPreviewContext: InjectionKey<CollectionPreviewContext> =
  Symbol('collection-preview');
export function createCollectionPreview(): CollectionPreviewContext {
  return { limit: ref(), more: ref(0), expanded: ref(false), overlaySuspended: ref(false) };
}
export const collectionPreviews = Symbol('Collection previews') as InjectionKey<
  (id: string) => CollectionPreviewContext
>;
