import { getBuiltinModule, getModuleExport } from './modules';
import { normalizeScriptSource, resolveScriptImport } from './source-set';
import { bindingNames, programExpressions, walkExpression } from './ast';
import { ScriptError, diagnostic } from './errors';
import { hostTypes } from './catalogue';
import type {
  Declaration,
  Diagnostic,
  Expression,
  ModuleDeclaration,
  ModuleExport,
  ModuleSignature,
  ScriptProgram,
  SceneDeclaration,
  ScriptSourceSet,
  ScriptType,
  SourceRange,
  ThingDeclaration,
} from './types';

export type ModuleContainer = ScriptProgram | ModuleDeclaration;
export interface ModuleScope {
  id: string;
  path: string;
  container: ModuleContainer;
  outer?: ModuleScope;
  bindings: Map<string, SourceModuleSymbol>;
}
export interface SourceModuleSymbol {
  id: string;
  name: string;
  kind: ModuleExport['kind'];
  type: ScriptType;
  signatures?: readonly ModuleSignature[];
  scope: ModuleScope;
  declaration?: Declaration;
  namespace?: ModuleScope;
  initializer?: Expression;
  selection?: string;
  range: SourceRange;
}
export type ModuleSymbol = ModuleExport | SourceModuleSymbol;
export const intrinsicAnnotationTypes = new Set([
  'Any',
  'Unknown',
  'Never',
  'Unit',
  'Empty',
  'Boolean',
  'Number',
  'Text',
  'Money',
  'Percent',
  'Date',
  'DateTime',
  'Time',
  'Duration',
  'Email',
  'URL',
  'PhoneNumber',
  'TimeZone',
  'List',
  'Record',
  'Optional',
  'Union',
  'Literal',
  'Action',
  'Result',
  'Schema',
  'View',
  'Load',
  'Job',
  'Binding',
  'Document',
]);
export function isSourceModuleSymbol(symbol: ModuleSymbol): symbol is SourceModuleSymbol {
  return 'scope' in symbol;
}

/** Prelinked lexical slots. Runtime values live separately and never enter this graph. */
export class ScriptModuleGraph {
  readonly sources: ScriptSourceSet;
  readonly files = new Map<string, ModuleScope>();
  readonly scopes = new Map<string, ModuleScope>();
  readonly symbols = new Map<string, SourceModuleSymbol>();
  readonly declarations = new Map<Declaration, ModuleScope>();
  readonly declarationSymbols = new Map<Declaration, SourceModuleSymbol>();
  readonly expressions = new Map<string, Expression>();
  readonly entry: ModuleScope;
  readonly diagnostics: Diagnostic[] = [];
  private readonly records = new Map<string, ScriptType>();
  private readonly linkedFields = new WeakMap<
    Record<string, ScriptType>,
    Record<string, ScriptType>
  >();
  private readonly nativeFields = new Set(
    Object.values(hostTypes).flatMap((value) => (value.fields ? [value.fields] : [])),
  );

  constructor(
    readonly program: ScriptProgram,
    private readonly options: { recover?: boolean } = {},
  ) {
    this.sources = program.sourceSet ?? normalizeScriptSource(program.source);
    const files = program.files ?? { [this.sources.entry]: program };
    for (const [path, file] of Object.entries(files)) {
      this.files.set(path, this.link(file, path));
      for (const expression of programExpressions(file))
        walkExpression(expression, (node) => this.expressions.set(this.expressionId(node), node));
    }
    this.entry = this.files.get(this.sources.entry)!;
  }

