import type { FunctionDefinition } from './formulas-functions';
import { FormulaBudget, FormulaError, type FormulaValue } from './formulas-types';
import { formulaNumber, vectorize } from './formulas-values';
import {
  standardFlatten,
  standardInteger,
  standardRecord,
  standardText,
} from './formulas-standard-values';
import { standardDate } from './formulas-standard-dates';

export function standardAggregate(
  name: string,
  args: FormulaValue[],
  budget: FormulaBudget,
): number {
  const values = standardFlatten(args, budget, true);
  let count = 0;
  let result = name === 'min' ? Infinity : name === 'max' ? -Infinity : 0;
  const numbers: number[] = [];
  for (const item of values) {
    if (item === null) continue;
    const number = formulaNumber(item);
    count++;
    if (name === 'median') {
      budget.use();
      numbers.push(number);
    } else if (name === 'min') result = Math.min(result, number);
    else if (name === 'max') result = Math.max(result, number);
    else result = formulaNumber(result + number);
  }
  if (name === 'sum') return result;
  if (!count) throw new FormulaError(`${name}() needs at least one number.`);
  if (name === 'median') {
    numbers.sort((a, b) => {
      budget.use();
      return a - b;
    });
    const middle = Math.floor(count / 2);
    return count % 2 ? numbers[middle]! : numbers[middle - 1]! / 2 + numbers[middle]! / 2;
  }
  return name === 'mean' || name === 'average' ? formulaNumber(result / count) : result;
}

function decimalShift(number: number, places: number): number {
  const [coefficient, exponent = '0'] = String(number).split('e');
  return Number(`${coefficient}e${Number(exponent) + places}`);
}

function round(args: FormulaValue[], budget: FormulaBudget): FormulaValue {
  return vectorize(args[0]!, args[1] ?? 0, budget, (value, digits) => {
    const places = standardInteger(digits, 'round() decimal places');
    if (places < -12 || places > 12)
      throw new FormulaError('round() decimal places must be an integer from −12 to 12.');
    if (value === null) return null;
    const number = formulaNumber(value);
    const scale = 10 ** places;
    // Large finite values already have no representable fraction at this precision.
    if (places >= 0 && Math.abs(number) >= Number.MAX_SAFE_INTEGER / scale) return number;
    return formulaNumber(decimalShift(Math.round(decimalShift(number, places)), -places)) || 0;
  });
}

function toNumber(value: FormulaValue, budget: FormulaBudget): number {
  if (value === null) return 0;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'number') return formulaNumber(value);
  if (standardRecord(value)?.$type === 'date') return standardDate(value, budget).getTime();
  const text = standardText(value, budget).trim();
  if (!text) return 0;
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text))
    throw new FormulaError('toNumber() needs numeric text, a boolean or a date.');
  return formulaNumber(Number(text));
}

