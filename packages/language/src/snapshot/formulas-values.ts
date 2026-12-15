import {
  FormulaBudget,
  FormulaError,
  formulaLimits,
  type FormulaRecord,
  type FormulaScalar,
  type FormulaValue,
} from './formulas-types';
import { isCalendarDate, isCalendarTimestamp } from './calendar';

export function formulaNumber(value: unknown): number {
  if (typeof value !== 'number')
    throw new FormulaError('Expected a number. Text is not converted to numbers.');
  if (!Number.isFinite(value))
    throw new FormulaError('The result is not a finite number. Use smaller values.');
  return value;
}

export function formulaBoolean(value: FormulaValue): boolean {
  const plain = formulaUnwrap(value);
  return (
    plain !== null &&
    plain !== false &&
    plain !== 0 &&
    plain !== '' &&
    !(Array.isArray(plain) && plain.length === 0)
  );
}

export function formulaScalar(value: FormulaValue): FormulaScalar {
  value = formulaUnwrap(value);
  if (value !== null && typeof value === 'object')
    throw new FormulaError('Expected a single value, not a list or object.');
  return value;
}

export function formulaRecord(value: FormulaValue): value is FormulaRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function formulaOwn(value: object, key: string): FormulaValue | undefined {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor) return;
  if (!('value' in descriptor)) throw new FormulaError('Executable properties are not supported.');
  return descriptor.value as FormulaValue;
}

export function assertFormulaKey(key: string): void {
  if (key === '__proto__' || key === 'prototype' || key === 'constructor')
    throw new FormulaError(`Access to "${key}" is not supported.`);
}

function canonicalDate(value: string): string {
  const normalized = value.replace(/(T\d{2}:\d{2})(Z|[+-]\d{2}:\d{2})$/, '$1:00$2');
  if (!isCalendarDate(value) && !isCalendarTimestamp(normalized))
    throw new FormulaError('Expected a valid ISO date.');
  const timestamp = Date.parse(normalized);
  return new Date(timestamp).toISOString();
}

/** Rich values remain JSON at rest; operators may use their text or date start. */
export function formulaUnwrap(value: FormulaValue): FormulaValue {
  if (!formulaRecord(value)) return value;
  const type = formulaOwn(value, '$type');
  const text = formulaOwn(value, 'text');
  if (type === 'text' && typeof text === 'string') return text;
  const start = formulaOwn(value, 'start');
  return type === 'date' && typeof start === 'string' ? canonicalDate(start) : value;
}

/** Structural equality, with no coercion or prototype traversal. Shared by the standard library. */
export function formulaEqual(
  left: FormulaValue,
  right: FormulaValue,
  budget: FormulaBudget,
  depth = 0,
): boolean {
  budget.use();
  if (depth > formulaLimits.depth) throw new FormulaError('Formula values are nested too deeply.');
  if (Array.isArray(left) && Array.isArray(right)) {
    budget.list(left.length);
    budget.list(right.length);
    return (
      left.length === right.length &&
      left.every((item, index) => formulaEqual(item, right[index]!, budget, depth + 1))
    );
  }
  if (formulaRecord(left) && formulaRecord(right)) {
    const keys = Object.keys(left);
    budget.list(keys.length);
    const other = Object.keys(right);
    budget.list(other.length);
    return (
      keys.length === other.length &&
      keys.every((key) => {
        budget.text(key);
        return (
          Object.hasOwn(right, key) &&
          formulaEqual(formulaOwn(left, key)!, formulaOwn(right, key)!, budget, depth + 1)
        );
      })
    );
  }
  const plainLeft = formulaUnwrap(left);
  const plainRight = formulaUnwrap(right);
  if (typeof plainLeft === 'string') budget.text(plainLeft);
  if (typeof plainRight === 'string') budget.text(plainRight);
  return plainLeft === plainRight;
}

function plainValue(value: FormulaValue, budget: FormulaBudget, depth: number): unknown {
  budget.use();
  if (depth > formulaLimits.depth) throw new FormulaError('Formula values are nested too deeply.');
  if (Array.isArray(value)) {
    budget.list(value.length);
    return value.map((item) => plainValue(item, budget, depth + 1));
  }
  if (!formulaRecord(value)) return typeof value === 'string' ? budget.text(value) : value;
  const unwrapped = formulaUnwrap(value);
  if (unwrapped !== value) {
    const end = formulaOwn(value, 'end');
    return formulaOwn(value, '$type') === 'date' && typeof end === 'string'
      ? { start: plainValue(unwrapped, budget, depth + 1), end: budget.text(canonicalDate(end)) }
      : plainValue(unwrapped, budget, depth + 1);
  }
  const keys = Object.keys(value);
  budget.list(keys.length);
  const result: Record<string, unknown> = Object.create(null);
  for (const key of keys) {
    budget.text(key);
    result[key] = plainValue(formulaOwn(value, key)!, budget, depth + 1);
  }
  return result;
}

export function formulaPlainValue(value: FormulaValue): unknown {
  return plainValue(value, new FormulaBudget(), 0);
}