  private link(container: ModuleContainer, path: string, outer?: ModuleScope): ModuleScope {
    const id = outer ? `${outer.id}/module:${container.from}` : `file:${path}`;
    const scope: ModuleScope = { id, path, container, outer, bindings: new Map() };
    this.scopes.set(id, scope);
    const add = (symbol: SourceModuleSymbol) => {
      if (scope.bindings.has(symbol.name)) {
        const source = this.sources.files[path]!;
        if (this.options.recover) {
          this.diagnostics.push(diagnostic(source, 'duplicate_declaration', `${symbol.name} is already declared in this scope.`, { ...symbol.range, path }));
          return;
        }
        throw new ScriptError([
          diagnostic(
            source,
            'duplicate_declaration',
            `${symbol.name} is already declared in this scope.`,
            symbol.range,
          ),
        ]);
      }
      scope.bindings.set(symbol.name, symbol);
      this.symbols.set(symbol.id, symbol);
      if (symbol.declaration) this.declarationSymbols.set(symbol.declaration, symbol);
    };
    for (const declaration of container.declarations) {
      this.declarations.set(declaration, scope);
      if (declaration.kind === 'scene') {
        for (const item of declaration.items)
          if (item.kind === 'action') this.declarations.set(item, scope);
        this.linkSceneTypes(declaration, scope);
      }
      let kind: ModuleExport['kind'] = 'callable';
      let type: ScriptType = { name: 'Action' };
      let signatures: ModuleSignature[] | undefined;
      if (declaration.kind === 'thing') {
        kind = 'type';
        type = { name: 'Schema', args: [this.declaredType(declaration)] };
      } else {
        let output: ScriptType = { name: 'Any' };
        if (declaration.kind === 'action') output = declaration.output ?? output;
        if (declaration.kind === 'automation') output = { name: 'AutomationRef' };
        if (declaration.kind === 'scene') output = { name: 'SceneRef' };
        if (declaration.kind === 'component') {
          kind = 'tag';
          output = { name: 'View' };
        }
        signatures = [
          {
            name: declaration.name,
            parameters: declaration.parameters.map((parameter) => ({
              name: parameter.name,
              type: parameter.type,
              optional: !!parameter.default || parameter.type.name === 'Optional',
            })),
            output,
            description: `Declared ${declaration.kind}.`,
          },
        ];
        type = {
          name: 'Action',
          parameters: declaration.parameters.map((parameter) => parameter.type),
          args: [output],
        };
        if (declaration.kind === 'automation') type = { name: 'AutomationRef' };
      }
      add({
        id: `${id}:${declaration.name}`,
        name: declaration.name,
        kind,
        type,
        signatures,
        declaration,
        scope,
        range: declaration,
      });
    }
    for (const step of container.body.steps) {
      if (step.kind !== 'bind') continue;
      for (const name of bindingNames(step)) {
        const lambda = step.value.kind === 'lambda' && !step.bindings ? step.value : undefined;
        const parameters = lambda?.parameters.map((parameter) => ({
          name: parameter.name,
          type: parameter.type ?? { name: 'Any' },
        }));
        const symbol: SourceModuleSymbol = {
          id: `${id}:${name}`,
          name,
          kind: lambda ? 'callable' : 'value',
          type: step.type ?? { name: 'Any' },
          initializer: step.value,
          selection: step.bindings?.find((binding) => binding.name === name)?.property,
          scope,
          range: step,
        };
        if (parameters) {
          symbol.type = {
            name: 'Action',
            parameters: parameters.map((parameter) => parameter.type),
            args: [{ name: 'Any' }],
          };
          symbol.signatures = [
            { name, parameters, output: { name: 'Any' }, description: 'Lexical lambda.' },
          ];
        }
        add(symbol);
      }
    }
    for (const module of container.modules ?? []) {
      const namespace = this.link(module, path, scope);
      add({
        id: `${id}:${module.name}`,
        name: module.name,
        kind: 'namespace',
        type: { name: 'Module' },
        scope,
        namespace,
        range: module,
      });
    }
    return scope;
  }

  private declaredType(declaration: ThingDeclaration): ScriptType {
    const alias = declaration.fields[0];
    if (alias?.name === '*alias') return alias.type;
    return {
      name: declaration.name,
      fields: Object.fromEntries(declaration.fields.map((field) => [field.name, field.type])),
    };
  }

  private linkSceneTypes(scene: SceneDeclaration, outer: ModuleScope): void {
    const declarations = scene.items.filter((item) => item.kind === 'thing');
    if (!declarations.length) return;
    // This scope owns type names only; it is not a module initializer or a Scene state scope.
    const scope: ModuleScope = {
      id: `${outer.id}/scene:${scene.from}`,
      path: outer.path,
      outer,
      bindings: new Map(),
      container: {
        kind: 'module',
        name: scene.name,
        exported: false,
        declarations,
        body: { kind: 'block', steps: [], from: scene.from, to: scene.to, path: scene.path },
        from: scene.from,
        to: scene.to,
        path: scene.path,
      },
    };
    for (const declaration of declarations) {
      const symbol: SourceModuleSymbol = {
        id: `${scope.id}:${declaration.name}`,
        name: declaration.name,
        kind: 'type',
        type: { name: 'Schema', args: [this.declaredType(declaration)] },
        scope,
        declaration,
        range: declaration,
      };
      scope.bindings.set(symbol.name, symbol);
      this.symbols.set(symbol.id, symbol);
      this.declarations.set(declaration, scope);
      this.declarationSymbols.set(declaration, symbol);
    }
  }

