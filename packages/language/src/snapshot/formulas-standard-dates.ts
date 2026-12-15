import { isCalendarDate, isCalendarTimestamp } from './calendar';
import type { FunctionDefinition } from './formulas-functions';
import {
  FormulaBudget,
  FormulaError,
  type FormulaRecord,
  type FormulaValue,
} from './formulas-types';
import { formulaNumber } from './formulas-values';
import {
  standardInteger,
  standardRecord,
  standardText,
  StandardTextBuilder,
} from './formulas-standard-values';

const dayMilliseconds = 86_400_000;
const monthNames = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];
const dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const fixedUnits = new Map([
  ['weeks', 7 * dayMilliseconds],
  ['days', dayMilliseconds],
  ['hours', 3_600_000],
  ['minutes', 60_000],
]);
const monthUnits = new Map([
  ['years', 12],
  ['quarters', 3],
  ['months', 1],
]);

function normalizedDate(text: string): string {
  // Calendar's validator deliberately requires seconds; Notion also accepts HH:mmZ.
  const timestamp = text.replace(/(T\d{2}:\d{2})(Z|[+-]\d{2}:\d{2})$/, '$1:00$2');
  if (isCalendarDate(text)) return text;
  if (!isCalendarTimestamp(timestamp))
    throw new FormulaError('Expected a valid ISO date or timezone-qualified timestamp.');
  return new Date(timestamp).toISOString();
}

export function standardDateText(value: FormulaValue, budget: FormulaBudget, end = false): string {
  const record = standardRecord(value);
  const text =
    record?.$type === 'date' ? (end ? (record.end ?? record.start) : record.start) : value;
  if (typeof text !== 'string') throw new FormulaError('Expected an ISO date or a date value.');
  return normalizedDate(budget.text(text));
}

export function standardDate(value: FormulaValue, budget: FormulaBudget): Date {
  return new Date(standardDateText(value, budget));
}

function dateValue(start: string, budget: FormulaBudget, end?: string): FormulaRecord {
  budget.text(start);
  if (end !== undefined) budget.text(end);
  return end === undefined ? { $type: 'date', start } : { $type: 'date', start, end };
}

function isoDate(date: Date, allDay = false): string {
  if (!Number.isFinite(date.getTime()) || date.getUTCFullYear() < 0 || date.getUTCFullYear() > 9999)
    throw new FormulaError('The date is outside the supported years 0000–9999.');
  const value = date.toISOString();
  return allDay ? value.slice(0, 10) : value;
}

function unitValue(value: FormulaValue, budget: FormulaBudget): string {
  const unit = standardText(value, budget);
  if (!fixedUnits.has(unit) && !monthUnits.has(unit))
    throw new FormulaError(
      'Date units must be "years", "quarters", "months", "weeks", "days", "hours" or "minutes".',
    );
  return unit;
}

function addMonths(date: Date, months: number): Date {
  const result = new Date(date.getTime());
  const day = result.getUTCDate();
  result.setUTCDate(1);
  result.setUTCMonth(result.getUTCMonth() + months);
  const lastDay = new Date(result.getTime());
  lastDay.setUTCMonth(lastDay.getUTCMonth() + 1, 0);
  result.setUTCDate(Math.min(day, lastDay.getUTCDate()));
  return result;
}

function dateShift(args: FormulaValue[], budget: FormulaBudget, direction: number): FormulaValue {
  const original = standardDateText(args[0]!, budget);
  const date = new Date(original);
  const amount = standardInteger(args[1]!, 'Date amount') * direction;
  const unit = unitValue(args[2]!, budget);
  const months = monthUnits.get(unit);
  const result =
    months === undefined
      ? new Date(date.getTime() + amount * fixedUnits.get(unit)!)
      : addMonths(date, amount * months);
  return dateValue(
    isoDate(result, original.length === 10 && unit !== 'hours' && unit !== 'minutes'),
    budget,
  );
}

