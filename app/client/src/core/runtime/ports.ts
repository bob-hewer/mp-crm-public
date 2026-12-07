import type { DashboardLayoutDraft } from '@core/analytics/dashboard-layout-draft';
import type { KanbanColumn } from '@core/presentation/contracts';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import type { RecordEnvelope, RecordValues } from '@core/records/contracts';
import type { LayoutDocument } from '@core/layouts/contracts';
import type { LayoutWidget, MiniTableColumns } from '@core/layouts/widget-contracts';
import type { CardVariant } from '@core/layouts/card-layout';
import type { InjectionKey, Component, Ref } from 'vue';
import type { RouteLocationRaw } from 'vue-router';
import type { SessionCoordinator } from '@core/auth/session-coordinator';
import type { AuthApi } from '@core/auth/auth-api';
import type { RecordsApi } from '@core/records/records-api';
import type { MetadataApi } from '@core/metadata/metadata-api';
import type { RelationsApi } from '@core/relations/relations-api';
import type { PresentationsApi } from '@core/presentation/presentations-api';
import type { PreferencesApi } from '@core/preferences/preferences-api';
import type { ResourcesApi } from '@core/resources/resources-api';
import type { FieldRuntime } from '@core/fields/contracts';
import type {
  NavigationAuthoringPort,
  NavigationAuthoringEntry,
} from '@core/shell/navigation-authoring';

export interface SessionPorts {
  coordinator: SessionCoordinator;
  api: AuthApi;
}
export const sessionPort = Symbol('Session') as InjectionKey<SessionPorts>;
export const recordsPort = Symbol('Records') as InjectionKey<RecordsApi>;
export const metadataPort = Symbol('Metadata') as InjectionKey<MetadataApi>;
export const relationsPort = Symbol('Relations') as InjectionKey<RelationsApi>;
export const presentationsPort = Symbol('Presentations') as InjectionKey<PresentationsApi>;
export const preferencesPort = Symbol('Preferences') as InjectionKey<PreferencesApi>;
export const resourcesPort = Symbol('Resources') as InjectionKey<ResourcesApi>;
export const layoutEditorPort = Symbol('Layout editor') as InjectionKey<{
  dashboard?: DashboardLayoutDraft;
  editing?(): boolean;
  actions: Component;
  hasChanges(): boolean;
  busy(): boolean;
  kanban(
    source: KanbanColumn[],
    metadata: ObjectDescriptor,
  ): (KanbanColumn & { draftOnly?: boolean })[];
  table(source: LayoutDocument, keys: string[], size?: { key: string; width: number }): void;
  miniTable?(
    metadata: ObjectDescriptor,
    widget: LayoutWidget,
    variant: CardVariant,
    value: MiniTableColumns,
  ): void;
  layout(source: LayoutDocument, metadata: ObjectDescriptor, template?: string): LayoutDocument;
  metadata(source: ObjectDescriptor): ObjectDescriptor;
}>;
export const navigationAuthoringPort = Symbol(
  'Navigation authoring',
) as InjectionKey<NavigationAuthoringPort>;
export const fieldsPort = Symbol('Fields') as InjectionKey<FieldRuntime>;

export interface MenuContribution {
  to: RouteLocationRaw;
  labelKey: string;
  icon: string;
  admin?: boolean;
}
export const menuPort = Symbol('Navigation contributions') as InjectionKey<
  readonly MenuContribution[]
>;

export const recordViewSettingsPort = Symbol('Record view settings') as InjectionKey<Component>;
export const tableColoringSettingsPort = Symbol(
  'Table coloring settings',
) as InjectionKey<Component>;
export interface ContextConfigurationRequest {
  layoutField?: boolean;
  kind: 'object' | 'field' | 'relation';
  objectKey: string;
  key?: string;
  create?: boolean;
  navigation?: { entries: NavigationAuthoringEntry[]; parentId: string | null };
}
export const contextConfigurationDialogPort = Symbol(
  'Context configuration',
) as InjectionKey<Component>;
export const taskListTypeSettingsPort = Symbol(
  'Task list type settings',
) as InjectionKey<Component>;
export const recordLayoutAuthoringPort = Symbol(
  'Record layout authoring',
) as InjectionKey<Component>;

export const recordCreationViewPort = Symbol('Record creation view') as InjectionKey<{
  resolve(metadata: ObjectDescriptor, context?: 'relation'): Component | undefined;
  command?(metadata: ObjectDescriptor):
    | {
        descriptor: ObjectDescriptor;
        layout?: LayoutDocument;
        ordinaryFields?: boolean;
        execute(
          values: RecordValues,
          titleLocale?: string,
          recordId?: string,
        ): Promise<RecordEnvelope>;
        result?: Readonly<
          Ref<{ component: Component; props: Record<string, unknown> } | undefined>
        >;
      }
    | undefined;
}>;

export const filterBuilderViewPort = Symbol('Filter builder view') as InjectionKey<Component>;
