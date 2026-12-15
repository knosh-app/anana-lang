import { FormulaEvaluation } from '../formulas';
import { formulaFunction } from '../formulas-functions';
import { formulaAPIRequest, formulaJSONRequest } from '../formulas-api';
import { FormulaError, type FormulaContext, type FormulaRecord } from '../formulas-types';
import {
  assertFormulaKey,
  formulaOwn,
  formulaRecord,
  measureFormulaValue,
} from '../formulas-values';
import type { Page, PersonSummary } from '../types';
import { declarationDescriptors, thingTypes } from './ast';
import { catalogueMap, hostTypes, type } from './catalogue';
import { getModuleExport } from './modules';
import { evaluateStandardLibrary } from './stdlib';
import { ScriptModuleGraph, isSourceModuleSymbol, type ModuleScope } from './module-linking';
import { ModuleReferences } from './module-references';
import { scriptSourceIdentity } from './source-set';
import { orderedModuleItems } from './ast';
import { Continuation } from './continuation';
import { analyzeScript } from './analyzer';
import {
  diagnostic,
  ScriptControlError,
  ScriptError,
  ScriptFailure,
  ScriptSuspension,
} from './errors';
import { parseScript } from './parser';
import type {
  ActionDeclaration,
  ActionFailure,
  Argument,
  AutomationDeclaration,
  Block,
  ComponentDeclaration,
  ContinuationFrame,
  ExecuteOptions,
  ExecutionResult,
  Expression,
  HostContract,
  ModuleCheckpoint,
  ModuleExport,
  ScriptProgram,
  ScriptSourceInput,
  ScriptType,
  ScriptValue,
  SourceRange,
  TraceEntry,
  ThingDeclaration,
} from './types';
import {
  binary,
  construct,
  coerce,
  copyValue,
  duration,
  field,
  isEmpty,
  integer,
  record,
  publishValue,
  roundMoney,
  ScriptBudget,
  semanticMember,
  tag,
  typeOf,
  unary,
  unit,
} from './values';

class Returned {
  constructor(readonly value: ScriptValue) {}
}
class RunStopped {}
class LoopSkip {}
class LoopBreak {}

function isControlSignal(error: unknown): boolean {
  return (
    error instanceof ScriptSuspension ||
    error instanceof ScriptControlError ||
    error instanceof Returned ||
    error instanceof RunStopped ||
    error instanceof LoopSkip ||
    error instanceof LoopBreak
  );
}

export class EvaluationScope {
  readonly bindings = new Map<string, ScriptValue>();
  constructor(
    readonly outer: EvaluationScope | undefined,
    readonly path: string,
    readonly item?: ScriptValue,
    readonly index?: number,
  ) {}
  child(path = this.path, item?: ScriptValue, index?: number) {
    return new EvaluationScope(this, path, item !== undefined ? item : undefined, index);
  }
  get(name: string): ScriptValue | undefined {
    if (name === '.' && this.item !== undefined) return this.item;
    if (name === 'index' && this.index !== undefined) return this.index;
    if (this.bindings.has(name)) return this.bindings.get(name);
    if (name === '.' || name === 'index') return this.outer?.get(name);
    return this.outer?.get(name);
  }
  capture(): Record<string, ScriptValue> {
    const values: Record<string, ScriptValue> = this.outer?.capture() ?? Object.create(null);
    for (const [name, value] of this.bindings) values[name] = value;
    if (this.item !== undefined) values['.'] = this.item;
    if (this.index !== undefined) values.index = this.index;
    return values;
  }
}

type Env = EvaluationScope;

/** Scene scheduling adds effects and markup; all expression execution stays here. */
export interface SceneEvaluationHooks {
  read(name: string): ScriptValue | undefined;
  /** Host context is separate from authored Scene state and parameter lookup. */
  context?(name: 'env' | 'preferences' | 'caller'): ScriptValue | undefined;
  write(name: string, value: ScriptValue, path: string[]): boolean;
  resolve?(value: ScriptValue): ScriptValue;
  assignBinding?(binding: ScriptValue, value: ScriptValue, path: string[]): boolean;
  /** Explicit Scene-local type definitions; return undefined in module lexical execution. */
  types?(): ReadonlyMap<string, ScriptType> | undefined;
  /** Scene-local type declarations, unavailable during module lexical execution. */
  typeDeclaration?(name: string): ThingDeclaration | undefined;
  coerce?(
    value: ScriptValue,
    expected: ScriptType,
    budget: ScriptBudget,
    path?: string,
  ): ScriptValue;
  expression?(
    node: Expression,
    scope: EvaluationScope,
    evaluator: SceneEvaluator,
  ): Promise<ScriptValue>;
  call?(
    node: Extract<Expression, { kind: 'call' }>,
    scope: EvaluationScope,
    evaluator: SceneEvaluator,
  ): Promise<ScriptValue | undefined>;
  member?(value: ScriptValue, key: string): ScriptValue | undefined;
  lambda?(node: Extract<Expression, { kind: 'lambda' }>, scope: EvaluationScope): ScriptValue;
  wait?(
    node: Extract<Expression, { kind: 'wait' }>,
    scope: EvaluationScope,
    evaluator: SceneEvaluator,
  ): Promise<ScriptValue>;
  callback?(
    node: Expression,
    item: ScriptValue,
    index: number,
    scope: EvaluationScope,
    evaluator: SceneEvaluator,
  ): Promise<ScriptValue>;
  action?(declaration: ActionDeclaration, entering: boolean): void;
  component?(entering: boolean): void;
  /** Module lambdas use module lexical lookup, even when called from a Scene action. */
  lexical?(entering: boolean): void;
  yielded?(): void | Promise<void>;
  resumed?(): void | Promise<void>;
}
export interface SceneEvaluator {
  scope: EvaluationScope;
  /** Initialize entry imports and lexical helpers once for the shared session context. */
  initialize(): Promise<void>;
  runtime: ScriptRuntimeContext;
  moduleScope(id: string): EvaluationScope;
  resolveTag(name: string, scope?: EvaluationScope): string;
  invoke(value: ScriptValue, args: ScriptValue[], scope?: EvaluationScope): Promise<ScriptValue>;
  evaluate(node: Expression, scope?: EvaluationScope): Promise<ScriptValue>;
  block(node: Block, scope?: EvaluationScope): Promise<ScriptValue>;
  action(
    node: ActionDeclaration,
    args: Record<string, ScriptValue>,
    scope?: EvaluationScope,
  ): Promise<ScriptValue>;
  component(
    node: ComponentDeclaration,
    scope: EvaluationScope,
    prepare?: () => Promise<void>,
  ): Promise<ScriptValue>;
  assign(node: Expression, value: ScriptValue, scope?: EvaluationScope): Promise<void>;
  coerce(
    value: ScriptValue,
    expected: ScriptType,
    path?: string,
    scope?: EvaluationScope,
  ): ScriptValue;
  cost(): import('./types').RunCost;
  yield(): void;
}

/** One module instance per run/session. Only snapshot() crosses a persistence boundary. */
export class ScriptRuntimeContext {
  readonly graph: ScriptModuleGraph;
  readonly references: ModuleReferences;
  readonly sourceHash: string;
  readonly scopes = new Map<string, EvaluationScope>();
  readonly modules = new Map<string, ModuleCheckpoint>();
  readonly active = new Set<string>();
  readonly preferenceValues = new WeakSet<object>();

  constructor(
    program: ScriptProgram,
    snapshot?: Record<string, ModuleCheckpoint>,
    budget = new ScriptBudget({}),
  ) {
    this.graph = new ScriptModuleGraph(program);
    this.references = new ModuleReferences(this.graph);
    this.sourceHash = scriptSourceIdentity(this.graph.sources);
    for (const [id, state] of Object.entries(snapshot ?? {})) {
      if (
        !this.graph.scopes.has(id) ||
        !['initializing', 'ready', 'failed'].includes(state.status) ||
        !state.bindings ||
        typeof state.bindings !== 'object' ||
        Array.isArray(state.bindings)
      )
        throw new ScriptControlError(
          'invalid_resume',
          'The module checkpoint does not match this source graph.',
        );
      if (
        state.status === 'failed' &&
        (typeof state.failure?.code !== 'string' || typeof state.failure.message !== 'string')
      )
        throw new ScriptControlError(
          'invalid_resume',
          'The failed module checkpoint has no valid failure.',
        );
      const copied = copyValue(
        state as unknown as ScriptValue,
        budget,
      ) as unknown as ModuleCheckpoint;
      const restored = this.references.restore(copied, copied.references, budget);
      delete restored.references;
      this.modules.set(id, restored);
    }
  }

  snapshot(budget?: ScriptBudget): Record<string, ModuleCheckpoint> {
    return Object.fromEntries(
      [...this.modules].map(([id, state]) => {
        const snapshot: ModuleCheckpoint = {
          ...state,
          bindings: Object.fromEntries(
            this.scopes.get(id)?.bindings ?? Object.entries(state.bindings),
          ),
        };
        const references = this.references.positions(snapshot, budget);
        if (references.length) snapshot.references = references;
        return [id, snapshot];
      }),
    );
  }
}

export function createScriptRuntimeContext(
  program: ScriptProgram,
  snapshot?: Record<string, ModuleCheckpoint>,
  budget?: ScriptBudget,
): ScriptRuntimeContext {
  return new ScriptRuntimeContext(program, snapshot, budget);
}

class SceneSliceBudget extends ScriptBudget {
  private sliceWork = 0;
  private readonly sliceLimit: number;
  constructor(options: ExecuteOptions) {
    const sliceLimit = options.limits?.sliceWork ?? 500_000;
    super({ ...options, limits: { ...options.limits, sliceWork: Number.MAX_SAFE_INTEGER } });
    this.sliceLimit = sliceLimit;
  }
  override use(amount = 1) {
    super.use(amount);
    this.sliceWork = (this.sliceWork ?? 0) + amount;
    if (this.sliceWork > this.sliceLimit)
      throw new ScriptControlError('limit', 'The scene execution slice exceeded its work budget.');
  }
  yield() {
    this.sliceWork = 0;
  }
}

const referenceTags: Record<string, string> = {
  document: 'page',
  database: 'page',
  workspace: 'workspace',
  teamspace: 'teamspace',
  connection: 'connection',
  grant: 'grant',
  automation_identity: 'automation_identity',
  person: 'person',
};

function failureFrom(error: unknown): ActionFailure {
  if (error instanceof ScriptFailure) return error.failure;
  if (error !== null && typeof error === 'object') {
    const data = error as {
      code?: unknown;
      message?: unknown;
      retryable?: unknown;
      terminal?: unknown;
      ambiguous?: unknown;
    };
    if (data.terminal === true)
      throw new ScriptControlError(
        data.code === 'cancelled' ? 'cancelled' : data.code === 'limit' ? 'limit' : 'permission',
        typeof data.message === 'string' ? data.message : 'The host stopped this execution.',
      );
    return {
      code: typeof data.code === 'string' ? data.code : 'action_failed',
      message: typeof data.message === 'string' ? data.message : 'The host action failed.',
      retryable: data.retryable === true && data.ambiguous !== true,
    };
  }
  return {
    code: 'action_failed',
    message: typeof error === 'string' ? error : 'The host action failed.',
  };
}

