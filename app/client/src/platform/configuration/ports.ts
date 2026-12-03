import type { InjectionKey } from 'vue';
import type { ConfigurationApi } from './application/configuration-api';
import type { ConfigurationDraftState } from './application/configuration-draft-state';

export type ObjectAccessAction =
  | '*'
  | 'read'
  | 'create'
  | 'update'
  | 'archive'
  | 'restore'
  | 'delete'
  | 'write'
  | 'relate'
  | 'assign'
  | 'read_feed'
  | 'comment'
  | 'attach';
export type ObjectAccessScope = 'all' | 'denied' | 'own' | 'group';

export interface ObjectAccessPermission {
  objectKey: string;
  action: ObjectAccessAction;
  scope: ObjectAccessScope;
  fieldKey: string | null;
}

export interface ObjectAccessRole {
  id: string;
  label: string;
  disabled: boolean;
}

export interface ObjectAccessPolicy {
  policyRevision: number;
  permissions: ObjectAccessPermission[];
}

export interface ObjectAccessPort {
  roles(signal?: AbortSignal): Promise<ObjectAccessRole[]>;
  policy(roleId: string, signal?: AbortSignal): Promise<ObjectAccessPolicy>;
  savePolicy(
    roleId: string,
    expectedPolicyRevision: number,
    permissions: ObjectAccessPermission[],
  ): Promise<{ policyRevision: number; changed: boolean }>;
}

export interface ConfigurationPorts {
  api: ConfigurationApi;
  draft: ConfigurationDraftState;
  access: ObjectAccessPort;
}

export const configurationPort = Symbol('Configuration') as InjectionKey<ConfigurationPorts>;
