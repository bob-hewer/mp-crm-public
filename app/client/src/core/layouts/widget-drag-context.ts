import type { InjectionKey } from 'vue';
import type { WidgetPlacement } from './widget-authoring';
import type { LayoutWidget, RelationView } from './widget-contracts';
export interface WidgetFieldDrag {
  start(event: PointerEvent, field: LayoutWidget): void;
  keyboard(event: KeyboardEvent, field: LayoutWidget, group: LayoutWidget): void;
  startFlow(event: PointerEvent, widget: LayoutWidget): void;
}
export const widgetFieldDrag = Symbol('Widget field drag') as InjectionKey<WidgetFieldDrag>;

export interface WidgetAuthoringControls {
  addWidget(region: string, kind?: 'field' | 'group' | 'relation' | 'analytics'): void;
  placeWidget?: WidgetPlacement;
  setRelatedView?(id: string, view: RelationView): void;
  chooseSectionFields?(sectionId: string): void;
  addFields?(groupId: string, choose?: boolean): void;
  createField?(groupId: string): void;
  relationWidget?(tabId: string): string | undefined;
  addTab(): void;
  renameTab?(id: string, title: string): void;
  startTab?(id: string): void;
  reorderTab(id: string, before?: string): void;
  removeWidget?(id: string): void;
  removeTab?(id: string): void;
  requestLeave?(): Promise<boolean>;
  configureObject?(): void;
  configureRelation?(key?: string): void;
  hasRelation?(key: string): boolean;
  hasField?(key: string): boolean;
  editField?(key: string): void;
  imageMode?(): string;
  setImageMode?(mode: 'none' | 'avatar' | 'cover'): void;
}
export const widgetAuthoringControls = Symbol(
  'Widget authoring controls',
) as InjectionKey<WidgetAuthoringControls>;