  lookup(scope: ModuleScope, name: string): SourceModuleSymbol | undefined {
    return scope.bindings.get(name) ?? (scope.outer ? this.lookup(scope.outer, name) : undefined);
  }

  imported(
    specifier: string,
    importer: ModuleScope,
    range: SourceRange = importer.container,
  ): ModuleSymbol | undefined {
    const builtin = getBuiltinModule(specifier);
    if (builtin) return builtin;
    let path: string;
    try {
      path = resolveScriptImport(this.sources, importer.path, specifier);
    } catch (error) {
      if (!(error instanceof ScriptError)) throw error;
      this.problem('module_import', error.message, importer, range);
      return undefined;
    }
    const file = this.files.get(path)!;
    const declaration = file.container.modules?.find((module) => module.exported);
    return declaration ? file.bindings.get(declaration.name) : undefined;
  }

  expression(
    node: Expression,
    scope: ModuleScope,
    locals?: ReadonlyMap<string, ModuleSymbol | undefined>,
    seen = new Set<string>(),
  ): ModuleSymbol | undefined {
    if (node.kind === 'import') return this.imported(node.specifier, scope, node);
    if (node.kind === 'variable') {
      const symbol = locals?.has(node.name) ? locals.get(node.name) : this.lookup(scope, node.name);
      return symbol ? this.resolve(symbol, seen) : undefined;
    }
    if (
      node.kind === 'member' &&
      node.key.kind === 'literal' &&
      typeof node.key.value === 'string'
    ) {
      const object = this.expression(node.object, scope, locals, seen);
      return object ? this.member(object, node.key.value, seen) : undefined;
    }
    return undefined;
  }

  resolve(symbol: ModuleSymbol, seen = new Set<string>()): ModuleSymbol {
    if (!isSourceModuleSymbol(symbol) || !symbol.initializer || seen.has(symbol.id)) return symbol;
    const next = new Set([...seen, symbol.id]);
    let result = this.expression(symbol.initializer, symbol.scope, undefined, next);
    if (result && symbol.selection) result = this.member(result, symbol.selection, next);
    return result ?? symbol;
  }

  member(symbol: ModuleSymbol, name: string, seen = new Set<string>()): ModuleSymbol | undefined {
    const resolved = this.resolve(symbol, seen);
    if (!isSourceModuleSymbol(resolved)) return resolved.exports?.[name];
    const member = resolved.namespace?.bindings.get(name);
    return member ? this.resolve(member, seen) : undefined;
  }

  symbol(id: string): ModuleSymbol | undefined {
    return this.symbols.get(id) ?? getModuleExport(id);
  }
  expressionId(node: SourceRange): string {
    return `${node.path ?? this.sources.entry}:${node.from}:${node.to}`;
  }

  scopeAt(range: SourceRange): ModuleScope {
    let result = this.files.get(range.path ?? this.sources.entry) ?? this.entry;
    for (const scope of this.scopes.values())
      if (
        scope.path === result.path &&
        scope.container.from <= range.from &&
        scope.container.to >= range.to &&
        scope.container.to - scope.container.from < result.container.to - result.container.from
      )
        result = scope;
    return result;
  }

  annotation(name: string, scope: ModuleScope): ModuleSymbol | undefined {
    const parts = name.split('.');
    let symbol: ModuleSymbol | undefined = this.lookup(scope, parts.shift()!);
    if (symbol) symbol = this.resolve(symbol);
    for (const part of parts) symbol = symbol ? this.member(symbol, part) : undefined;
    return symbol?.kind === 'type' ? symbol : undefined;
  }

  annotationType(
    value: ScriptType,
    scope: ModuleScope,
    seen = new Set<string>(),
    locals?: ReadonlyMap<string, ScriptType>,
  ): ScriptType {
    return this.linkType(value, scope, seen, locals, true);
  }

