export const systemTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
const supportedValuesOf = (
  Intl as typeof Intl & { supportedValuesOf?: (key: 'timeZone') => string[] }
).supportedValuesOf;
export const supportedTimeZones = [
  ...new Set(['UTC', systemTimeZone, ...(supportedValuesOf?.('timeZone') ?? [])]),
];
