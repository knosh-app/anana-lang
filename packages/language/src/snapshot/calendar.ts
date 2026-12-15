/** A real calendar date, without a timezone or JavaScript's rollover of invalid days. */
export function isCalendarDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

/** Timed events require an explicit timezone; floating local times are ambiguous. */
export function isCalendarTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || !isCalendarDate(value.slice(0, 10))) return false;
  if (
    !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(
      value,
    )
  )
    return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && /^\d{4}-/.test(new Date(time).toISOString());
}

