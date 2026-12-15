import { copyFormulaAPIValue } from '../formulas-api';
import { FormulaBudget, FormulaError, type FormulaRecord } from '../formulas-types';
import {
  formulaBinary,
  formulaBoolean,
  formulaOwn,
  formulaRecord,
  formulaUnary,
} from '../formulas-values';
import { hostTypes, type } from './catalogue';
import { nativeHostTypes } from './native-types';
import { resolveType, typeText } from './type-resolution';
import { ScriptControlError } from './errors';
import type { ExecuteOptions, ExecutionLimits, RunCost, ScriptType, ScriptValue } from './types';

export const unit: ScriptValue = Object.freeze({ $type: 'unit' });
export const defaultLimits: ExecutionLimits = {
  work: 5_000_000,
  sliceWork: 500_000,
  textWork: 20_000_000,
  textChars: 100_000,
  listLength: 10_000,
  depth: 64,
  callDepth: 64,
  effects: 100,
  trace: 1_000,
};

export class ScriptBudget extends FormulaBudget {
  readonly limits: ExecutionLimits;
  readonly cost: RunCost;
  private slice = 0;
  constructor(private options: ExecuteOptions) {
    super(options.now ?? '1970-01-01T00:00:00.000Z');
    this.limits = { ...defaultLimits, ...options.limits };
    this.cost = { work: 0, text: 0, effects: 0, ...options.cost };
    for (const value of [...Object.values(this.limits), ...Object.values(this.cost)]) {
      if (!Number.isSafeInteger(value) || value < 0)
        throw new ScriptControlError(
          'invalid_resume',
          'Budgets must be nonnegative safe integers.',
        );
    }
    if (!Number.isFinite(Date.parse(this.timestamp)))
      throw new ScriptControlError('invalid_resume', 'Pin now to a valid ISO instant.');
    this.use(0);
  }
  override use(amount = 1) {
    if (this.options.signal?.aborted)
      throw new ScriptControlError('cancelled', 'Execution was cancelled.');
    this.cost.work += amount;
    this.slice += amount;
    if (
      this.cost.work > this.limits.work ||
      this.slice > this.limits.sliceWork ||
      this.cost.text > this.limits.textWork ||
      this.cost.effects > this.limits.effects
    )
      throw new ScriptControlError(
        'limit',
        'The execution work limit was reached. Use fewer records or operations.',
      );
  }
  override list(length: number) {
    if (length > this.limits.listLength)
      throw new ScriptControlError(
        'limit',
        `Lists support at most ${this.limits.listLength} items.`,
      );
    this.use(length);
  }
  override text(value: string) {
    this.use();
    this.cost.text += value.length;
    if (value.length > this.limits.textChars || this.cost.text > this.limits.textWork)
      throw new ScriptControlError(
        'limit',
        'The text size or cumulative text-work limit was reached.',
      );
    return value;
  }
  effect() {
    this.use();
    if (++this.cost.effects > this.limits.effects)
      throw new ScriptControlError('limit', 'The host action limit was reached.');
  }
  snapshot(): RunCost {
    return { ...this.cost };
  }
  restoreClock(instant: string) {
    if (typeof instant !== 'string' || !Number.isFinite(Date.parse(instant)))
      throw new ScriptControlError('invalid_resume', 'The checkpoint clock is invalid.');
    this.timestamp = new Date(instant).toISOString();
  }
  observeTime(instant: string) {
    if (
      typeof instant !== 'string' ||
      !Number.isFinite(Date.parse(instant)) ||
      Date.parse(instant) < Date.parse(this.timestamp)
    )
      throw new ScriptControlError(
        'invalid_resume',
        'A recorded clock observation cannot move backwards.',
      );
    this.restoreClock(instant);
  }
}

