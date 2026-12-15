import { formulaOwn, formulaRecord } from '../formulas-values';
import { hostTypes } from './catalogue';
import { ScriptControlError } from './errors';
import { isSourceModuleSymbol, type ScriptModuleGraph } from './module-linking';
import { getModuleExport } from './modules';
import { copyValue, type ScriptBudget } from './values';
import type {
  ModuleReferenceKind,
  ModuleReferencePosition,
  ScriptType,
  ScriptValue,
} from './types';

export interface ModuleReferenceInfo {
  readonly kind: ModuleReferenceKind;
  readonly id: string;
}
export interface ModuleLambdaCapture {
  module: string;
  captures: Record<string, ScriptValue>;
  lexical?: 'module';
}

function invalid(): never {
  throw new ScriptControlError(
    'invalid_resume',
    'The module reference does not match the pinned source graph.',
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || prototype === Object.prototype;
}

/** Tags are data. Only values minted here have execution meaning. */
export class ModuleReferences {
  private readonly minted = new WeakMap<object, ModuleReferenceInfo>();

  constructor(private readonly graph: ScriptModuleGraph) {}

  info(value: unknown): ModuleReferenceInfo | undefined {
    if (value === null || typeof value !== 'object') return undefined;
    return this.minted.get(value);
  }

  is(value: unknown, kind?: ModuleReferenceKind): boolean {
    const reference = this.info(value);
    return !!reference && (kind === undefined || reference.kind === kind);
  }

  callable(value: unknown): boolean {
    const reference = this.info(value);
    if (reference?.kind === 'ModuleLambda') return true;
    if (reference?.kind === 'ModuleBuiltin')
      return getModuleExport(reference.id)?.kind === 'callable';
    if (reference?.kind !== 'ModuleCallable') return false;
    const declaration = this.graph.symbols.get(reference.id)?.declaration;
    return declaration?.kind === 'action' || declaration?.kind === 'scene';
  }

  private valid(kind: ModuleReferenceKind, id: string): boolean {
    const symbol = this.graph.symbols.get(id);
    const builtin = getModuleExport(id);
    if (kind === 'Module') return this.graph.scopes.has(id);
    if (kind === 'ModuleBuiltin')
      return !!builtin && ['namespace', 'callable', 'tag'].includes(builtin.kind);
    if (kind === 'ModuleContext') return !!builtin?.context;
    if (kind === 'ModuleType') return symbol?.kind === 'type' || builtin?.kind === 'type';
    if (kind === 'ModuleCallable')
      return !!symbol?.declaration && symbol.declaration.kind !== 'thing';
    if (kind === 'ModuleUninitialized') return !!symbol?.initializer;
    if (kind === 'ModuleLambda') return this.graph.expressions.get(id)?.kind === 'lambda';
    return false;
  }

  private register(value: ScriptValue, kind: ModuleReferenceKind, id: string): ScriptValue {
    if (!formulaRecord(value)) return invalid();
    this.minted.set(value, Object.freeze({ kind, id }));
    return Object.freeze(value);
  }

  make(kind: ModuleReferenceKind, id: string, capture?: ModuleLambdaCapture): ScriptValue {
    if (!this.valid(kind, id)) return invalid();
    if (kind !== 'ModuleLambda') return this.register({ $type: kind, id }, kind, id);
    const node = this.graph.expressions.get(id)!;
    if (
      !capture ||
      !formulaRecord(capture.captures) ||
      this.graph.scopeAt(node).id !== capture.module
    )
      return invalid();
    if (capture.lexical !== undefined && capture.lexical !== 'module') return invalid();
    const value: Record<string, ScriptValue> = {
      $type: kind,
      id,
      module: capture.module,
      captures: capture.captures,
    };
    if (capture.lexical) value.lexical = capture.lexical;
    return this.register(value, kind, id);
  }

  schema(id: string, budget?: ScriptBudget): ScriptValue {
    const symbol = this.graph.symbol(id);
    if (symbol?.kind !== 'type') return invalid();
    const shape = isSourceModuleSymbol(symbol)
      ? this.graph.annotationType({ name: symbol.name }, symbol.scope)
      : symbol.type;
    const definitions = new Map<string, ScriptType>();
    const pending = [shape];
    const seen = new Set<ScriptType>();
    while (pending.length) {
      const current = pending.pop()!;
      if (seen.has(current)) continue;
      seen.add(current);
      budget?.use();
      pending.push(...(current.args ?? []), ...Object.values(current.fields ?? {}));
      if (definitions.has(current.name)) continue;
      const source = this.graph.symbols.get(current.name);
      let definition = hostTypes[current.name];
      if (source?.kind === 'type')
        definition = this.graph.annotationType({ name: source.name }, source.scope);
      if (definition) {
        definitions.set(current.name, definition);
        pending.push(definition);
      }
    }
    const value = {
      $type: 'schema',
      name: shape.name,
      fields: shape.fields ?? {},
      definitions: Object.fromEntries(definitions),
    } as unknown as ScriptValue;
    return this.register(value, 'ModuleType', id);
  }

  positions(value: unknown, budget?: ScriptBudget): ModuleReferencePosition[] {
    const result: ModuleReferencePosition[] = [];
    const ancestors = new Set<object>();
    const visit = (item: unknown, path: string[]) => {
      budget?.use();
      if (item === null || typeof item !== 'object') return;
      if (path.length > (budget?.limits.depth ?? 64) || ancestors.has(item)) return invalid();
      const reference = this.info(item);
      if (reference) result.push({ path, ...reference });
      ancestors.add(item);
      for (const key of Object.keys(item)) visit(formulaOwn(item, key), [...path, key]);
      ancestors.delete(item);
    };
    visit(value, []);
    return result;
  }

  /** Restore only positions written by the runtime, never records found by their tag. */
  restore<T>(
    value: T,
    positions: readonly ModuleReferencePosition[] = [],
    budget?: ScriptBudget,
  ): T {
    if (!Array.isArray(positions)) return invalid();
    for (const position of positions)
      if (
        !position ||
        !Array.isArray(position.path) ||
        position.path.some((key: unknown) => typeof key !== 'string') ||
        typeof position.id !== 'string'
      )
        return invalid();
    const seen = new Set<string>();
    let restored = value as unknown;
    for (const position of [...positions].sort(
      (left, right) => right.path.length - left.path.length,
    )) {
      budget?.use();
      if (position.path.length > (budget?.limits.depth ?? 64)) return invalid();
      const key = JSON.stringify(position.path);
      if (seen.has(key)) return invalid();
      seen.add(key);
      let parent: object | undefined;
      let current = restored;
      for (const key of position.path) {
        if (current === null || typeof current !== 'object' || !Object.hasOwn(current, key))
          return invalid();
        parent = current;
        current = formulaOwn(current, key);
      }
      if (!isRecord(current)) return invalid();
      const storedKind = formulaOwn(current, '$type');
      const storedId = formulaOwn(current, 'id');
      const schema = position.kind === 'ModuleType' && storedKind === 'schema';
      if (!schema && (storedKind !== position.kind || storedId !== position.id)) return invalid();
      let reference: ScriptValue;
      if (schema) reference = this.schema(position.id, budget);
      else if (position.kind === 'ModuleLambda') {
        const module = formulaOwn(current, 'module');
        const captures = formulaOwn(current, 'captures');
        const lexical = formulaOwn(current, 'lexical');
        if (typeof module !== 'string' || captures === undefined || !formulaRecord(captures))
          return invalid();
        if (lexical !== undefined && lexical !== 'module') return invalid();
        reference = this.make('ModuleLambda', position.id, {
          module,
          captures,
          ...(lexical === 'module' ? { lexical: 'module' as const } : {}),
        });
      } else reference = this.make(position.kind, position.id);
      if (parent)
        Object.defineProperty(parent, position.path.at(-1)!, {
          value: reference,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      else restored = reference;
    }
    return restored as T;
  }

  clone(value: ScriptValue, budget: ScriptBudget): ScriptValue {
    const positions = this.positions(value, budget);
    return this.restore(copyValue(value, budget), positions, budget);
  }
}
