import type { ObjectDescriptor } from '@core/metadata/contracts';

/** Only an authorized, published schedule replaces its individual field controls. */
export function groupedScheduleField(metadata: ObjectDescriptor | undefined, key: string): boolean {
  const schedule = metadata?.ui.schedule;
  return Boolean(
    schedule &&
    [
      schedule.startField,
      schedule.endField,
      schedule.durationField,
      schedule.allDayField,
      metadata?.ui.taskDeadlineField,
    ].includes(key),
  );
}

export function scheduleColumn(metadata: ObjectDescriptor): string | undefined {
  const schedule = metadata.ui.schedule;
  return schedule &&
    metadata.fields.some((field) => field.key === schedule.startField && field.schedulePart)
    ? schedule.startField
    : undefined;
}

/** Managed stage indicators can be selected in tables that predate their publication. */
export function selectableTableColumns(
  metadata: ObjectDescriptor,
  layout: readonly string[],
): string[] {
  const schedule = scheduleColumn(metadata);
  return recordTableColumns(metadata, [
    ...layout,
    ...metadata.fields
      .filter((field) => ['enteredAt', 'duration'].includes(String(field.config.pipelineRole)))
      .map((field) => field.key),
    ...(schedule ? [schedule] : []),
  ]);
}

export function recordTableColumns(
  metadata: ObjectDescriptor,
  keys: readonly string[],
  related?: ReadonlySet<string>,
): string[] {
  const schedule = scheduleColumn(metadata);
  const fields = new Map(metadata.fields.map((field) => [field.key, field]));
  return [
    ...new Set(
      keys.flatMap((key) => {
        if (related?.has(key)) return [key];
        const field = fields.get(key);
        if (!field?.api.read) return [];
        if (field.schedulePart && schedule && groupedScheduleField(metadata, key))
          return [schedule];
        return field?.presentation.list ? [key] : [];
      }),
    ),
  ];
}

/** Keep selected relation paths while editing a layout, including fields newly added to a draft. */
export function configuredTableColumns(
  metadata: ObjectDescriptor,
  keys: readonly string[],
): string[] {
  return recordTableColumns(metadata, keys, new Set(keys.filter((key) => key.includes('.'))));
}

/** Keep the title column and normalize grouped schedule aliases in saved orders. */
export function recordTableOrder(metadata: ObjectDescriptor, keys: readonly string[]): string[] {
  const title = metadata.titleField ?? '__record';
  return [
    ...new Set(
      keys.flatMap((key) => (key === title ? [key] : recordTableColumns(metadata, [key]))),
    ),
  ];
}

/** Old component-field widths must not compete with the schedule column. */
export function recordTableWidths(
  metadata: ObjectDescriptor,
  widths: Readonly<Record<string, number>>,
): Record<string, number> {
  const result = { ...widths };
  const schedule = scheduleColumn(metadata);
  if (!schedule) return result;
  for (const field of metadata.fields) {
    if (field.key === schedule || !field.schedulePart || !groupedScheduleField(metadata, field.key))
      continue;
    if (result[schedule] === undefined && result[field.key] !== undefined)
      result[schedule] = result[field.key]!;
    delete result[field.key];
  }
  return result;
}