export function tag(value: ScriptValue): string | undefined {
  if (!formulaRecord(value)) return;
  const valueType = formulaOwn(value, '$type');
  return typeof valueType === 'string' ? valueType : undefined;
}
export function record(value: ScriptValue): FormulaRecord {
  if (!formulaRecord(value)) throw new FormulaError('Expected a record.');
  return value;
}
export function field(value: ScriptValue, key: string): ScriptValue {
  return formulaOwn(record(value), key) ?? null;
}
function numeric(value: ScriptValue): number {
  const kind = tag(value);
  if (kind === 'Integer' || kind === 'Number' || kind === 'Decimal' || kind === 'Percentage') {
    const inner = field(value, 'value');
    if (typeof inner === 'number' && Number.isFinite(inner)) return inner;
    if (typeof inner === 'string' && inner.trim() !== '') {
      const parsed = Number(inner);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  throw new FormulaError('Expected a finite number. Text is not converted implicitly.');
}
export function integer(value: ScriptValue, name: string): number {
  const result = numeric(value);
  if (!Number.isSafeInteger(result)) throw new FormulaError(`${name} must be a safe integer.`);
  return result;
}
function text(value: ScriptValue): string {
  if (typeof value !== 'string') throw new FormulaError('Expected text.');
  return value;
}

interface Decimal {
  coefficient: bigint;
  scale: number;
}
const precision = 34;
const scaleLimit = 18;
const ten = (scale: number) => 10n ** BigInt(scale);
function decimal(value: ScriptValue): Decimal {
  const kind = tag(value);
  if (kind === 'Money') return decimal(field(value, 'amount'));
  if (kind === 'Decimal' || kind === 'Percentage' || kind === 'Integer' || kind === 'Number')
    return decimal(field(value, 'value'));
  if (typeof value !== 'number' && typeof value !== 'string')
    throw new FormulaError('Use decimal text or a finite number.');
  if (typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value))
    throw new FormulaError(
      'This Number is outside exact integer precision. Use Number("digits") or Money("digits") before arithmetic.',
    );
  const source = String(value);
  if (source.length > 100)
    throw new FormulaError('Decimal precision is limited to 34 digits and 18 decimal places.');
  const match = /^([+-]?)(\d+)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(source);
  if (!match) throw new FormulaError('Use a decimal number, such as "12.50".');
  const fraction = match[3] ?? '';
  const exponent = Number(match[4] ?? 0);
  const scale = fraction.length - exponent;
  if (Math.abs(scale) > 100) throw new FormulaError('Decimal exponent is too large.');
  const coefficient =
    BigInt(`${match[1] === '-' ? '-' : ''}${match[2]}${fraction}`) * (scale < 0 ? ten(-scale) : 1n);
  return boundedDecimal({ coefficient, scale: Math.max(0, scale) });
}
/** Half away from zero. Money uses this only when displayed, written, or asked to round. */
function halfUp(value: Decimal, scale: number): Decimal {
  if (value.scale <= scale) return value;
  const divisor = ten(value.scale - scale);
  let quotient = value.coefficient / divisor;
  const remainder = value.coefficient % divisor;
  const absolute = remainder < 0n ? -remainder : remainder;
  if (absolute * 2n >= divisor) quotient += value.coefficient < 0n ? -1n : 1n;
  return { coefficient: quotient, scale };
}
function rounded(value: Decimal, scale: number): Decimal {
  if (value.scale <= scale) return value;
  const divisor = ten(value.scale - scale);
  let quotient = value.coefficient / divisor;
  const remainder = value.coefficient % divisor;
  const absolute = remainder < 0n ? -remainder : remainder;
  // Round half to even, symmetrically for negative values.
  if (absolute * 2n > divisor || (absolute * 2n === divisor && quotient % 2n !== 0n))
    quotient += value.coefficient < 0n ? -1n : 1n;
  return { coefficient: quotient, scale };
}
function boundedDecimal(value: Decimal): Decimal {
  let { coefficient, scale } = rounded(value, scaleLimit);
  while (scale > 0 && coefficient % 10n === 0n) {
    coefficient /= 10n;
    scale--;
  }
  if ((coefficient < 0n ? -coefficient : coefficient).toString().length > precision)
    throw new FormulaError('Decimal arithmetic exceeds 34 digits of precision.');
  return { coefficient, scale };
}
function decimalText(value: Decimal): string {
  const { coefficient, scale } = boundedDecimal(value);
  const negative = coefficient < 0n;
  const digits = (negative ? -coefficient : coefficient).toString().padStart(scale + 1, '0');
  return `${negative ? '-' : ''}${scale ? `${digits.slice(0, -scale)}.${digits.slice(-scale)}` : digits}`;
}
function decimalOperation(operator: string, a: Decimal, b: Decimal): Decimal {
  const scale = Math.max(a.scale, b.scale);
  const left = a.coefficient * ten(scale - a.scale);
  const right = b.coefficient * ten(scale - b.scale);
  if (operator === '+') return boundedDecimal({ coefficient: left + right, scale });
  if (operator === '-') return boundedDecimal({ coefficient: left - right, scale });
  if (operator === '*')
    return boundedDecimal({ coefficient: a.coefficient * b.coefficient, scale: a.scale + b.scale });
  if ((operator === '/' || operator === '%') && right === 0n)
    throw new FormulaError('Cannot divide by zero.');
  if (operator === '%') return boundedDecimal({ coefficient: left % right, scale });
  if (operator === '/') {
    const expanded = left * ten(scaleLimit + 1);
    const quotient = expanded / right;
    const remainder = expanded % right;
    // A sticky final digit preserves the correct rounding direction.
    return boundedDecimal({
      coefficient: quotient * 10n + (remainder === 0n ? 0n : left < 0n !== right < 0n ? -1n : 1n),
      scale: scaleLimit + 2,
    });
  }
  if (operator === '^' || operator === '**') {
    if (b.scale !== 0 || b.coefficient < -100n || b.coefficient > 100n)
      throw new FormulaError('Semantic powers need an integer exponent from -100 to 100.');
    const exponent = Number(b.coefficient < 0n ? -b.coefficient : b.coefficient);
    const result = boundedDecimal({
      coefficient: a.coefficient ** BigInt(exponent),
      scale: a.scale * exponent,
    });
    return b.coefficient < 0n
      ? decimalOperation('/', { coefficient: 1n, scale: 0 }, result)
      : result;
  }
  throw new FormulaError(`Operator ${operator} is not a decimal operation.`);
}

const numericTags = new Set(['Integer', 'Decimal', 'Number', 'Money', 'Percentage']);
const elapsedUnits: Record<string, number> = {
  milliseconds: 1,
  seconds: 1_000,
  minutes: 60_000,
  hours: 3_600_000,
};
const calendarUnits = new Set(['days', 'weeks', 'months', 'years', 'business_days']);
const unitAliases: Record<string, string> = {
  millisecond: 'milliseconds',
  second: 'seconds',
  minute: 'minutes',
  hour: 'hours',
  day: 'days',
  week: 'weeks',
  month: 'months',
  year: 'years',
  workday: 'business_days',
  workdays: 'business_days',
  business_day: 'business_days',
};
export function canonicalUnit(unit: string): string {
  return unitAliases[unit] ?? unit;
}
export function duration(amount: number, unitName: string): ScriptValue {
  const unit = canonicalUnit(unitName);
  if (!Object.hasOwn(elapsedUnits, unit) && !calendarUnits.has(unit))
    throw new FormulaError(`Unknown duration unit "${unitName}".`);
  if (!Number.isFinite(amount) || (calendarUnits.has(unit) && !Number.isSafeInteger(amount)))
    throw new FormulaError('Calendar durations use whole units; all durations must be finite.');
  return {
    $type: 'Duration',
    value: amount,
    unit,
    kind: calendarUnits.has(unit) ? 'calendar' : 'elapsed',
  };
}
export function semanticMember(value: ScriptValue, key: string): ScriptValue | undefined {
  const kind = tag(value);
  if (typeof value !== 'number' && kind !== 'Integer' && kind !== 'Number' && kind !== 'Decimal')
    return;
  if (key === 'percent') return { $type: 'Percentage', value: decimalText(decimal(value)) };
  const unit = canonicalUnit(key);
  if (Object.hasOwn(elapsedUnits, unit) || calendarUnits.has(unit))
    return duration(numeric(value), unit);
}
export function isEmpty(value: ScriptValue): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === 'string') return value.length === 0;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === 'object') {
    if (tag(value)) return false;
    return Object.keys(value).length === 0;
  }
  return false;
}
export function roundMoney(value: ScriptValue): ScriptValue {
  return { $type: 'Money', amount: decimalText(halfUp(decimal(value), 2)) };
}
function currencyScale(currency: string) {
  if (
    [
      'BIF',
      'CLP',
      'DJF',
      'GNF',
      'ISK',
      'JPY',
      'KMF',
      'KRW',
      'PYG',
      'RWF',
      'UGX',
      'VND',
      'VUV',
      'XAF',
      'XOF',
      'XPF',
    ].includes(currency)
  )
    return 0;
  return ['BHD', 'IQD', 'JOD', 'KWD', 'LYD', 'OMR', 'TND'].includes(currency) ? 3 : 2;
}
function money(amount: Decimal): ScriptValue {
  return { $type: 'Money', amount: decimalText(amount) };
}