function problem(failure: ActionFailure, step = ''): ScriptValue {
  return {
    code: failure.code,
    message: failure.message,
    step,
    details: failure.details ?? {},
  };
}

class Interpreter {
  private readonly budget: ScriptBudget;
  private readonly catalogue: ReturnType<typeof catalogueMap>;
  private readonly things: Map<string, ScriptType>;
  private readonly continuation: Continuation;
  private readonly sourceId: string;
  private readonly root: Env;
  private readonly trace: TraceEntry[] = [];
  private formulaContext: FormulaContext;
  private formula: FormulaEvaluation;
  private readonly stack: ActionDeclaration[] = [];
  private readonly lambdaStack = new Set<string>();
  private readonly retries: ContinuationFrame[] = [];
  private readonly runtime: ScriptRuntimeContext;
  private typeScope?: ModuleScope;

  constructor(
    private readonly program: ScriptProgram,
    private readonly options: ExecuteOptions,
    private readonly scene?: SceneEvaluationHooks,
    runtime?: ScriptRuntimeContext,
  ) {
    this.budget = scene ? new SceneSliceBudget(options) : new ScriptBudget(options);
    this.catalogue = catalogueMap(options.catalogue);
    this.things = thingTypes(program);
    for (const [name, definition] of Object.entries(hostTypes))
      if (!this.things.has(name)) this.things.set(name, definition);
    this.runtime =
      runtime ?? new ScriptRuntimeContext(program, options.checkpoint?.modules, this.budget);
    const sameSource =
      program === this.runtime.graph.program || program.sourceSet === this.runtime.graph.sources;
    const sourceHash = sameSource
      ? this.runtime.sourceHash
      : scriptSourceIdentity(program.sourceSet ?? program.source);
    if (sourceHash !== this.runtime.sourceHash)
      throw new ScriptControlError(
        'invalid_resume',
        'The runtime context belongs to another source graph.',
      );
    this.sourceId = options.sourceId ?? sourceHash;
    this.continuation = new Continuation(
      this.sourceId,
      sourceHash,
      this.budget,
      options.checkpoint,
      this.runtime.references,
    );
    this.budget.use(
      Math.ceil(
        Object.values(this.runtime.graph.sources.files).reduce(
          (size, source) => size + source.length,
          0,
        ) / 16,
      ),
    );
    for (const symbol of this.runtime.graph.symbols.values())
      if (symbol.kind === 'type')
        this.things.set(
          symbol.id,
          this.runtime.graph.annotationType({ name: symbol.name }, symbol.scope),
        );
    this.root = this.moduleScope(this.runtime.graph.entry).child('run');
    this.continuation.moduleSnapshot = () => this.runtime.snapshot(this.budget);
    const inputs = { ...(options.inputs ?? {}) };
    for (const [name, value] of Object.entries(inputs))
      if (!['env', 'preferences', 'caller'].includes(name))
        this.root.bindings.set(name, copyValue(value, this.budget));
    this.formulaContext = options.formulaContext ?? { workspace: { id: '', slug: '' }, pages: [] };
    this.formula = new FormulaEvaluation(this.formulaContext, this.budget);
  }

  sceneEvaluator(): SceneEvaluator {
    return {
      scope: this.root,
      runtime: this.runtime,
      moduleScope: (id) => {
        const module = this.runtime.graph.scopes.get(id);
        if (!module)
          throw new ScriptControlError(
            'invalid_resume',
            'The lexical module scope is not in this source graph.',
          );
        return this.moduleScope(module);
      },
      initialize: async () => {
        await this.initializeModule(this.runtime.graph.entry);
      },
      resolveTag: (name, scope = this.root) => this.resolveTag(name, scope),
      invoke: (value, args, scope = this.root) => this.invokeValue(value, args, scope),
      evaluate: (node, scope = this.root) => this.evaluate(node, scope),
      block: async (node, scope = this.root) => {
        try {
          return await this.block(node, scope);
        } catch (error) {
          if (error instanceof Returned) return error.value;
          throw error;
        }
      },
      action: (node, args, scope = this.root) => this.action(node, args, scope),
      component: async (node, scope, prepare) => {
        const previousTypeScope = this.typeScope;
        this.typeScope = this.runtime.graph.declarations.get(node);
        this.scene?.component?.(true);
        try {
          await prepare?.();
          try {
            return await this.block(node.body, scope);
          } catch (error) {
            if (error instanceof Returned) return error.value;
            throw error;
          }
        } finally {
          this.typeScope = previousTypeScope;
          this.scene?.component?.(false);
        }
      },
      assign: (node, value, scope = this.root) => this.assignTarget(node, value, scope),
      coerce: (value, expected, path, scope) => {
        let current = scope;
        while (current && !this.runtime.graph.scopes.has(current.path)) current = current.outer;
        const owner = current ? this.runtime.graph.scopes.get(current.path) : undefined;
        return this.coerceValue(
          value,
          this.annotationType(expected, owner ?? this.typeScope ?? this.runtime.graph.entry),
          path,
        );
      },
      cost: () => this.budget.snapshot(),
      yield: () => {
        if (this.budget instanceof SceneSliceBudget) this.budget.yield();
      },
    };
  }

  private coerceValue(value: ScriptValue, expected: ScriptType, path?: string): ScriptValue {
    if (expected.name === 'Action') {
      if (this.runtime.references.callable(value)) return value;
      if (!this.scene?.coerce || !['SceneHandler', 'action'].includes(tag(value) ?? ''))
        throw new FormulaError(`${path ?? 'Value'} needs an imported or declared action.`);
    }
    if (expected.name === 'Schema' && this.runtime.references.is(value, 'ModuleType')) return value;
    if (this.scene?.coerce && !expected.moduleExport && !expected.name.startsWith('file:'))
      return this.scene.coerce(value, expected, this.budget, path);
    return coerce(value, expected, this.things, this.budget, path);
  }

  private annotationType(expected: ScriptType, owner: ModuleScope): ScriptType {
    return this.runtime.graph.annotationType(expected, owner, new Set(), this.scene?.types?.());
  }

  private moduleScope(module: ModuleScope): Env {
    const existing = this.runtime.scopes.get(module.id);
    if (existing) return existing;
    const outer = module.outer ? this.moduleScope(module.outer) : undefined;
    const scope = new EvaluationScope(outer, module.id);
    this.runtime.scopes.set(module.id, scope);
    for (const [name, symbol] of module.bindings) {
      let value: ScriptValue;
      if (symbol.namespace) value = this.runtime.references.make('Module', symbol.namespace.id);
      else if (symbol.declaration?.kind === 'thing')
        value = this.runtime.references.make('ModuleType', symbol.id);
      else if (symbol.declaration)
        value = this.runtime.references.make('ModuleCallable', symbol.id);
      else value = this.runtime.references.make('ModuleUninitialized', symbol.id);
      scope.bindings.set(name, value);
    }
    for (const [name, value] of Object.entries(
      this.runtime.modules.get(module.id)?.bindings ?? {},
    )) {
      if (!module.bindings.has(name))
        throw new ScriptControlError('invalid_resume', `Unknown module binding "${name}".`);
      scope.bindings.set(name, value);
    }
    return scope;
  }

  private async initializeModule(module: ModuleScope): Promise<ScriptValue> {
    const previous = this.runtime.modules.get(module.id);
    if (previous?.status === 'failed')
      throw new ScriptFailure(previous.failure!, previous.failureRange ?? module.container);
    if (previous?.status === 'ready') return previous.result ?? null;
    if (this.runtime.active.has(module.id)) return null;
    const scope = this.moduleScope(module);
    const state: ModuleCheckpoint = previous ?? { status: 'initializing', bindings: {} };
    this.runtime.modules.set(module.id, state);
    this.runtime.active.add(module.id);
    const items = orderedModuleItems(module.container);
    const initialize = async (frame: ContinuationFrame) => {
      let result: ScriptValue = frame.value ?? null;
      for (let index = frame.cursor ?? 0; index < items.length; index++) {
        const item = items[index]!;
        if (item.kind === 'module') {
          const symbol = module.bindings.get(item.name)!;
          await this.initializeModule(symbol.namespace!);
        } else result = await this.step(item, scope);
        frame.cursor = index + 1;
        frame.value = result;
        if (!this.scene) this.continuation.clearChildren(`module-init:${module.id}`);
      }
      state.status = 'ready';
      state.result = result;
      return result;
    };
    try {
      if (this.scene) return await initialize({ kind: 'block' });
      return await this.continuation.enter(`module-init:${module.id}`, 'block', initialize);
    } catch (error) {
      if (!isControlSignal(error)) {
        state.status = 'failed';
        state.failure =
          error instanceof ScriptFailure
            ? error.failure
            : {
                code: 'module_initialization',
                message: error instanceof Error ? error.message : 'Module initialization failed.',
              };
        state.failureRange = error instanceof ScriptFailure ? error.range : module.container;
      }
      throw error;
    } finally {
      state.bindings = Object.fromEntries(scope.bindings);
      this.runtime.active.delete(module.id);
    }
  }

  private builtinValue(descriptor: ModuleExport): ScriptValue {
    if (descriptor.context) return this.runtime.references.make('ModuleContext', descriptor.id);
    if (descriptor.kind === 'value') return descriptor.value ?? null;
    if (descriptor.kind === 'type')
      return this.runtime.references.make('ModuleType', descriptor.id);
    return this.runtime.references.make('ModuleBuiltin', descriptor.id);
  }

  private resolvedValue(value: ScriptValue, node: SourceRange): ScriptValue {
    const reference = this.runtime.references.info(value);
    if (!reference) return value;
    if (reference.kind === 'ModuleType') {
      if (tag(value) === 'schema') return value;
      return this.schemaDescriptor(reference.id);
    }
    if (reference.kind === 'ModuleUninitialized') {
      const id = reference.id;
      const symbol = this.runtime.graph.symbols.get(id);
      const chain = [...this.runtime.active].map(
        (key) => this.runtime.graph.scopes.get(key)?.path ?? key,
      );
      throw new ScriptFailure(
        {
          code: 'module_uninitialized',
          message: `Cannot read "${symbol?.name ?? id}" before its module is initialized. Import chain: ${[...chain, symbol?.scope.path].filter(Boolean).join(' → ')}.`,
        },
        node,
      );
    }
    if (reference.kind === 'ModuleContext') {
      const descriptor = getModuleExport(reference.id);
      if (!descriptor?.context)
        throw new ScriptControlError('invalid_resume', 'Invalid built-in context reference.');
      if (descriptor.context === 'today')
        return { $type: 'Date', value: this.budget.timestamp.slice(0, 10) };
      if (descriptor.context === 'now') return { $type: 'DateTime', value: this.budget.timestamp };
      if (descriptor.context === 'web') return { $type: 'web' };
      const context =
        this.scene?.context?.(descriptor.context) ?? this.options.inputs?.[descriptor.context];
      if (context !== undefined) {
        if (descriptor.context === 'preferences' && context !== null && typeof context === 'object')
          this.runtime.preferenceValues.add(context);
        return context;
      }
      throw new ScriptFailure(
        { code: 'context', message: `${descriptor.id} is not available in this execution.` },
        node,
      );
    }
    return value;
  }

