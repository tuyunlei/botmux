/** Render host-owned instants at the agent boundary. Numeric input is epoch ms. */
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string | undefined): Intl.DateTimeFormat {
  const key = timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const cached = formatters.get(key);
  if (cached) return cached;
  const options: Intl.DateTimeFormatOptions = {
    timeZone, calendar: 'iso8601', numberingSystem: 'latn', hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', timeZoneName: 'longOffset',
  };
  try {
    const result = new Intl.DateTimeFormat('en-US', options);
    formatters.set(key, result);
    return result;
  } catch (error) {
    if (timeZone === undefined || !(error instanceof RangeError)) throw error;
    return formatter(undefined);
  }
}

export function formatAgentTime(value: number | string | null | undefined, timeZone?: string): string | undefined {
  if (value == null || (typeof value === 'string' && !value.trim())) return undefined;
  const numeric = Number(value);
  const millis = Number.isFinite(numeric) ? numeric
    : typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) ? Date.parse(value) : NaN;
  const date = new Date(millis);
  if (!Number.isFinite(date.getTime())) return undefined;
  const parts = Object.fromEntries(formatter(timeZone).formatToParts(date).map(({ type, value }) => [type, value]));
  const offset = parts.timeZoneName.match(/[+-]\d{2}:\d{2}/)?.[0] ?? '+00:00';
  return parts.year.padStart(4, '0') + '-' + parts.month + '-' + parts.day
    + 'T' + parts.hour + ':' + parts.minute + ':' + parts.second + offset;
}
