import { translateUi } from '@core/i18n/ui-text';
import { newPasswordLength } from '@core/auth/password-policy';
import type { ObjectDescriptor, FieldDescriptor } from '@core/metadata/contracts';
import type { LayoutDocument } from '@core/layouts/contracts';

/** Metadata-driven fields for a specialized command; generic record ACL stays intact. */
export function commandForm(source: ObjectDescriptor): ObjectDescriptor {
  const fields = source.fields.filter(
    (field) =>
      field.editability === 'editable' &&
      !field.computed &&
      !['relation', 'relation_many'].includes(field.type),
  );
  const properties = Object.fromEntries(
    fields.map((field) => [field.key, field.valueSchema ?? {}]),
  );
  const required = fields
    .filter((field) => field.required && !Object.hasOwn(field.valueSchema ?? {}, 'default'))
    .map((field) => field.key);
  return {
    ...source,
    fields: source.fields.map((field) => ({
      ...field,
      writable: fields.some((item) => item.key === field.key),
    })),
    valuesSchemas: {
      ...source.valuesSchemas,
      create: { type: 'object', properties, required, additionalProperties: false },
      patch: { type: 'object', properties, required: [], additionalProperties: false },
    },
  };
}

export function commandLayout(source: ObjectDescriptor): LayoutDocument {
  return {
    formatVersion: 3,
    entity: source.key,
    kind: 'create',
    blocks: [
      {
        key: 'main',
        rows: source.fields.map((field) => ({
          key: field.key,
          columns: [{ key: field.key, fields: [field.key] }],
        })),
      },
    ],
  };
}

export function passwordField(base: FieldDescriptor): FieldDescriptor {
  return {
    ...base,
    key: 'password',
    type: 'short_text',
    resultType: 'short_text',
    storage: 'none',
    required: true,
    copyable: false,
    computed: false,
    editability: 'editable',
    configuredEditability: 'editable',
    uiEditable: true,
    api: { read: false, write: true },
    query: { filter: false, sort: false, search: false },
    config: { inputType: 'password', ...newPasswordLength },
    valueSchema: { type: 'string', ...newPasswordLength },
  };
}

export function passwordFields(base: FieldDescriptor): FieldDescriptor[] {
  const password = passwordField(base);
  return [
    password,
    {
      ...password,
      key: 'passwordConfirmation',
      config: { ...password.config, minLength: 1 },
      valueSchema: { type: 'string', minLength: 1, maxLength: 1024 },
    },
  ];
}

export function passwordPairErrors(values: Readonly<Record<string, unknown>>) {
  return values['password'] === values['passwordConfirmation']
    ? []
    : [{ name: 'passwordConfirmation', message: translateUi('formsPasswordsDoNotMatch') }];
}