export function construct(name: string, args: ScriptValue[], budget: ScriptBudget): ScriptValue {
  const value = args[0] ?? null;
  budget.use();
  if (name === 'Integer')
    return {
      $type: 'Integer',
      value: integer(typeof value === 'string' ? Number(value) : value, 'Integer'),
    };
  if (name === 'Decimal') return { $type: 'Decimal', value: decimalText(decimal(value)) };
  if (name === 'Percentage' || name === 'Percent')
    return { $type: 'Percentage', value: decimalText(decimal(value)) };
  if (name === 'Money') {
    if (args.length > 1)
      throw new FormulaError(
        'Money has no currency. Write Money(amount). The symbol is a display setting.',
      );
    return money(decimal(value));
  }
  if (name === 'Number') return { $type: 'Number', value: decimalText(decimal(value)) };
  if (name === 'Text')
    return budget.text(
      typeof value === 'string'
        ? value
        : typeof value === 'object' && value !== null
          ? JSON.stringify(value)
          : String(value),
    );
  if (name === 'Duration') return duration(numeric(value), text(args[1]!));
  if (name === 'Address') return { ...record(value), $type: 'Address' };
  const string = text(value);
  if (name === 'Date') {
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(string) ||
      !Number.isFinite(Date.parse(string)) ||
      new Date(string).toISOString().slice(0, 10) !== string
    )
      throw new FormulaError('Use a real calendar date in YYYY-MM-DD form.');
    return { $type: 'Date', value: string };
  }
  if (name === 'Time') {
    if (!/^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(string))
      throw new FormulaError('Use a real clock time in HH:mm or HH:mm:ss form.');
    return { $type: 'Time', value: string };
  }
  if (name === 'DateTime') {
    if (
      !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(string) ||
      !Number.isFinite(Date.parse(string))
    )
      throw new FormulaError('DateTime needs an ISO timestamp with an explicit offset.');
    construct('Date', [string.slice(0, 10)], budget);
    return { $type: 'DateTime', value: new Date(string).toISOString() };
  }
  if (name === 'Email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(string))
    throw new FormulaError('Enter a valid email address.');
  if (name === 'PhoneNumber' && !/^\+?[\d ()-]{5,30}$/.test(string))
    throw new FormulaError('Enter a valid phone number.');
  if (name === 'Currency' && !/^[A-Z]{3}$/.test(string))
    throw new FormulaError('Use an uppercase three-letter currency code.');
  if (name === 'TimeZone') {
    try {
      new Intl.DateTimeFormat('en', { timeZone: string });
    } catch {
      throw new FormulaError('Use a valid IANA timezone, such as Europe/London.');
    }
  }
  if (name === 'URL') {
    try {
      const url = new URL(string);
      if (!['https:', 'http:'].includes(url.protocol)) throw new Error();
    } catch {
      throw new FormulaError('Use a complete HTTP or HTTPS URL.');
    }
  }
  return budget.text(string);
}

