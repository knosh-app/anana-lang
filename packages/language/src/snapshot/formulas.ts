import { formulaFunction } from './formulas-functions';
import { copyFormulaAPIValue, type FormulaAPIRequest } from './formulas-api';
import { parseFormula, type FormulaNode } from './formulas-parser';
import { formulaReference, scanFormulaReferences } from './formulas-references';
import { FormulaResolver } from './formulas-resolver';
import { FormulaScope, formulaIterations } from './formulas-scope';
import { evaluateFormulaIteration } from './formulas-iteration';
import { canonicalPropertyEdits, type FormulaEdit } from './formulas-canonical';
import {
  FormulaBudget,
  FormulaError,
  formulaLimits,
  type FormulaContext,
  type FormulaValue,
  type FormulaRecord,
} from './formulas-types';
import {
  formulaBinary,
  formulaBoolean,
  formulaUnary,
  assertFormulaKey,
  formulaOwn,
  formulaRecord,
  formulaScalar,
  measureFormulaValue,
} from './formulas-values';

export { formulaFunctions } from './formulas-functions';
export {
  formulaAPIKey,
  formulaJSONKey,
  formulaAPIValue,
  type FormulaAPIRequest,
} from './formulas-api';
export { formulaEqual, formulaPlainValue } from './formulas-values';
export { formulaPropertyReferences, type FormulaPropertyReference } from './formulas-canonical';
export { parseFormula, formulaAPIRequests, type FormulaNode } from './formulas-parser';
export {
  formulaBuiltinFields,
  formulaReference,
  scanFormulaReferences,
} from './formulas-references';
export { resolveFormulaReference, type ResolvedFormulaReference } from './formulas-resolver';
export {
  FormulaError,
  formulaLimits,
  type FormulaContext,
  type FormulaReference,
  type FormulaRecord,
  type FormulaRow,
  type FormulaScalar,
  type FormulaValue,
  type FormulaPage,
  type FormulaPerson,
} from './formulas-types';

export class FormulaEvaluation {
  private resolver?: FormulaResolver;
  private apiValues = new Map<string, FormulaValue>();
  private scope: FormulaScope;

  constructor(
    private context: FormulaContext,
    private budget = new FormulaBudget(),
  ) {
    this.scope = new FormulaScope(undefined, context.pageId);
    for (const [name, value] of Object.entries(context.inputs ?? {}))
      this.scope.bindings.set(name, value);
  }

  private sources(): FormulaResolver {
    return (this.resolver ??= new FormulaResolver(this.context, this.budget));
  }

  result(node: FormulaNode): FormulaValue {
    const value = this.evaluate(node);
    measureFormulaValue(value, this.budget);
    return value;
  }

  evaluate(node: FormulaNode, scope = this.scope): FormulaValue {
    this.budget.use();
    try {
      return this.value(node, scope);
    } catch (error) {
      if (error instanceof FormulaError && error.position === undefined) error.position = node.from;
      throw error;
    }
  }

  private value(node: FormulaNode, scope: FormulaScope): FormulaValue {
    switch (node.kind) {
      case 'literal':
        return typeof node.value === 'string' ? this.budget.text(node.value) : node.value;
      case 'reference':
        return this.sources().resolve(node.reference).value;
      case 'variable':
        return scope.get(node.name, this.budget);
      case 'array':
        this.budget.list(node.items.length);
        return node.items.map((item) => this.evaluate(item, scope));
      case 'object': {
        this.budget.list(node.entries.length);
        const value: FormulaRecord = Object.create(null);
        for (const entry of node.entries) {
          this.budget.text(entry.key);
          value[entry.key] = this.evaluate(entry.value, scope);
        }
        return value;
      }
      case 'member':
        return this.member(
          this.evaluate(node.object, scope),
          this.evaluate(node.key, scope),
          node.property,
        );
      case 'unary':
        return formulaUnary(node.operator, this.evaluate(node.value, scope), this.budget);
      case 'binary':
        return this.binary(node, scope);
      case 'call':
        return this.call(node, scope);
    }
  }

  private api(request: FormulaAPIRequest): FormulaValue {
    const error = this.context.apiErrors?.get(request.key);
    if (error !== undefined) throw new FormulaError(this.budget.text(error));
    if (!this.context.apiValues?.has(request.key))
      throw new FormulaError(
        `${request.json === undefined ? 'API' : 'JSON'} data is not loaded. Refresh the chart to load this input.`,
      );
    // Inputs are immutable during this evaluation. Validate/copy each dependency
    // once; consuming operations still charge their own work against the budget.
    if (!this.apiValues.has(request.key))
      this.apiValues.set(
        request.key,
        copyFormulaAPIValue(this.context.apiValues.get(request.key), this.budget),
      );
    return this.apiValues.get(request.key)!;
  }

  private member(value: FormulaValue, keyValue: FormulaValue, property = false): FormulaValue {
    const key = formulaScalar(keyValue);
    if (typeof key !== 'string' && typeof key !== 'number')
      throw new FormulaError('Use a property name or a numeric list index.');
    assertFormulaKey(String(key));
    this.budget.text(String(key));
    if (value === null) return null;
    if (formulaRecord(value)) {
      if (formulaOwn(value, '$type') === 'page') {
        const id = this.sources().pageId(value);
        return this.sources().member(id, String(key), property);
      }
      return formulaOwn(value, String(key)) ?? null;
    }
    if (Array.isArray(value) || typeof value === 'string') {
      if (key === 'length') return value.length;
      const index = typeof key === 'number' ? key : /^\d+$/.test(key) ? Number(key) : NaN;
      if (!Number.isInteger(index))
        throw new FormulaError('Use an integer list index or a registered list method.');
      return index < 0 || index >= value.length
        ? null
        : typeof value === 'string'
          ? value.charAt(index)
          : (formulaOwn(value, String(index)) ?? null);
    }
    throw new FormulaError('Property access needs an object, page, text or list.');
  }

