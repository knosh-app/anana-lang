import type { FunctionDefinition } from './formulas-functions';
import { FormulaBudget, FormulaError, formulaLimits, type FormulaValue } from './formulas-types';
import { formulaEqual, formulaList, formulaScalar } from './formulas-values';
import { formatStandardValue } from './formulas-standard-text';
import {
  reserveStandardText,
  standardFlatten,
  standardInteger,
  standardText,
  StandardTextBuilder,
} from './formulas-standard-values';

function listValue(value: FormulaValue, budget: FormulaBudget): FormulaValue[] {
  const list = formulaList(value);
  budget.list(list.length);
  return list;
}

function at(args: FormulaValue[], budget: FormulaBudget): FormulaValue {
  const values = listValue(args[0]!, budget);
  const index = standardInteger(args[1]!, 'List index');
  return values[index < 0 ? values.length + index : index] ?? null;
}

function slice(args: FormulaValue[], budget: FormulaBudget): FormulaValue[] {
  const values = listValue(args[0]!, budget);
  const bound = (index: number) =>
    Math.min(values.length, Math.max(0, index < 0 ? values.length + index : index));
  const start = bound(standardInteger(args[1]!, 'Slice start'));
  const end = args[2] === undefined ? values.length : bound(standardInteger(args[2], 'Slice end'));
  budget.list(Math.max(0, end - start));
  const result = values.slice(start, end);
  if (budget.columns.has(values)) budget.columns.add(result);
  return result;
}

function compare(left: FormulaValue, right: FormulaValue, budget: FormulaBudget): number {
  budget.use();
  const a = formulaScalar(left);
  const b = formulaScalar(right);
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  if (typeof a !== typeof b)
    throw new FormulaError('sort() needs values of the same type, or a sorting expression.');
  if (typeof a === 'string') budget.text(a);
  if (typeof b === 'string') budget.text(b);
  return a < b ? -1 : 1;
}

function sort(args: FormulaValue[], budget: FormulaBudget): FormulaValue[] {
  if (args.length !== 1)
    throw new FormulaError('sort() expressions must be evaluated in the formula context.');
  const values = listValue(args[0]!, budget);
  budget.list(values.length);
  return values.slice().sort((a, b) => compare(a, b, budget));
}

function includes(value: FormulaValue, search: FormulaValue, budget: FormulaBudget): boolean {
  return listValue(value, budget).some((item) => formulaEqual(item, search, budget));
}

function containsValue(value: FormulaValue, search: FormulaValue, budget: FormulaBudget): boolean {
  if (value === null) return false;
  if (Array.isArray(value)) return includes(value, search, budget);
  return standardText(value, budget).includes(standardText(search, budget));
}

function contains(args: FormulaValue[], budget: FormulaBudget): FormulaValue {
  const value = args[0]!;
  const search = args[1]!;
  if (Array.isArray(value) && budget.columns.has(value)) {
    budget.list(value.length);
    return value.map((item) => containsValue(item, search, budget));
  }
  return containsValue(value, search, budget);
}

function unique(args: FormulaValue[], budget: FormulaBudget): FormulaValue[] {
  const values = listValue(args[0]!, budget);
  const result: FormulaValue[] = [];
  const primitive = new Set<FormulaValue>();
  const complex: FormulaValue[] = [];
  for (const item of values) {
    budget.use();
    if (typeof item === 'string') budget.text(item);
    const structured = item !== null && typeof item === 'object';
    // Rich text/date wrappers compare equal to their unwrapped primitive too.
    const candidates = structured ? result : complex;
    if (primitive.has(item) || candidates.some((other) => formulaEqual(item, other, budget)))
      continue;
    budget.use();
    result.push(item);
    if (structured) complex.push(item);
    else primitive.add(item);
  }
  return result;
}

function join(args: FormulaValue[], budget: FormulaBudget): string {
  const values = listValue(args[0]!, budget);
  const joiner = standardText(args[1]!, budget);
  const output = new StandardTextBuilder(budget);
  values.forEach((value, index) => {
    if (index) output.append(joiner);
    output.append(formatStandardValue(value, budget));
  });
  return output.value();
}

function split(args: FormulaValue[], budget: FormulaBudget): FormulaValue[] {
  const text = standardText(args[0]!, budget);
  const separator = standardText(args[1]!, budget);
  const result: string[] = [];
  const add = (start: number, end: number) => {
    if (result.length >= formulaLimits.listLength)
      throw new FormulaError('Lists support at most 10,000 records.');
    budget.use();
    reserveStandardText(end - start, budget);
    result.push(text.slice(start, end));
  };
  if (!separator) {
    for (let index = 0; index < text.length; index++) add(index, index + 1);
    return result;
  }
  let start = 0;
  for (let end = text.indexOf(separator); end !== -1; end = text.indexOf(separator, start)) {
    add(start, end);
    start = end + separator.length;
  }
  add(start, text.length);
  return result;
}

