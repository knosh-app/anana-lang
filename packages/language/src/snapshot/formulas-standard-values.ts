import {
  FormulaBudget,
  FormulaError,
  formulaLimits,
  type FormulaRecord,
  type FormulaValue,
} from './formulas-types';
import { formulaNumber } from './formulas-values';

export function standardRecord(value: FormulaValue): FormulaRecord | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as FormulaRecord)
    : undefined;
}

export function standardText(value: FormulaValue, budget: FormulaBudget): string {
  if (typeof value === 'string') return budget.text(value);
  const record = standardRecord(value);
  if (record?.$type === 'text' && typeof record.text === 'string') return budget.text(record.text);
  throw new FormulaError('Expected text. Use format() to convert another value to text.');
}

export function standardInteger(value: FormulaValue, name: string): number {
  const number = formulaNumber(value);
  if (!Number.isSafeInteger(number))
    throw new FormulaError(`${name} must be a finite, safe integer.`);
  return number;
}

/** Reserve output without allocating it; the existing budget accepts text, not lengths. */
const textCredit = ' '.repeat(1024);
export function reserveStandardText(length: number, budget: FormulaBudget): void {
  if (!Number.isSafeInteger(length) || length < 0 || length > formulaLimits.textChars)
    throw new FormulaError('Formula text limit exceeded. Use shorter text or fewer records.');
  for (let remaining = length; remaining > 0; remaining -= textCredit.length)
    budget.text(remaining >= textCredit.length ? textCredit : textCredit.slice(0, remaining));
}

/** Each append checks and charges the result before making its substring or concatenation. */
export class StandardTextBuilder {
  private result = '';

  constructor(private budget: FormulaBudget) {}

  append(value: string, start = 0, end = value.length): void {
    const length = Math.max(0, end - start);
    if (this.result.length + length > formulaLimits.textChars)
      throw new FormulaError('Formula text limit exceeded. Use shorter text or fewer records.');
    reserveStandardText(length, this.budget);
    this.result += start === 0 && end === value.length ? value : value.slice(start, end);
  }

  value(): string {
    return this.result;
  }
}

/** One-level flattening for lists; recursive flattening is reserved for numeric aggregates. */
export function standardFlatten(
  values: FormulaValue[],
  budget: FormulaBudget,
  recursive = false,
): FormulaValue[] {
  const result: FormulaValue[] = [];
  const add = (items: FormulaValue[], depth: number) => {
    if (depth > formulaLimits.depth) throw new FormulaError('Formula lists are nested too deeply.');
    budget.list(items.length);
    for (const item of items) {
      if (Array.isArray(item) && (recursive || depth === 0)) add(item, depth + 1);
      else {
        if (result.length >= formulaLimits.listLength)
          throw new FormulaError('Lists support at most 10,000 records.');
        budget.use();
        result.push(item);
      }
    }
  };
  add(values, 0);
  return result;
}