  private binary(
    node: Extract<FormulaNode, { kind: 'binary' }>,
    scope: FormulaScope,
  ): FormulaValue {
    const left = this.evaluate(node.left, scope);
    if (!Array.isArray(left)) {
      if (node.operator === 'and' && !formulaBoolean(left)) return false;
      if (node.operator === 'or' && formulaBoolean(left)) return true;
    }
    return formulaBinary(node.operator, left, this.evaluate(node.right, scope), this.budget);
  }

  private call(node: Extract<FormulaNode, { kind: 'call' }>, scope: FormulaScope): FormulaValue {
    if (node.name === 'api' || node.name === 'json') return this.api(node.request!);
    if (node.name === 'let' || node.name === 'lets') return this.bind(node.args, scope);
    if (node.name === 'ifs') return this.conditions(node.args, scope);
    if (node.name === 'if') {
      const condition = this.evaluate(node.args[0]!, scope);
      return this.evaluate(node.args[formulaBoolean(condition) ? 1 : 2]!, scope);
    }
    if (node.name === 'and' || node.name === 'or') return this.logical(node.name, node.args, scope);
    if (node.name === 'not') return !formulaBoolean(this.evaluate(node.args[0]!, scope));
    if (formulaIterations.has(node.name) && node.args.length === 2)
      return evaluateFormulaIteration(
        node,
        scope,
        (node, scope) => this.evaluate(node, scope),
        this.budget,
      );
    if (['prop', 'id', 'name', 'email'].includes(node.name))
      return this.native(node.name, node.args, scope);
    const { run } = formulaFunction(node.name, node.args.length, node.from);
    if (!run) throw new FormulaError('This function cannot be evaluated.', node.from);
    return run(
      node.args.map((arg) => this.evaluate(arg, scope)),
      this.budget,
    );
  }

  private bind(args: FormulaNode[], scope: FormulaScope): FormulaValue {
    const local = new FormulaScope(scope);
    for (let index = 0; index < args.length - 1; index += 2) {
      const binding = args[index]!;
      if (binding.kind !== 'variable') throw new FormulaError('Expected a variable binding.');
      local.bindings.set(binding.name, this.evaluate(args[index + 1]!, local));
    }
    return this.evaluate(args.at(-1)!, local);
  }

  private conditions(args: FormulaNode[], scope: FormulaScope): FormulaValue {
    for (let index = 0; index + 1 < args.length; index += 2) {
      if (formulaBoolean(this.evaluate(args[index]!, scope)))
        return this.evaluate(args[index + 1]!, scope);
    }
    return args.length % 2 ? this.evaluate(args.at(-1)!, scope) : null;
  }

  private logical(name: string, args: FormulaNode[], scope: FormulaScope): FormulaValue {
    let value = this.evaluate(args[0]!, scope);
    for (const arg of args.slice(1)) {
      if (!Array.isArray(value) && formulaBoolean(value) === (name === 'or')) return name === 'or';
      value = formulaBinary(name, value, this.evaluate(arg, scope), this.budget);
    }
    return value;
  }

  private native(name: string, args: FormulaNode[], scope: FormulaScope): FormulaValue {
    const sources = this.sources();
    if (name === 'id')
      return sources.pageId(args[0] ? this.evaluate(args[0], scope) : undefined, scope.pageId);
    if (name === 'name' || name === 'email')
      return sources.personValue(this.evaluate(args[0]!, scope), name);
    const receiver = args.length === 2 ? this.evaluate(args[0]!, scope) : undefined;
    const pageId = sources.pageId(receiver, scope.pageId);
    const field = formulaScalar(this.evaluate(args.at(-1)!, scope));
    if (typeof field !== 'string')
      throw new FormulaError('prop() needs a property name or ID as text.');
    return sources.propertyValue(pageId, field);
  }
}

/** Pure interpretation; no executable JavaScript, I/O, persistence or cross-call caches. */
export function evaluateFormula(source: string, context: FormulaContext): FormulaValue {
  return new FormulaEvaluation(context).result(parseFormula(source));
}

/** Validate every reference (including inactive branches), then save stable property IDs. */
export function canonicalizeFormula(source: string, context: FormulaContext): string {
  const expression = parseFormula(source);
  const references = scanFormulaReferences(source);
  const budget = new FormulaBudget();
  let resolver: FormulaResolver | undefined;
  const sources = () => (resolver ??= new FormulaResolver(context, budget));
  const edits: FormulaEdit[] = [];
  for (const reference of references) {
    const field = sources().field(reference);
    edits.push({
      from: reference.from,
      to: reference.to,
      text: formulaReference('workspace', reference.pageId, field.fieldId, !!field.property),
    });
  }
  edits.push(...canonicalPropertyEdits(source, expression, context.pageId, sources, budget));
  const parts: string[] = [];
  let end = 0;
  for (const edit of edits.sort((left, right) => left.from - right.from)) {
    parts.push(source.slice(end, edit.from), edit.text);
    end = edit.to;
  }
  parts.push(source.slice(end));
  const canonical = parts.join('');
  if (canonical.length > formulaLimits.chars)
    throw new FormulaError(
      `Stable references exceed ${formulaLimits.chars.toLocaleString()} characters. Use a shorter formula.`,
    );
  return canonical;
}
