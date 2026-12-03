import { z } from 'zod';
import { recordSchema } from '@core/records/contracts';
export const sessionSchema = z.discriminatedUnion('authenticated', [
  z.object({ authenticated: z.literal(false) }),
  z.object({
    authenticated: z.literal(true),
    csrfToken: z.string().min(1),
    expiresAt: z.string(),
    user: recordSchema.extend({ objectKey: z.literal('User') }),
  }),
]);
export type Session = z.infer<typeof sessionSchema>;
export type AuthenticatedSession = Extract<
  Session,
  {
    authenticated: true;
  }
>;
export const sessionKey = ['session'] as const;
export function administrator(session: Session | undefined): boolean {
  return session?.authenticated === true && session.user.values['isSystemAdministrator'] === true;
}

export function administrativeAccess(
  session: Session | undefined,
  capability?: string,
  action = 'read',
): boolean {
  if (administrator(session)) return true;
  if (!session?.authenticated) return false;
  const grants = session.user.administrativePermissions ?? [];
  return capability
    ? grants.includes(`${capability}.${action}`)
    : grants.some((grant) => grant !== 'crm.read' && grant !== 'tasks.read');
}
export function routeCapability(name: unknown): string | undefined {
  return (
    {
      users: 'users',
      groups: 'roles',
      roles: 'roles',
      integrations: 'apiKeys',
      'role-detail': 'roles',
      'entity-manager': 'settings',
      'entity-create': 'settings',
      'entity-settings': 'settings',
      localization: 'settings',
      catalogs: 'settings',
      storage: 'settings',
      workflows: 'automations',
      'workflow-editor': 'automations',
      'workflow-actions': 'actions',
      'workflow-action-editor': 'actions',
      jobs: 'jobs',
      audit: 'audit',
    } as Record<string, string>
  )[String(name)];
}