export const standardListFunctions: FunctionDefinition[] = [
  {
    name: 'at',
    signature: 'at(list, index)',
    min: 2,
    max: 2,
    run: at,
    description:
      'The item at a zero-based index. Negative indices count from the end; out-of-range indices return null.',
    example: 'at([1, 2, 3], 1)',
  },
  {
    name: 'first',
    signature: 'first(list)',
    min: 1,
    max: 1,
    description: 'The first item, or null for an empty list.',
    example: 'first([1, 2, 3])',
    run: (args, budget) => listValue(args[0]!, budget)[0] ?? null,
  },
  {
    name: 'last',
    signature: 'last(list)',
    min: 1,
    max: 1,
    description: 'The last item, or null for an empty list.',
    example: 'last([1, 2, 3])',
    run: (args, budget) => {
      const values = listValue(args[0]!, budget);
      return values[values.length - 1] ?? null;
    },
  },
  {
    name: 'slice',
    signature: 'slice(list, start, end?)',
    min: 2,
    max: 3,
    run: slice,
    description:
      'Items from start (inclusive) to end (exclusive). Negative indices count from the end; indices clamp to list boundaries.',
    example: 'slice([1, 2, 3], 1, 2)',
  },
  {
    name: 'concat',
    signature: 'concat(list, ...lists)',
    min: 1,
    max: 512,
    description: 'Combine lists in order, preserving nested items.',
    example: 'concat([1, 2], [3, 4])',
    run: (args, budget) => {
      args.forEach((arg) => formulaList(arg));
      return standardFlatten(args, budget);
    },
  },
  {
    name: 'sort',
    signature: 'sort(list, expression?)',
    min: 1,
    max: 2,
    run: sort,
    description:
      'Sort values in ascending order, with nulls last. An optional expression uses current/index as the sorting key.',
    example: 'sort([3, 1, 2])',
  },
  {
    name: 'reverse',
    signature: 'reverse(list)',
    min: 1,
    max: 1,
    description: 'Return a reversed copy of a list.',
    example: 'reverse(["green", "eggs", "ham"])',
    run: (args, budget) => {
      const values = listValue(args[0]!, budget);
      budget.list(values.length);
      return values.slice().reverse();
    },
  },
  {
    name: 'join',
    signature: 'join(list, separator)',
    min: 2,
    max: 2,
    run: join,
    description: 'Format list values as text with a separator between them.',
    example: 'join(["a", "b", "c"], ", ")',
  },
  {
    name: 'split',
    signature: 'split(text, separator)',
    min: 2,
    max: 2,
    run: split,
    description:
      'Split text using a literal separator, retaining empty pieces. An empty separator splits UTF-16 code units.',
    example: 'split("apple,pear,orange", ",")',
  },
  {
    name: 'unique',
    signature: 'unique(list)',
    min: 1,
    max: 1,
    run: unique,
    description:
      'Keep the first occurrence of each value, using structural equality for JSON objects and lists.',
    example: 'unique([1, 1, 2])',
  },
  {
    name: 'includes',
    signature: 'includes(list, value)',
    min: 2,
    max: 2,
    description:
      'Whether a list contains a value, using structural equality. Always returns one boolean.',
    example: 'includes(["a", "b", "c"], "b")',
    run: (args, budget) => includes(args[0]!, args[1]!, budget),
  },
  {
    name: 'contains',
    signature: 'contains(textOrList, value)',
    min: 2,
    max: 2,
    run: contains,
    description:
      'Case-sensitive text substring matching. Anana also supports list membership; database columns return aligned boolean masks.',
    example: 'contains("Notion", "ot")',
  },
  {
    name: 'flat',
    signature: 'flat(list)',
    min: 1,
    max: 1,
    description: 'Flatten one level of nested lists, preserving deeper nested items.',
    example: 'flat([[1, 2], [3, 4]])',
    run: (args, budget) => standardFlatten(formulaList(args[0]!), budget),
  },
  {
    name: 'equal',
    signature: 'equal(value, value)',
    min: 2,
    max: 2,
    description:
      'Whether two values are equal, including structural equality for JSON objects and lists.',
    example: 'equal(1, 1)',
    run: (args, budget) => formulaEqual(args[0]!, args[1]!, budget),
  },
  {
    name: 'unequal',
    signature: 'unequal(value, value)',
    min: 2,
    max: 2,
    description:
      'Whether two values differ, including structural equality for JSON objects and lists.',
    example: 'unequal(1, 2)',
    run: (args, budget) => !formulaEqual(args[0]!, args[1]!, budget),
  },
];