  private schemaDescriptor(id: string): ScriptValue {
    return this.runtime.references.schema(id, this.budget);
  }

  private moduleMember(
    value: ScriptValue,
    name: string,
    node: SourceRange,
  ): ScriptValue | undefined {
    const reference = this.runtime.references.info(value);
    if (!reference) return undefined;
    if (reference.kind === 'Module') {
      const module = this.runtime.graph.scopes.get(reference.id);
      if (!module) throw new ScriptControlError('invalid_resume', 'Invalid module reference.');
      const member = this.moduleScope(module).bindings.get(name);
      if (member === undefined)
        throw new ScriptFailure(
          { code: 'module_export', message: `Module "${module.path}" does not export "${name}".` },
          node,
        );
      return member;
    }
    if (reference.kind === 'ModuleBuiltin') {
      const descriptor = getModuleExport(reference.id);
      if (!descriptor)
        throw new ScriptControlError('invalid_resume', 'Invalid built-in module reference.');
      const member = descriptor.exports?.[name];
      if (!member)
        throw new ScriptFailure(
          { code: 'module_export', message: `${descriptor.id} does not export "${name}".` },
          node,
        );
      return this.builtinValue(member);
    }
    if (reference.kind === 'ModuleCallable' || reference.kind === 'ModuleLambda')
      throw new ScriptFailure(
        {
          code: 'module_export',
          message: 'Action references do not expose their lexical environment.',
        },
        node,
      );
    return undefined;
  }

  private resolveTag(name: string, scope: Env): string {
    const parts = name.split('.');
    let value = this.variable(parts.shift()!, scope, this.program);
    for (const part of parts) {
      const member = this.moduleMember(value, part, this.program);
      if (member === undefined) throw new FormulaError(`Unknown component "${name}".`);
      value = member;
    }
    const reference = this.runtime.references.info(value);
    if (reference?.kind === 'ModuleBuiltin') {
      const descriptor = getModuleExport(reference.id);
      if (descriptor?.kind === 'tag' && descriptor.target) return descriptor.target;
    }
    if (reference?.kind === 'ModuleCallable') {
      const symbol = this.runtime.graph.symbols.get(reference.id);
      if (symbol?.declaration?.kind === 'component') return symbol.id;
    }
    throw new FormulaError(`"${name}" is not an imported or declared component.`);
  }

  private async prepareFormulaInputs(
    requests = this.program.apiRequests,
    scope = this.root,
    range: SourceRange = this.program,
  ) {
    const apiValues = new Map(this.formulaContext.apiValues);
    const apiErrors = new Map(this.formulaContext.apiErrors);
    for (const [index, request] of requests.entries()) {
      if (apiValues.has(request.key) || apiErrors.has(request.key)) continue;
      try {
        let raw: ScriptValue;
        if (request.json !== undefined) raw = copyValue(JSON.parse(request.json), this.budget);
        else {
          if (!this.options.host)
            throw new FormulaError(
              'API data is not loaded. Supply the formula context or a host adapter.',
            );
          raw = await this.host(
            this.catalogue.get('fetch_json')!,
            { source: request.url },
            scope,
            range,
            1,
            `:formula-api:${index}`,
          );
        }
        const json = request.json ?? JSON.stringify(raw);
        if (request.query.trim() === '.') apiValues.set(request.key, raw);
        else {
          if (!this.options.selectJSON)
            throw new FormulaError(
              'The isolated runtime must provide its jq selector adapter for this formula input.',
            );
          apiValues.set(
            request.key,
            copyValue(await this.options.selectJSON(json, request.query), this.budget),
          );
        }
      } catch (error) {
        if (error instanceof ScriptControlError || error instanceof ScriptSuspension) throw error;
        apiErrors.set(
          request.key,
          error instanceof Error
            ? error.message.slice(0, 2000)
            : 'The literal input could not be loaded.',
        );
      }
    }
    this.formulaContext = { ...this.formulaContext, apiValues, apiErrors };
    this.formula = new FormulaEvaluation(this.formulaContext, this.budget);
  }

  private async loadFormulaPage(id: string, range: SourceRange, scope: Env) {
    if (
      this.options.formulaContext ||
      !this.options.host ||
      this.formulaContext.pages.some((page) => page.id === id)
    )
      return;
    const snapshot = await this.host(
      this.catalogue.get('read_document')!,
      { target: { $type: 'page', id }, formula_context: true },
      scope,
      range,
      1,
      `:formula-graph:${encodeURIComponent(id)}`,
    );
    const graph = record(field(snapshot, 'formula_context'));
    const workspace = record(graph.workspace ?? null);
    if (typeof workspace.id !== 'string' || typeof workspace.slug !== 'string')
      throw new FormulaError('The formula graph needs workspace identity.');
    if (!Array.isArray(graph.pages))
      throw new FormulaError('The host did not provide a bounded formula page graph.');
    const pages = new Map(this.formulaContext.pages.map((page) => [page.id, page]));
    for (const value of graph.pages) {
      const page = record(value);
      if (typeof page.id === 'string' && !pages.has(page.id))
        pages.set(page.id, page as unknown as Page);
    }
    this.budget.list(pages.size);
    this.formulaContext = {
      ...this.formulaContext,
      workspace: { id: workspace.id, slug: workspace.slug },
      pages: [...pages.values()],
      people: (graph.people as PersonSummary[] | undefined) ?? this.formulaContext.people,
    };
    this.formula = new FormulaEvaluation(this.formulaContext, this.budget);
  }

  async run(): Promise<ExecutionResult> {
    let result: ScriptValue = unit;
    let status: ExecutionResult['status'] = 'succeeded';
    let failure: ActionFailure | undefined;
    const diagnostics: ExecutionResult['diagnostics'] = [];
    try {
      result = await this.continuation.enter('run', 'block', async (frame) => {
        if (frame.bindings)
          for (const [name, value] of Object.entries(frame.bindings))
            this.root.bindings.set(name, value);
        try {
          const initialized = await this.initializeModule(this.runtime.graph.entry);
          if (!this.options.entry) return initialized;
          const declaration =
            this.runtime.graph.symbols.get(this.options.entry)?.declaration ??
            this.program.declarations.find((item) => item.name === this.options.entry);
          if (!declaration || (declaration.kind !== 'action' && declaration.kind !== 'automation'))
            throw new ScriptFailure(
              { code: 'entry', message: `Unknown executable entry "${this.options.entry}".` },
              this.program,
            );
          const owner = this.runtime.graph.declarations.get(declaration);
          if (owner) await this.initializeModule(this.runtime.graph.files.get(owner.path)!);
          if (declaration.kind === 'automation') return await this.automation(declaration);
          return await this.action(declaration, this.options.inputs ?? {}, this.root);
        } finally {
          frame.bindings = Object.fromEntries(this.root.bindings);
        }
      });
    } catch (error) {
      if (error instanceof Returned) result = error.value;
      else if (error instanceof RunStopped) status = 'stopped';
      else if (error instanceof ScriptSuspension || error instanceof ScriptControlError) {
        if (error instanceof ScriptSuspension) {
          error.trace = this.trace;
          error.checkpoint = this.continuation.snapshot();
        }
        error.cost = this.budget.snapshot();
        throw error;
      } else if (error instanceof ScriptFailure || error instanceof FormulaError) {
        status = 'failed';
        failure =
          error instanceof ScriptFailure
            ? error.failure
            : { code: 'validation', message: error.message };
        diagnostics.push(
          diagnostic(
            this.runtime.graph.sources.files[
              (error instanceof ScriptFailure ? error.range.path : undefined) ??
                this.runtime.graph.sources.entry
            ] ?? this.program.source,
            failure.code,
            failure.message,
            error instanceof ScriptFailure ? error.range : this.program,
          ),
        );
      } else throw error;
    }
    measureFormulaValue(result, this.budget);
    return {
      status,
      result: publishValue(result),
      cost: this.budget.snapshot(),
      trace: this.trace,
      diagnostics,
      ...(failure ? { failure } : {}),
    };
  }

  private async automation(declaration: AutomationDeclaration): Promise<ScriptValue> {
    const owner = this.runtime.graph.declarations.get(declaration) ?? this.runtime.graph.entry;
    const scope = this.moduleScope(owner).child(`automation:${declaration.name}`);
    scope.bindings.set('event', copyValue(this.options.event ?? null, this.budget));
    for (const parameter of declaration.parameters) {
      const input = this.options.inputs?.[parameter.name];
      if (input !== undefined) scope.bindings.set(parameter.name, copyValue(input, this.budget));
      if (scope.get(parameter.name) === undefined && parameter.default)
        scope.bindings.set(parameter.name, await this.evaluate(parameter.default, scope));
    }
    if (declaration.where) {
      const key = `${scope.path}/guard`;
      const guard = await this.continuation.enter(key, 'expression', async () => {
        try {
          return await this.evaluate(declaration.where!, scope);
        } finally {
          // Automation admission guards deliberately run again on every resumed slice.
          this.continuation.clearChildren(key);
        }
      });
      if (guard !== true) throw new RunStopped();
    }
    return this.block(declaration.body, scope);
  }

  private async action(
    declaration: ActionDeclaration,
    args: Map<string, ScriptValue> | Record<string, ScriptValue>,
    scope: Env,
    callSite = 'entry',
  ) {
    if (this.stack.includes(declaration))
      throw new FormulaError('Actions can’t call themselves. Use for or repeat for repeated work.');
    if (this.stack.length >= this.budget.limits.callDepth)
      throw new ScriptControlError('limit', 'The action call limit was reached.');
    this.stack.push(declaration);
    this.scene?.action?.(declaration, true);
    try {
      const path = `${scope.path}/action:${declaration.name}:${callSite}`;
      const owner = this.runtime.graph.declarations.get(declaration);
      const lexical = owner ? this.moduleScope(owner) : this.root;
      const local = lexical.child(path);
      const named = args instanceof Map ? Object.fromEntries(args) : args;
      for (const parameter of declaration.parameters) {
        let value = named[parameter.name] ?? null;
        if (!Object.hasOwn(named, parameter.name) && parameter.default)
          value = await this.evaluate(parameter.default, local);
        const expected = this.annotationType(parameter.type, owner ?? this.runtime.graph.entry);
        local.bindings.set(parameter.name, this.coerceValue(value, expected, parameter.name));
      }
      let result: ScriptValue;
      try {
        result = await this.block(declaration.body, local);
      } catch (error) {
        if (!(error instanceof Returned)) throw error;
        result = error.value;
      }
      if (declaration.output)
        return this.coerceValue(
          result,
          this.annotationType(declaration.output, owner ?? this.runtime.graph.entry),
          `${declaration.name} result`,
        );
      return result;
    } finally {
      this.scene?.action?.(declaration, false);
      this.stack.pop();
    }
  }

