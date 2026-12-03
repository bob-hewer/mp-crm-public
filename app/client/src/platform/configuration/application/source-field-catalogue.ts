import type {
  EditorCapabilities,
  EntitySource,
  FieldSettingsPolicy,
  FieldSource,
} from './contracts';

function settings(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Authoring reads the same envelope definitions published by the editor catalogue. */
export function readableSourceFields(
  entity: EntitySource,
  envelopeFields: Readonly<Record<string, FieldSource>> = {},
): Record<string, FieldSource> {
  const fields = { ...entity.fields };
  for (const [key, fallback] of Object.entries(envelopeFields)) {
    const configured = fields[key];
    if (configured && configured.storage !== 'envelope') continue;
    fields[key] = {
      ...fallback,
      ...configured,
      config: { ...fallback.config, ...configured?.config },
      api: { ...settings(fallback.api), ...settings(configured?.api) },
      query: { ...settings(fallback.query), ...settings(configured?.query) },
      presentation: { ...settings(fallback.presentation), ...settings(configured?.presentation) },
    };
  }
  return fields;
}

export function fieldSettingsPolicy(
  capabilities: Pick<EditorCapabilities, 'fieldSettingsPolicy'> | undefined,
  objectKey: string,
  fieldKey: string | undefined,
  source?: FieldSource,
): FieldSettingsPolicy | undefined {
  if (!fieldKey) return undefined;
  return (
    capabilities?.fieldSettingsPolicy[objectKey]?.[fieldKey] ??
    (source && source.storage !== 'envelope'
      ? capabilities?.fieldSettingsPolicy['*']?.[`type:${source.type}`]
      : capabilities?.fieldSettingsPolicy['*']?.[fieldKey])
  );
}

export function fieldSettingAllowed(
  policy: FieldSettingsPolicy | undefined,
  path: string,
): boolean {
  return (
    !policy ||
    policy.allowedPaths.some((allowed) => path === allowed || path.startsWith(`${allowed}.`))
  );
}
