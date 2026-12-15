import {
  FormulaBudget,
  FormulaError,
  formulaLimits,
  type FormulaRow,
  type FormulaValue,
} from './formulas-types';
import { formulaList, formulaNumber, sameLength } from './formulas-values';
import { standardContextFunctions } from './formulas-standard-context';
import { standardDateFunctions, standardDateText } from './formulas-standard-dates';
import { standardListFunctions } from './formulas-standard-lists';
import { standardAggregate, standardMathFunctions } from './formulas-standard-math';
import { standardRegexFunctions } from './formulas-standard-regex';
import { formatStandardValue, standardTextFunctions } from './formulas-standard-text';
import { standardText } from './formulas-standard-values';

export interface FunctionDefinition {
  name: string;
  signature: string;
  description: string;
  example: string;
  min: number;
  max: number;
  /** Omitted for evaluator-owned lazy, context-aware and loaded-input functions. */
  run?: (args: FormulaValue[], budget: FormulaBudget) => FormulaValue;
}

function count(value: FormulaValue, budget: FormulaBudget): number {
  if (!Array.isArray(value)) return value === null ? 0 : 1;
  budget.list(value.length);
  let result = 0;
  for (const item of value) if (item !== null) result++;
  return result;
}

function label(value: FormulaValue, budget: FormulaBudget): string {
  const text = formatStandardValue(value, budget);
  return text === '' ? 'Empty' : text;
}

function series(args: FormulaValue[], budget: FormulaBudget): FormulaRow[] {
  const labels = formulaList(args[0]!);
  const values = formulaList(args[1]!);
  sameLength(labels, values);
  const name = args[2] === undefined ? undefined : standardText(args[2], budget);
  budget.list(values.length);
  const rows: FormulaRow[] = [];
  for (let index = 0; index < values.length; index++) {
    const value = values[index]!;
    if (value === null) continue;
    rows.push({
      label: label(labels[index]!, budget),
      value: formulaNumber(value),
      ...(name === undefined ? {} : { series: name }),
    });
  }
  return rows;
}

const aggregations = new Set(['sum', 'average', 'mean', 'median', 'min', 'max', 'count']);

function group(args: FormulaValue[], budget: FormulaBudget): FormulaRow[] {
  const labels = formulaList(args[0]!);
  const values = formulaList(args[1]!);
  sameLength(labels, values);
  const aggregation = args[2] ?? 'sum';
  if (typeof aggregation !== 'string' || !aggregations.has(aggregation))
    throw new FormulaError(
      'group() aggregation must be "sum", "average", "mean", "median", "min", "max" or "count".',
    );
  budget.list(labels.length);
  const groups = new Map<string, FormulaValue[]>();
  for (let index = 0; index < labels.length; index++) {
    const key = label(labels[index]!, budget);
    const group = groups.get(key) ?? [];
    budget.use();
    group.push(values[index]!);
    groups.set(key, group);
  }
  budget.list(groups.size);
  const rows: FormulaRow[] = [];
  for (const [label, values] of groups)
    rows.push({
      label,
      value:
        aggregation === 'count'
          ? count(values, budget)
          : standardAggregate(aggregation, [values], budget),
    });
  return rows;
}

function countBy(args: FormulaValue[], budget: FormulaBudget): FormulaRow[] {
  const labels = formulaList(args[0]!);
  budget.list(labels.length);
  const counts = new Map<string, number>();
  for (const value of labels) {
    const key = label(value, budget);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  budget.list(counts.size);
  const rows: FormulaRow[] = [];
  for (const [label, value] of counts) rows.push({ label, value });
  return rows;
}

function dateOnly(value: FormulaValue, budget: FormulaBudget, depth = 0): FormulaValue {
  budget.use();
  if (depth > formulaLimits.depth) throw new FormulaError('Formula lists are nested too deeply.');
  if (value === null) return null;
  if (!Array.isArray(value)) return standardDateText(value, budget).slice(0, 10);
  budget.list(value.length);
  return value.map((item) => dateOnly(item, budget, depth + 1));
}

const extensions: FunctionDefinition[] = [
  {
    name: 'api',
    signature: 'api("https://…", legacySelector?)',
    min: 1,
    max: 2,
    description:
      'Read loaded JSON from a literal HTTPS URL. Up to four distinct API inputs are loaded independently of workspace values. The optional jq selector preserves older charts.',
    example: 'api("https://example.com/metrics.json")',
  },
  {
    name: 'json',
    signature: 'json(text, selector = ".")',
    min: 1,
    max: 2,
    description:
      'Read a loaded literal JSON input. The optional jq selector preserves older fixed-JSON charts; new formulas can use object and array literals directly.',
    example: 'json("[1, 2, 3]")',
  },
  {
    name: 'count',
    signature: 'count(values)',
    min: 1,
    max: 1,
    description:
      'Count non-null values in a list, including false, zero and blank text. Empty lists return 0.',
    example: 'count([null, 0, false, ""])',
    run: (args, budget) => count(args[0]!, budget),
  },
  {
    name: 'series',
    signature: 'series(labels, values, seriesName?)',
    min: 2,
    max: 3,
    run: series,
    description:
      'Create chart rows from aligned lists. Null values omit their row; null or blank labels become Empty.',
    example: 'series(["Mon", "Tue"], [3, 5], "Completed")',
  },
  {
    name: 'group',
    signature: 'group(labels, values, aggregation = "sum")',
    min: 2,
    max: 3,
    run: group,
    description:
      'Group aligned values in first-seen label order using sum, average/mean, median, min, max or count. Null/blank labels become Empty.',
    example: 'group(["A", "B", "A"], [2, 4, 6])',
  },
  {
    name: 'countBy',
    signature: 'countBy(labels)',
    min: 1,
    max: 1,
    run: countBy,
    description: 'Count each label in first-seen order. Null or blank labels become Empty.',
    example: 'countBy(["Done", "Planned", "Done"])',
  },
  {
    name: 'dateOnly',
    signature: 'dateOnly(value)',
    min: 1,
    max: 1,
    description:
      'UTC calendar-date text from an ISO date, timestamp or date value. Lists are supported; nulls stay null.',
    example: 'dateOnly("2026-10-24T23:30:00-02:00")',
    run: (args, budget) => dateOnly(args[0]!, budget),
  },
];

const definitions = [
  ...standardContextFunctions,
  ...standardTextFunctions,
  ...standardRegexFunctions,
  ...standardMathFunctions,
  ...standardDateFunctions,
  ...standardListFunctions,
  ...extensions,
];

export const formulaFunctions: Pick<
  FunctionDefinition,
  'name' | 'signature' | 'description' | 'example'
>[] = definitions.map(({ name, signature, description, example }) => ({
  name,
  signature,
  description,
  example,
}));

const functions = new Map(definitions.map((definition) => [definition.name, definition]));

export function formulaFunction(name: string, arity: number, position: number): FunctionDefinition {
  const definition = functions.get(name);
  if (!definition)
    throw new FormulaError(
      `Unknown function "${name}". Choose a supported formula function.`,
      position,
    );
  if (!Number.isInteger(arity) || arity < definition.min || arity > definition.max)
    throw new FormulaError(`Use ${definition.signature}.`, position);
  if (name === 'lets' && arity % 2 === 0)
    throw new FormulaError(`Use ${definition.signature}.`, position);
  return definition;
}