  private async block(block: Block, scope: Env): Promise<ScriptValue> {
    if (this.scene) {
      let result: ScriptValue = null;
      for (const step of block.steps) result = await this.step(step, scope);
      return result;
    }
    const key = `${scope.path}/block:${block.path ?? ''}:${block.from}:${block.to}`;
    return this.continuation.enter(key, 'block', async (frame) => {
      if (frame.done && Object.hasOwn(frame, 'value')) return frame.value ?? null;
      if (frame.bindings)
        for (const [name, value] of Object.entries(frame.bindings)) scope.bindings.set(name, value);
      frame.bindings ??= {};
      try {
        let result: ScriptValue = null;
        for (let index = frame.cursor ?? 0; index < block.steps.length; index++) {
          const step = block.steps[index]!;
          result = await this.step(step, scope);
          frame.cursor = index + 1;
          this.continuation.clearChildren(key);
        }
        this.continuation.complete(key, frame, result);
        return result;
      } finally {
        // Nested assignments can change this scope while its current step is suspended.
        if (!frame.done) frame.bindings = Object.fromEntries(scope.bindings);
      }
    });
  }

  private async step(step: Block['steps'][number], scope: Env): Promise<ScriptValue> {
    this.budget.use();
    if (step.kind === 'bind') {
      let value = await this.evaluate(step.value, scope);
      if (step.bindings) {
        for (const binding of step.bindings) {
          const own =
            value !== null && typeof value === 'object'
              ? formulaOwn(value, binding.property)
              : undefined;
          const member = this.moduleMember(value, binding.property, binding) ?? own;
          if (member === undefined)
            throw new ScriptFailure(
              { code: 'destructure', message: `The value has no field "${binding.property}".` },
              binding,
            );
          if (this.runtime.references.is(member, 'ModuleUninitialized'))
            this.resolvedValue(member, binding);
          scope.bindings.set(binding.name, member);
        }
        return null;
      }
      if (step.type) {
        const module = this.runtime.graph.scopeAt(step);
        value = this.coerceValue(value, this.annotationType(step.type, module), step.name);
      }
      scope.bindings.set(step.name, value);
      return null;
    }
    if (step.kind === 'assign') {
      const value = await this.evaluate(step.value, scope);
      await this.assignTarget(step.target, value, scope);
      return null;
    }
    if (step.kind === 'return')
      throw new Returned(step.value ? await this.evaluate(step.value, scope) : null);
    if (step.kind === 'fail')
      throw new ScriptFailure(this.failureOf(await this.evaluate(step.value, scope)), step);
    if (step.kind === 'stop') throw new RunStopped();
    if (step.kind === 'skip') throw new LoopSkip();
    if (step.kind === 'break') throw new LoopBreak();
    const value = await this.evaluate(step.value, scope);
    return step.kind === 'expression' ? value : null;
  }

  private assign(scope: Env, name: string, value: ScriptValue, path: string[] = []) {
    let current: Env | undefined = scope;
    while (current && !this.runtime.graph.scopes.has(current.path)) {
      if (this.assignBinding(current, name, value, path)) return;
      current = current.outer;
    }
    if (
      this.sceneLocalValue(name, scope, current) !== undefined &&
      this.scene?.write(name, value, path)
    )
      return;
    if (current !== scope && this.scene?.typeDeclaration?.(name))
      throw new FormulaError(`The declaration ${name} cannot be assigned.`);
    while (current) {
      if (this.assignBinding(current, name, value, path)) return;
      current = current.outer;
    }
    throw new FormulaError(`Use let to declare ${name} before assigning it.`);
  }

  private assignBinding(scope: Env, name: string, value: ScriptValue, path: string[]): boolean {
    if (!scope.bindings.has(name)) return false;
    const symbol = this.runtime.graph.scopes.get(scope.path)?.bindings.get(name);
    if (symbol && !symbol.initializer)
      throw new FormulaError(`The declaration ${name} cannot be assigned.`);
    if (!this.scene?.assignBinding?.(scope.bindings.get(name)!, value, path))
      scope.bindings.set(name, value);
    return true;
  }

  private sceneLocalValue(
    name: string,
    scope: Env,
    module: Env | undefined,
  ): ScriptValue | undefined {
    if (module === scope) return undefined;
    return this.scene?.read(name);
  }

  private async assignTarget(
    target: Expression,
    value: ScriptValue,
    scope: Env,
    path: string[] = [],
  ): Promise<void> {
    if (target.kind === 'variable') {
      this.assign(scope, target.name, value, path);
      return;
    }
    if (target.kind !== 'member' || target.optional)
      throw new FormulaError('Assign to a declared value, a record field, or a list index.');
    const object = await this.evaluate(target.object, scope);
    if (object !== null && typeof object === 'object' && this.runtime.preferenceValues.has(object))
      throw new ScriptFailure(
        { code: 'assign', message: 'Imported preferences are read-only.' },
        target,
      );
    const key = this.memberKey(await this.evaluate(target.key, scope));
    const reference = this.runtime.references.info(object);
    if (reference?.kind === 'Module') {
      const module = this.runtime.graph.scopes.get(reference.id);
      const symbol = module?.bindings.get(key);
      if (!module || !symbol?.initializer)
        throw new FormulaError('Only module let values can be assigned.');
      this.resolvedValue(this.moduleScope(module).bindings.get(key)!, target);
      this.moduleScope(module).bindings.set(key, value);
      return;
    }
    let updated: ScriptValue;
    if (Array.isArray(object)) {
      const index = Number(key);
      if (!/^\d+$/.test(key) || !Number.isSafeInteger(index) || index >= object.length)
        throw new FormulaError('Assign to an existing list index.');
      this.budget.list(object.length);
      const list = [...object];
      list[index] = value;
      if (this.budget.columns.has(object)) this.budget.columns.add(list);
      updated = list;
    } else {
      if (!formulaRecord(object) || tag(object))
        throw new FormulaError('Only record fields and list items can be assigned.');
      updated = { ...object, [key]: value };
    }
    // Replace the owning binding rather than mutating other aliases or saved operands.
    await this.assignTarget(target.object, updated, scope, [key, ...path]);
  }

  private failureOf(value: ScriptValue): ActionFailure {
    if (typeof value === 'string') return { code: 'Invalid', message: value };
    if (
      value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      typeof field(value, 'message') === 'string'
    )
      return {
        code: typeof field(value, 'code') === 'string' ? String(field(value, 'code')) : 'Invalid',
        message: String(field(value, 'message')),
        details: formulaRecord(field(value, 'details'))
          ? (field(value, 'details') as FormulaRecord)
          : undefined,
      };
    return { code: 'Invalid', message: this.display(value) };
  }

  private async evaluate(node: Expression, scope: Env): Promise<ScriptValue> {
    this.budget.use();
    try {
      if (this.scene) return await this.evaluateNode(node, scope);
      const key = `${scope.path}/expression:${node.path ?? ''}:${node.kind}:${node.from}:${node.to}`;
      return await this.continuation.enter(key, 'expression', async (frame) => {
        if (frame.done) return frame.value ?? null;
        const value = await this.evaluateNode(node, scope);
        this.continuation.complete(key, frame, value);
        return value;
      });
    } catch (error) {
      if (error instanceof FormulaError)
        throw new ScriptFailure({ code: 'validation', message: error.message }, node);
      if (
        error instanceof ScriptFailure &&
        !error.range.path &&
        error.range.from === 0 &&
        error.range.to === 0
      )
        throw new ScriptFailure(error.failure, node);
      throw error;
    }
  }

  private async evaluateNode(node: Expression, scope: Env): Promise<ScriptValue> {
    switch (node.kind) {
      case 'import': {
        const importer = this.runtime.graph.files.get(
          node.path ?? this.runtime.graph.sources.entry,
        )!;
        const symbol = this.runtime.graph.imported(node.specifier, importer, node);
        if (!symbol)
          throw new ScriptFailure(
            { code: 'module_import', message: `Unknown module "${node.specifier}".` },
            node,
          );
        if (!isSourceModuleSymbol(symbol)) return this.builtinValue(symbol);
        await this.initializeModule(this.runtime.graph.files.get(symbol.scope.path)!);
        return this.runtime.references.make('Module', symbol.namespace!.id);
      }
      case 'literal':
        return this.literal(node);
      case 'variable':
        return this.variable(node.name, scope, node);
      case 'reference':
        await this.loadFormulaPage(node.reference.pageId, node, scope);
        return this.formula.evaluate({
          kind: 'reference',
          reference: node.reference,
          from: node.from,
        });
      case 'array': {
        this.budget.list(node.items.length);
        const items: ScriptValue[] = [];
        for (const item of node.items) items.push(await this.evaluate(item, scope));
        return items;
      }
      case 'object': {
        const value: FormulaRecord = Object.create(null);
        for (const entry of node.entries)
          value[entry.key] = await this.evaluate(entry.value, scope);
        return value;
      }
      case 'member':
        return this.member(node, scope);
      case 'unary':
        return unary(node.operator, await this.evaluate(node.value, scope), this.budget);
      case 'binary':
        return this.combine(node, scope);
      case 'is':
        return this.is(node, scope);
      case 'call':
        return this.call(node, scope);
      case 'if': {
        const condition = await this.evaluate(node.condition, scope);
        if (typeof condition !== 'boolean')
          throw new FormulaError('This if needs a yes/no question. There is no truthiness.');
        if (condition) return this.block(node.yes, scope.child(`${scope.path}/yes`));
        if (!node.no) return null;
        return node.no.kind === 'block'
          ? this.block(node.no, scope.child(`${scope.path}/no`))
          : this.evaluate(node.no, scope);
      }
      case 'for':
        return this.loopFor(node, scope);
      case 'repeat':
        return this.loopRepeat(node, scope);
      case 'try':
        return this.tryBlock(node, scope);
      case 'retry':
        return this.retry(node, scope);
      case 'wait':
        return this.wait(node, scope);
      case 'lambda':
        if (this.scene?.lambda && !this.runtime.graph.scopes.has(scope.path))
          return this.scene.lambda(node, scope);
        return this.captureLambda(node, scope);
      case 'async':
        if (this.scene?.expression)
          return this.scene.expression(node, scope, this.sceneEvaluator());
        throw new ScriptFailure(
          { code: 'Unsupported', message: 'Child runs are not available in this version yet.' },
          node,
        );
      default:
        if (this.scene?.expression)
          return this.scene.expression(node, scope, this.sceneEvaluator());
        throw new FormulaError('This expression is not supported.');
    }
  }

  private literal(node: Extract<Expression, { kind: 'literal' }>): ScriptValue {
    if (node.format === 'empty' || node.value === null) return null;
    if (node.format === 'number') return { $type: 'Number', value: String(node.value) };
    if (node.format === 'time') return { $type: 'Time', value: String(node.value) };
    return node.value;
  }

  private variable(name: string, scope: Env, node: SourceRange): ScriptValue {
    if (name === 'current')
      throw new FormulaError('current is gone. Write .price instead of current.price.', node.from);
    let local: Env | undefined = scope;
    while (local && !this.runtime.graph.scopes.has(local.path)) {
      const value = local.bindings.get(name);
      if (value !== undefined) {
        const resolved = this.resolvedValue(value, node);
        return this.scene?.resolve ? this.scene.resolve(resolved) : resolved;
      }
      if (name === '.' && local.item !== undefined) return local.item;
      if (name === 'index' && local.index !== undefined) return local.index;
      local = local.outer;
    }
    const sceneValue = this.sceneLocalValue(name, scope, local);
    if (sceneValue !== undefined) return sceneValue;
    if (local !== scope) {
      const declaration = this.scene?.typeDeclaration?.(name);
      const symbol = declaration && this.runtime.graph.declarationSymbols.get(declaration);
      if (symbol?.kind === 'type')
        return this.resolvedValue(this.runtime.references.make('ModuleType', symbol.id), node);
    }
    const found = scope.get(name);
    if (found !== undefined) {
      const value = this.resolvedValue(found, node);
      if (this.scene?.resolve) return this.scene.resolve(value);
      return value;
    }
    throw new FormulaError(`Unknown value "${name}".`, node.from);
  }