function dateBetween(args: FormulaValue[], budget: FormulaBudget): number {
  const left = standardDate(args[0]!, budget);
  const right = standardDate(args[1]!, budget);
  const unit = unitValue(args[2]!, budget);
  const fixed = fixedUnits.get(unit);
  if (fixed !== undefined) return Math.trunc((left.getTime() - right.getTime()) / fixed) || 0;
  const direction = left.getTime() >= right.getTime() ? 1 : -1;
  const [earlier, later] = direction === 1 ? [right, left] : [left, right];
  let months =
    (later.getUTCFullYear() - earlier.getUTCFullYear()) * 12 +
    later.getUTCMonth() -
    earlier.getUTCMonth();
  if (addMonths(earlier, months).getTime() > later.getTime()) months--;
  return direction * Math.trunc(months / monthUnits.get(unit)!) || 0;
}

function isoWeek(date: Date): { week: number; year: number } {
  const thursday = new Date(date.getTime());
  thursday.setUTCHours(0, 0, 0, 0);
  thursday.setUTCDate(thursday.getUTCDate() + 4 - (thursday.getUTCDay() || 7));
  const year = thursday.getUTCFullYear();
  const first = new Date(thursday.getTime());
  first.setUTCMonth(0, 1);
  return {
    week: Math.ceil(((thursday.getTime() - first.getTime()) / dayMilliseconds + 1) / 7),
    year,
  };
}

function ordinal(value: number): string {
  const tail = value % 100;
  if (tail >= 11 && tail <= 13) return `${value}th`;
  return `${value}${({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[value % 10] ?? 'th'}`;
}

function dateTokens(date: Date): Record<string, string> {
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth() + 1;
  const day = date.getUTCDate();
  const weekday = date.getUTCDay();
  const hour = date.getUTCHours();
  const minute = date.getUTCMinutes();
  const second = date.getUTCSeconds();
  const pad = (value: number, size = 2) => String(value).padStart(size, '0');
  const week = isoWeek(date);
  const start = new Date(date.getTime());
  start.setUTCMonth(0, 1);
  start.setUTCHours(0, 0, 0, 0);
  const dayOfYear = Math.floor((date.getTime() - start.getTime()) / dayMilliseconds) + 1;
  const dateShort = `${pad(month)}/${pad(day)}/${pad(year, 4)}`;
  const dateLong = `${monthNames[month - 1]} ${day}, ${year}`;
  const time = `${hour % 12 || 12}:${pad(minute)} ${hour < 12 ? 'AM' : 'PM'}`;
  return {
    Y: String(year),
    YY: pad(year % 100),
    YYYY: pad(year, 4),
    Q: String(Math.ceil(month / 3)),
    Qo: ordinal(Math.ceil(month / 3)),
    M: String(month),
    Mo: ordinal(month),
    MM: pad(month),
    MMM: monthNames[month - 1]!.slice(0, 3),
    MMMM: monthNames[month - 1]!,
    D: String(day),
    Do: ordinal(day),
    DD: pad(day),
    DDD: String(dayOfYear),
    DDDD: pad(dayOfYear, 3),
    d: String(weekday),
    dd: dayNames[weekday]!.slice(0, 2),
    ddd: dayNames[weekday]!.slice(0, 3),
    dddd: dayNames[weekday]!,
    E: String(weekday || 7),
    e: String(weekday),
    w: String(week.week),
    ww: pad(week.week),
    wo: ordinal(week.week),
    W: String(week.week),
    WW: pad(week.week),
    Wo: ordinal(week.week),
    gggg: String(week.year),
    GGGG: String(week.year),
    H: String(hour),
    HH: pad(hour),
    h: String(hour % 12 || 12),
    hh: pad(hour % 12 || 12),
    k: String(hour || 24),
    kk: pad(hour || 24),
    m: String(minute),
    mm: pad(minute),
    s: String(second),
    ss: pad(second),
    S: String(Math.floor(date.getUTCMilliseconds() / 100)),
    SS: pad(Math.floor(date.getUTCMilliseconds() / 10)),
    SSS: pad(date.getUTCMilliseconds(), 3),
    A: hour < 12 ? 'AM' : 'PM',
    a: hour < 12 ? 'am' : 'pm',
    X: String(Math.floor(date.getTime() / 1000)),
    x: String(date.getTime()),
    Z: '+00:00',
    ZZ: '+0000',
    z: 'UTC',
    zz: 'Coordinated Universal Time',
    LT: time,
    LTS: `${hour % 12 || 12}:${pad(minute)}:${pad(second)} ${hour < 12 ? 'AM' : 'PM'}`,
    L: dateShort,
    LL: dateLong,
    LLL: `${dateLong} ${time}`,
    LLLL: `${dayNames[weekday]}, ${dateLong} ${time}`,
    l: `${month}/${day}/${year}`,
    ll: `${monthNames[month - 1]!.slice(0, 3)} ${day}, ${year}`,
    lll: `${monthNames[month - 1]!.slice(0, 3)} ${day}, ${year} ${time}`,
    llll: `${dayNames[weekday]!.slice(0, 3)}, ${monthNames[month - 1]!.slice(0, 3)} ${day}, ${year} ${time}`,
  };
}