function semanticNumeric(operator: string, left: ScriptValue, right: ScriptValue): ScriptValue {
  const a = tag(left);
  const b = tag(right);
  const first = decimal(left);
  const second = decimal(right);
  if (a === 'Duration' && b === 'Duration' && field(left, 'kind') !== field(right, 'kind'))
    throw new FormulaError(
      "Calendar and elapsed durations don't compare. Use the same kind of duration on both sides.",
    );
  if (['==', '!=', '===', '!==', '<', '<=', '>', '>='].includes(operator)) {
    if ((a === 'Money') !== (b === 'Money') || (a === 'Percentage') !== (b === 'Percentage'))
      throw new FormulaError('Compare values with compatible semantic types.');
    const difference = decimalOperation('-', first, second).coefficient;
    if (operator === '==' || operator === '===') return difference === 0n;
    if (operator === '!=' || operator === '!==') return difference !== 0n;
    if (operator === '<') return difference < 0n;
    if (operator === '<=') return difference <= 0n;
    if (operator === '>') return difference > 0n;
    return difference >= 0n;
  }
  if (a === 'Money' || b === 'Money') {
    if ((a === 'Percentage' || b === 'Percentage') && ['+', '-'].includes(operator))
      throw new FormulaError(
        'Adding a percent to money is ambiguous. Write price * 120.percent, or price + price * 20.percent.',
      );
    if (['+', '-', '%'].includes(operator) && (a !== 'Money' || b !== 'Money'))
      throw new FormulaError(
        'Add or subtract Money only with Money. Write Money(amount) to convert a number.',
      );
    if (operator === '*' && a === 'Money' && b === 'Money')
      throw new FormulaError('Multiplying Money by Money is not meaningful.');
    if (
      !['+', '-', '*', '/', '%'].includes(operator) ||
      (operator === '/' && b === 'Money' && a !== 'Money')
    )
      throw new FormulaError('This operation is incompatible with Money.');
    const result = decimalOperation(
      operator,
      a === 'Percentage' ? { ...first, scale: first.scale + 2 } : first,
      b === 'Percentage' ? { ...second, scale: second.scale + 2 } : second,
    );
    if (operator === '/' && a === 'Money' && b === 'Money')
      return { $type: 'Number', value: decimalText(result) };
    if (a === 'Percentage' && b === 'Percentage')
      return { $type: 'Percentage', value: decimalText(result) };
    return money(result);
  }
  if (a === 'Percentage' || b === 'Percentage') {
    if (['+', '-'].includes(operator)) {
      if (a !== b) throw new FormulaError('Add or subtract Percentage only with Percentage.');
      return { $type: 'Percentage', value: decimalText(decimalOperation(operator, first, second)) };
    }
    if (!['*', '/'].includes(operator))
      throw new FormulaError(
        'Percentage supports addition, subtraction, multiplication and division.',
      );
    const result = decimalOperation(
      operator,
      a === 'Percentage' ? { ...first, scale: first.scale + 2 } : first,
      b === 'Percentage' ? { ...second, scale: second.scale + 2 } : second,
    );
    if (a === 'Percentage' && b === 'Percentage' && operator === '*')
      return {
        $type: 'Percentage',
        value: decimalText({ ...result, coefficient: result.coefficient * 100n }),
      };
    if ((a === 'Percentage') !== (b === 'Percentage') && (a === 'Decimal' || b === 'Decimal'))
      return { $type: 'Decimal', value: decimalText(result) };
    return Number(decimalText(result));
  }
  if (a === 'Integer' && (b === 'Integer' || typeof right === 'number') && operator !== '/') {
    const result = Number(decimalText(decimalOperation(operator, first, second)));
    if (!Number.isSafeInteger(result))
      throw new FormulaError('Integer arithmetic overflowed or produced a fraction. Use Decimal.');
    return { $type: 'Integer', value: result };
  }
  const result = decimalOperation(operator, first, second);
  if (a === 'Number' || b === 'Number') return { $type: 'Number', value: decimalText(result) };
  return { $type: 'Decimal', value: decimalText(result) };
}

