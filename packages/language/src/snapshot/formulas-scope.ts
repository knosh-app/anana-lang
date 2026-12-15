import type { FormulaNode } from './formulas-parser';
import { FormulaBudget, FormulaError, type FormulaValue } from './formulas-types';
import { formulaOwn, formulaRecord } from './formulas-values';

export class FormulaScope {
  readonly bindings = new Map<string, FormulaValue>();

  constructor(
    readonly parent?: FormulaScope,
    readonly pageId: string | undefined = parent?.pageId,
  ) {}

  get(name: string, budget: FormulaBudget): FormulaValue {
    let scope: FormulaScope | undefined = this;
    while (scope) {
      budget.use();
      if (scope.bindings.has(name)) return scope.bindings.get(name)!;
      scope = scope.parent;
    }
    if (name === 'current')
      throw new FormulaError(
        'current is gone. A leading dot reads the current row: write .price instead of current.price, or . for the item itself.',
      );
    if (name === '.') {
      let current: FormulaScope | undefined = this;
      while (current) {
        budget.use();
        if (current.pageId)
          return { $type: 'page', id: current.pageId } as FormulaValue;
        current = current.parent;
      }
    }
    throw new FormulaError(
      `Unknown variable "${name}". Bind it with let() or use it inside a list expression.`,
    );
  }

  item(value: FormulaValue, index: number): FormulaScope {
    const id =
      formulaRecord(value) && formulaOwn(value, '$type') === 'page'
        ? formulaOwn(value, 'id')
        : undefined;
    const scope = new FormulaScope(this, typeof id === 'string' ? id : this.pageId);
    scope.bindings.set('.', value);
    scope.bindings.set('index', index);
    return scope;
  }
}

export const formulaIterations = new Set([
  'map',
  'filter',
  'find',
  'findIndex',
  'some',
  'every',
  'sort',
]);

export function formulaChildren(node: FormulaNode): FormulaNode[] {
  switch (node.kind) {
    case 'array':
      return node.items;
    case 'object':
      return node.entries.map((entry) => entry.value);
    case 'member':
      return [node.object, node.key];
    case 'unary':
      return [node.value];
    case 'binary':
      return [node.left, node.right];
    case 'call':
      return node.args;
    default:
      return [];
  }
}

/** Nested callbacks bind their own current/index; their receiver still uses the outer scope. */
export function usesFormulaIteration(
  node: FormulaNode,
  budget: FormulaBudget,
  bound = new Set<string>(),
): boolean {
  budget.use();
  if (node.kind === 'variable')
    return (node.name === '.' || node.name === 'current' || node.name === 'index') && !bound.has(node.name);
  if (node.kind !== 'call')
    return formulaChildren(node).some((child) => usesFormulaIteration(child, budget, bound));
  if ((node.name === 'prop' && node.args.length === 1) || (node.name === 'id' && !node.args.length))
    return true;
  if (formulaIterations.has(node.name)) {
    if (usesFormulaIteration(node.args[0]!, budget, bound)) return true;
    const inner = new Set([...bound, '.', 'current', 'index']);
    return node.args.slice(1).some((child) => usesFormulaIteration(child, budget, inner));
  }
  if (node.name === 'let' || node.name === 'lets') {
    const inner = new Set(bound);
    for (let index = 0; index < node.args.length - 1; index += 2) {
      if (usesFormulaIteration(node.args[index + 1]!, budget, inner)) return true;
      const binding = node.args[index]!;
      if (binding.kind === 'variable') inner.add(binding.name);
    }
    return usesFormulaIteration(node.args.at(-1)!, budget, inner);
  }
  return node.args.some((child) => usesFormulaIteration(child, budget, bound));
}