/** Deterministic English/Moment-style formatting. All dates and tokens use UTC. */
export function formatStandardDate(
  value: FormulaValue,
  pattern: string,
  budget: FormulaBudget,
): string {
  const tokens = dateTokens(standardDate(value, budget));
  budget.text(pattern);
  const keys = Object.keys(tokens).sort((a, b) => b.length - a.length);
  const output = new StandardTextBuilder(budget);
  for (let index = 0; index < pattern.length;) {
    budget.use();
    const char = pattern[index]!;
    if (char === '[' || char === '"' || char === "'") {
      const end = pattern.indexOf(char === '[' ? ']' : char, index + 1);
      if (end === -1) throw new FormulaError('Close the literal in the date format.');
      output.append(pattern, index + 1, end);
      index = end + 1;
    } else if (char === '\\' && index + 1 < pattern.length) {
      output.append(pattern, index + 1, index + 2);
      index += 2;
    } else {
      const token = keys.find((key) => pattern.startsWith(key, index));
      output.append(token ? tokens[token]! : char);
      index += token?.length ?? 1;
    }
  }
  return output.value();
}

const parts: [string, string, (date: Date) => number][] = [
  ['minute', 'The UTC minute, from 0 to 59.', (date) => date.getUTCMinutes()],
  ['hour', 'The UTC hour, from 0 to 23.', (date) => date.getUTCHours()],
  ['day', 'The UTC weekday, from 1 (Monday) to 7 (Sunday).', (date) => date.getUTCDay() || 7],
  ['date', 'The UTC day of the month, from 1 to 31.', (date) => date.getUTCDate()],
  ['week', 'The ISO week number in UTC, from 1 to 53.', (date) => isoWeek(date).week],
  ['month', 'The UTC month, from 1 to 12.', (date) => date.getUTCMonth() + 1],
  ['year', 'The UTC calendar year.', (date) => date.getUTCFullYear()],
];