function dateArithmetic(operator: string, left: ScriptValue, right: ScriptValue): ScriptValue {
  const a = tag(left);
  const b = tag(right);
  if (b === 'Duration' && a !== 'Duration' && operator === '*')
    return dateArithmetic(operator, right, left);
  if (a === 'Duration' && b === 'Duration') {
    const leftKind = text(field(left, 'kind'));
    const rightKind = text(field(right, 'kind'));
    if (leftKind !== rightKind)
      throw new FormulaError(
        "Calendar and elapsed durations don't compare or combine. Use one kind on both sides.",
      );
    const leftUnit = text(field(left, 'unit'));
    const rightUnit = text(field(right, 'unit'));
    if (leftKind === 'elapsed' && leftUnit !== rightUnit) {
      const leftMs = numeric(field(left, 'value')) * elapsedUnits[leftUnit]!;
      const rightMs = numeric(field(right, 'value')) * elapsedUnits[rightUnit]!;
      if (operator === '/') return leftMs / rightMs;
      if (operator === '+' || operator === '-')
        return duration(
          (leftMs + (operator === '-' ? -rightMs : rightMs)) / elapsedUnits[leftUnit]!,
          leftUnit,
        );
      throw new FormulaError('Combine durations with + or -, or divide them to get a ratio.');
    }
    if (leftUnit !== rightUnit || !['+', '-'].includes(operator))
      throw new FormulaError('Combine durations with matching units using + or -.');
    return duration(
      numeric(field(left, 'value')) + (operator === '-' ? -1 : 1) * numeric(field(right, 'value')),
      leftUnit,
    );
  }
  if (a === 'Duration' && ['*', '/'].includes(operator))
    return duration(
      operator === '*'
        ? numeric(field(left, 'value')) * numeric(right)
        : numeric(field(left, 'value')) / numeric(right),
      text(field(left, 'unit')),
    );
  if (a === 'Date' && b === 'Date' && operator === '-') {
    const ms =
      Date.parse(`${text(field(left, 'value'))}T00:00:00.000Z`) -
      Date.parse(`${text(field(right, 'value'))}T00:00:00.000Z`);
    return duration(Math.round(ms / 86_400_000), 'days');
  }
  if (
    ['Date', 'DateTime'].includes(a ?? '') &&
    ['Date', 'DateTime'].includes(b ?? '') &&
    operator === '-'
  )
    return duration(
      Date.parse(text(field(left, 'value'))) - Date.parse(text(field(right, 'value'))),
      'milliseconds',
    );
  if (!['Date', 'DateTime'].includes(a ?? '') || b !== 'Duration' || !['+', '-'].includes(operator))
    throw new FormulaError('Date arithmetic needs a date and a compatible duration.');
  if (a === 'Date' && field(right, 'kind') === 'elapsed')
    throw new FormulaError('A Date has no time. Use today.at(09:00) before adding hours.');
  const date = new Date(text(field(left, 'value')));
  const amount = numeric(field(right, 'value')) * (operator === '-' ? -1 : 1);
  const unitName = text(field(right, 'unit'));
  if (Object.hasOwn(elapsedUnits, unitName))
    date.setTime(date.getTime() + amount * elapsedUnits[unitName]!);
  else if (unitName === 'days' || unitName === 'weeks')
    date.setUTCDate(date.getUTCDate() + amount * (unitName === 'weeks' ? 7 : 1));
  else if (unitName === 'months' || unitName === 'years') {
    const day = date.getUTCDate();
    date.setUTCDate(1);
    date.setUTCMonth(date.getUTCMonth() + amount * (unitName === 'years' ? 12 : 1));
    const last = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
    date.setUTCDate(Math.min(day, last));
  } else
    throw new FormulaError(
      'Business-day arithmetic requires a versioned calendar. Use wait with calendar and timezone.',
    );
  if (!Number.isFinite(date.getTime()))
    throw new FormulaError('Date arithmetic is outside the supported range.');
  return { $type: a!, value: a === 'Date' ? date.toISOString().slice(0, 10) : date.toISOString() };
}

