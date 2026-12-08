import { LocalizedError } from '@core/i18n/localized-error';
import { shallowRef, type Component } from 'vue';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import type { RecordValues, RecordEnvelope } from '@core/records/contracts';
import { commandForm } from '@core/forms/command-form';
import { userCardLayout } from './user-card-layout';
import type { IdentityApi } from './identity-api';
import InvitationResult from '../views/InvitationResult.vue';

/** IAM invitation command; raw link stays only in the mounted completion view. */
export function userCreation(
  source: ObjectDescriptor,
  api: IdentityApi,
  refresh?: () => Promise<void>,
) {
  const email = source.fields.find((field) => field.key === 'email');
  if (!email) throw new Error('Missing User email field');
  const fields = [
    {
      ...email,
      required: true,
      editability: 'editable' as const,
      uiEditable: true,
      config: { ...email.config, inputType: 'email' },
      valueSchema: { type: 'string', minLength: 1 },
    },
    ...source.fields
      .filter(
        (field) =>
          field.editability === 'editable' &&
          !field.computed &&
          !field.key.startsWith('$') &&
          field.key !== 'username' &&
          !['relation', 'relation_many', 'image', 'attachments'].includes(field.type),
      )
      .map((field) => ({ ...field, required: field.key === source.titleField && field.required })),
    ...source.fields
      .filter(
        (field) =>
          field.type === 'image' || (field.storage === 'envelope' && field.key === 'recordId'),
      )
      .map((field) => ({
        ...field,
        editability: 'read_only' as const,
        writable: false,
        uiEditable: false,
      })),
  ];
  const descriptor = commandForm({ ...source, fields, relations: [] });
  const result = shallowRef<{ component: Component; props: Record<string, unknown> }>();
  return {
    descriptor,
    layout: userCardLayout(descriptor),
    result,
    async execute(
      values: RecordValues,
      titleLocale?: string,
      recordId?: string,
    ): Promise<RecordEnvelope> {
      const { email, ...profile } = values;
      if (typeof email !== 'string') throw new LocalizedError('identityEmailIsRequired');
      const grant = await api.createInvitation(email, profile, titleLocale, recordId);
      await new Promise<void>((resolve) => {
        result.value = {
          component: InvitationResult,
          props: {
            url: grant.url,
            expiresAt: grant.expiresAt,
            onDone: () => {
              result.value = undefined;
              resolve();
            },
          },
        };
      });
      void refresh?.();
      return grant.user;
    },
  };
}