  /** Qualify record field references without expanding the records they name. */
  private recordFields(
    fields: Record<string, ScriptType>,
    scope: ModuleScope,
    locals?: ReadonlyMap<string, ScriptType>,
  ): Record<string, ScriptType> {
    if (this.nativeFields.has(fields)) return fields;
    const linked = this.linkedFields.get(fields);
    if (linked) return linked;
    const result: Record<string, ScriptType> = {};
    this.linkedFields.set(fields, result);
    this.linkedFields.set(result, result);
    for (const [name, field] of Object.entries(fields))
      result[name] = this.linkType(field, scope, new Set(), locals, false);
    return result;
  }

  private linkType(
    value: ScriptType,
    scope: ModuleScope,
    seen: Set<string>,
    locals: ReadonlyMap<string, ScriptType> | undefined,
    expandRecord: boolean,
  ): ScriptType {
    if (value.fields) return { ...value, fields: this.recordFields(value.fields, scope, locals) };
    const local = locals?.get(value.name);
    if (local) {
      if (local.fields) {
        if (!expandRecord) return { name: value.name };
        return { ...local, fields: this.recordFields(local.fields, scope, locals) };
      }
      const id = `local:${value.name}`;
      if (seen.has(id)) return this.aliasCycle(value.name, scope);
      return this.linkType(local, scope, new Set([...seen, id]), locals, expandRecord);
    }
    const symbol = this.annotation(value.name, scope);
    if (symbol) {
      if (!isSourceModuleSymbol(symbol)) {
        if (!expandRecord) return { name: symbol.name };
        return symbol.type;
      }
      const shape = symbol.type.args?.[0] ?? { name: 'Any' };
      if (shape.fields) {
        if (!expandRecord) return { name: symbol.id };
        const existing = this.records.get(symbol.id);
        if (existing) return existing;
        const record = {
          name: symbol.id,
          fields: this.recordFields(shape.fields, symbol.scope),
        };
        this.records.set(symbol.id, record);
        return record;
      }
      if (seen.has(symbol.id)) return this.aliasCycle(symbol.name, symbol.scope, symbol.range);
      return this.linkType(
        shape,
        symbol.scope,
        new Set([...seen, symbol.id]),
        undefined,
        expandRecord,
      );
    }
    return {
      ...value,
      ...(value.args
        ? { args: value.args.map((item) => this.linkType(item, scope, seen, locals, expandRecord)) }
        : {}),
      ...(value.parameters
        ? {
            parameters: value.parameters.map((item) =>
              this.linkType(item, scope, seen, locals, expandRecord),
            ),
          }
        : {}),
    };
  }

  private aliasCycle(
    name: string,
    scope: ModuleScope,
    range: SourceRange = scope.container,
  ): ScriptType {
    this.problem('type_cycle', `Type alias ${name} refers back to itself.`, scope, range);
    return { name: 'Unknown' };
  }

  private problem(code: string, message: string, scope: ModuleScope, range: SourceRange): void {
    const item = diagnostic(this.sources.files[scope.path]!, code, message, {
      ...range,
      path: scope.path,
    });
    if (!this.options.recover) throw new ScriptError([item]);
    if (
      !this.diagnostics.some(
        (existing) =>
          existing.path === item.path &&
          existing.from === item.from &&
          existing.code === code &&
          existing.message === message,
      )
    )
      this.diagnostics.push(item);
  }

  type(symbol: ModuleSymbol, seen = new Set<string>()): ScriptType {
    const resolved = this.resolve(symbol);
    if (seen.has(resolved.id)) return { name: 'Module', moduleExport: resolved.id };
    if (resolved.kind === 'type') {
      const shape = isSourceModuleSymbol(resolved)
        ? this.annotationType({ name: resolved.name }, resolved.scope)
        : resolved.type;
      return { name: 'Schema', args: [shape], moduleExport: resolved.id };
    }
    if (resolved.kind === 'callable' && isSourceModuleSymbol(resolved))
      return { ...this.annotationType(resolved.type, resolved.scope), moduleExport: resolved.id };
    if (resolved.kind !== 'namespace') return { ...resolved.type, moduleExport: resolved.id };
    const next = new Set([...seen, resolved.id]);
    const fields: Record<string, ScriptType> = {};
    const members = isSourceModuleSymbol(resolved)
      ? resolved.namespace?.bindings
      : Object.entries(resolved.exports ?? {});
    for (const [name, member] of members ?? []) fields[name] = this.type(member, next);
    return { name: 'Module', fields, moduleExport: resolved.id };
  }
}