export function formulaList(value: FormulaValue): FormulaValue[] {
  if (!Array.isArray(value)) throw new FormulaError('Expected a list of values.');
  return value;
}

export function sameLength(left: FormulaValue[], right: FormulaValue[]) {
  if (left.length !== right.length)
    throw new FormulaError('Lists must have the same length to keep records aligned.');
}

/** Account for expanded output too: repeated references may share an in-memory list. */
export function measureFormulaValue(value: FormulaValue, budget: FormulaBudget, depth = 0): void {
  budget.use();
  if (depth > formulaLimits.depth) throw new FormulaError('Formula lists are nested too deeply.');
  if (Array.isArray(value)) {
    budget.list(value.length);
    for (const item of value) measureFormulaValue(item, budget, depth + 1);
  } else if (typeof value === 'string') {
    budget.text(value);
  } else if (value !== null && typeof value === 'object') {
    const record = value as FormulaRecord;
    const keys = Object.keys(record);
    budget.list(keys.length);
    for (const key of keys) {
      budget.text(key);
      measureFormulaValue(formulaOwn(record, key)!, budget, depth + 1);
    }
  }
}

/** Broadcast scalars; lists must match at every level, with all work charged to this call. */
export function vectorize(
  left: FormulaValue,
  right: FormulaValue,
  budget: FormulaBudget,
  operation: (left: FormulaScalar, right: FormulaScalar) => FormulaValue,
  depth = 0,
): FormulaValue {
  budget.use();
  if (depth > formulaLimits.depth) throw new FormulaError('Formula lists are nested too deeply.');
  if (!Array.isArray(left) && !Array.isArray(right))
    return operation(formulaScalar(left), formulaScalar(right));
  if (Array.isArray(left) && Array.isArray(right)) sameLength(left, right);
  const list = Array.isArray(left) ? left : formulaList(right);
  budget.list(list.length);
  return list.map((_, index) =>
    vectorize(
      Array.isArray(left) ? left[index]! : left,
      Array.isArray(right) ? right[index]! : right,
      budget,
      operation,
      depth + 1,
    ),
  );
}

const arithmetic = new Map<string, (a: number, b: number) => number>([
  ['+', (a, b) => a + b],
  ['-', (a, b) => a - b],
  ['*', (a, b) => a * b],
  ['/', (a, b) => a / b],
  ['%', (a, b) => a % b],
  ['^', (a, b) => a ** b],
  ['**', (a, b) => a ** b],
]);
const comparisons = new Map<string, (a: number | string, b: number | string) => boolean>([
  ['<', (a, b) => a < b],
  ['<=', (a, b) => a <= b],
  ['>', (a, b) => a > b],
  ['>=', (a, b) => a >= b],
]);

function numericOperation(
  operator: string,
  left: FormulaScalar,
  right: FormulaScalar,
): FormulaValue {
  if (left === null || right === null) return null;
  const a = formulaNumber(left);
  const b = formulaNumber(right);
  if ((operator === '/' || operator === '%') && b === 0)
    throw new FormulaError('Cannot divide by zero. Use if() to handle a zero denominator.');
  return formulaNumber(arithmetic.get(operator)!(a, b));
}

function compare(
  operator: string,
  left: FormulaScalar,
  right: FormulaScalar,
  budget: FormulaBudget,
): boolean {
  if (typeof left === 'string') budget.text(left);
  if (typeof right === 'string') budget.text(right);
  if (operator === '==') return left === right;
  if (operator === '!=') return left !== right;
  if (left === null || right === null) return false;
  if (typeof left !== typeof right || (typeof left !== 'number' && typeof left !== 'string'))
    throw new FormulaError('Compare numbers with numbers, or text with text.');
  return comparisons.get(operator)!(left, right as string | number);
}

export function formulaBinary(
  operator: string,
  left: FormulaValue,
  right: FormulaValue,
  budget: FormulaBudget,
): FormulaValue {
  if (['==', '!=', '===', '!=='].includes(operator)) {
    const invert = operator === '!=' || operator === '!==';
    if (Array.isArray(left) !== Array.isArray(right))
      return vectorize(left, right, budget, (a, b) => formulaEqual(a, b, budget) !== invert);
    return formulaEqual(left, right, budget) !== invert;
  }
  return vectorize(left, right, budget, (a, b) => {
    if (operator === '+' && typeof a === 'string' && typeof b === 'string') {
      budget.text(a);
      budget.text(b);
      return budget.text(a + b);
    }
    if (arithmetic.has(operator)) return numericOperation(operator, a, b);
    if (operator === 'and') return formulaBoolean(a) && formulaBoolean(b);
    if (operator === 'or') return formulaBoolean(a) || formulaBoolean(b);
    return compare(operator, a, b, budget);
  });
}

export function formulaUnary(
  operator: string,
  value: FormulaValue,
  budget: FormulaBudget,
): FormulaValue {
  if (operator === 'not') return !formulaBoolean(value);
  return vectorize(value, null, budget, (item) => {
    if (item === null) return null;
    const number = formulaNumber(item);
    return operator === '-' ? -number : number;
  });
}