  private async member(
    node: Extract<Expression, { kind: 'member' }>,
    scope: Env,
  ): Promise<ScriptValue> {
    const object = this.resolvedValue(await this.evaluate(node.object, scope), node.object);
    const key = this.memberKey(await this.evaluate(node.key, scope));
    const moduleValue = this.moduleMember(object, key, node);
    if (moduleValue !== undefined) return this.resolvedValue(moduleValue, node);
    const sceneValue = this.scene?.member?.(object, key);
    if (sceneValue !== undefined) return sceneValue;
    if (key === 'length' && (Array.isArray(object) || typeof object === 'string'))
      return object.length;
    if (node.optional && isEmpty(object)) return null;
    if (isEmpty(object) && key) return null;
    if (
      (tag(object) === 'page' || tag(object) === 'workspace' || tag(object) === 'teamspace') &&
      key === 'id'
    )
      return String(field(object, 'id'));
    const semantic = semanticMember(object, key);
    if (semantic !== undefined) return semantic;
    if (key === 'rows' && tag(object) === 'page')
      return this.host(this.catalogue.get('discover_documents')!, { parent: object }, scope, node);
    if (key === 'round' && (tag(object) === 'Money' || tag(object) === 'Number'))
      return tag(object) === 'Money' ? roundMoney(object) : object;
    if (Array.isArray(object) && /^\d+$/.test(key))
      return this.preferenceMember(object, object[Number(key)] ?? null);
    if (object && typeof object === 'object')
      return this.preferenceMember(object, formulaOwn(object, key) ?? null);
    return null;
  }

  private preferenceMember(owner: object, value: ScriptValue): ScriptValue {
    if (this.runtime.preferenceValues.has(owner) && value !== null && typeof value === 'object')
      this.runtime.preferenceValues.add(value);
    return value;
  }

  private memberKey(value: ScriptValue): string {
    if (typeof value === 'string') {
      assertFormulaKey(value);
      return value;
    }
    const index = integer(value, 'List index');
    if (binary('==', value, construct('Number', [index], this.budget), this.budget) !== true)
      throw new FormulaError('List index must be an exact integer.');
    return String(index);
  }

  private async combine(
    node: Extract<Expression, { kind: 'binary' }>,
    scope: Env,
  ): Promise<ScriptValue> {
    if (node.operator === 'and' || node.operator === 'or') {
      const left = await this.evaluate(node.left, scope);
      if (typeof left !== 'boolean') throw new FormulaError('and and or need yes/no values.');
      if (node.operator === 'and' && !left) return false;
      if (node.operator === 'or' && left) return true;
      const right = await this.evaluate(node.right, scope);
      if (typeof right !== 'boolean') throw new FormulaError('and and or need yes/no values.');
      return right;
    }
    if (node.operator === '??') {
      const left = await this.evaluate(node.left, scope);
      return isEmpty(left) ? this.evaluate(node.right, scope) : left;
    }
    let left = await this.evaluate(node.left, scope);
    let right = await this.evaluate(node.right, scope);
    if (node.operator === '+' && (typeof left === 'string' || typeof right === 'string'))
      return this.budget.text(this.display(left) + this.display(right));
    if (['+', '-', '%', '==', '!=', '<', '<=', '>', '>='].includes(node.operator)) {
      left = this.promote(node.left, left, right);
      right = this.promote(node.right, right, left);
    }
    return binary(node.operator, left, right, this.budget);
  }

  private promote(node: Expression, value: ScriptValue, other: ScriptValue): ScriptValue {
    if (tag(other) !== 'Money' || node.kind !== 'literal' || node.format !== 'number') return value;
    if (tag(value) === 'Number' || typeof value === 'number' || typeof value === 'string')
      return construct('Money', [value], this.budget);
    return value;
  }

  private async is(node: Extract<Expression, { kind: 'is' }>, scope: Env): Promise<boolean> {
    const value = await this.evaluate(node.value, scope);
    let matched: boolean;
    if (node.test === 'empty') matched = isEmpty(value);
    else if (node.test === 'set') matched = !isEmpty(value);
    else {
      const actual = typeOf(value).name;
      const expected = node.test.name;
      if (expected === 'Action') matched = this.runtime.references.callable(value);
      else
        matched =
          actual === expected ||
          (expected === 'Percent' && actual === 'Percentage') ||
          (expected === 'Document' && actual === 'DocumentRef') ||
          (expected === 'Number' && (actual === 'Number' || typeof value === 'number')) ||
          (expected === 'Text' && typeof value === 'string');
    }
    return node.negated ? !matched : matched;
  }

  private async call(
    node: Extract<Expression, { kind: 'call' }>,
    scope: Env,
  ): Promise<ScriptValue> {
    let callable: ScriptValue;
    let args = node.args;
    if (node.method && node.callee?.kind === 'member') {
      const receiver = await this.evaluate(node.callee.object, scope);
      const key = this.memberKey(await this.evaluate(node.callee.key, scope));
      const member = this.moduleMember(receiver, key, node.callee);
      if (member === undefined) {
        const own =
          receiver !== null && typeof receiver === 'object' ? formulaOwn(receiver, key) : undefined;
        if (own !== undefined) callable = own;
        else {
          if (this.scene?.call) {
            const receiverScope = scope.child(`${scope.path}/receiver:${node.from}`);
            receiverScope.bindings.set('$receiver', receiver);
            const argument: Argument = {
              ...node.args[0]!,
              value: {
                kind: 'variable',
                name: '$receiver',
                from: node.callee.object.from,
                to: node.callee.object.to,
                path: node.path,
              },
            };
            const value = await this.scene.call(
              { ...node, args: [argument, ...node.args.slice(1)] },
              receiverScope,
              this.sceneEvaluator(),
            );
            if (value !== undefined) return value;
          }
          if (node.name === 'replace') return this.textReplace(node, scope, receiver);
          return this.method(node, scope, receiver);
        }
      } else callable = this.resolvedValue(member, node.callee);
      args = args.slice(1);
    } else if (node.method) return this.method(node, scope);
    else
      callable = node.callee
        ? await this.evaluate(node.callee, scope)
        : this.variable(node.name, scope, node);

    const reference = this.runtime.references.info(callable);
    if (reference?.kind === 'ModuleLambda') return this.invokeLambda(callable, args, scope, node);
    if (reference?.kind === 'ModuleBuiltin') {
      const descriptor = getModuleExport(reference.id);
      if (!descriptor || !['callable', 'type'].includes(descriptor.kind))
        throw new ScriptFailure(
          { code: 'not_callable', message: `${node.name || 'This value'} is not callable.` },
          node,
        );
      const target = descriptor.target ?? descriptor.name;
      const call = { ...node, name: target, args, method: false, moduleExport: descriptor.id };
      if (descriptor.contract?.effects.includes('ui')) {
        const value = await this.scene?.call?.(call, scope, this.sceneEvaluator());
        if (value !== undefined) return value;
        throw new ScriptFailure(
          { code: 'scene_only', message: `${descriptor.id} requires a Scene handler.` },
          node,
        );
      }
      const signature = descriptor.signatures?.[0];
      if (target.startsWith('std.')) {
        const names = signature?.parameters.map((parameter) => parameter.name) ?? [];
        const named = await this.named(args, names, scope);
        const values = names.map((name) => named[name] ?? null);
        const result = evaluateStandardLibrary(target, values, this.budget);
        if (result !== undefined) return result.value;
      }
      return this.callBuiltin(call, scope, descriptor);
    }

    if (reference?.kind === 'ModuleCallable') {
      const symbol = this.runtime.graph.symbols.get(reference.id);
      const declaration = symbol?.declaration;
      if (declaration?.kind === 'action') {
        const named = await this.named(
          args,
          declaration.parameters.map((parameter) => parameter.name),
          scope,
        );
        return this.action(declaration, named, scope, `${node.path ?? ''}:${node.from}:${node.to}`);
      }
      if (declaration?.kind === 'scene') {
        const value = await this.scene?.call?.(
          { ...node, name: declaration.name, args, method: false, moduleExport: symbol!.id },
          scope,
          this.sceneEvaluator(),
        );
        if (value !== undefined) return value;
      }
      throw new ScriptFailure(
        { code: 'not_callable', message: 'This declaration cannot be called here.' },
        node,
      );
    }
    if (reference?.kind === 'ModuleType' && args[0]?.value.kind === 'object') {
      const value = await this.evaluate(args[0].value, scope);
      const schema = record(this.schemaDescriptor(reference.id));
      const expected = {
        name: String(schema.name),
        fields: schema.fields,
      } as unknown as ScriptType;
      return this.coerceValue(value, expected);
    }
    if (['SceneHandler', 'action'].includes(tag(callable) ?? '')) {
      const temporary = scope.child(`${scope.path}/handler:${node.from}`);
      temporary.bindings.set('$callable', callable);
      const value = await this.scene?.call?.(
        { ...node, name: '$callable', args, method: false },
        temporary,
        this.sceneEvaluator(),
      );
      if (value !== undefined) return value;
    }
    throw new ScriptFailure(
      { code: 'not_callable', message: `${node.name || 'This value'} is not callable.` },
      node,
    );
  }

  private captureLambda(node: Extract<Expression, { kind: 'lambda' }>, scope: Env): ScriptValue {
    const locals: Env[] = [];
    let current: Env | undefined = scope;
    while (current && !this.runtime.graph.scopes.has(current.path)) {
      locals.push(current);
      current = current.outer;
    }
    const captures: Record<string, ScriptValue> = {};
    for (const local of locals.reverse()) {
      for (const [name, value] of local.bindings) captures[name] = value;
      if (local.item !== undefined) captures['.'] = local.item;
      if (local.index !== undefined) captures.index = local.index;
    }
    const module = current?.path ?? this.runtime.graph.scopeAt(node).id;
    return this.runtime.references.make('ModuleLambda', this.runtime.graph.expressionId(node), {
      module,
      captures,
      lexical: 'module',
    });
  }

  private invokeValue(value: ScriptValue, args: ScriptValue[], scope: Env): Promise<ScriptValue> {
    const local = scope.child(`${scope.path}/invoke`);
    local.bindings.set('$callable', value);
    const arguments_: Argument[] = args.map((argument, index) => {
      const name = `$argument${index}`;
      local.bindings.set(name, argument);
      return { from: index, to: index, value: { kind: 'variable', name, from: index, to: index } };
    });
    return this.call(
      {
        kind: 'call',
        name: '$callable',
        args: arguments_,
        callee: { kind: 'variable', name: '$callable', from: 0, to: 0 },
        from: 0,
        to: 0,
      },
      local,
    );
  }