export function binary(
  operator: string,
  left: ScriptValue,
  right: ScriptValue,
  budget: ScriptBudget,
): ScriptValue {
  budget.use();
  if (Array.isArray(left) || Array.isArray(right)) {
    if (
      ['==', '!=', '===', '!=='].includes(operator) &&
      Array.isArray(left) === Array.isArray(right)
    )
      return formulaBinary(operator, left, right, budget);
    if (Array.isArray(left) && Array.isArray(right) && left.length !== right.length)
      throw new FormulaError('Lists must have the same length to keep records aligned.');
    const values = Array.isArray(left) ? left : (right as ScriptValue[]);
    budget.list(values.length);
    return values.map((_, index) =>
      binary(
        operator,
        Array.isArray(left) ? left[index]! : left,
        Array.isArray(right) ? right[index]! : right,
        budget,
      ),
    );
  }
  if (left === null || right === null) {
    if (
      numericTags.has(tag(left ?? right) ?? '') &&
      ['+', '-', '*', '/', '%', '^', '**'].includes(operator)
    )
      return null;
    return formulaBinary(operator, left, right, budget);
  }
  const a = tag(left);
  const b = tag(right);
  if (
    ['Date', 'DateTime', 'Duration'].includes(a ?? '') ||
    ['Date', 'DateTime', 'Duration'].includes(b ?? '')
  ) {
    if (
      ['==', '!=', '===', '!==', '<', '<=', '>', '>='].includes(operator) &&
      ['Date', 'DateTime'].includes(a ?? '') &&
      ['Date', 'DateTime'].includes(b ?? '')
    )
      return formulaBinary(operator, field(left, 'value'), field(right, 'value'), budget);
    if (!['==', '!=', '===', '!=='].includes(operator))
      return dateArithmetic(operator, left, right);
  }
  if (numericTags.has(a ?? '') || numericTags.has(b ?? ''))
    return semanticNumeric(operator, left, right);
  return formulaBinary(operator, left, right, budget);
}
export function unary(operator: string, value: ScriptValue, budget: ScriptBudget): ScriptValue {
  if (numericTags.has(tag(value) ?? '') && operator !== 'not') {
    if (operator === '+') return value;
    if (tag(value) === 'Money') return money(decimalOperation('*', decimal(value), decimal(-1)));
    return {
      ...record(value),
      value:
        tag(value) === 'Integer'
          ? -numeric(value)
          : decimalText(decimalOperation('*', decimal(value), decimal(-1))),
    };
  }
  return formulaUnary(operator, value, budget);
}
export function truth(value: ScriptValue): boolean {
  if (numericTags.has(tag(value) ?? '')) return decimal(value).coefficient !== 0n;
  if (tag(value) === 'unit') return false;
  return formulaBoolean(value);
}