const binary: [string, string, string, (a: number, b: number) => number][] = [
  ['add', 'Add two numbers.', 'add(5, 10)', (a, b) => a + b],
  ['subtract', 'Subtract the second number from the first.', 'subtract(5, 10)', (a, b) => a - b],
  ['multiply', 'Multiply two numbers.', 'multiply(5, 10)', (a, b) => a * b],
  [
    'mod',
    'The remainder of dividing the first number by the second.',
    'mod(5, 10)',
    (a, b) => a % b,
  ],
  ['pow', 'Raise a base number to an exponent.', 'pow(5, 10)', (a, b) => a ** b],
  ['divide', 'Divide the first number by the second.', 'divide(5, 10)', (a, b) => a / b],
];
const unary: [string, string, string, (value: number) => number][] = [
  ['abs', 'Absolute value; lists are supported and nulls stay null.', 'abs(-10)', Math.abs],
  ['ceil', 'Round up to the nearest integer.', 'ceil(-0.6)', Math.ceil],
  ['floor', 'Round down to the nearest integer.', 'floor(-0.6)', Math.floor],
  ['sqrt', 'The positive square root of a nonnegative number.', 'sqrt(4)', Math.sqrt],
  ['cbrt', 'The cube root of a number.', 'cbrt(64)', Math.cbrt],
  ['exp', 'Euler’s number raised to this power.', 'exp(1)', Math.exp],
  ['ln', 'The natural logarithm of a positive number.', 'ln(10)', Math.log],
  ['log10', 'The base-10 logarithm of a positive number.', 'log10(100000)', Math.log10],
  ['log2', 'The base-2 logarithm of a positive number.', 'log2(1024)', Math.log2],
  ['sign', 'Return −1, 0 or 1 for a negative, zero or positive number.', 'sign(-10)', Math.sign],
];
const aggregates: [string, string][] = [
  ['sum', 'Add numbers from arguments and nested lists, ignoring nulls. An empty list returns 0.'],
  ['min', 'The smallest number from arguments and nested lists, ignoring nulls.'],
  ['max', 'The largest number from arguments and nested lists, ignoring nulls.'],
  ['mean', 'The arithmetic average of numbers from arguments and nested lists, ignoring nulls.'],
  ['median', 'The middle sorted number, or average of the middle pair, ignoring nulls.'],
  ['average', 'Alias for mean(): average numbers from arguments and nested lists, ignoring nulls.'],
];

export const standardMathFunctions: FunctionDefinition[] = [
  ...aggregates.map(([name, description]) => ({
    name,
    signature: `${name}(numberOrList, ...)`,
    description,
    example: `${name}([1, 2, 3], 4, 5)`,
    min: 1,
    max: 512,
    run: (args: FormulaValue[], budget: FormulaBudget) => standardAggregate(name, args, budget),
  })),
  ...binary.map(([name, description, example, operation]) => ({
    name,
    signature: `${name}(number, number)`,
    description,
    example,
    min: 2,
    max: 2,
    run: (args: FormulaValue[], budget: FormulaBudget) =>
      vectorize(args[0]!, args[1]!, budget, (a, b) => {
        if (a === null || b === null) return null;
        const left = formulaNumber(a);
        const right = formulaNumber(b);
        if ((name === 'mod' || name === 'divide') && right === 0)
          throw new FormulaError('Cannot divide by zero. Use if() to handle a zero denominator.');
        return formulaNumber(operation(left, right)) || 0;
      }),
  })),
  ...unary.map(([name, description, example, operation]) => ({
    name,
    signature: `${name}(number)`,
    description,
    example,
    min: 1,
    max: 1,
    run: (args: FormulaValue[], budget: FormulaBudget) =>
      vectorize(args[0]!, null, budget, (value) =>
        value === null ? null : formulaNumber(operation(formulaNumber(value))) || 0,
      ),
  })),
  {
    name: 'round',
    signature: 'round(number, decimalPlaces = 0)',
    min: 1,
    max: 2,
    run: round,
    description: 'Round a number or list. Decimal places range from −12 to 12; nulls stay null.',
    example: 'round(1234, -2)',
  },
  {
    name: 'pi',
    signature: 'pi()',
    min: 0,
    max: 0,
    run: () => Math.PI,
    description: 'The ratio of a circle’s circumference to its diameter.',
    example: 'pi() * 4 ^ 2',
  },
  {
    name: 'e',
    signature: 'e()',
    min: 0,
    max: 0,
    run: () => Math.E,
    description: 'Euler’s number, the base of the natural logarithm.',
    example: 'e()',
  },
  {
    name: 'toNumber',
    signature: 'toNumber(value)',
    min: 1,
    max: 1,
    run: (args, budget) => toNumber(args[0]!, budget),
    description:
      'Convert numeric text, a boolean (1 or 0), or a date (Unix milliseconds) to a number. Empty text and null return 0.',
    example: 'toNumber("2")',
  },
];