  private async invokeLambda(
    value: ScriptValue,
    args: Argument[],
    scope: Env,
    range: SourceRange,
  ): Promise<ScriptValue> {
    const reference = this.runtime.references.info(value);
    if (reference?.kind !== 'ModuleLambda')
      throw new FormulaError('This value is not a lexical action reference.');
    const id = reference.id;
    const node = this.runtime.graph.expressions.get(id);
    const module = this.runtime.graph.scopes.get(String(field(value, 'module')));
    if (node?.kind !== 'lambda' || !module)
      throw new ScriptControlError('invalid_resume', 'Invalid lexical callable reference.');
    if (this.lambdaStack.has(id))
      throw new ScriptFailure(
        { code: 'recursion', message: 'Actions cannot call themselves. Use for or repeat.' },
        range,
      );
    if (this.stack.length + this.lambdaStack.size >= this.budget.limits.callDepth)
      throw new ScriptControlError('limit', 'The action call limit was reached.');
    this.lambdaStack.add(id);
    const moduleLexical = field(value, 'lexical') === 'module';
    if (moduleLexical) this.scene?.lexical?.(true);
    try {
      const local = this.moduleScope(module).child(`${scope.path}/lambda:${id}:${range.from}`);
      for (const [name, captured] of Object.entries(record(field(value, 'captures'))))
        local.bindings.set(name, captured);
      const named = await this.named(
        args,
        node.parameters.map((parameter) => parameter.name),
        scope,
      );
      for (const parameter of node.parameters) {
        let input = named[parameter.name] ?? null;
        if (parameter.type)
          input = this.coerceValue(
            input,
            this.annotationType(parameter.type, module),
            parameter.name,
          );
        local.bindings.set(parameter.name, input);
      }
      try {
        return node.body.kind === 'block'
          ? await this.block(node.body, local)
          : await this.evaluate(node.body, local);
      } catch (error) {
        if (error instanceof Returned) return error.value;
        throw error;
      }
    } finally {
      if (moduleLexical) this.scene?.lexical?.(false);
      this.lambdaStack.delete(id);
    }
  }

  private async callBuiltin(
    node: Extract<Expression, { kind: 'call' }>,
    scope: Env,
    descriptor: ModuleExport,
  ): Promise<ScriptValue> {
    if (!node.method && (node.name === 'api' || node.name === 'json'))
      return this.formulaInput(node, scope, descriptor);
    if (node.method && node.name === 'replace' && node.args.length === 3)
      return this.textReplace(node, scope);
    if (node.method) return this.method(node, scope);
    if (node.name === 'replace' && !descriptor.contract?.effects.includes('ui'))
      return this.textReplace(node, scope);
    if (node.name === 'sum')
      return this.sum(node.args[0] ? await this.evaluate(node.args[0].value, scope) : []);
    if (
      (this.things.has(node.name) || Object.hasOwn(hostTypes, node.name)) &&
      node.args[0]?.value.kind === 'object'
    )
      return this.recordValue(node.name, node.args[0].value, scope);
    if (referenceTags[node.name] && node.args.length === 1) {
      const id = await this.evaluate(node.args[0]!.value, scope);
      if (typeof id !== 'string') throw new FormulaError(`${node.name} needs an id.`);
      return { $type: referenceTags[node.name]!, id };
    }
    const contract = descriptor.contract ?? this.catalogue.get(node.name);
    if (
      contract?.intrinsic &&
      [
        'Money',
        'Number',
        'Text',
        'Date',
        'DateTime',
        'Email',
        'URL',
        'PhoneNumber',
        'TimeZone',
        'Decimal',
        'Integer',
        'Percent',
        'Percentage',
        'Duration',
      ].includes(node.name)
    ) {
      const named = await this.named(
        node.args,
        contract.parameters.map((parameter) => parameter.name),
        scope,
      );
      const constructor = node.name === 'Percent' ? 'Percentage' : node.name;
      return construct(constructor, ordered(contract, named), this.budget);
    }
    if (
      ['paragraph', 'heading', 'bullet', 'numbered', 'quote', 'code', 'divider'].includes(node.name)
    ) {
      const contract = this.catalogue.get(node.name);
      if (contract) {
        const named = await this.named(
          node.args,
          contract.parameters.map((parameter) => parameter.name),
          scope,
        );
        return constructBlock(node.name, named);
      }
    }
    if (contract && !contract.trigger && !contract.intrinsic) {
      const named = await this.named(
        node.args,
        contract.parameters.map((parameter) => parameter.name),
        scope,
      );
      return this.host(contract, named, scope, node);
    }
    throw new FormulaError(`Unknown action "${node.name}".`, node.from);
  }

  private async textReplace(
    node: Extract<Expression, { kind: 'call' }>,
    scope: Env,
    receiver?: ScriptValue,
  ): Promise<ScriptValue> {
    let named: Record<string, ScriptValue>;
    if (receiver !== undefined)
      named = await this.named(node.args.slice(1), ['pattern', 'replacement'], scope, {
        text: receiver,
      });
    else named = await this.named(node.args, ['text', 'pattern', 'replacement'], scope);
    const definition = formulaFunction('replace', 3, node.from);
    if (!definition.run) throw new FormulaError('Text replacement is unavailable.', node.from);
    return definition.run(
      [named.text ?? null, named.pattern ?? null, named.replacement ?? null],
      this.budget,
    );
  }

  private literalText(node: Expression): string | undefined {
    this.budget.use();
    if (node.kind === 'literal' && node.format === 'text' && typeof node.value === 'string')
      return node.value;
    if (node.kind !== 'binary' || node.operator !== '+') return;
    const left = this.literalText(node.left);
    const right = this.literalText(node.right);
    if (left !== undefined && right !== undefined) return this.budget.text(left + right);
  }

  private async formulaInput(
    node: Extract<Expression, { kind: 'call' }>,
    scope: Env,
    descriptor: ModuleExport,
  ): Promise<ScriptValue> {
    let request = node.request;
    if (!request) {
      // Quoted JSON with braces can lower to a constant Text concatenation.
      const parameters = descriptor.signatures?.[0]?.parameters ?? [];
      const supplied = new Map<string, string>();
      let positional = 0;
      for (const argument of node.args) {
        const parameter = argument.name
          ? parameters.find((item) => item.name === argument.name)
          : parameters[positional++];
        const value = this.literalText(argument.value);
        if (!parameter || supplied.has(parameter.name) || value === undefined)
          throw new FormulaError(
            `${descriptor.name} needs each literal input at most once.`,
            node.from,
          );
        supplied.set(parameter.name, value);
      }
      const input = parameters[0] && supplied.get(parameters[0].name);
      const selector = parameters[1] && supplied.get(parameters[1].name);
      if (input === undefined)
        throw new FormulaError(`${node.name} needs literal text arguments.`, node.from);
      request =
        node.name === 'api'
          ? formulaAPIRequest(input, selector, node.from)
          : formulaJSONRequest(input, selector, node.from);
    }
    const loaded =
      this.formulaContext.apiValues?.has(request.key) ||
      this.formulaContext.apiErrors?.has(request.key);
    if (!loaded) await this.prepareFormulaInputs([request], scope, node);
    const message = this.formulaContext.apiErrors?.get(request.key);
    if (message !== undefined) throw new FormulaError(message, node.from);
    const value = this.formulaContext.apiValues?.get(request.key);
    if (value === undefined)
      throw new FormulaError(
        'API data is not loaded. Supply the formula context or a preloaded literal request.',
        node.from,
      );
    return copyValue(value, this.budget);
  }

  private async method(
    node: Extract<Expression, { kind: 'call' }>,
    scope: Env,
    evaluatedReceiver?: ScriptValue,
  ): Promise<ScriptValue> {
    const receiverArg = node.args[0];
    if (!receiverArg) throw new FormulaError(`Call ${node.name} on a value.`, node.from);
    const receiver =
      evaluatedReceiver !== undefined
        ? evaluatedReceiver
        : await this.evaluate(receiverArg.value, scope);
    const rest = node.args.slice(1);
    if (['map', 'filter', 'find', 'sort', 'some', 'every', 'sum', 'contains'].includes(node.name))
      return this.collection(node.name, receiver, rest, scope, node);
    if (node.name === 'round') return tag(receiver) === 'Money' ? roundMoney(receiver) : receiver;
    if (node.name === 'trim' && typeof receiver === 'string') return receiver.trim();
    if ((node.name === 'lower' || node.name === 'lowercase') && typeof receiver === 'string')
      return receiver.toLowerCase();
    if (node.name === 'at' && tag(receiver) === 'Date') {
      const time = await this.evaluate(rest[0]!.value, scope);
      const clock = tag(time) === 'Time' ? String(field(time, 'value')) : String(time);
      return {
        $type: 'DateTime',
        value: `${field(receiver, 'value')}T${clock.length === 5 ? clock : '00:00'}:00.000Z`,
      };
    }
    if (node.name === 'changed') {
      const name = rest[0] ? await this.evaluate(rest[0].value, scope) : '';
      const fields = field(receiver, 'fields');
      return Array.isArray(fields) && fields.includes(name);
    }
    const lowered = this.lower(node.name, receiver, rest);
    if (lowered) {
      let updateParameters: string[] | undefined;
      if (node.name === 'update')
        updateParameters = lowered.contract.parameters.map((parameter) => parameter.name);
      const named = await this.named(rest, lowered.names, scope, lowered.seed, updateParameters);
      return this.host(lowered.contract, named, scope, node);
    }
    if (Array.isArray(receiver) && node.name === 'length') return receiver.length;
    throw new FormulaError(`There’s no ${node.name} on this value.`, node.from);
  }

  private lower(
    name: string,
    receiver: ScriptValue,
    _rest: Argument[],
  ): { contract: HostContract; names: string[]; seed: Record<string, ScriptValue> } | undefined {
    const map: Record<string, string> = {
      read: 'read_document',
      update: 'update_document',
      append: 'append_content',
      add: 'create_document',
      get_json: 'fetch_json',
      get_text: 'fetch_text',
      get_records: 'fetch_records',
      post: 'request_json',
    };
    const hostName = map[name];
    if (!hostName) {
      const contract = this.catalogue.get(name);
      const first = contract?.parameters[0];
      if (
        !contract?.since ||
        contract.intrinsic ||
        !first ||
        !['target', 'workspace'].includes(first.name)
      )
        return;
      const target = this.coerceValue(receiver, first.type, first.name);
      return {
        contract,
        names: contract.parameters.slice(1).map((parameter) => parameter.name),
        seed: { [first.name]: target },
      };
    }
    const contract = this.catalogue.get(hostName);
    if (!contract) return;
    if (name === 'read') return { contract, names: ['schema'], seed: { target: receiver } };
    if (name === 'update') return { contract, names: [], seed: { target: receiver } };
    if (name === 'append') return { contract, names: ['content'], seed: { target: receiver } };
    if (name === 'add') return { contract, names: [], seed: { parent: receiver } };
    if (name === 'get_json' || name === 'get_text' || name === 'get_records')
      return {
        contract,
        names: ['source', 'schema'],
        seed: tag(receiver) === 'web' ? {} : { source: receiver },
      };
    if (name === 'post')
      return { contract, names: ['path', 'body'], seed: { source: receiver, method: 'POST' } };
    return { contract, names: contract.parameters.map((parameter) => parameter.name), seed: {} };
  }