export function typeOf(value: ScriptValue): ScriptType {
  if (value === null) return type('Null');
  if (Array.isArray(value))
    return type('List', value.length ? mergeTypes(value.map(typeOf)) : type('Any'));
  if (typeof value !== 'object')
    return type(
      typeof value === 'string' ? 'Text' : typeof value === 'number' ? 'Number' : 'Boolean',
    );
  const name = tag(value);
  if (name === 'unit') return type('Unit');
  const referenceNames: Record<string, string> = {
    page: 'DocumentRef',
    workspace: 'WorkspaceRef',
    teamspace: 'TeamspaceRef',
    connection: 'Connection',
    grant: 'Grant',
    automation_identity: 'AutomationIdentity',
    schema: 'Schema',
    action: 'Action',
    automation: 'AutomationRef',
    person: 'PersonRef',
    calendar_event: 'CalendarEventRef',
    comment: 'CommentRef',
    reminder: 'ReminderRef',
    attachment: 'AttachmentRef',
    attachment_download: 'AttachmentDownload',
  };
  if (
    name &&
    (numericTags.has(name) || ['Date', 'Time', 'DateTime', 'Duration', 'Address'].includes(name))
  )
    return type(name);
  if (name && Object.hasOwn(referenceNames, name)) return type(referenceNames[name]!);
  return {
    name: 'Record',
    fields: Object.fromEntries(Object.entries(value).map(([key, item]) => [key, typeOf(item)])),
  };
}
export function mergeTypes(types: ScriptType[]): ScriptType {
  const nonnull = types.filter((item) => item.name !== 'Null');
  if (!nonnull.length) return type('Null');
  const first = nonnull[0]!;
  const merged = nonnull.every((item) => item.name === first.name) ? first : type('Any');
  return nonnull.length < types.length ? type('Optional', merged) : merged;
}

const textTypes = new Set(['Text', 'Email', 'PhoneNumber', 'URL', 'Currency', 'TimeZone']);
const referenceTags: Record<string, string> = {
  Document: 'page',
  DocumentRef: 'page',
  WorkspaceRef: 'workspace',
  TeamspaceRef: 'teamspace',
  Connection: 'connection',
  Grant: 'grant',
  AutomationIdentity: 'automation_identity',
  PersonRef: 'person',
};
const nativeDefinitions = new Map(Object.entries(nativeHostTypes));
export function coerce(
  value: ScriptValue,
  expected: ScriptType,
  things: Map<string, ScriptType>,
  budget: ScriptBudget,
  path = 'value',
  depth = 0,
): ScriptValue {
  budget.use();
  if (depth > budget.limits.depth)
    throw new ScriptControlError('limit', 'Typed values are nested too deeply.');
  expected = resolveType(expected, things);
  if (!things.has(expected.name)) expected = resolveType(expected, nativeDefinitions);
  const fail = (): never => {
    throw new FormulaError(
      `${path} needs ${typeText(expected)}, but received ${typeOf(value).name}.`,
    );
  };
  const name = expected.name;
  if (name === 'Any' || name === 'Unknown') return value;
  if (name === 'Literal') {
    if (
      typeof expected.literal === 'number' &&
      (typeof value === 'number' || ['Number', 'Integer', 'Decimal'].includes(tag(value) ?? ''))
    )
      return decimalOperation('-', decimal(value), decimal(expected.literal)).coefficient === 0n
        ? value
        : fail();
    return value === expected.literal ? value : fail();
  }
  if (name === 'Union') {
    for (const variant of expected.args ?? []) {
      try {
        return coerce(value, variant, things, budget, path, depth + 1);
      } catch (error) {
        if (!(error instanceof FormulaError)) throw error;
      }
    }
    return fail();
  }
  if (name === 'Optional')
    return value === null
      ? null
      : coerce(value, expected.args?.[0] ?? type('Any'), things, budget, path, depth + 1);
  if (name === 'Result')
    return coerce(value, expected.args?.[0] ?? type('Any'), things, budget, path, depth + 1);
  if (name === 'Null' || name === 'Empty') return value === null ? value : fail();
  if (name === 'Unit') return tag(value) === 'unit' ? value : fail();
  if (name === 'Boolean') return typeof value === 'boolean' ? value : fail();
  if (name === 'Number' || name === 'Integer' || name === 'Decimal') {
    if (
      typeof value === 'number' ||
      typeof value === 'string' ||
      ['Number', 'Integer', 'Decimal'].includes(tag(value) ?? '')
    )
      return name === 'Integer'
        ? { $type: 'Integer', value: integer(numeric(value), path) }
        : { $type: 'Number', value: decimalText(decimal(value)) };
    return fail();
  }
  if (name === 'Percent' || name === 'Percentage') {
    if (tag(value) === 'Percentage' || typeof value === 'number' || typeof value === 'string')
      return { $type: 'Percentage', value: decimalText(decimal(value)) };
    return fail();
  }
  if (textTypes.has(name))
    return typeof value === 'string' ? construct(name, [value], budget) : fail();
  if (
    numericTags.has(name) ||
    name === 'Date' ||
    name === 'Time' ||
    name === 'DateTime' ||
    name === 'Duration'
  ) {
    if (tag(value) === name || (name === 'Money' && tag(value) === 'Money')) {
      if (name === 'Money') return value;
      if (name === 'Duration')
        return duration(numeric(field(value, 'value')), text(field(value, 'unit')));
      return construct(name, [field(value, 'value')], budget);
    }
    if (name === 'Money') {
      if (
        typeof value === 'number' ||
        typeof value === 'string' ||
        ['Number', 'Integer', 'Decimal'].includes(tag(value) ?? '')
      )
        return money(decimal(value));
      return fail();
    }
    if (name === 'Duration') return fail();
    return construct(name, [value], budget);
  }
  if (name === 'List') {
    if (!Array.isArray(value)) return fail();
    budget.list(value.length);
    const result = value.map((item, index) =>
      coerce(
        item,
        expected.args?.[0] ?? type('Any'),
        things,
        budget,
        `${path}[${index}]`,
        depth + 1,
      ),
    );
    if (budget.columns.has(value)) budget.columns.add(result);
    return result;
  }
  if (Object.hasOwn(referenceTags, name))
    return tag(value) === referenceTags[name] &&
      typeof field(value, 'id') === 'string' &&
      field(value, 'id') !== ''
      ? value
      : fail();
  if (name === 'Schema')
    return tag(value) === 'schema' &&
      typeof field(value, 'name') === 'string' &&
      formulaRecord(field(value, 'fields'))
      ? value
      : fail();
  if (name === 'Action')
    return tag(value) === 'action' &&
      typeof field(value, 'name') === 'string' &&
      Array.isArray(field(value, 'parameters'))
      ? value
      : fail();
  if (!formulaRecord(value)) return fail();
  if (name === 'Record' && expected.args?.[0]) {
    const itemType = expected.args[0];
    const result: FormulaRecord = Object.create(null);
    budget.list(Object.keys(value).length);
    for (const [key, item] of Object.entries(value))
      result[key] = coerce(item, itemType, things, budget, `${path}.${key}`, depth + 1);
    return result;
  }
  const shape = expected.fields ?? things.get(name)?.fields ?? nativeHostTypes[name]?.fields;
  if (!shape) {
    if (
      [
        'Record',
        'Address',
        'DocumentSnapshot',
        'WorkspaceSnapshot',
        'TeamspaceSnapshot',
        'ActionFailure',
      ].includes(name) ||
      Object.hasOwn(hostTypes, name)
    )
      return value;
    return fail();
  }
  const result: FormulaRecord = { ...value };
  for (const [key, fieldType] of Object.entries(shape)) {
    const item = formulaOwn(value, key);
    if (item === undefined) {
      if (resolveType(fieldType, things).name !== 'Optional')
        throw new FormulaError(`${path}.${key} is required by ${name}.`);
      // Native optional fields stay absent instead of acquiring invalid null props/children.
      if (Object.hasOwn(nativeHostTypes, name)) continue;
    }
    result[key] = coerce(item ?? null, fieldType, things, budget, `${path}.${key}`, depth + 1);
  }
  return result;
}

