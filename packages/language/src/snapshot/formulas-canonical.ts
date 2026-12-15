import { parseFormula, type FormulaNode } from './formulas-parser';
import { FormulaResolver } from './formulas-resolver';
import { formulaChildren, formulaIterations } from './formulas-scope';
import { quotedEnd } from './formulas-references';
import { FormulaBudget, type FormulaContext } from './formulas-types';

export interface FormulaEdit {
  from: number;
  to: number;
  text: string;
}
export interface FormulaPropertyReference {
  /** Zero-based UTF-16 range of the original property token or dot member; end-exclusive. */
  from: number;
  to: number;
  /** The statically known page or database providing this property schema. */
  pageId: string;
  field: string;
  property?: boolean;
  /** Exact replacement. Custom dot members become bracket reads; quoted keys stay JSON strings. */
  text?: string;
}
interface SourceScope {
  pageId?: string;
  current?: string;
  variables: Map<string, string>;
}

function sourcePage(node: FormulaNode, scope: SourceScope): string | undefined {
  if (node.kind === 'reference' && !node.reference.field) return node.reference.pageId;
  if (node.kind === 'variable')
    return scope.variables.has(node.name)
      ? scope.variables.get(node.name)
      : node.name === 'current' || node.name === '.'
        ? (scope.current ?? scope.pageId)
        : undefined;
  if (
    node.kind === 'member' &&
    node.key.kind === 'literal' &&
    typeof node.key.value === 'number' &&
    Number.isInteger(node.key.value)
  )
    return sourcePage(node.object, scope);
  if (
    node.kind === 'call' &&
    ['filter', 'find', 'sort', 'first', 'last', 'at', 'slice', 'reverse'].includes(node.name)
  )
    return node.args[0] ? sourcePage(node.args[0], scope) : undefined;
}

/** One scope walk supplies both persisted IDs and display-only property chips. */
function collectPropertyReferences(
  source: string,
  node: FormulaNode,
  pageId: string | undefined,
  resolver: () => FormulaResolver,
  budget: FormulaBudget,
): FormulaPropertyReference[] {
  const references: FormulaPropertyReference[] = [];
  function visit(node: FormulaNode, scope: SourceScope): void {
    budget.use();
    if (
      node.kind === 'member' &&
      node.object.kind === 'variable' &&
      node.object.name === '.' &&
      node.key.kind === 'literal' &&
      typeof node.key.value === 'string'
    ) {
      const id = scope.current ?? scope.pageId;
      if (id) {
        try {
          const field = resolver().field({
            workspace: 'workspace',
            pageId: id,
            field: node.key.value,
            property: node.property,
            from: node.from,
            to: node.key.from + node.key.value.length,
          });
          let from = node.key.from;
          let to = node.key.from + node.key.value.length;
          let text = field.fieldId;
          if (node.property) {
            to = quotedEnd(source, node.key.from);
            text = JSON.stringify(field.fieldId);
          } else if (field.property) {
            from = node.from;
            text = `[${JSON.stringify(field.fieldId)}]`;
            if (node.from === node.object.from) text = `.${text}`;
          }
          references.push({
            from,
            to,
            pageId: id,
            field: field.fieldId,
            property: !!field.property,
            text,
          });
        } catch {
          // Not a column of this row. Methods and list fields stay as written.
        }
      }
    }
    if (node.kind !== 'call') {
      for (const child of formulaChildren(node)) visit(child, scope);
      return;
    }
    if (node.name === 'prop') {
      const name = node.args.at(-1)!;
      const id = node.args.length === 1 ? scope.pageId : sourcePage(node.args[0]!, scope);
      if (id && name.kind === 'literal' && typeof name.value === 'string') {
        const field = resolver().propertyField(id, name.value);
        references.push({
          from: name.from,
          to: quotedEnd(source, name.from),
          pageId: id,
          field: field.fieldId,
          property: !!field.property,
          text: JSON.stringify(field.fieldId),
        });
      }
    }
    if (node.name === 'let' || node.name === 'lets') {
      const inner = { ...scope, variables: new Map(scope.variables) };
      for (let index = 0; index < node.args.length - 1; index += 2) {
        const value = node.args[index + 1]!;
        visit(value, inner);
        const binding = node.args[index]!;
        const id = sourcePage(value, inner);
        if (binding.kind === 'variable') {
          if (id) inner.variables.set(binding.name, id);
          else inner.variables.delete(binding.name);
        }
      }
      visit(node.args.at(-1)!, inner);
      return;
    }
    if (formulaIterations.has(node.name) && node.args.length === 2) {
      visit(node.args[0]!, scope);
      const id = sourcePage(node.args[0]!, scope);
      const variables = new Map(scope.variables);
      variables.delete('current');
      variables.delete('.');
      variables.delete('index');
      visit(node.args[1]!, { pageId: id, current: id, variables });
      return;
    }
    for (const arg of node.args) visit(arg, scope);
  }
  visit(node, { pageId, variables: new Map() });
  return references;
}

/** Persist custom IDs; retain built-in labels so a colliding custom ID cannot change their meaning. */
export function canonicalPropertyEdits(
  source: string,
  node: FormulaNode,
  pageId: string | undefined,
  resolver: () => FormulaResolver,
  budget: FormulaBudget,
): FormulaEdit[] {
  return collectPropertyReferences(source, node, pageId, resolver, budget)
    .filter((reference) => reference.property)
    .map(({ from, to, field, text }) => ({ from, to, text: text ?? JSON.stringify(field) }));
}

/** Resolve literal property reads without replacing their original source spelling. */
export function formulaPropertyReferences(
  source: string,
  context: FormulaContext,
): FormulaPropertyReference[] {
  const node = parseFormula(source);
  const budget = new FormulaBudget();
  let resolver: FormulaResolver | undefined;
  const sources = () => (resolver ??= new FormulaResolver(context, budget));
  return collectPropertyReferences(source, node, context.pageId, sources, budget).sort(
    (left, right) => left.from - right.from,
  );
}