  private async named(
    args: Argument[],
    names: string[],
    scope: Env,
    seed: Record<string, ScriptValue> = {},
    updateParameters?: readonly string[],
  ): Promise<Record<string, ScriptValue>> {
    const result: Record<string, ScriptValue> = { ...seed };
    let positional = 0;
    const properties: FormulaRecord = Object.create(null);
    for (const argument of args) {
      const value = await this.evaluate(argument.value, scope);
      const name = argument.name ?? names[positional++];
      if (!name) continue;
      if (name === 'as') result.schema = this.schema(value);
      else if (updateParameters && !updateParameters.includes(name)) properties[name] = value;
      else result[name] = value;
    }
    if (Object.keys(properties).length) {
      const existing =
        result.properties && formulaRecord(result.properties) ? result.properties : {};
      result.properties = { ...existing, ...properties };
    }
    if (result.parent && !result.title && args.length === 1) {
      const row = await this.evaluate(args[0]!.value, scope);
      if (formulaRecord(row)) {
        result.title = typeof row.title === 'string' ? row.title : 'Untitled';
        const { title: _title, ...rest } = row;
        result.properties = rest;
      }
    }
    return result;
  }

  private schema(value: ScriptValue): ScriptValue {
    if (tag(value) === 'schema') return value;
    if (typeof value === 'string' && this.things.has(value))
      return declarationDescriptors(this.program, value).get(value) ?? value;
    return value;
  }

  private async collection(
    name: string,
    receiver: ScriptValue,
    args: Argument[],
    scope: Env,
    node: Expression,
  ): Promise<ScriptValue> {
    const list = Array.isArray(receiver) ? receiver : [];
    if (name === 'sum' && args.length === 0) return this.sum(list);
    if (name === 'contains') {
      const needle = args[0] ? await this.evaluate(args[0].value, scope) : null;
      return list.some((item) => binary('==', item, needle, this.budget) === true);
    }
    if (!args[0]) return name === 'sum' ? this.sum(list) : list;
    const callback = args[0].value;
    const out: ScriptValue[] = [];
    for (let index = 0; index < list.length; index++) {
      this.budget.use();
      const local = scope.child(
        `${scope.path}/@${node.path ?? ''}:${node.from}:${node.to}:${index}`,
        list[index],
        index,
      );
      const value = await this.callback(callback, list[index]!, index, local);
      if (name === 'map' || name === 'sum') out.push(value);
      else if (name === 'filter') {
        if (value === true) out.push(list[index]!);
      } else if (name === 'find') {
        if (value === true) return list[index]!;
      } else if (name === 'some') {
        if (value === true) return true;
      } else if (name === 'every') {
        if (value !== true) return false;
      } else if (name === 'sort') out.push(value);
    }
    if (name === 'find') return null;
    if (name === 'some') return false;
    if (name === 'every') return true;
    if (name === 'sum') return this.sum(args.length ? out : list);
    if (name === 'sort') {
      const keyed = list.map((item, index) => ({ item, key: out[index], index }));
      keyed.sort((left, right) => {
        if (binary('==', left.key ?? null, right.key ?? null, this.budget) === true)
          return left.index - right.index;
        return binary('<', left.key ?? null, right.key ?? null, this.budget) === true ? -1 : 1;
      });
      return keyed.map((item) => item.item);
    }
    return out;
  }

  private async callback(
    node: Expression,
    item: ScriptValue,
    index: number,
    scope: Env,
  ): Promise<ScriptValue> {
    if (node.kind !== 'lambda' && this.scene?.callback)
      return this.scene.callback(node, item, index, scope, this.sceneEvaluator());
    if (node.kind === 'lambda') {
      const local = scope.child(scope.path, item, index);
      node.parameters.forEach((parameter, position) =>
        local.bindings.set(parameter.name, position === 0 ? item : index),
      );
      if (node.body.kind === 'block') {
        try {
          return await this.block(node.body, local);
        } catch (error) {
          if (error instanceof Returned) return error.value;
          throw error;
        }
      }
      return this.evaluate(node.body, local);
    }
    const value = await this.evaluate(node, scope);
    if (this.runtime.references.callable(value))
      return this.invokeValue(value, [item, index], scope);
    return value;
  }

  private sum(value: ScriptValue): ScriptValue {
    const list = Array.isArray(value) ? value : [];
    if (!list.length) return 0;
    if (tag(list[0]!) === 'Money')
      return list.reduce<ScriptValue>((total, item) => binary('+', total, item, this.budget), {
        $type: 'Money',
        amount: '0',
      });
    return list.reduce<ScriptValue>((total, item) => binary('+', total, item, this.budget), 0);
  }

  private async recordValue(
    name: string,
    node: Extract<Expression, { kind: 'object' }>,
    scope: Env,
  ): Promise<ScriptValue> {
    const value: FormulaRecord = Object.create(null);
    for (const entry of node.entries) value[entry.key] = await this.evaluate(entry.value, scope);
    return this.coerceValue(value, { name }, name);
  }

  private async loopFor(
    node: Extract<Expression, { kind: 'for' }>,
    scope: Env,
  ): Promise<ScriptValue> {
    const list = await this.evaluate(node.collection, scope);
    const items = Array.isArray(list) ? list : [];
    const key = `${scope.path}/for:${node.path ?? ''}:${node.from}`;
    return this.continuation.enter(key, 'loop', async (frame) => {
      for (let index = frame.cursor ?? 0; index < items.length; index++) {
        const local = scope.child(`${scope.path}/@${node.path ?? ''}:${node.from}:i${index}`);
        local.bindings.set(node.names[0]!, items[index]!);
        if (node.names[1]) local.bindings.set(node.names[1], index);
        try {
          await this.block(node.body, local);
        } catch (error) {
          if (error instanceof LoopSkip) {
            /* next item */
          } else if (error instanceof LoopBreak) break;
          else throw error;
        }
        frame.cursor = index + 1;
        this.continuation.clearChildren(key);
      }
      return null;
    });
  }

  private async loopRepeat(
    node: Extract<Expression, { kind: 'repeat' }>,
    scope: Env,
  ): Promise<ScriptValue> {
    const times = numericCount(await this.evaluate(node.args[0]!.value, scope));
    const key = `${scope.path}/repeat:${node.path ?? ''}:${node.from}`;
    return this.continuation.enter(key, 'loop', async (frame) => {
      for (let index = frame.cursor ?? 0; index < times; index++) {
        try {
          await this.block(
            node.body,
            scope.child(`${scope.path}/@${node.path ?? ''}:${node.from}:r${index}`),
          );
        } catch (error) {
          if (error instanceof LoopBreak) break;
          if (!(error instanceof LoopSkip)) throw error;
        }
        frame.cursor = index + 1;
        this.continuation.clearChildren(key);
      }
      return null;
    });
  }

  private async tryBlock(
    node: Extract<Expression, { kind: 'try' }>,
    scope: Env,
  ): Promise<ScriptValue> {
    const key = `${scope.path}/try:${node.path ?? ''}:${node.from}`;
    return this.continuation.enter(key, 'expression', async (frame) => {
      if (!frame.state) {
        try {
          return await this.block(node.body, scope.child(`${key}/body`));
        } catch (error) {
          if (isControlSignal(error)) throw error;
          const failure =
            error instanceof ScriptFailure
              ? error.failure
              : error instanceof FormulaError
                ? { code: 'validation', message: error.message }
                : failureFrom(error);
          frame.state = { problem: problem(failure) };
          this.continuation.clearChildren(key);
        }
      }
      const local = scope.child(`${key}/catch`);
      if (node.name) local.bindings.set(node.name, frame.state.problem ?? null);
      return this.block(node.handler, local);
    });
  }

  private async retry(
    node: Extract<Expression, { kind: 'retry' }>,
    scope: Env,
  ): Promise<ScriptValue> {
    const key = `${scope.path}/retry:${node.path ?? ''}:${node.from}`;
    return this.continuation.enter(key, 'loop', async (frame) => {
      const options = frame.state?.options
        ? record(frame.state.options)
        : await this.named(node.args, ['attempts', 'wait'], scope);
      frame.state = { ...(frame.state ?? {}), options };
      const attempts = integer(options.attempts ?? 3, 'Retry attempts');
      if (attempts < 1 || attempts > 3)
        throw new FormulaError('retry supports 1 to 3 attempts, including the first attempt.');
      for (let attempt = frame.cursor ?? 1; attempt <= attempts; attempt++) {
        frame.cursor = attempt;
        if (frame.state.pause) {
          const pause = options.wait ?? options.delay;
          if (pause !== undefined) {
            const enclosing = this.retries.map((retry) => retry.cursor ?? 1).join(':');
            await this.host(
              this.catalogue.get('wait')!,
              { duration: pause },
              scope,
              node,
              1,
              `:retry-wait:${enclosing}:${attempt}`,
            );
          }
          delete frame.state.pause;
        }
        try {
          this.retries.push(frame);
          let value: ScriptValue;
          try {
            value = await this.block(node.body, scope.child(key));
          } finally {
            this.retries.pop();
          }
          this.continuation.complete(key, frame, value);
          return value;
        } catch (error) {
          if (
            !(error instanceof ScriptFailure) ||
            error.failure.retryable !== true ||
            attempt === attempts
          )
            throw error;
          this.continuation.clearChildren(key);
          frame.cursor = attempt + 1;
          frame.state.pause = true;
        }
      }
      return null;
    });
  }

  private async wait(
    node: Extract<Expression, { kind: 'wait' }>,
    scope: Env,
  ): Promise<ScriptValue> {
    if (this.scene?.wait) return this.scene.wait(node, scope, this.sceneEvaluator());
    if (node.style === 'job' || node.style === 'all' || node.style === 'any')
      throw new ScriptFailure(
        {
          code: 'Unsupported',
          message: 'wait for a child run is not available in this version yet.',
        },
        node,
      );
    const target = await this.evaluate(node.target, scope);
    const named: Record<string, ScriptValue> =
      node.style === 'until' ? { until: target } : { duration: target };
    return this.host(this.catalogue.get('wait')!, named, scope, node);
  }