/** Copy only inert own-data JSON before any authored expression sees external values. */
export function copyValue(value: unknown, budget: ScriptBudget): ScriptValue {
  return copyFormulaAPIValue(value, budget);
}

export interface SchemaDescriptor {
  $type: 'schema';
  name: string;
  fields: Record<string, ScriptType>;
  definitions?: Record<string, ScriptType>;
}
export function validateTypedValue(
  value: unknown,
  schema: ScriptType | SchemaDescriptor,
): ScriptValue {
  const budget = new ScriptBudget({});
  const descriptor = '$type' in schema ? schema : undefined;
  const expected = descriptor
    ? { name: descriptor.name, fields: descriptor.fields }
    : (schema as ScriptType);
  const definitions = new Map(Object.entries(descriptor?.definitions ?? {}));
  return publishValue(coerce(copyValue(value, budget), expected, definitions, budget));
}

/** Safe decimals stay JavaScript numbers at the product boundary. Arithmetic keeps exact decimals. */
export function publishValue(value: ScriptValue): ScriptValue {
  if (Array.isArray(value)) return value.map(publishValue);
  if (tag(value) === 'Number') {
    const spelling = String(field(value, 'value'));
    const numeric = Number(spelling);
    if (Number.isFinite(numeric) && String(numeric) === spelling) return numeric;
  }
  if (value && typeof value === 'object') {
    const copy: Record<string, ScriptValue> = { ...(value as Record<string, ScriptValue>) };
    for (const key of Object.keys(copy)) copy[key] = publishValue(copy[key] ?? null);
    return copy;
  }
  return value;
}
