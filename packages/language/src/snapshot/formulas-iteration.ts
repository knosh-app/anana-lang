import type { FormulaNode } from './formulas-parser';
import { FormulaScope, usesFormulaIteration } from './formulas-scope';
import { FormulaBudget, FormulaError, type FormulaValue } from './formulas-types';
import {
  formulaBinary,
  formulaBoolean,
  formulaEqual,
  formulaList,
  formulaScalar,
  sameLength,
} from './formulas-values';

type Evaluate = (node: FormulaNode, scope: FormulaScope) => FormulaValue;
type Call = Extract<FormulaNode, { kind: 'call' }>;

function legacyFilter(
  values: FormulaValue[],
  mask: FormulaValue,
  budget: FormulaBudget,
): FormulaValue[] {
  if (!Array.isArray(mask)) return formulaBoolean(mask) ? [...values] : [];
  sameLength(values, mask);
  budget.list(mask.length);
  return values.filter((_, index) => {
    if (typeof mask[index] !== 'boolean')
      throw new FormulaError('A filter mask must contain boolean values.');
    return mask[index];
  });
}

function sorted(
  values: FormulaValue[],
  expression: FormulaNode,
  scope: FormulaScope,
  evaluate: Evaluate,
  budget: FormulaBudget,
): FormulaValue[] {
  const keyed = values.map((value, index) => {
    budget.use();
    return { value, index, key: formulaScalar(evaluate(expression, scope.item(value, index))) };
  });
  keyed.sort((left, right) => {
    budget.use();
    if (formulaEqual(left.key, right.key, budget)) return left.index - right.index;
    if (left.key === null) return 1;
    if (right.key === null) return -1;
    const less = formulaBinary('<', left.key, right.key, budget);
    if (typeof less !== 'boolean')
      throw new FormulaError('sort() keys must be single comparable values.');
    return less ? -1 : 1;
  });
  return keyed.map((item) => item.value);
}

function iterate(
  name: string,
  values: FormulaValue[],
  expression: FormulaNode,
  scope: FormulaScope,
  evaluate: Evaluate,
  budget: FormulaBudget,
): FormulaValue {
  const result: FormulaValue[] = [];
  for (let index = 0; index < values.length; index++) {
    budget.use();
    const value = values[index]!;
    const mapped = evaluate(expression, scope.item(value, index));
    if (name === 'map') {
      result.push(mapped);
      continue;
    }
    const matches = formulaBoolean(mapped);
    if (name === 'every' && !matches) return false;
    if (!matches) continue;
    if (name === 'find') return value;
    if (name === 'findIndex') return index;
    if (name === 'some') return true;
    if (name === 'filter') result.push(value);
  }
  if (name === 'find') return null;
  if (name === 'findIndex') return -1;
  if (name === 'some') return false;
  if (name === 'every') return true;
  return result;
}

export function evaluateFormulaIteration(
  call: Call,
  scope: FormulaScope,
  evaluate: Evaluate,
  budget: FormulaBudget,
): FormulaValue {
  const values = formulaList(evaluate(call.args[0]!, scope));
  budget.list(values.length);
  const expression = call.args[1]!;
  if (call.name === 'sort') return sorted(values, expression, scope, evaluate, budget);
  let result: FormulaValue;
  if (call.name === 'filter' && !call.method && !usesFormulaIteration(expression, budget)) {
    // GUI formulas pass aligned masks. Method predicates always run in item scope.
    result =
      !values.length && expression.kind !== 'array'
        ? []
        : legacyFilter(values, evaluate(expression, scope), budget);
  } else result = iterate(call.name, values, expression, scope, evaluate, budget);
  if (call.name === 'filter' && Array.isArray(result) && budget.columns.has(values))
    budget.columns.add(result);
  return result;
}