  private async host(
    contract: HostContract,
    named: Record<string, ScriptValue>,
    scope: Env,
    node: SourceRange,
    attempt = 1,
    suffix = '',
  ): Promise<ScriptValue> {
    const stepId = `${this.sourceId}/${scope.path}/@${node.path ?? ''}:${node.from}:${node.to}${suffix}`;
    if (this.scene) {
      const retry = this.retries[0];
      if (retry) {
        if (contract.retry === 'never' || contract.effects.includes('irreversible'))
          throw new ScriptFailure(
            { code: 'retry_unsafe', message: `${contract.name} cannot run inside retry.` },
            node,
          );
        retry.state ??= {};
        const attempts = record(retry.state.attempts ?? {});
        const writes = record(retry.state.writes ?? {});
        retry.state.attempts = attempts;
        retry.state.writes = writes;
        attempt = Number(writes[stepId] ?? Number(attempts[stepId] ?? 0) + 1);
        if (attempt > 3)
          throw new ScriptFailure(
            { code: 'retry_exhausted', message: 'A host action supports at most 3 attempts.' },
            node,
          );
        attempts[stepId] = attempt;
      }
      const value = await this.dispatchHost(contract, named, node, stepId, attempt);
      if (retry && contract.effects.includes('write'))
        record(retry.state!.writes!)[stepId] = attempt;
      return value;
    }
    const key = `${scope.path}/host:${node.path ?? ''}:${node.from}:${node.to}${suffix}`;
    return this.continuation.enter(key, 'expression', async (frame) => {
      if (frame.done) return frame.value ?? null;
      const retry = this.retries[0];
      const backoff = suffix.startsWith(':retry-wait:');
      if (retry && !backoff) {
        if (contract.retry === 'never' || contract.effects.includes('irreversible'))
          throw new ScriptFailure(
            {
              code: 'retry_unsafe',
              message: `${contract.name} cannot run inside retry.`,
              retryable: false,
            },
            node,
          );
        retry.state ??= {};
        const counts = record(retry.state.attempts ?? {});
        retry.state.attempts = counts;
        const writes = record(retry.state.writes ?? {});
        retry.state.writes = writes;
        frame.state ??= { attempt: writes[stepId] ?? Number(counts[stepId] ?? 0) + 1 };
        attempt = Number(frame.state.attempt);
        if (!Number.isSafeInteger(attempt) || attempt < 1 || attempt > 3)
          throw new ScriptFailure(
            {
              code: 'retry_exhausted',
              message: 'A host action supports at most 3 attempts.',
              retryable: false,
            },
            node,
          );
        counts[stepId] = attempt;
      }
      const value = await this.dispatchHost(contract, named, node, stepId, attempt);
      if (retry && !backoff && contract.effects.includes('write')) {
        // Metadata mutations own a broker receipt at stepId:attempt. Replay that
        // receipt so a later failed read cannot repeat a previously successful write.
        record(retry.state!.writes!)[stepId] = attempt;
      }
      this.continuation.complete(key, frame, value);
      return value;
    });
  }

  private async dispatchHost(
    contract: HostContract,
    named: Record<string, ScriptValue>,
    node: SourceRange,
    stepId: string,
    attempt: number,
  ): Promise<ScriptValue> {
    named = record(this.hostValue(named));
    if (contract.since) {
      const validated: Record<string, ScriptValue> = {};
      for (const parameter of contract.parameters) {
        const value = named[parameter.name];
        if (parameter.optional && (value === undefined || value === null)) continue;
        validated[parameter.name] = coerce(
          value ?? null,
          parameter.type,
          this.things,
          this.budget,
          parameter.name,
        );
      }
      named = validated;
    }
    if (contract.name === 'wait') {
      if (Object.hasOwn(named, 'duration') === Object.hasOwn(named, 'until'))
        throw new FormulaError('wait needs a duration or an until time, not both.');
      if (
        named.duration &&
        field(named.duration, 'kind') === 'calendar' &&
        typeof named.timezone !== 'string'
      )
        throw new FormulaError('Calendar waits need an explicit timezone.');
    }
    if (this.options.preview)
      throw new ScriptControlError(
        'permission',
        'Automatic previews cannot call host actions or suspend.',
      );
    if (!this.options.host)
      throw new ScriptControlError(
        'permission',
        `No host adapter was supplied for ${contract.name}.`,
      );
    if (
      this.options.capabilities &&
      contract.capabilities.some((capability) => !this.options.capabilities!.includes(capability))
    )
      throw new ScriptControlError(
        'permission',
        `This run is not granted the capability required by ${contract.name}.`,
      );
    measureFormulaValue(named, this.budget);
    named = record(this.hostValue(named));
    this.budget.effect();
    this.budget.use(contract.cost);
    this.trace.push({
      kind: 'call',
      name: contract.name,
      stepId,
      from: node.from,
      to: node.to,
      path: node.path,
    });
    let outcome;
    try {
      if (this.scene?.yielded) await this.scene.yielded();
      if (this.budget instanceof SceneSliceBudget) this.budget.yield();
      outcome = await this.options.host.call({
        name: contract.name,
        args: ordered(contract, named),
        named,
        stepId,
        attempt,
        source: { from: node.from, to: node.to, path: node.path },
        cost: this.budget.snapshot(),
        contract,
      });
    } catch (error) {
      if (isControlSignal(error)) throw error;
      throw new ScriptFailure(failureFrom(error), node);
    } finally {
      if (this.scene?.resumed) await this.scene.resumed();
    }
    let value: ScriptValue = outcome === undefined ? null : copyValue(outcome, this.budget);
    if (value !== null && typeof value === 'object' && !Array.isArray(value) && 'ok' in value) {
      const outcomeValue = value as { ok?: boolean; value?: ScriptValue; error?: unknown };
      if (outcomeValue.ok === false) throw new ScriptFailure(failureFrom(outcomeValue.error), node);
      if (outcomeValue.ok === true) value = outcomeValue.value ?? null;
    }
    if (contract.name === 'wait' && tag(value) === 'unit') {
      const observed = field(value, 'observed_at');
      if (typeof observed === 'string') this.budget.observeTime(observed);
      return unit;
    }
    if (contract.since) return this.nativeHostResult(contract, named, value);
    return value;
  }

  private nativeHostResult(
    contract: HostContract,
    named: Record<string, ScriptValue>,
    value: ScriptValue,
  ): ScriptValue {
    if (contract.schemaOutput !== 'page_properties' || tag(named.schema ?? null) !== 'schema')
      return coerce(value, contract.output, this.things, this.budget, contract.name);
    const row: ScriptType = {
      ...hostTypes.DocumentSummary!,
      // The broker validates the supplied schema; its semantic values need not be native property scalars.
      fields: { ...hostTypes.DocumentSummary!.fields, properties: { name: 'Record' } },
    };
    return coerce(
      value,
      {
        ...hostTypes.DocumentPage!,
        fields: { ...hostTypes.DocumentPage!.fields, items: { name: 'List', args: [row] } },
      },
      this.things,
      this.budget,
      contract.name,
    );
  }

  private hostValue(value: ScriptValue): ScriptValue {
    this.budget.use();
    const kind = tag(value);
    const reference = this.runtime.references.info(value);
    if (reference?.kind === 'ModuleType') return { ...record(this.schemaDescriptor(reference.id)) };
    if (reference?.kind === 'ModuleCallable') {
      const symbol = this.runtime.graph.symbols.get(reference.id);
      if (symbol?.declaration?.kind === 'automation') {
        const descriptor = declarationDescriptors(
          { ...this.program, declarations: [symbol.declaration] },
          symbol.name,
        ).get(symbol.name)!;
        const name = symbol.scope === this.runtime.graph.entry ? symbol.name : symbol.id;
        return { ...record(descriptor), name, moduleExport: symbol.id };
      }
    }
    if (reference)
      throw new FormulaError('Module namespaces and callables cannot be passed as host data.');
    if (this.scene && ['View', 'Job', 'SceneHandler', 'SceneBinding'].includes(kind ?? ''))
      throw new FormulaError('Views, jobs and handlers cannot be passed to host actions.');
    if (['Number', 'Integer', 'Decimal', 'Percentage', 'Money'].includes(kind ?? '')) {
      let scalar = value;
      if (kind === 'Money') scalar = field(roundMoney(value), 'amount');
      const number = publishValue(construct('Number', [scalar], this.budget));
      if (
        typeof number !== 'number' ||
        !Number.isFinite(number) ||
        (Number.isInteger(number) && !Number.isSafeInteger(number))
      )
        throw new FormulaError(
          'This number cannot be represented exactly by the host. Use a smaller value or explicit Text.',
        );
      return number;
    }
    if (Array.isArray(value)) return value.map((item) => this.hostValue(item));
    if (formulaRecord(value))
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [key, this.hostValue(item)]),
      );
    return value;
  }

  private display(value: ScriptValue): string {
    if (typeof value === 'string') return value;
    if (value === null) return '';
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    if (tag(value) === 'Money') return String(field(roundMoney(value), 'amount'));
    if (tag(value) === 'Number' || tag(value) === 'Decimal' || tag(value) === 'Percentage')
      return String(field(value, 'value'));
    if (tag(value) === 'Duration') return `${field(value, 'value')} ${field(value, 'unit')}`;
    if (tag(value) === 'Date' || tag(value) === 'Time' || tag(value) === 'DateTime')
      return String(field(value, 'value'));
    return JSON.stringify(value);
  }
}

function ordered(contract: HostContract, named: Record<string, ScriptValue>): ScriptValue[] {
  const result = contract.parameters.map((parameter) => named[parameter.name] ?? null);
  while (result.length && !Object.hasOwn(named, contract.parameters[result.length - 1]!.name))
    result.pop();
  return result;
}

function numericCount(value: ScriptValue): number {
  if (typeof value === 'number') return value;
  const inner = field(value, 'value');
  const parsed = typeof inner === 'number' ? inner : Number(inner ?? value);
  if (!Number.isFinite(parsed)) throw new FormulaError('Expected a finite number of times.');
  return parsed;
}

const blockTypes: Record<string, string> = {
  paragraph: 'paragraph',
  heading: 'heading',
  bullet: 'bulletListItem',
  numbered: 'numberedListItem',
  quote: 'quote',
  code: 'codeBlock',
  divider: 'divider',
};
function constructBlock(name: string, named: Record<string, ScriptValue>): ScriptValue {
  const props: Record<string, ScriptValue> = {};
  if (name === 'heading') {
    const level = numericCount(named.level ?? 2);
    if (level < 1 || level > 3) throw new FormulaError('Heading level must be 1, 2 or 3.');
    props.level = level;
  }
  const text = named.text;
  return {
    type: blockTypes[name] ?? name,
    props,
    content: text ? [{ type: 'text', text: String(text), styles: {} }] : [],
    children: [],
  };
}

export async function executeScript(
  source: ScriptSourceInput | ScriptProgram,
  options: ExecuteOptions = {},
): Promise<ExecutionResult> {
  const input =
    typeof source === 'object' && 'kind' in source ? (source.sourceSet ?? source.source) : source;
  const program = parseScript(input);
  const analysis = analyzeScript(program, {
    inputs: inputTypes(options.inputs),
    catalogue: options.catalogue,
    formulaContext: !!options.formulaContext,
  });
  if (analysis.diagnostics.some((item) => item.severity === 'error'))
    throw new ScriptError(analysis.diagnostics);
  if (options.preview && analysis.effects.some((effect) => effect !== 'pure'))
    throw new ScriptControlError(
      'permission',
      'Only proven-pure scripts can be automatically previewed.',
    );
  return new Interpreter(program, options).run();
}

export function createSceneEvaluator(
  program: ScriptProgram,
  options: ExecuteOptions,
  hooks: SceneEvaluationHooks,
  runtime?: ScriptRuntimeContext,
): SceneEvaluator {
  return new Interpreter(program, options, hooks, runtime).sceneEvaluator();
}

function inputTypes(inputs: ExecuteOptions['inputs']): Record<string, ScriptType> | undefined {
  if (!inputs) return;
  return Object.fromEntries(Object.entries(inputs).map(([name, value]) => [name, typeOf(value)]));
}

void type;
void duration;
void unit;
