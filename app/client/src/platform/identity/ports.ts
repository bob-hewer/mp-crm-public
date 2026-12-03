import type { InjectionKey } from 'vue';
import type { BackupApi } from './application/backup-api';
import type { IdentityApi } from './application/identity-api';
import type { AccessApi } from './application/access-api';
import type { IntegrationsApi } from './application/integrations-api';
export interface IdentityPorts {
  identity: IdentityApi;
  access: AccessApi;
}
export const backupPort = Symbol('Backup') as InjectionKey<BackupApi>;
export const identityPort = Symbol('Identity') as InjectionKey<IdentityPorts>;
export const integrationsPort = Symbol('Integrations') as InjectionKey<IntegrationsApi>;