export const standardDateFunctions: FunctionDefinition[] = [
  ...parts.map(([name, description, part]) => ({
    name,
    description,
    signature: `${name}(date)`,
    min: 1,
    max: 1,
    example: `${name}(parseDate("2023-07-10T17:35Z"))`,
    run: (args: FormulaValue[], budget: FormulaBudget) => part(standardDate(args[0]!, budget)),
  })),
  {
    name: 'now',
    signature: 'now()',
    min: 0,
    max: 0,
    description: 'The current UTC date and time. Time functions share one instant per evaluation.',
    example: 'now()',
    run: (_, budget) => dateValue(budget.timestamp, budget),
  },
  {
    name: 'today',
    signature: 'today()',
    min: 0,
    max: 0,
    description: 'The current UTC date without a time.',
    example: 'today()',
    run: (_, budget) => dateValue(budget.timestamp.slice(0, 10), budget),
  },
  {
    name: 'parseDate',
    signature: 'parseDate(isoText)',
    min: 1,
    max: 1,
    description:
      'Parse a real ISO calendar date or timezone-qualified timestamp, including minutes-only timestamps. Returns a UTC date.',
    example: 'parseDate("2023-07-10T17:35Z")',
    run: (args, budget) => dateValue(normalizedDate(standardText(args[0]!, budget)), budget),
  },
  {
    name: 'dateAdd',
    signature: 'dateAdd(date, amount, unit)',
    min: 3,
    max: 3,
    description:
      'Add whole years, quarters, months, weeks, days, hours or minutes in UTC. Month/year changes clamp to the final valid day.',
    example: 'dateAdd(parseDate("2024-01-31"), 1, "months")',
    run: (args, budget) => dateShift(args, budget, 1),
  },
  {
    name: 'dateSubtract',
    signature: 'dateSubtract(date, amount, unit)',
    min: 3,
    max: 3,
    description:
      'Subtract whole years, quarters, months, weeks, days, hours or minutes in UTC, clamping month/year boundaries.',
    example: 'dateSubtract(today(), 1, "weeks")',
    run: (args, budget) => dateShift(args, budget, -1),
  },
  {
    name: 'dateBetween',
    signature: 'dateBetween(date, date, unit)',
    min: 3,
    max: 3,
    run: dateBetween,
    description:
      'First date minus second date in whole UTC units: years, quarters, months, weeks, days, hours or minutes. Earlier dates give negative differences.',
    example: 'dateBetween(parseDate("2023-09-07"), parseDate("2022-09-07"), "days")',
  },
  {
    name: 'dateRange',
    signature: 'dateRange(start, end)',
    min: 2,
    max: 2,
    description: 'Construct a date range from two dates. The end must not precede the start.',
    example: 'dateRange(parseDate("2023-01-01"), parseDate("2023-12-31"))',
    run: (args, budget) => {
      const start = standardDateText(args[0]!, budget);
      const end = standardDateText(args[1]!, budget);
      if (Date.parse(end) < Date.parse(start))
        throw new FormulaError('A date range must end on or after its start.');
      return dateValue(start, budget, end);
    },
  },
  {
    name: 'dateStart',
    signature: 'dateStart(dateRange)',
    min: 1,
    max: 1,
    description: 'The start of a date range, or the date itself for a single date.',
    example: 'dateStart(dateRange(today(), dateAdd(today(), 1, "days")))',
    run: (args, budget) => dateValue(standardDateText(args[0]!, budget), budget),
  },
  {
    name: 'dateEnd',
    signature: 'dateEnd(dateRange)',
    min: 1,
    max: 1,
    description: 'The end of a date range, or the date itself for a single date.',
    example: 'dateEnd(dateRange(today(), dateAdd(today(), 1, "days")))',
    run: (args, budget) => dateValue(standardDateText(args[0]!, budget, true), budget),
  },
  {
    name: 'timestamp',
    signature: 'timestamp(date)',
    min: 1,
    max: 1,
    description: 'Unix milliseconds since January 1, 1970 for a date (the start of a range).',
    example: 'timestamp(parseDate("1970-01-01"))',
    run: (args, budget) => standardDate(args[0]!, budget).getTime(),
  },
  {
    name: 'fromTimestamp',
    signature: 'fromTimestamp(milliseconds)',
    min: 1,
    max: 1,
    description: 'Convert Unix milliseconds to a UTC date, dropping seconds and milliseconds.',
    example: 'fromTimestamp(1689010500000)',
    run: (args, budget) =>
      dateValue(isoDate(new Date(Math.floor(formulaNumber(args[0]!) / 60_000) * 60_000)), budget),
  },
  {
    name: 'formatDate',
    signature: 'formatDate(date, format)',
    min: 2,
    max: 2,
    description:
      'Format in English/UTC with Moment-style tokens: YYYY, MMMM, MM, D, DD, dddd, H/HH (24-hour), h/hh (12-hour), mm, ss, A, W, Z, X, L/LL. Use [literal] or quoted literals.',
    example: 'formatDate(parseDate("2023-07-10T17:35Z"), "MMMM D, YYYY [at] h:mm A")',
    run: (args, budget) => formatStandardDate(args[0]!, standardText(args[1]!, budget), budget),
  },
];
