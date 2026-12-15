import { locateSource, parseScriptResult } from './parser';
import { formulaAPIRequest, formulaJSONRequest } from '../formulas-api';
import { FormulaError } from '../formulas-types';
import { adoptModuleGraph, extractTriggers, staticArguments, staticValue } from './authoring';
import { catalogueMap, hostTypes, type } from './catalogue';
import { blockExpressions, expressionChildren, resolveType, thingTypes } from './ast';
import { memberFields, methodSignatures, type CallableSignature } from './signatures';
import {
  sceneCatalogue,
  sceneCatalogueMap,
  sceneRootTags,
  sceneAdditionalCatalogue,
  type SceneComponentDefinition,
} from './scene-catalogue';
import { hostCallName, placeRoot, summarizeEffects, type EffectSummary } from './effects';
import { validateTypedValue } from './values';
import type {
  ActionDeclaration,
  AnalysisOptions,
  Argument,
  AutomationDeclaration,
  Block,
  ComponentAnalysis,
  ComponentDeclaration,
  Effect,
  ElementExpression,
  Expression,
  ScriptAnalysis,
  ScriptProgram,
  ScriptType,
  HostContract,
  ModuleSignature,
  SceneAnalysis,
  SceneDeclaration,
  SceneModifier,
  SourceRange,
  Step,
} from './types';
import type { Diagnostic } from './types';
import { diagnostic, ScriptError } from './errors';
import { baseSceneCatalogueVersion, nativeApiCatalogueVersion } from './catalogue-version';
import {
  ScriptModuleGraph,
  intrinsicAnnotationTypes,
  isSourceModuleSymbol,
  type ModuleScope,
  type ModuleSymbol,
} from './module-linking';
import type { ScriptSourceInput } from './types';

const anyType = type('Any');
const bool = type('Boolean');
const numberType = type('Number');
const money = type('Money');
const text = type('Text');
const empty = type('Empty');
interface Binding {
  /** Authoring-only lexical declaration identity; preserved through narrowed scopes. */
  origin?: SourceRange;
  type: ScriptType;
  mutable: boolean;
  kind?: 'variable' | 'parameter';
  storage?: 'state' | 'load' | 'bind' | 'parameter' | 'handler' | 'host';
  declaration?: ActionDeclaration;
}
type SceneMode = 'initial' | 'view' | 'load' | 'handler' | 'unmount' | 'component';
interface Scope {
  module: ModuleScope;
  execution: 'script' | 'scene' | 'helper';
  bindings: Map<string, Binding>;
  item?: ScriptType;
  callback?: Expression;
  inLoop: boolean;
  action?: string;
  output?: ScriptType;
  scene?: string;
  mode?: SceneMode;
  component?: string;
  optionType?: ScriptType;
  mapped?: boolean;
}

const pure = new Set(['pure']);

export interface ScopeFact extends SourceRange {
  /** Scope observed while inferring an opt-in editor recovery expression. */
  recovered?: boolean;
  bindings: ReadonlyMap<string, Binding>;
  item?: ScriptType;
  inLoop: boolean;
  output?: ScriptType;
  scene?: string;
  mode?: SceneMode;
  execution?: Scope['execution'];
}
export interface ExpressionFact {
  node: Expression;
  scope: ScopeFact;
  type: ScriptType;
  expected?: ScriptType;
  /** This variable/member is part of a writable place; computed index expressions are reads. */
  write?: boolean;
  /** Query-only fact for a recovered interpolation, never an executable source reference. */
  recovered?: boolean;
  signatures?: CallableSignature[];
}
export interface SemanticFacts {
  graph?: ScriptModuleGraph;
  diagnostics?: readonly Diagnostic[];
  expressions: Map<Expression, ExpressionFact>;
  scopes: ScopeFact[];
  declarations: {
    name: string;
    type: ScriptType;
    kind: 'variable' | 'parameter';
    range: SourceRange;
  }[];
  types: Map<string, ScriptType>;
  actions: CallableSignature[];
  statements: Step[];
  accepts: (actual: ScriptType, expected: ScriptType) => boolean;
}

/**
 * Uses the compiler's semantic walk. Optional parser recovery expressions add query-only facts;
 * they do not enter the program, diagnostics, declarations, or write identities.
 */
export function analyzeScriptForAuthoring(
  program: ScriptProgram,
  options: AnalysisOptions = {},
  recoveredExpressions: readonly Expression[] = [],
): SemanticFacts {
  const facts: SemanticFacts = {
    expressions: new Map(),
    scopes: [],
    declarations: [],
    types: new Map(),
    actions: [],
    statements: [],
    accepts: () => false,
  };
  const analyzer = new Analyzer(program, [], options, facts, recoveredExpressions);
  analyzer.analyze();
  analyzer.analyzeRecovery();
  return facts;
}

export function analyzeScript(
  source: ScriptSourceInput | ScriptProgram,
  options: AnalysisOptions = {},
): ScriptAnalysis {
  try {
    const parsed =
      typeof source === 'object' && 'kind' in source
        ? { program: source, diagnostics: [] as Diagnostic[] }
        : parseScriptResult(source);
    return new Analyzer(parsed.program, parsed.diagnostics, options).analyze();
  } catch (error) {
    return {
      diagnostics:
        error instanceof ScriptError
          ? error.diagnostics
          : [
              diagnostic(
                typeof source === 'string'
                  ? source
                  : 'kind' in source
                    ? source.source
                    : (source.files[source.entry] ?? ''),
                'analyze',
                error instanceof Error ? error.message : 'The script could not be checked.',
              ),
            ],
      effects: [],
      capabilities: [],
      hostActions: [],
      uiActions: [],
      connectionCalls: [],
      actions: [],
      scenes: [],
      components: [],
      triggers: [],
      apiRequests: [],
      type: anyType,
    };
  }
}

/** Consume an existing semantic analysis; a user action named like a built-in does not raise it. */
export function minimumSceneCatalogue(analysis: Pick<ScriptAnalysis, 'minimumCatalogue'>): string {
  return analysis.minimumCatalogue ?? baseSceneCatalogueVersion;
}

class Analyzer {
  private readonly graph: ScriptModuleGraph;
  private readonly moduleScopes = new Map<string, Scope>();
  private currentModule: ModuleScope;
  private annotationLocals?: ReadonlyMap<string, ScriptType>;
  private readonly diagnostics: Diagnostic[];
  private readonly types: Map<string, ScriptType>;
  private readonly actions = new Map<
    string,
    {
      declaration: ActionDeclaration;
      parameters: { name: string; type: ScriptType; optional: boolean }[];
      output?: ScriptType;
    }
  >();
  private readonly effects = new Set<string>();
  private readonly capabilities = new Set<string>();
  private readonly failures = new Set<string>();
  private readonly inferringActions = new Set<string>();
  private readonly scenes = new Map<string, SceneDeclaration>();
  private readonly components = new Map<string, ComponentDeclaration>();
  private readonly sceneReports: SceneAnalysis[] = [];
  private readonly componentReports: ComponentAnalysis[] = [];
  private readonly catalogue: ReturnType<typeof catalogueMap>;
  private readonly resolvedContracts = new Map<Expression, HostContract>();
  private readonly resolvedActions = new Map<Expression, ActionDeclaration>();
  private readonly retries = new Set<Block>();
  private readonly sceneGlobals = new Set<Expression>();
  private readonly comparingFields = new WeakMap<
    Record<string, ScriptType>,
    Set<Record<string, ScriptType>>
  >();
  private readonly apiRequests = new Map<string, import('../formulas-api').FormulaAPIRequest>();
  private readonly recoveryExpressions: Set<Expression>;
  private readonly recoveryQueries: (() => void)[] = [];
  private recovering = false;

  private summary(roots: readonly (Expression | Block)[], includeHandlers = true): EffectSummary {
    const actions = new Map([...this.actions].map(([name, value]) => [name, value.declaration]));
    const expanded = [...roots];
    const pending = [...roots];
    const seen = new Set<string>();
    const seenActions = new Set<ActionDeclaration>();
    const findComposites = (node: Expression) => {
      const symbol =
        node.kind === 'element' && node.resolvedTag
          ? this.graph.symbols.get(node.resolvedTag)
          : undefined;
      const composite = symbol?.declaration?.kind === 'component' ? symbol.declaration : undefined;
      if (node.kind === 'element' && composite && !seen.has(symbol!.id)) {
        seen.add(symbol!.id);
        const declaration = composite;
        const body: Expression = {
          kind: 'lambda',
          from: declaration.from,
          to: declaration.to,
          parameters: [
            ...declaration.parameters,
            { name: 'children', from: declaration.from, to: declaration.from },
          ],
          body: declaration.body,
        };
        const bodies = [
          body,
          ...declaration.parameters.flatMap((parameter) =>
            parameter.default ? [parameter.default] : [],
          ),
        ];
        expanded.push(...bodies);
        pending.push(...bodies);
      }
      const action = this.resolvedActions.get(node);
      if (action && (includeHandlers || node.kind === 'call') && !seenActions.has(action)) {
        seenActions.add(action);
        pending.push(
          action.body,
          ...action.parameters.flatMap((parameter) =>
            parameter.default ? [parameter.default] : [],
          ),
        );
      }
      if (node.kind === 'element') {
        for (const attribute of node.attributes)
          if (includeHandlers || attribute.kind !== 'on') findComposites(attribute.value);
        for (const child of node.children) if (child.kind !== 'markup_text') findComposites(child);
      } else for (const child of expressionChildren(node)) findComposites(child);
    };
    for (let index = 0; index < pending.length; index++) {
      const root = pending[index]!;
      const nodes = root.kind === 'block' ? blockExpressions(root) : [root];
      for (const node of nodes) findComposites(node);
    }
    return summarizeEffects(expanded, actions, this.catalogue, includeHandlers, {
      contract: (node) => this.resolvedContracts.get(node),
      action: (node) => this.resolvedActions.get(node),
      sceneGlobal: (node) => this.sceneGlobals.has(node),
      scenes: this.scenes.size > 0 || this.components.size > 0,
      formulaContext: this.options.formulaContext,
    });
  }

  private checkDurableEffects(roots: readonly (Expression | Block)[]) {
    const summary = this.summary(roots, false);
    for (const use of summary.sceneOnly) {
      const reported = this.diagnostics.some(
        (diagnostic) =>
          diagnostic.from === use.range.from &&
          ['scene_only', 'child_run'].includes(diagnostic.code),
      );
      if (!reported)
        this.report(
          'scene_only',
          `${use.feature} can run only in a scene. Keep this operation out of automation and top-level script execution, including their helpers.`,
          use.range,
        );
    }
    return summary;
  }

  private actionType(name: string): ScriptType {
    const action = this.actions.get(name)!;
    return {
      name: 'Action',
      parameters: action.parameters.map((parameter) => parameter.type),
      args: [action.output ?? anyType],
    };
  }

  private containsType(
    value: ScriptType,
    names: readonly string[],
    seen = new Set<string>(),
  ): boolean {
    if (names.includes(value.name)) return true;
    if (this.types.has(value.name) && seen.has(value.name)) return false;
    const resolved = this.resolve(value);
    const next = new Set([...seen, value.name]);
    if (resolved.name !== value.name && names.includes(resolved.name)) return true;
    return [...(resolved.args ?? []), ...Object.values(resolved.fields ?? {})].some((child) =>
      this.containsType(child, names, next),
    );
  }

  private checkSceneEffects(roots: readonly (Expression | Block)[], scope: Scope): EffectSummary {
    const summary = this.summary(
      roots,
      scope.mode !== 'view' && scope.mode !== 'component' && scope.mode !== 'initial',
    );
    const mode = scope.mode ?? 'handler';
    const pureContext = ['initial', 'view', 'component'].includes(mode);
    const allowed: Effect[] = pureContext
      ? ['pure']
      : mode === 'load'
        ? ['pure', 'read', 'suspend']
        : mode === 'unmount'
          ? ['pure']
          : ['pure', 'read', 'write', 'irreversible', 'ui', 'suspend'];
    const forbidden = [...summary.effects].filter((effect) => {
      if (allowed.includes(effect)) return false;
      return !(
        mode === 'unmount' &&
        effect === 'write' &&
        [...summary.hostActions].every((name) => name === 'log')
      );
    });
    if (forbidden.length)
      this.report(
        'scene_effect',
        `${mode} cannot perform these effects: ${forbidden.join(', ')}. Move the operation to a scene action.`,
        roots[0] ?? this.program,
      );
    if (pureContext || mode === 'load') {
      for (const write of summary.writes)
        if (
          scope.bindings.get(write.name)?.storage === 'state' ||
          scope.bindings.get(write.name)?.storage === 'bind'
        )
          this.report(
            'state_write',
            `${mode} cannot assign ${write.name}. Assign state in a handler.`,
            write.range,
          );
    }
    if (scope.scene || mode === 'component') {
      for (const range of summary.durableWaits)
        this.report(
          'scene_wait',
          'Durable waits cannot run in a scene. Use on every, debounce a load, or start an automation.',
          range,
        );
    }
    if (pureContext || mode === 'unmount') {
      for (const range of summary.jobs)
        this.report(
          'scene_job',
          `A Job cannot start in ${mode}. Start it in a handler or load.`,
          range,
        );
    }
    for (const cycle of summary.cycles)
      this.report(
        'recursion',
        `Actions cannot form a call cycle: ${cycle.join(' → ')}.`,
        roots[0] ?? this.program,
      );
    return summary;
  }

  private checkModifiers(modifiers: SceneModifier[], allowed: readonly string[], scope: Scope) {
    const seen = new Set<string>();
    for (const modifier of modifiers) {
      if (!allowed.includes(modifier.name))
        this.report('scene_modifier', `Use ${allowed.join(' or ')} here.`, modifier);
      if (seen.has(modifier.name))
        this.report('scene_modifier', `Use ${modifier.name} only once.`, modifier);
      seen.add(modifier.name);
      if (modifier.name === 'persist') {
        if (modifier.args.length)
          this.report('scene_modifier', 'persist takes no arguments.', modifier);
      } else {
        if (modifier.args.length !== 1)
          this.report('scene_modifier', `${modifier.name} needs one Duration.`, modifier);
        for (const argument of modifier.args)
          this.expression(argument.value, type('Duration'), scope);
      }
      this.checkSceneEffects(
        modifier.args.map((argument) => argument.value),
        { ...scope, mode: 'initial' },
      );
    }
  }

  private checkScene(declaration: SceneDeclaration) {
    const savedActions = new Map(this.actions);
    const savedTypes = new Map(this.types);
    const savedLocals = this.annotationLocals;
    this.annotationLocals = thingTypes({
      ...this.program,
      declarations: declaration.items.filter((item) => item.kind === 'thing'),
    });
    const scope = this.scope('scene', this.graph.declarations.get(declaration));
    scope.scene = declaration.name;
    scope.mode = 'initial';
    for (const item of declaration.items) {
      if (item.kind === 'thing') {
        const definitions = thingTypes({ ...this.program, declarations: [item] });
        for (const [name, value] of definitions) this.types.set(name, value);
        const symbol = this.graph.declarationSymbols.get(item)!;
        scope.bindings.set(item.name, { type: this.moduleType(symbol), mutable: false, origin: item });
      }
      if (item.kind === 'action')
        this.actions.set(item.name, {
          declaration: item,
          parameters: item.parameters.map((parameter) => ({
            name: parameter.name,
            type: this.resolve(parameter.type),
            optional: !!parameter.default || this.resolve(parameter.type).name === 'Optional',
          })),
          output: item.output ? this.resolve(item.output) : undefined,
        });
    }
    for (const item of declaration.items)
      if (item.kind === 'thing') this.noteDeclaredType(type(item.name));
    const report: SceneAnalysis = {
      name: declaration.name,
      moduleExport: scope.module.bindings.get(declaration.name)?.id,
      parameters: declaration.parameters,
      state: [],
      loads: [],
      effects: [],
      capabilities: [],
      hostActions: [],
      uiActions: [],
      mountWrites: [],
    };
    const summaryRoots: (Expression | Block)[] = [];
    const declared = new Set<string>();
    for (const parameter of declaration.parameters) {
      this.noteDeclaredType(parameter.type);
      if (declared.has(parameter.name))
        this.report(
          'scene_name',
          `${parameter.name} is already declared or reserved by the scene host.`,
          parameter,
        );
      const value = this.resolve(parameter.type);
      if (this.containsType(value, ['View', 'Job', 'Action']))
        this.report('scene_parameter', 'Scene inputs must be serializable values.', parameter);
      if (parameter.default) {
        this.expression(parameter.default, value, scope);
        if (
          this.containsType(this.infer(parameter.default, value, scope), [
            'View',
            'Job',
            'Action',
            'Load',
          ])
        )
          this.report(
            'scene_parameter',
            'Scene input defaults must be serializable values.',
            parameter.default,
          );
        this.checkSceneEffects([parameter.default], scope);
      }
      scope.bindings.set(parameter.name, {
        origin: parameter,
        type: value,
        mutable: false,
        storage: 'parameter',
        kind: 'parameter',
      });
      declared.add(parameter.name);
      this.facts?.declarations.push({
        name: parameter.name,
        type: value,
        kind: 'parameter',
        range: parameter,
      });
    }
    for (const item of declaration.items) {
      if ('name' in item) {
        if (declared.has(item.name))
          this.report('scene_name', `${item.name} is already declared in this scene.`, item);
        declared.add(item.name);
      }
      if (item.kind !== 'state') continue;
      this.noteDeclaredType(item.type);
      const value = this.resolve(item.type);
      if (this.containsType(value, ['View', 'Job', 'Action', 'Load']))
        this.report(
          'scene_state',
          'State must be serializable. View, Job, Load, and handler values cannot be state.',
          item,
        );
      if (!item.initial && value.name !== 'Optional')
        this.report(
          'state_initial',
          `Give ${item.name} an initial ${this.show(value)} value.`,
          item,
        );
      if (item.initial) {
        this.expression(item.initial, value, scope);
        if (
          this.containsType(this.infer(item.initial, value, scope), [
            'View',
            'Job',
            'Action',
            'Load',
          ])
        )
          this.report(
            'scene_state',
            'A state initializer must produce serializable data.',
            item.initial,
          );
        this.checkSceneEffects([item.initial], scope);
        summaryRoots.push(item.initial);
      }
      this.checkModifiers(item.modifiers, ['persist'], scope);
      scope.bindings.set(item.name, { type: value, mutable: true, storage: 'state', origin: item });
      this.facts?.declarations.push({
        name: item.name,
        type: value,
        kind: 'variable',
        range: item,
      });
      report.state.push({
        name: item.name,
        type: value,
        persist: item.modifiers.some((modifier) => modifier.name === 'persist'),
        range: item,
      });
    }
    // All load handles exist before their expressions are checked.
    for (const item of declaration.items)
      if (item.kind === 'load') {
        if (item.type) this.noteDeclaredType(item.type);
        const value = item.type ? this.resolve(item.type) : anyType;
        scope.bindings.set(item.name, {
          origin: item,
          type: type('Load', value),
          mutable: false,
          storage: 'load',
        });
      }
    const reactiveNames = new Set([
      ...report.state.map((state) => state.name),
      ...declaration.parameters.map((parameter) => parameter.name),
      'env',
      'preferences',
    ]);
    for (const item of declaration.items)
      if (item.kind === 'load') {
        const local = { ...scope, mode: 'load' as const };
        const expected = item.type ? this.resolve(item.type) : undefined;
        let value = this.infer(item.value, undefined, local);
        if (value.name === 'Job') value = value.args?.[0] ?? anyType;
        if (expected && !this.assignable(value, expected))
          this.report(
            'load_type',
            `This load produces ${this.show(value)}, but ${this.show(expected)} is declared.`,
            item.value,
          );
        if (this.containsType(value, ['View', 'Job', 'Action', 'Load']))
          this.report(
            'scene_load_value',
            'A load produces serializable data, not a View, Job, handler, or load handle.',
            item.value,
          );
        if (expected) value = expected;
        const summary = this.checkSceneEffects([item.value], local);
        this.checkModifiers(item.modifiers, ['debounce', 'cache'], scope);
        scope.bindings.set(item.name, {
          origin: item,
          type: type('Load', value),
          mutable: false,
          storage: 'load',
        });
        this.facts?.declarations.push({
          name: item.name,
          type: type('Load', value),
          kind: 'variable',
          range: item,
        });
        report.loads.push({
          name: item.name,
          type: value,
          dependencies: [...summary.reads].filter((name) => reactiveNames.has(name)),
          range: item,
        });
        summaryRoots.push(item.value);
      }
    for (const item of declaration.items) {
      if (item.kind === 'action') {
        const local = { ...scope, mode: 'handler' as const };
        this.checkAction(item.name, item.body, item.output, item.parameters, local);
        this.checkSceneEffects(
          [
            item.body,
            ...item.parameters.flatMap((parameter) =>
              parameter.default ? [parameter.default] : [],
            ),
          ],
          local,
        );
        summaryRoots.push({ kind: 'variable', name: item.name, from: item.from, to: item.to });
        scope.bindings.set(item.name, {
          origin: item,
          type: this.actionType(item.name),
          mutable: false,
          storage: 'handler',
        });
      }
      if (item.kind === 'hook') {
        const local = { ...scope, mode: 'handler' as SceneMode };
        if (item.phase === 'unmount') local.mode = 'unmount';
        if (item.interval) {
          this.expression(item.interval, type('Duration'), scope);
          this.checkSceneEffects([item.interval], scope);
        }
        this.block(item.body, undefined, local);
        const summary = this.checkSceneEffects([item.body], local);
        if (
          item.phase === 'mount' &&
          [...summary.effects].some((effect) => effect === 'write' || effect === 'irreversible')
        ) {
          report.mountWrites.push(item);
          const warning = diagnostic(
            this.program.source,
            'mount_write',
            'This scene writes data when it opens. Installation review must show this behavior.',
            item,
          );
          warning.severity = 'warning';
          this.diagnostics.push(warning);
        }
        summaryRoots.push(item.body);
      }
      if (item.kind === 'view') {
        const local = { ...scope, mode: 'view' as const, output: type('View') };
        const value = this.block(item.body, undefined, local);
        if (value.name !== 'View')
          this.report(
            'scene_view',
            'The view must return one List, Grid, Detail, Form, or Panel.',
            item,
          );
        else if (
          value.args?.length &&
          value.args.some(
            (tag) => !sceneRootTags.includes(tag.name as (typeof sceneRootTags)[number]),
          )
        )
          this.report(
            'scene_root',
            'A scene view returns List, Grid, Detail, Form, or Panel.',
            item,
          );
        this.checkSceneEffects([item.body], local);
        summaryRoots.push(item.body);
      }
    }
    if (declaration.items.filter((item) => item.kind === 'view').length !== 1)
      this.report('scene_view', 'Declare exactly one view in this scene.', declaration);
    if (
      declaration.items.filter((item) => item.kind === 'hook' && item.phase === 'every').length > 4
    )
      this.report('scene_timers', 'A scene can have at most four timers.', declaration);
    if (report.loads.length > 8)
      this.report('scene_loads', 'A scene can have at most eight loads.', declaration);
    if (declaration.trigger) this.infer(declaration.trigger.source, undefined, scope);
    // Native member effects in a forward helper are known after all bodies have been typed.
    for (const item of declaration.items) {
      if (item.kind === 'state' && item.initial)
        this.checkSceneEffects([item.initial], { ...scope, mode: 'initial' });
      if (item.kind === 'load') this.checkSceneEffects([item.value], { ...scope, mode: 'load' });
      if (item.kind === 'view') this.checkSceneEffects([item.body], { ...scope, mode: 'view' });
    }
    const summary = this.summary(summaryRoots);
    report.effects = [...summary.effects];
    report.capabilities = [...summary.capabilities];
    report.hostActions = [...summary.hostActions];
    report.uiActions = [...summary.uiActions];
    this.sceneReports.push(report);
    this.observeScope(declaration, scope);
    for (const effect of summary.effects) this.effects.add(effect);
    for (const capability of summary.capabilities) this.capabilities.add(capability);
    this.actions.clear();
    for (const [name, value] of savedActions) this.actions.set(name, value);
    this.types.clear();
    for (const [name, value] of savedTypes) this.types.set(name, value);
    this.annotationLocals = savedLocals;
  }

  private checkComponent(declaration: ComponentDeclaration) {
    if (!/^[A-Z][A-Za-z0-9_]*$/.test(declaration.name))
      this.report(
        'component_name',
        'Component names start with an uppercase letter and cannot contain dots.',
        declaration,
      );
    const scope = this.scope('scene', this.graph.declarations.get(declaration));
    scope.mode = 'component';
    scope.component = declaration.name;
    const names = new Set<string>();
    for (const parameter of declaration.parameters) {
      this.noteDeclaredType(parameter.type);
      if (names.has(parameter.name) || parameter.name === 'children')
        this.report('component_prop', `${parameter.name} is already a component prop.`, parameter);
      names.add(parameter.name);
      const value = this.resolve(parameter.type);
      if (parameter.mode === 'on' && value.name !== 'Action')
        this.report(
          'component_event',
          'An on prop needs an action type, such as () => Unit.',
          parameter,
        );
      if (parameter.mode !== 'value' && parameter.default)
        this.report(
          'component_default',
          'Binding and event props cannot have defaults.',
          parameter,
        );
      if (parameter.default) this.expression(parameter.default, value, scope);
      scope.bindings.set(parameter.name, {
        origin: parameter,
        type: value,
        mutable: false,
        kind: 'parameter',
        storage:
          parameter.mode === 'bind' ? 'bind' : parameter.mode === 'on' ? 'handler' : 'parameter',
      });
      this.facts?.declarations.push({
        name: parameter.name,
        type: value,
        kind: 'parameter',
        range: parameter,
      });
    }
    scope.bindings.set('children', {
      type: declaration.acceptsChildren ?? type('List', type('View')),
      mutable: false,
    });
    if (declaration.acceptsChildren) {
      const accepted = this.resolve(declaration.acceptsChildren);
      if (accepted.name !== 'List' || accepted.args?.[0]?.name !== 'View')
        this.report(
          'component_children',
          'Declare accepted children as List<View> or List<View<Tag>>.',
          declaration,
        );
    }
    const output = this.block(declaration.body, undefined, scope);
    this.checkSceneEffects(
      [
        declaration.body,
        ...declaration.parameters.flatMap((parameter) =>
          parameter.default ? [parameter.default] : [],
        ),
      ],
      scope,
    );
    const usesChildren = this.summary([declaration.body], false).reads.has('children');
    if (output.name !== 'View' && !(output.name === 'List' && output.args?.[0]?.name === 'View'))
      this.report(
        'component_view',
        'A component must return a View or a list of Views.',
        declaration.body,
      );
    this.componentReports.push({
      name: declaration.name,
      moduleExport: scope.module.bindings.get(declaration.name)?.id,
      parameters: declaration.parameters,
      acceptsChildren: declaration.acceptsChildren,
      usesChildren,
      output,
    });
  }

  private checkComponentCycles() {
    const components = new Map(
      [...this.graph.symbols.values()].flatMap((symbol) =>
        symbol.declaration?.kind === 'component' ? [[symbol.id, symbol.declaration] as const] : [],
      ),
    );
    const edges = new Map<string, Set<string>>();
    const visit = (node: Expression, tags: Set<string>) => {
      if (node.kind === 'element' && node.resolvedTag && components.has(node.resolvedTag))
        tags.add(node.resolvedTag);
      for (const child of expressionChildren(node)) visit(child, tags);
    };
    for (const [id, component] of components) {
      const tags = new Set<string>();
      for (const node of blockExpressions(component.body)) visit(node, tags);
      edges.set(id, tags);
    }
    const done = new Set<string>();
    const walk = (name: string, path: string[]) => {
      if (path.includes(name)) {
        this.report(
          'component_recursion',
          `Components cannot form a cycle: ${[...path, name].join(' → ')}.`,
          components.get(name)!,
        );
        return;
      }
      if (done.has(name)) return;
      for (const next of edges.get(name) ?? []) walk(next, [...path, name]);
      done.add(name);
    };
    for (const name of edges.keys()) walk(name, []);
  }

  private binding(
    node: Expression,
    expected: ScriptType,
    scope: Scope,
    label: string,
    catalogue = false,
  ): ScriptType {
    const root = placeRoot(node);
    const owner = root ? scope.bindings.get(root) : undefined;
    if (!owner || (owner.storage !== 'state' && owner.storage !== 'bind'))
      this.report(
        'binding_place',
        `${label} must bind to state, a field/index of state, or a composite bind prop.`,
        node,
      );
    const actual = this.placeType(node, scope);
    const accepted = this.bindingMatches(actual, expected, catalogue);
    if (!accepted)
      this.report(
        'binding_type',
        `${label} edits ${this.show(expected)}, but this place is ${this.show(actual)}. Bind a matching state value or choose the matching field.`,
        node,
      );
    return actual;
  }
  private placeType(node: Expression, scope: Scope, binding = true, unknownReported = false): ScriptType {
    if (node.kind !== 'variable' && (node.kind !== 'member' || node.optional))
      return this.infer(node, undefined, scope);
    const value = this.placeValue(node, scope, binding, unknownReported);
    if (this.facts)
      this.facts.expressions.set(node, {
        ...this.facts.expressions.get(node),
        node,
        scope: this.snapshot(node, scope),
        type: this.resolve(value),
        ...(this.recovering ? { recovered: true } : { write: true }),
      });
    return value;
  }

  private placeValue(
    node: Extract<Expression, { kind: 'variable' | 'member' }>,
    scope: Scope,
    binding: boolean,
    unknownReported: boolean,
  ): ScriptType {
    if (node.kind === 'variable') {
      const value = scope.bindings.get(node.name)?.type;
      if (value) return value;
      if (unknownReported) return type('Unknown');
      return this.infer(node, undefined, scope);
    }
    const receiver = this.resolve(this.placeType(node.object, scope, binding));
    if (receiver.name === 'List') {
      this.expression(node.key, numberType, scope);
      return receiver.args?.[0] ?? anyType;
    }
    if (!binding && receiver.name === 'Record' && !receiver.fields) {
      this.expression(node.key, text, scope);
      return this.resolve(receiver.args?.[0] ?? anyType);
    }
    if (node.key.kind !== 'literal' || typeof node.key.value !== 'string') {
      this.infer(node.key, undefined, scope);
      this.report('binding_place', 'Use a declared record field or a Number list index.', node.key);
      return anyType;
    }
    const field = receiver.fields?.[node.key.value];
    if (!field)
      this.report(
        'binding_place',
        `There is no writable field ${node.key.value} in ${this.show(receiver)}.`,
        node,
      );
    return field ? this.resolve(field) : anyType;
  }

  private requireMappedKeys(node: Expression | Block, keyExpression?: string) {
    if (node.kind === 'lambda') {
      this.requireMappedKeys(node.body, keyExpression);
      return;
    }
    if (node.kind === 'block') {
      for (const step of node.steps)
        if ((step.kind === 'return' || step === node.steps.at(-1)) && 'value' in step && step.value)
          this.requireMappedKeys(step.value, keyExpression);
      return;
    }
    if (node.kind === 'if') {
      this.requireMappedKeys(node.yes, keyExpression);
      if (node.no) this.requireMappedKeys(node.no, keyExpression);
      return;
    }
    if (
      node.kind === 'element' &&
      !node.attributes.some((attribute) => attribute.kind === 'prop' && attribute.name === 'key')
    ) {
      const fix = keyExpression && node.tag ? `${node.tag} key={${keyExpression}}` : undefined;
      this.report(
        'component_key',
        'A component produced by map needs a stable key. Use its identifier, or the value itself for a list of unique text/numbers.',
        node.tagRange,
        fix,
      );
    }
  }
  private bindingMatches(actual: ScriptType, expected: ScriptType, catalogue = false): boolean {
    const from = this.resolve(actual),
      to = this.resolve(expected);
    if (from.name === 'Unknown' || to.name === 'Unknown') return false;
    if (!catalogue) {
      if (from.name === 'Any' || to.name === 'Any') return from.name === to.name;
      return this.assignable(from, to) && this.assignable(to, from);
    }
    if (from.name === 'Any') return false;
    if (to.name === 'Optional')
      return this.bindingMatches(this.unwrap(from), to.args?.[0] ?? anyType, true);
    if (from.name === 'Optional') return false;
    if (from.name === 'List' && to.name === 'List')
      return this.bindingMatches(from.args?.[0] ?? anyType, to.args?.[0] ?? anyType, true);
    if (
      to.name === 'Union' &&
      (to.args ?? []).every((item) => ['Text', 'Number', 'Boolean'].includes(item.name))
    )
      return this.assignable(from, to);
    return this.assignable(from, to) && this.assignable(to, from);
  }

  private element(node: ElementExpression, scope: Scope): ScriptType {
    let symbol: ModuleSymbol | undefined;
    if (node.tag) {
      const parts = node.tag.split('.');
      const binding = scope.bindings.get(parts.shift()!);
      symbol = binding?.type.moduleExport
        ? this.graph.symbol(binding.type.moduleExport)
        : undefined;
      for (const part of parts) symbol = symbol ? this.graph.member(symbol, part) : undefined;
      if (symbol) symbol = this.graph.resolve(symbol);
    }
    const composite =
      symbol && isSourceModuleSymbol(symbol) && symbol.declaration?.kind === 'component'
        ? symbol.declaration
        : undefined;
    let canonical = 'Fragment';
    if (node.tag)
      canonical =
        symbol && !isSourceModuleSymbol(symbol) && symbol.kind === 'tag'
          ? (symbol.target ?? symbol.name)
          : '';
    if (canonical) node.resolvedTag = canonical;
    else if (composite) node.resolvedTag = symbol!.id;
    const definition = canonical ? sceneCatalogue[canonical] : undefined;
    if (!definition && !composite) {
      const candidate = [...sceneCatalogueMap.keys(), ...this.components.keys()].find(
        (name) => name.toLowerCase() === node.tag?.toLowerCase(),
      );
      this.report(
        'component_unknown',
        `There is no component ${node.tag}.${candidate ? ` Use ${candidate}.` : ''}`,
        node.tagRange,
        candidate,
      );
      return type('View');
    }
    const seen = new Set<string>();
    let optionType = scope.optionType;
    for (const attribute of node.attributes) {
      const identity = `${attribute.kind}:${attribute.name}`;
      if (seen.has(identity))
        this.report('component_prop', `Supply ${identity} only once.`, attribute);
      seen.add(identity);
      if (attribute.name === 'key' && attribute.kind === 'prop') {
        const key = this.infer(attribute.value, undefined, scope);
        if (!this.assignable(key, type('Union', text, numberType)))
          this.report('component_key', 'A key is Text or Number.', attribute.value);
        continue;
      }
      if (composite) {
        const parameter = composite.parameters.find(
          (parameter) => parameter.name === attribute.name,
        );
        if (!parameter) {
          this.report(
            'component_prop',
            `${node.tag} has no prop ${attribute.name}.`,
            attribute.nameRange,
          );
          continue;
        }
        const expectedKind = parameter.mode === 'value' ? 'prop' : parameter.mode;
        if (attribute.kind !== expectedKind)
          this.report(
            'component_prop',
            `Pass ${parameter.name} as ${expectedKind === 'prop' ? parameter.name : `${expectedKind}:${parameter.name}`}={...}.`,
            attribute,
          );
        if (parameter.mode === 'bind')
          this.binding(attribute.value, parameter.type, scope, `${node.tag}.${parameter.name}`);
        else if (parameter.mode === 'on')
          this.eventHandler(attribute.value, this.resolve(parameter.type), scope);
        else this.expression(attribute.value, this.resolve(parameter.type), scope);
        continue;
      }
      if (attribute.kind === 'bind') {
        const binding = definition!.bindings[attribute.name];
        if (!binding)
          this.report(
            'component_binding',
            `${node.tag}.${attribute.name} is not bindable.`,
            attribute.nameRange,
          );
        else {
          const actual = this.binding(
            attribute.value,
            binding,
            scope,
            `${node.tag}.${attribute.name}`,
            true,
          );
          if (['Dropdown', 'MultiSelect', 'List.Filter'].includes(canonical)) {
            const resolved = this.resolve(actual);
            optionType = resolved.name === 'List' ? resolved.args?.[0] : this.unwrap(resolved);
            if (
              optionType &&
              optionType.name !== 'Text' &&
              optionType.name !== 'Literal' &&
              !(
                optionType.name === 'Union' &&
                optionType.args?.every((item) => item.name === 'Literal')
              )
            )
              this.report(
                'option_type',
                'A choice field binds to Text or a literal union. MultiSelect binds to a list of those values.',
                attribute.value,
              );
          }
        }
      } else if (attribute.kind === 'on') {
        const event = definition!.events[attribute.name];
        if (!event)
          this.report(
            'component_event',
            `${node.tag} has no ${attribute.name} event.`,
            attribute.nameRange,
          );
        else this.eventHandler(attribute.value, event, scope);
      } else {
        const property = definition!.props[attribute.name];
        if (!property) {
          this.report(
            'component_prop',
            `${node.tag} has no prop ${attribute.name}.`,
            attribute.nameRange,
          );
          continue;
        }
        let expected = property.type;
        if (!property.required) expected = type('Optional', expected);
        if (canonical === 'Option' && attribute.name === 'value' && scope.optionType)
          expected = scope.optionType;
        this.expression(attribute.value, expected, scope);
        if (attribute.value.kind === 'literal') {
          const value = staticValue(attribute.value, this.program);
          if (value !== null || property.required) {
            const checked = property.schema.safeParse(value);
            if (!checked.success)
              this.report(
                'component_prop',
                `${node.tag}.${attribute.name}: ${checked.error.issues[0]?.message}`,
                attribute.value,
              );
          }
        }
      }
    }
    if (composite) {
      for (const parameter of composite.parameters) {
        const kind = parameter.mode === 'value' ? 'prop' : parameter.mode;
        const required =
          parameter.mode !== 'value' ||
          (!parameter.default && this.resolve(parameter.type).name !== 'Optional');
        if (required && !seen.has(`${kind}:${parameter.name}`))
          this.report(
            'component_required',
            `Supply ${kind === 'prop' ? parameter.name : `${kind}:${parameter.name}`} to ${node.tag}.`,
            node.tagRange,
          );
      }
      const usesChildren = this.summary([composite.body], false).reads.has('children');
      if (node.children.length && !usesChildren)
        this.report('component_children', `${node.tag} does not use children.`, node);
    } else
      for (const [name, property] of Object.entries(definition!.props)) {
        if (property.required && !seen.has(`prop:${name}`) && !seen.has(`bind:${name}`))
          this.report('component_required', `${node.tag} needs ${name}.`, node.tagRange);
        if (seen.has(`prop:${name}`) && seen.has(`bind:${name}`))
          this.report(
            'component_binding',
            `Supply ${name} or bind:${name}, not both.`,
            node.tagRange,
          );
      }
    if (canonical === 'List.Item' && !scope.component && !scope.mapped && !seen.has('prop:key'))
      this.report(
        'component_key',
        'A List.Item needs a stable key. Add key={item.id}.',
        node.tagRange,
      );
    const local = { ...scope, optionType };
    for (const child of node.children) {
      if (child.kind === 'markup_text') {
        if (!definition?.children.text)
          this.report(
            'component_text',
            `${node.tag ?? 'A fragment'} does not accept text children. Use Text.`,
            child,
          );
        continue;
      }
      const value = this.infer(child, undefined, local);
      this.checkChildType(value, node, child, definition, composite?.acceptsChildren);
    }
    if (composite)
      return (
        this.componentReports.find((report) => report.moduleExport === symbol?.id)?.output ??
        type('View')
      );
    return type('View', type(canonical || node.tag || 'Fragment'));
  }

  private checkChildType(
    value: ScriptType,
    parent: ElementExpression,
    child: Expression,
    definition?: SceneComponentDefinition,
    accepts?: ScriptType,
  ) {
    const resolved = this.resolve(value);
    if (resolved.name === 'Empty') return;
    if (resolved.name === 'Optional' || resolved.name === 'Union' || resolved.name === 'List') {
      for (const item of resolved.args ?? [])
        this.checkChildType(item, parent, child, definition, accepts);
      return;
    }
    if (resolved.name !== 'View') {
      this.report(
        'component_child',
        'A child expression must produce a View, List<View>, or empty.',
        child,
      );
      return;
    }
    let allowed = definition?.children.allowed;
    if (accepts) {
      const view = accepts.name === 'List' ? accepts.args?.[0] : accepts;
      if (view?.name === 'View' && view.args?.length) allowed = view.args.map((tag) => tag.name);
    }
    if (allowed && resolved.args?.length)
      for (const tag of resolved.args) {
        if (tag.name !== 'Fragment' && !allowed.includes(tag.name))
          this.report('component_slot', `${parent.tag} does not accept ${tag.name}.`, child);
      }
  }

  private eventHandler(node: Expression, expected: ScriptType, scope: Scope) {
    if (node.kind === 'call') {
      this.report(
        'event_call',
        'This calls the action while rendering. Pass an action reference or wrap the call in a lambda.',
        node,
        `() => ${this.program.source.slice(node.from, node.to)}`,
      );
      return;
    }
    const local = { ...scope, mode: 'handler' as const };
    const actual = this.infer(node, expected, local);
    if (
      actual.name !== 'Action' ||
      !this.actionAssignable(actual, expected, this.resolvedActions.get(node))
    )
      this.report('event_type', `This event needs ${this.show(expected)}.`, node);
    this.checkSceneEffects([node], local);
  }

  constructor(
    private readonly program: ScriptProgram,
    diagnostics: Diagnostic[],
    private readonly options: AnalysisOptions,
    private facts?: SemanticFacts,
    recoveredExpressions: readonly Expression[] = [],
  ) {
    this.recoveryExpressions = new Set(recoveredExpressions);
    this.graph = new ScriptModuleGraph(program, { recover: !!facts });
    adoptModuleGraph(this.graph);
    this.currentModule = this.graph.entry;
    this.diagnostics = [...diagnostics];
    const sceneSource = [...this.graph.scopes.values()].some((module) =>
      module.container.declarations.some(
        (declaration) => declaration.kind === 'scene' || declaration.kind === 'component',
      ),
    );
    const additional = [...(options.catalogue ?? [])];
    if (sceneSource)
      for (const contract of sceneAdditionalCatalogue)
        if (!additional.some((entry) => entry.name === contract.name)) additional.push(contract);
    this.catalogue = catalogueMap(additional);
    this.types = thingTypes(program);
    for (const [name, value] of Object.entries(hostTypes))
      if (!this.types.has(name)) this.types.set(name, value);
    for (const symbol of this.graph.symbols.values())
      if (symbol.kind === 'type')
        this.types.set(symbol.id, this.graph.annotationType({ name: symbol.name }, symbol.scope));
    if (facts) {
      facts.graph = this.graph;
      facts.diagnostics = this.diagnostics;
      facts.types = this.types;
      facts.accepts = (actual, expected) => this.assignable(actual, expected);
    }
  }

  analyze(): ScriptAnalysis {
    const names = new Set<string>();
    for (const declaration of this.program.declarations) {
      if (declaration.kind === 'thing') this.noteDeclaredType(type(declaration.name));
      if (names.has(declaration.name))
        this.report(
          'duplicate_declaration',
          `${declaration.name} is already declared. Choose a different name.`,
          declaration,
        );
      names.add(declaration.name);
      if (declaration.kind === 'scene') this.scenes.set(declaration.name, declaration);
      if (declaration.kind === 'component') this.components.set(declaration.name, declaration);
      if (declaration.kind === 'action')
        this.actions.set(declaration.name, {
          declaration,
          parameters: declaration.parameters.map((parameter) => ({
            name: parameter.name,
            type: this.resolve(parameter.type),
            optional: !!parameter.default || this.resolve(parameter.type).name === 'Optional',
          })),
          output: declaration.output ? this.resolve(declaration.output) : undefined,
        });
    }
    // Link all scopes before checking initializers. Cycles can resolve callable signatures
    // without executing an initializer or recursively analyzing the same module.
    for (const module of this.graph.scopes.values())
      this.moduleScopes.set(module.id, this.scope('helper', module));
    let result = empty;
    for (const module of this.graph.scopes.values()) {
      this.currentModule = module;
      const local = this.moduleScopes.get(module.id)!;
      if (module === this.graph.entry) local.execution = 'script';
      const value = this.block(module.container.body, undefined, local);
      if (module === this.graph.entry) result = value;
    }
    this.currentModule = this.graph.entry;
    const scope = this.moduleScopes.get(this.graph.entry.id)!;
    const hasScenes = [...this.graph.scopes.values()].some((module) =>
      module.container.declarations.some(
        (declaration) => declaration.kind === 'scene' || declaration.kind === 'component',
      ),
    );
    const helperContext = hasScenes ? 'helper' : 'script';
    const helperScope = this.scope(helperContext);
    for (const declaration of this.program.declarations) {
      if (declaration.kind === 'action')
        this.checkAction(
          declaration.name,
          declaration.body,
          declaration.output,
          declaration.parameters,
          helperScope,
        );
      if (declaration.kind === 'automation') this.checkAutomation(declaration, scope);
    }
    for (const module of this.graph.scopes.values()) {
      if (module === this.graph.entry) continue;
      this.currentModule = module;
      const outer = this.scope(helperContext, module);
      for (const declaration of module.container.declarations) {
        if (declaration.kind === 'thing') this.noteDeclaredType(type(declaration.name));
        if (declaration.kind === 'action') {
          const symbol = module.bindings.get(declaration.name)!;
          const output = this.checkAction(
            symbol.id,
            declaration.body,
            declaration.output,
            declaration.parameters,
            outer,
          );
          symbol.type = {
            name: 'Action',
            parameters: declaration.parameters.map((parameter) => this.resolve(parameter.type)),
            args: [declaration.output ? this.resolve(declaration.output) : output],
          };
          if (symbol.signatures?.[0])
            symbol.signatures = [{ ...symbol.signatures[0], output: symbol.type.args![0]! }];
        }
        if (declaration.kind === 'component') this.checkComponent(declaration);
        if (declaration.kind === 'scene') this.checkScene(declaration);
        if (declaration.kind === 'automation') this.checkAutomation(declaration, outer);
      }
    }
    this.currentModule = this.graph.entry;
    for (const declaration of this.components.values()) this.checkComponent(declaration);
    for (const declaration of this.scenes.values()) this.checkScene(declaration);
    this.checkComponentCycles();
    for (const body of this.retries) this.unsafeRetry(body);
    const durableRoots: (Expression | Block)[] = [...this.graph.scopes.values()].map(
      (module) => module.container.body,
    );
    for (const declaration of [...this.graph.scopes.values()].flatMap(
      (module) => module.container.declarations,
    ))
      if (declaration.kind === 'automation') {
        durableRoots.push(
          {
            kind: 'lambda',
            parameters: declaration.parameters,
            body: declaration.body,
            from: declaration.from,
            to: declaration.to,
            path: declaration.path,
          },
          ...declaration.parameters.flatMap((parameter) =>
            parameter.default ? [parameter.default] : [],
          ),
        );
        if (declaration.where) durableRoots.push(declaration.where);
      }
    const initializationRoots = [...this.graph.scopes.values()].map(
      (module) => module.container.body,
    );
    const initialization = this.summary(initializationRoots, false);
    const summaries = [this.checkDurableEffects(durableRoots)];
    for (const scene of this.sceneReports) {
      scene.effects = [...new Set([...scene.effects, ...initialization.effects])];
      scene.capabilities = [...new Set([...scene.capabilities, ...initialization.capabilities])];
      scene.hostActions = [...new Set([...scene.hostActions, ...initialization.hostActions])];
      scene.uiActions = [...new Set([...scene.uiActions, ...initialization.uiActions])];
    }
    if (this.sceneReports.length || this.componentReports.length)
      this.checkSceneEffects(initializationRoots, { ...this.scope('scene'), mode: 'initial' });
    const triggers = extractTriggers(this.program);
    const actionReports = [...this.actions.entries()].map(([name, action]) => {
      const reference: Expression = {
        kind: 'variable',
        name,
        from: action.declaration.from,
        to: action.declaration.to,
        path: action.declaration.path,
      };
      this.resolvedActions.set(reference, action.declaration);
      const summary = this.summary([reference]);
      for (const effect of initialization.effects) summary.effects.add(effect);
      for (const capability of initialization.capabilities) summary.capabilities.add(capability);
      for (const host of initialization.hostActions) summary.hostActions.add(host);
      for (const ui of initialization.uiActions) summary.uiActions.add(ui);
      for (const failure of initialization.failures) summary.failures.add(failure);
      summaries.push(summary);
      for (const cycle of summary.cycles)
        this.report(
          'recursion',
          `Actions cannot form a call cycle: ${cycle.join(' → ')}.`,
          action.declaration,
        );
      return {
        name,
        moduleExport: this.graph.entry.bindings.get(name)?.id,
        parameters: this.program.declarations
          .filter((item) => item.kind === 'action' && item.name === name)
          .flatMap((item) => (item.kind === 'action' ? item.parameters : [])),
        output: action.output ?? anyType,
        effects: [...summary.effects],
        capabilities: [...summary.capabilities],
        hostActions: [...summary.hostActions],
        sceneOnly: summary.sceneOnly.length > 0,
        failures: [...summary.failures],
      };
    });
    if (this.facts)
      this.facts.actions = [...this.actions].map(([name, action]) => ({
        name,
        parameters: action.parameters,
        output: action.output ?? anyType,
        description: 'Action declared in this script.',
      }));
    const hostActions = new Set(this.sceneReports.flatMap((scene) => scene.hostActions));
    const uiActions = new Set(this.sceneReports.flatMap((scene) => scene.uiActions));
    for (const summary of summaries) {
      for (const name of summary.hostActions) hostActions.add(name);
      for (const name of summary.uiActions) uiActions.add(name);
    }
    const connectionCalls: Extract<Expression, { kind: 'call' }>[] = [];
    for (const [node, contract] of this.resolvedContracts)
      if (node.kind === 'call' && contract.name === 'connection' && contract.intrinsic)
        connectionCalls.push(node);
    for (const item of this.graph.diagnostics)
      if (
        !this.diagnostics.some(
          (existing) =>
            existing.path === item.path &&
            existing.from === item.from &&
            existing.code === item.code &&
            existing.message === item.message,
        )
      )
        this.diagnostics.push(item);
    return {
      minimumCatalogue: baseSceneCatalogueVersion,
      program: this.program,
      diagnostics: this.diagnostics,
      effects: [...this.effects] as ScriptAnalysis['effects'],
      capabilities: [...this.capabilities],
      hostActions: [...hostActions],
      uiActions: [...uiActions],
      connectionCalls,
      initialization: {
        effects: [...initialization.effects],
        capabilities: [...initialization.capabilities],
        hostActions: [...initialization.hostActions],
        uiActions: [...initialization.uiActions],
      },
      actions: actionReports,
      scenes: this.sceneReports,
      components: this.componentReports,
      triggers,
      apiRequests: [...this.apiRequests.values()],
      type: result,
    };
  }

  /** Run only after real analysis so unfinished string text cannot affect program diagnostics. */
  analyzeRecovery() {
    if (!this.facts || !this.recoveryQueries.length) return;
    const facts = this.facts;
    const queries: SemanticFacts = {
      ...facts,
      expressions: new Map(facts.expressions),
      scopes: [],
      declarations: [],
      statements: [],
    };
    const actions = new Map(this.actions);
    const locals = this.annotationLocals;
    const diagnostics = this.graph.diagnostics.length;
    this.facts = queries;
    this.recovering = true;
    try {
      // Inferring a recovered outer expression can reveal another recovered string inside it.
      for (let index = 0; index < this.recoveryQueries.length; index++) {
        try {
          this.recoveryQueries[index]!();
        } catch {
          // A missing operand must not discard facts already inferred for a valid prefix.
        }
      }
    } finally {
      this.facts = facts;
      this.recovering = false;
      this.annotationLocals = locals;
      this.actions.clear();
      for (const [name, action] of actions) this.actions.set(name, action);
      this.graph.diagnostics.length = diagnostics;
    }
    for (const [node, fact] of queries.expressions)
      if (fact.recovered) facts.expressions.set(node, fact);
    facts.scopes.push(...queries.scopes.filter((scope) => scope.recovered));
  }

  private captureRecovery(node: Expression, scope: Scope) {
    if (node.kind !== 'literal' || node.format !== 'text' || !this.recoveryExpressions.size) return;
    const path = node.path ?? scope.module.path;
    const contained = [...this.recoveryExpressions].filter((expression) =>
      (expression.path ?? this.graph.sources.entry) === path &&
      expression.from >= node.from && expression.to <= node.to,
    );
    for (const expression of contained) {
      const nested = contained.some((other) =>
        other !== expression && other.from <= expression.from && other.to >= expression.to,
      );
      if (nested) continue;
      this.recoveryExpressions.delete(expression);
      const local = this.child(scope);
      const locals = this.annotationLocals;
      const actions = new Map(this.actions);
      this.recoveryQueries.push(() => {
        this.annotationLocals = locals;
        this.actions.clear();
        for (const [name, action] of actions) this.actions.set(name, action);
        locateSource(expression, path);
        this.infer(expression, undefined, local);
      });
    }
  }

  private checkAutomation(declaration: AutomationDeclaration, outer: Scope) {
    const local = this.child({ ...outer, execution: 'script' });
    const trigger = this.infer(declaration.trigger.source, undefined, local);
    const event = this.resolve(trigger.args?.[0] ?? type('Record'));
    if (this.facts)
      for (const argument of declaration.activation ?? [])
        this.infer(argument.value, undefined, local);
    this.checkActivation(declaration, local);
    local.bindings.set('event', { type: event, mutable: false });
    for (const parameter of declaration.parameters) {
      this.noteDeclaredType(parameter.type);
      const value = this.resolve(parameter.type);
      if (parameter.default) this.expression(parameter.default, value, local);
      local.bindings.set(parameter.name, { type: value, mutable: true, kind: 'parameter', origin: parameter });
      this.facts?.declarations.push({
        name: parameter.name,
        type: value,
        kind: 'parameter',
        range: parameter,
      });
    }
    if (declaration.where) {
      this.expression(declaration.where, bool, local);
      if (!this.pure(declaration.where))
        this.report(
          'where',
          'where is checked before a run starts, so it can only calculate. Move reads and writes into the body.',
          declaration.where,
        );
    }
    const result = this.block(declaration.body, undefined, local);
    if (this.containsType(result, ['View', 'Job', 'Action']))
      this.report(
        'view_escape',
        'An automation result must be serializable. It cannot return a View, Job, or handler.',
        declaration.body,
      );
  }

  private checkActivation(declaration: AutomationDeclaration, scope: Scope) {
    const args = declaration.activation ?? [];
    try {
      staticArguments(args, this.program, [], scope.module);
    } catch (error) {
      if (!(error instanceof FormulaError)) throw error;
      const range = this.configurationArgument(args, scope, error.position) ?? declaration.activationRange ?? declaration;
      this.report('activation', error.message, range);
    }
  }

  private configurationArgument(args: Argument[], scope: Scope, position?: number): Argument | undefined {
    if (position !== undefined) {
      const argument = args.find((item) => item.from <= position && position <= item.to);
      if (argument) return argument;
    }
    // Constructor errors can omit a position. Locate them with the same inert evaluator.
    for (const argument of args) {
      try {
        staticValue(argument.value, this.program, undefined, scope.module);
      } catch (error) {
        if (!(error instanceof FormulaError)) throw error;
        return argument;
      }
    }
  }

  private checkAction(
    name: string,
    body: Block,
    output: ScriptType | undefined,
    parameters: {
      name: string;
      type: ScriptType;
      default?: Expression;
      from: number;
      to: number;
    }[],
    outer: Scope,
  ) {
    if (output) this.noteDeclaredType(output);
    this.inferringActions.add(name);
    const scope = this.child(outer);
    scope.action = name;
    scope.output = output ? this.resolve(output) : undefined;
    for (const parameter of parameters) {
      this.noteDeclaredType(parameter.type);
      const value = this.resolve(parameter.type);
      scope.bindings.set(parameter.name, { type: value, mutable: true, kind: 'parameter', origin: parameter });
      this.facts?.declarations.push({
        name: parameter.name,
        type: value,
        kind: 'parameter',
        range: parameter,
      });
      if (parameter.default)
        this.expression(parameter.default, this.resolve(parameter.type), scope);
    }
    const inferred = this.block(body, scope.output, scope);
    if (!output && this.actions.has(name)) this.actions.get(name)!.output = inferred;
    this.inferringActions.delete(name);
    if (
      scope.output &&
      !this.assignable(inferred, scope.output) &&
      inferred.name !== 'Empty' &&
      inferred.name !== 'Unknown'
    )
      this.report(
        'return_type',
        `${name} is declared as ${this.show(scope.output)}, but this path produces ${this.show(inferred)}.`,
        body,
      );
    if (
      scope.output &&
      inferred.name === 'Empty' &&
      !this.assignable(empty, scope.output) &&
      scope.output.name !== 'Unit'
    )
      this.report(
        'missing_result',
        `${name} should produce ${this.show(scope.output)}, but a path ends without a value. Return one, or make the type optional with ?.`,
        body,
      );
    return inferred;
  }

  private block(block: Block, expected: ScriptType | undefined, scope: Scope): ScriptType {
    let result: ScriptType = empty;
    let from = block.from;
    for (const step of block.steps) {
      this.facts?.statements.push(step);
      this.observeScope({ from, to: step.from }, scope);
      this.observeScope(step, scope);
      if (step.kind === 'bind') {
        if (step.type) this.noteDeclaredType(step.type);
        const value = this.expression(
          step.value,
          step.type ? this.resolve(step.type) : undefined,
          scope,
        );
        let bindingType = step.type ? this.resolve(step.type) : value;
        if (
          value.moduleExport &&
          (['Action', 'Schema', 'Module', 'Component'].includes(value.name) ||
            this.preferenceType(value))
        )
          bindingType = { ...bindingType, moduleExport: value.moduleExport };
        const bindings = step.bindings ?? [{ ...step, property: '' }];
        for (const binding of bindings) {
          let selected = bindingType;
          if (binding.property) {
            const symbol = bindingType.moduleExport
              ? this.graph.symbol(bindingType.moduleExport)
              : undefined;
            const member = symbol ? this.graph.member(symbol, binding.property) : undefined;
            selected = member
              ? this.moduleType(member)
              : (bindingType.fields?.[binding.property] ?? anyType);
            if (
              !member &&
              bindingType.fields &&
              !Object.hasOwn(bindingType.fields, binding.property)
            )
              this.report('destructure', `The value has no field "${binding.property}".`, binding);
          }
          const declaration =
            step.value.kind === 'variable' || step.value.kind === 'member'
              ? this.resolvedActions.get(step.value)
              : undefined;
          scope.bindings.set(binding.name, { type: selected, mutable: true, declaration, origin: binding });
          const symbol = scope.module.bindings.get(binding.name);
          if (symbol?.initializer === step.value) {
            symbol.type = selected;
            if (symbol.signatures?.[0] && selected.name === 'Action')
              symbol.signatures = [
                { ...symbol.signatures[0], output: selected.args?.[0] ?? anyType },
              ];
          }
          this.facts?.declarations.push({
            name: binding.name,
            type: selected,
            kind: 'variable',
            range: binding,
          });
        }
        result = empty;
      } else if (step.kind === 'assign') {
        if (this.preferencePlace(step.target, scope))
          this.report('assign', 'Imported preferences are read-only.', step.target);
        const root = placeRoot(step.target);
        const current = root ? scope.bindings.get(root) : undefined;
        if (step.target.kind === 'variable' && !current)
          this.report(
            'assign',
            `Use let to declare ${step.target.name} before assigning it.`,
            step.target,
          );
        else if (
          current &&
          !current.mutable &&
          !(current.storage === 'bind' && scope.mode === 'handler')
        )
          this.report(
            'assign',
            `${(step.target as { name?: string }).name ?? 'This value'} cannot be assigned.`,
            step,
          );
        if (
          current?.storage === 'state' &&
          scope.mode &&
          !['handler', 'unmount'].includes(scope.mode)
        )
          this.report(
            'state_write',
            'Only handlers can assign scene state. Move this assignment into an action.',
            step,
          );
        const unknownReported = step.target.kind === 'variable' && !current;
        const place = this.placeType(step.target, scope, false, unknownReported);
        const targetType = unknownReported ? undefined : place;
        const value = this.expression(step.value, targetType, scope);
        if (
          current?.storage === 'state' &&
          this.containsType(this.infer(step.value, targetType, scope), [
            'View',
            'Job',
            'Action',
            'Load',
          ])
        )
          this.report(
            'scene_state',
            'Only serializable data can be assigned to state.',
            step.value,
          );
        if (targetType && !this.assignable(value, targetType))
          this.report(
            'assign',
            `This value is ${this.show(value)}, but ${this.show(targetType)} is expected.`,
            step.value,
          );
        result = empty;
      } else if (step.kind === 'expression') {
        const resultType = step === block.steps.at(-1) ? expected : undefined;
        result = this.expression(step.value, resultType, scope);
      } else if (step.kind === 'return') {
        const output = scope.output ?? expected;
        result = step.value ? this.expression(step.value, output, scope) : empty;
        if (output && !this.assignable(result, output))
          this.report(
            'return_type',
            `This returns ${this.show(result)} where ${this.show(output)} is expected.`,
            step.value ?? step,
          );
      } else if (step.kind === 'fail') {
        this.expression(step.value, undefined, scope);
        result = type('Never');
      } else if (step.kind === 'skip' || step.kind === 'break') {
        if (!scope.inLoop)
          this.report(
            step.kind,
            `${step.kind} only works inside for or repeat. Use stop to end the run.`,
            step,
          );
        result = empty;
      } else result = empty;
      from = step.to;
    }
    this.observeScope({ from, to: block.to }, scope);
    return result;
  }

  private expression(node: Expression, expected: ScriptType | undefined, scope: Scope): ScriptType {
    const value = this.infer(node, expected, scope);
    if (
      expected &&
      !this.assignable(value, expected) &&
      expected.name !== 'Any' &&
      value.name !== 'Unknown' &&
      value.name !== 'Never'
    )
      this.report(
        'type',
        `This is ${this.show(value)}, but ${this.show(expected)} is expected.`,
        node,
      );
    if (!expected || !this.assignable(value, expected)) return value;
    if (
      value.moduleExport &&
      (['Action', 'Schema', 'Module', 'Component'].includes(value.name) ||
        this.preferenceType(value))
    )
      return { ...expected, moduleExport: value.moduleExport };
    return expected;
  }

  private infer(node: Expression, expected: ScriptType | undefined, scope: Scope): ScriptType {
    const previous = this.currentModule;
    this.currentModule = scope.module;
    try {
      return this.inferScoped(node, expected, scope);
    } finally {
      this.currentModule = previous;
    }
  }

  private inferScoped(
    node: Expression,
    expected: ScriptType | undefined,
    scope: Scope,
  ): ScriptType {
    if (!this.facts) {
      return this.inferValue(node, expected, scope);
    }
    const existing = this.facts.expressions.get(node);
    if (this.recovering && existing && !existing.recovered) return existing.type;
    const fact: ExpressionFact = {
      node,
      scope: this.snapshot(node, scope),
      type: anyType,
      expected,
      ...(this.recovering ? { recovered: true } : {}),
    };
    this.facts.expressions.set(node, fact);
    fact.type = this.resolve(this.inferValue(node, expected, scope));
    this.captureRecovery(node, scope);
    if (node.kind === 'call' && node.method && fact.signatures?.length === 1)
      fact.signatures = fact.signatures.map((signature) => ({ ...signature, output: fact.type }));
    return fact.type;
  }

  private noteDeclaredType(value: ScriptType, seen = new Set<ScriptType>()) {
    if (seen.has(value)) return;
    seen.add(value);
    const imported = this.graph.annotation(value.name, this.currentModule);
    if (imported && isSourceModuleSymbol(imported) && imported.type.args?.[0])
      this.noteDeclaredType(imported.type.args[0], seen);
    const localType =
      this.types.has(value.name) && this.types.get(value.name) !== hostTypes[value.name];
    if (
      !intrinsicAnnotationTypes.has(value.name) &&
      !imported &&
      !localType &&
      !value.fields &&
      !sceneCatalogue[value.name]
    )
      this.report(
        'type_import',
        `Import ${value.name} explicitly from core.types or declare it in this module.`,
        this.currentModule.container,
      );
    const definition = this.types.get(value.name);
    const native = definition !== undefined && definition === hostTypes[value.name];
    if (!native && definition) this.noteDeclaredType(definition, seen);
    for (const argument of [...(value.args ?? []), ...(value.parameters ?? [])])
      this.noteDeclaredType(argument, seen);
    // Follow authored structural types and aliases, never the entire native snapshot graph.
    if (value.fields && value !== hostTypes[value.name])
      for (const field of Object.values(value.fields)) this.noteDeclaredType(field, seen);
  }

  private inferValue(node: Expression, expected: ScriptType | undefined, scope: Scope): ScriptType {
    switch (node.kind) {
      case 'import': {
        const symbol = this.graph.imported(node.specifier, scope.module, node);
        return symbol
          ? this.moduleType(symbol)
          : this.unknown(node, `Unknown module "${node.specifier}".`);
      }
      case 'element':
        return this.element(node, scope);
      case 'literal':
        if (node.format === 'empty' || node.value === null) return empty;
        if (node.format === 'number' || typeof node.value === 'number')
          return expected?.name === 'Money'
            ? money
            : { ...numberType, literal: Number(node.value) };
        if (node.format === 'time') {
          try {
            validateTypedValue(node.value, type('Time'));
          } catch {
            this.report('time', 'Use a real clock time such as 09:30.', node);
          }
          return type('Time');
        }
        if (typeof node.value === 'string') {
          const contextual = expected ? this.unwrap(this.resolve(expected)) : undefined;
          if (contextual && ['URL', 'Email', 'PhoneNumber', 'TimeZone'].includes(contextual.name)) {
            try {
              validateTypedValue(node.value, contextual);
              return contextual;
            } catch {
              this.report('type', `This text is not a valid ${contextual.name}.`, node);
            }
          }
          return { ...text, literal: node.value };
        }
        if (typeof node.value === 'boolean') return { ...bool, literal: node.value };
        return anyType;
      case 'variable':
        if (scope.bindings.get(node.name)?.storage === 'host') this.sceneGlobals.add(node);
        if (
          (!scope.bindings.has(node.name) ||
            scope.bindings.get(node.name)?.storage === 'handler') &&
          this.actions.has(node.name)
        )
          this.resolvedActions.set(node, this.actions.get(node.name)!.declaration);
        if (node.name === '.') {
          if (!scope.item)
            this.report(
              'leading_dot',
              'A leading dot reads the current item. Use it inside filter, map, sort, or sum.',
              node,
            );
          return this.unwrap(scope.item ?? anyType);
        }
        if (node.name === 'current')
          this.report(
            'current',
            'current is gone. A leading dot reads the current row: write .price instead of current.price.',
            node,
            '.price',
          );
        if (scope.bindings.has(node.name)) {
          const binding = scope.bindings.get(node.name)!;
          if (binding.declaration) this.resolvedActions.set(node, binding.declaration);
          const symbol = binding.type.moduleExport
            ? this.graph.symbol(binding.type.moduleExport)
            : undefined;
          if (symbol && isSourceModuleSymbol(symbol) && symbol.declaration?.kind === 'action')
            this.resolvedActions.set(node, symbol.declaration);
          if (symbol && !isSourceModuleSymbol(symbol) && symbol.contract)
            this.resolvedContracts.set(node, symbol.contract);
          if (
            symbol &&
            !isSourceModuleSymbol(symbol) &&
            ['env', 'preferences'].includes(symbol.context ?? '')
          )
            this.sceneGlobals.add(node);
          return symbol ? this.moduleType(symbol, binding.type) : binding.type;
        }
        return (
          (this.actions.has(node.name) ? this.actionType(node.name) : undefined) ??
          (this.program.declarations.some(
            (declaration) => declaration.kind === 'automation' && declaration.name === node.name,
          )
            ? type('AutomationRef')
            : undefined) ??
          this.unknown(node, `There's no value named ${node.name}.`)
        );
      case 'reference':
        this.effects.add(this.options.formulaContext ? 'pure' : 'read');
        this.capabilities.add('documents:read');
        return anyType;
      case 'array': {
        const context = this.facts && expected ? this.unwrap(expected) : expected;
        const itemType = context?.name === 'List' ? context.args?.[0] : undefined;
        const items = node.items.map((item) => this.expression(item, itemType, scope));
        return type('List', this.union(items, itemType ?? anyType));
      }
      case 'object': {
        const fields: Record<string, ScriptType> = {};
        const context = this.facts && expected ? this.unwrap(expected) : expected;
        for (const entry of node.entries) {
          let field = context?.fields?.[entry.key];
          if (!field && context?.name === 'Record') field = context.args?.[0];
          fields[entry.key] = this.expression(
            entry.value,
            field ? this.resolve(field) : undefined,
            scope,
          );
          if (this.containsType(fields[entry.key]!, ['View']))
            this.report(
              'view_escape',
              'A View cannot be stored in a record. Pass it directly to a component view prop.',
              entry.value,
            );
        }
        return { name: 'Record', fields };
      }
      case 'member':
        return this.member(node, scope);
      case 'unary':
        if (node.operator === 'not') {
          this.expression(node.value, bool, scope);
          return bool;
        }
        return this.infer(node.value, expected, scope);
      case 'binary':
        return this.binary(node, expected, scope);
      case 'is':
        if (typeof node.test === 'object') this.noteDeclaredType(node.test);
        this.infer(node.value, undefined, scope);
        return bool;
      case 'call':
        return this.call(node, expected, scope);
      case 'if': {
        this.condition(node.condition, scope);
        const local = this.child(scope, this.proven(node.condition, false));
        const yes = this.block(node.yes, expected, local);
        if (!node.no) return this.union([yes, empty], empty);
        const noScope = this.child(scope, this.proven(node.condition, true));
        const no =
          node.no.kind === 'block'
            ? this.block(node.no, expected, noScope)
            : this.infer(node.no, expected, noScope);
        return this.assignable(yes, no)
          ? no
          : this.assignable(no, yes)
            ? yes
            : { name: 'Union', args: [yes, no] };
      }
      case 'for': {
        const collection = this.unwrap(this.infer(node.collection, undefined, scope));
        const local = this.child(scope);
        local.inLoop = true;
        const item =
          collection.name === 'List' ? this.unwrap(collection.args?.[0] ?? anyType) : anyType;
        const origin = { from: node.from, to: node.collection.from, path: node.path };
        local.bindings.set(node.names[0]!, { type: item, mutable: false, origin });
        if (node.names[1]) local.bindings.set(node.names[1], { type: numberType, mutable: false, origin });
        for (const [index, name] of node.names.entries()) {
          const value = index === 0 ? item : numberType;
          this.facts?.declarations.push({
            name,
            type: value,
            kind: 'variable',
            range: { from: node.from, to: node.collection.from },
          });
        }
        this.block(node.body, undefined, local);
        return empty;
      }
      case 'repeat': {
        this.expression(node.args[0]!.value, numberType, scope);
        const local = this.child(scope);
        local.inLoop = true;
        this.block(node.body, undefined, local);
        return empty;
      }
      case 'try': {
        const bodyScope = this.child(scope);
        const body = this.block(node.body, expected, bodyScope);
        const local = this.child(scope);
        if (node.name)
          local.bindings.set(node.name, {
            origin: { from: node.body.to, to: node.handler.from, path: node.path },
            type: {
              name: 'Problem',
              fields: { code: text, message: text, step: text, details: type('Record') },
            },
            mutable: false,
          });
        if (node.name)
          this.facts?.declarations.push({
            name: node.name,
            type: local.bindings.get(node.name)!.type,
            kind: 'variable',
            range: { from: node.body.to, to: node.handler.from },
          });
        const handler = this.block(node.handler, expected, local);
        return this.assignable(handler, body) ? body : { name: 'Union', args: [body, handler] };
      }
      case 'retry': {
        this.retries.add(node.body);
        const local = this.child(scope);
        return this.block(node.body, expected, local);
      }
      case 'wait': {
        this.effects.add('suspend');
        let targetType: ScriptType | undefined;
        if (node.style === 'duration') targetType = type('Duration');
        if (node.style === 'until') targetType = type('DateTime');
        const target = this.expression(node.target, targetType, scope);
        if (node.limit) this.expression(node.limit, type('Duration'), scope);
        if (
          (node.style === 'job' || node.style === 'all' || node.style === 'any') &&
          scope.execution === 'script'
        )
          this.report(
            'child_run',
            'Hot Job waits run in scenes. A durable script cannot wait for a scene Job.',
            node,
          );
        if (scope.scene && (node.style === 'duration' || node.style === 'until'))
          this.report(
            'scene_wait',
            'A durable wait cannot run in a scene. Use on every, a debounced load, or start an automation.',
            node,
          );
        if (scope.execution !== 'script' && node.style !== 'duration' && node.style !== 'until') {
          const job = node.style === 'job' ? target : target.args?.[0];
          const variants = job?.name === 'Union' ? (job.args ?? []) : job ? [job] : [];
          if (
            !variants.length ||
            variants.some((variant) => variant.name !== 'Job') ||
            (node.style !== 'job' && target.name !== 'List')
          )
            this.report(
              'job_type',
              'wait for needs a Job; all and any need a list of Jobs.',
              node.target,
            );
          const value = this.union(
            variants.map((variant) => variant.args?.[0] ?? anyType),
            anyType,
          );
          return node.style === 'all' ? type('List', value) : value;
        }
        if (node.style === 'duration' || node.style === 'until') return type('Unit');
        return anyType;
      }
      case 'lambda': {
        const local = this.child(scope);
        local.output = undefined;
        local.callback = undefined;
        const item = scope.callback === node ? scope.item : undefined;
        for (const [index, parameter] of node.parameters.entries()) {
          if (parameter.type) this.noteDeclaredType(parameter.type);
          const contextualType = item && index > 0 ? numberType : item;
          const parameterType = this.resolve(
            parameter.type ?? expected?.parameters?.[index] ?? contextualType ?? anyType,
          );
          local.bindings.set(parameter.name, {
            origin: { ...parameter, path: node.path },
            type: parameterType,
            mutable: false,
            kind: 'parameter',
          });
          this.facts?.declarations.push({
            name: parameter.name,
            type: parameterType,
            kind: 'parameter',
            range: parameter,
          });
        }
        let bodyExpected = expected?.name === 'Action' ? expected.args?.[0] : expected;
        if (bodyExpected?.name === 'Unit') bodyExpected = undefined;
        const body =
          node.body.kind === 'block'
            ? this.block(node.body, bodyExpected, local)
            : this.infer(node.body, bodyExpected, local);
        return {
          name: 'Action',
          args: [body],
          parameters: node.parameters.map((parameter) => local.bindings.get(parameter.name)!.type),
        };
      }
      case 'async': {
        const body =
          node.body.kind === 'block'
            ? this.block(node.body, undefined, this.child(scope))
            : this.infer(node.body, undefined, scope);
        if (scope.execution === 'script')
          this.report(
            'child_run',
            'async starts a hot Job in a scene. A durable script cannot start a scene Job.',
            node,
          );
        else if (scope.mode && scope.mode !== 'handler' && scope.mode !== 'load')
          this.report('scene_job', 'Start a Job in a scene handler or load.', node);
        return type('Job', body);
      }
      case 'conditional':
        this.expression(node.condition, bool, scope);
        return this.infer(node.yes, expected, scope);
      default:
        return anyType;
    }
  }

  private condition(node: Expression, scope: Scope) {
    const typeOf = this.infer(node, bool, scope);
    if (typeOf.name !== 'Boolean' && typeOf.name !== 'Unknown' && typeOf.name !== 'Any')
      this.report(
        'condition',
        `This if needs a yes/no question, but this is ${this.show(typeOf)}. There is no truthiness. Compare it, or test is set / is empty.`,
        node,
      );
  }

  private binary(
    node: Extract<Expression, { kind: 'binary' }>,
    expected: ScriptType | undefined,
    scope: Scope,
  ): ScriptType {
    if (node.operator === 'and') {
      this.condition(node.left, scope);
      return this.infer(node.right, bool, this.child(scope, this.proven(node.left, false)));
    }
    if (node.operator === 'or') {
      this.infer(node.left, bool, scope);
      this.infer(node.right, bool, scope);
      return bool;
    }
    if (node.operator === '??') {
      const left = this.infer(node.left, undefined, scope);
      const right = this.infer(node.right, this.unwrap(left), scope);
      return this.unwrap(left).name === 'Empty' ? right : this.unwrap(left);
    }
    const promotesMoney = ['+', '-', '%', '==', '!=', '<', '<=', '>', '>='].includes(node.operator);
    const leftExpected = promotesMoney && expected?.name === 'Money' ? money : undefined;
    let left = this.infer(node.left, leftExpected, scope);
    const rightExpected =
      promotesMoney &&
      (left.name === 'Money' || expected?.name === 'Money') &&
      node.right.kind === 'literal' &&
      node.right.format === 'number'
        ? money
        : undefined;
    const right = this.infer(node.right, rightExpected, scope);
    if (
      promotesMoney &&
      right.name === 'Money' &&
      node.left.kind === 'literal' &&
      node.left.format === 'number'
    )
      left = money;
    if (['==', '!=', '<', '<=', '>', '>='].includes(node.operator)) {
      this.optionalUse(left, node.left);
      this.optionalUse(right, node.right);
      return bool;
    }
    if (node.operator === '+' && (left.name === 'Text' || right.name === 'Text')) return text;
    if (
      promotesMoney &&
      (left.name === 'Money') !== (right.name === 'Money') &&
      (left.name === 'Number' || right.name === 'Number')
    ) {
      const other = left.name === 'Number' ? node.left : node.right;
      if (other.kind !== 'literal')
        this.report(
          'money_number',
          "I can't combine Money and a Number variable, because a number variable isn't marked as money. If it is an amount of money, write Money(amount).",
          node,
          'Money()',
        );
    }
    if (
      left.name === 'Date' &&
      node.right.kind === 'member' &&
      node.right.key.kind === 'literal' &&
      [
        'hour',
        'hours',
        'minute',
        'minutes',
        'second',
        'seconds',
        'millisecond',
        'milliseconds',
      ].includes(String(node.right.key.value))
    )
      this.report(
        'date_time',
        'A Date has no time. Use today.at(09:00) before adding hours.',
        node,
      );
    if (
      (left.name === 'Money' || right.name === 'Money') &&
      (left.name === 'Percent' || right.name === 'Percent') &&
      ['+', '-'].includes(node.operator)
    )
      this.report(
        'money_percent',
        'Adding a percent to money is ambiguous. Write price * 120.percent, or price + price * 20.percent.',
        node,
      );
    if (left.name === 'Money' && right.name === 'Money' && node.operator === '*')
      this.report('money_product', 'Multiplying Money by Money is not meaningful.', node);
    if (left.name === 'Money' || right.name === 'Money') {
      if (node.operator === '/' && left.name === 'Money' && right.name === 'Money')
        return numberType;
      return money;
    }
    if (left.name === 'Percent' || right.name === 'Percent') return type('Percent');
    if (
      left.name === 'Date' ||
      right.name === 'Date' ||
      left.name === 'DateTime' ||
      right.name === 'DateTime'
    ) {
      if (node.operator === '-') return type('Duration');
      return left.name === 'Date' || right.name === 'Date' ? type('Date') : type('DateTime');
    }
    if (left.name === 'Duration' || right.name === 'Duration') return type('Duration');
    return left.name === 'Number' || right.name === 'Number' ? numberType : left;
  }

  private member(node: Extract<Expression, { kind: 'member' }>, scope: Scope): ScriptType {
    const object = this.infer(node.object, undefined, scope);
    if (!node.optional) this.optionalUse(object, node.object);
    const resolved = this.resolve(object);
    if (node.optional && ['Empty', 'Null'].includes(resolved.name)) return empty;
    const receiver = this.unwrap(resolved);
    const value = this.memberValue(node, receiver);
    if (node.optional && receiver !== resolved && value.name !== 'Optional')
      return type('Optional', value);
    return value;
  }

  private memberValue(node: Extract<Expression, { kind: 'member' }>, object: ScriptType): ScriptType {
    const key =
      node.key.kind === 'literal' && typeof node.key.value === 'string' ? node.key.value : '';
    const symbol = object.moduleExport ? this.graph.symbol(object.moduleExport) : undefined;
    if (symbol && (symbol.kind === 'namespace' || symbol.kind === 'tag')) {
      const member = this.graph.member(symbol, key);
      if (!member) return this.unknown(node, `${symbol.name} does not export "${key}".`);
      if (isSourceModuleSymbol(member) && member.declaration?.kind === 'action')
        this.resolvedActions.set(node, member.declaration);
      if (!isSourceModuleSymbol(member) && member.contract)
        this.resolvedContracts.set(node, member.contract);
      if (!isSourceModuleSymbol(member) && ['env', 'preferences'].includes(member.context ?? ''))
        this.sceneGlobals.add(node);
      return this.moduleType(member);
    }
    if (
      symbol &&
      !isSourceModuleSymbol(symbol) &&
      symbol.context === 'preferences' &&
      this.options.preferences &&
      key &&
      !Object.hasOwn(this.options.preferences, key)
    )
      this.report(
        'preference_name',
        `There is no preference named ${key} in this extension manifest.`,
        node.key,
      );
    {
      const receiver = this.unwrap(this.resolve(object));
      if (key === 'rows' && ['Document', 'DocumentRef'].includes(receiver.name))
        this.noteCall('discover_documents', node);
      const field = memberFields(receiver)[key];
      if (field) return this.resolve(field);
      if (receiver.name === 'List' && node.property) return receiver.args?.[0] ?? anyType;
      if (receiver.name === 'Record' && receiver.args?.[0])
        return type('Optional', this.resolve(receiver.args[0]));
    }
    if ((object.name === 'Number' || object.name === 'Literal') && key === 'percent')
      return type('Percent');
    if (
      (object.name === 'Number' || object.name === 'Literal') &&
      [
        'day',
        'days',
        'hour',
        'hours',
        'minute',
        'minutes',
        'second',
        'seconds',
        'week',
        'weeks',
        'month',
        'months',
        'year',
        'years',
        'workday',
        'workdays',
        'millisecond',
        'milliseconds',
      ].includes(key)
    )
      return type('Duration');
    if (object.name === 'List' && key === 'length') return numberType;
    if (key && object.fields?.[key]) return object.fields[key]!;
    const named = this.unwrap(this.resolve(object));
    if (key && named.fields?.[key]) return named.fields[key]!;
    if (key === 'rows') return type('List', anyType);
    return anyType;
  }

  private call(
    node: Extract<Expression, { kind: 'call' }>,
    expected: ScriptType | undefined,
    scope: Scope,
  ): ScriptType {
    let callable: ScriptType | undefined;
    let args = node.args;
    if (node.method && node.callee?.kind === 'member') {
      const receiver = this.infer(node.callee.object, undefined, scope);
      if (
        receiver.name === 'Module' ||
        receiver.name === 'Component' ||
        receiver.fields?.[node.name]
      ) {
        callable = this.infer(node.callee, undefined, scope);
        args = node.args.slice(1);
      }
    } else if (!node.method) {
      const callee = node.callee ?? {
        kind: 'variable' as const,
        name: node.name,
        from: node.from,
        to: node.from + node.name.length,
        path: node.path,
      };
      callable = this.infer(callee, undefined, scope);
    }
    if (callable) {
      const symbol = callable.moduleExport ? this.graph.symbol(callable.moduleExport) : undefined;
      if (symbol) return this.moduleCall(node, args, this.graph.resolve(symbol), scope);
      if (callable.name === 'Action') {
        const bound = !node.method ? scope.bindings.get(node.name) : undefined;
        if (bound?.storage === 'handler' && this.actions.has(node.name)) {
          const action = this.actions.get(node.name)!;
          this.resolvedActions.set(node, action.declaration);
          this.arguments(args, action.parameters, scope, true);
          return action.output ?? anyType;
        }
        this.arguments(
          args,
          (callable.parameters ?? []).map((value, index) => ({
            name: `input${index + 1}`,
            type: value,
          })),
          scope,
          true,
        );
        return callable.args?.[0] ?? anyType;
      }
      if (callable.name === 'Schema' && args[0]?.value.kind === 'object') {
        const shape = callable.args?.[0] ?? anyType;
        this.expression(args[0].value, shape, scope);
        return shape;
      }
      for (const argument of args) this.infer(argument.value, undefined, scope);
      return this.unknown(node, `${node.name || 'This value'} is not callable.`);
    }
    if (node.method && node.args[0]) {
      let receiver = this.infer(node.args[0].value, undefined, scope);
      receiver = this.collectionType(receiver);
      const signatures = methodSignatures(receiver).filter((entry) => entry.name === node.name);
      this.observeSignatures(node, signatures);
      if (receiver.name === 'Load' && node.name === 'reload') {
        if (scope.mode !== 'handler')
          this.report('load_reload', 'Reload data in a scene action or lifecycle handler.', node);
        if (node.args.length > 1) this.report('argument', 'reload takes no inputs.', node);
        this.effects.add('ui');
        return type('Unit');
      }
      const callback = ['map', 'filter', 'find', 'sort', 'sum', 'some', 'every'].includes(
        node.name,
      );
      if (callback && receiver.name === 'List') {
        const item = this.unwrap(receiver.args?.[0] ?? anyType);
        const local = this.child(scope);
        local.item = item;
        local.bindings.set('index', { type: numberType, mutable: false, kind: 'parameter' });
        local.mapped = node.name === 'map';
        const argument = node.args[1]?.value;
        local.callback = argument;
        let projected = item;
        if (argument) {
          let callbackExpected: ScriptType | undefined;
          if (['filter', 'some', 'every', 'find'].includes(node.name)) callbackExpected = bool;
          projected = this.infer(argument, callbackExpected, local);
          if (projected.name === 'Action') projected = projected.args?.[0] ?? anyType;
        } else if (this.facts) this.observeScope({ from: node.args[0].to, to: node.to }, local);
        if (node.name === 'filter' || node.name === 'sort') return receiver;
        if (node.name === 'find') return type('Optional', item);
        if (node.name === 'sum') return projected.name === 'Unknown' ? numberType : projected;
        if (node.name === 'some' || node.name === 'every') return bool;
        if (node.name === 'map' && argument && this.containsType(projected, ['View'])) {
          const name = argument.kind === 'lambda' ? (argument.parameters[0]?.name ?? '.') : '.';
          const key = ['id', 'key', 'number'].find((field) => item.fields?.[field]);
          let keyExpression: string | undefined;
          if (key) keyExpression = `${name === '.' ? '' : name}.${key}`;
          else if (['Text', 'Number', 'Literal'].includes(item.name)) keyExpression = name;
          this.requireMappedKeys(argument, keyExpression);
        }
        return type('List', projected);
      }
      if (signatures[0]) {
        const supplied = node.args.slice(1);
        let declared = supplied;
        if (node.name === 'update' && ['Document', 'DocumentRef'].includes(receiver.name)) {
          const names = new Set(signatures[0].parameters.map((parameter) => parameter.name));
          declared = supplied.filter((argument) => !argument.name || names.has(argument.name));
          for (const argument of supplied)
            if (argument.name && !names.has(argument.name)) {
              const value = this.infer(argument.value, undefined, scope);
              if (this.containsType(value, ['View', 'Job', 'Action', 'Load']))
                this.report(
                  'view_escape',
                  'Document properties must be serializable values.',
                  argument.value,
                );
            }
        }
        const contract = this.catalogue.get(this.hostName(node.name, true));
        this.arguments(
          declared,
          signatures[0].parameters,
          scope,
          true,
          contract?.since === nativeApiCatalogueVersion,
        );
        this.noteCall(this.hostName(node.name, true), node);
        return this.union(
          signatures.map((signature) => this.schemaOutput(node.args.slice(1), signature, scope)),
          anyType,
        );
      }
      for (const argument of node.args.slice(1)) this.infer(argument.value, undefined, scope);
      if (
        !['Any', 'Unknown'].includes(receiver.name) &&
        this.catalogue.get(this.hostName(node.name, true))?.since === nativeApiCatalogueVersion
      ) {
        this.report(
          'method_receiver',
          `${node.name} is not available on ${this.show(receiver)}.`,
          node.args[0].value,
        );
        return type('Unknown');
      }
      this.noteCall(this.hostName(node.name, true), node);
      if (node.name === 'contains') return bool;
      if (node.name === 'read') return anyType;
      if (node.name === 'get_json' || node.name === 'get_text') return anyType;
      if (node.name === 'round') return receiver.name === 'Money' ? money : numberType;
      return receiver.name === 'List' ? receiver : anyType;
    }
    return this.unknown(node, 'This value is not callable.');
  }

  private moduleCall(
    node: Extract<Expression, { kind: 'call' }>,
    args: Argument[],
    symbol: ModuleSymbol,
    scope: Scope,
  ): ScriptType {
    node.moduleExport = symbol.id;
    if (symbol.kind === 'type') {
      const shape = isSourceModuleSymbol(symbol)
        ? this.graph.annotationType({ name: symbol.name }, symbol.scope)
        : symbol.type;
      if (args.length !== 1 || args[0]?.value.kind !== 'object')
        this.report('argument', 'A record constructor needs one record value.', node);
      if (args[0]) this.expression(args[0].value, this.resolve(shape), scope);
      return this.resolve(shape);
    }
    if (symbol.kind !== 'callable') return this.unknown(node, `${symbol.name} is not callable.`);
    let signatures = [...(symbol.signatures ?? [])];
    if (isSourceModuleSymbol(symbol)) {
      signatures = signatures.map((signature) => ({
        ...signature,
        parameters: signature.parameters.map((parameter) => ({
          ...parameter,
          type: this.graph.annotationType(parameter.type, symbol.scope),
        })),
        output: this.graph.annotationType(signature.output, symbol.scope),
      }));
      const declaration = symbol.declaration;
      if (declaration?.kind === 'action') {
        this.resolvedActions.set(node, declaration);
        if (!declaration.output && !this.inferringActions.has(symbol.id)) {
          const previous = this.currentModule;
          const previousLocals = this.annotationLocals;
          this.currentModule = symbol.scope;
          this.annotationLocals = undefined;
          const output = this.checkAction(
            symbol.id,
            declaration.body,
            declaration.output,
            declaration.parameters,
            this.scope(scope.execution, symbol.scope),
          );
          this.currentModule = previous;
          this.annotationLocals = previousLocals;
          symbol.type = { ...symbol.type, args: [output] };
          if (signatures[0]) signatures = [{ ...signatures[0], output }];
          symbol.signatures = signatures;
        }
      }
    } else if (symbol.contract) {
      const contract = symbol.contract;
      this.resolvedContracts.set(node, contract);
      for (const effect of contract.effects) this.effects.add(effect);
      for (const capability of contract.capabilities) this.capabilities.add(capability);
      for (const failure of contract.failures) this.failures.add(failure);
      if (contract.effects.includes('ui') && scope.execution === 'script')
        this.report('scene_only', 'UI effects require a Scene handler.', node);
      if (symbol.target === 'api' && !this.options.formulaContext)
        this.noteCall('fetch_json', node);
      if (symbol.target === 'api' || symbol.target === 'json')
        this.literalRequest(node, args, symbol);
    }
    this.observeSignatures(node, signatures);
    const signature = signatures[0];
    if (!signature) return symbol.type.args?.[0] ?? anyType;
    // Overloads share names/arity; select by the supplied values before reporting type errors.
    const selected =
      signatures.find((candidate) =>
        args.every((argument, index) => {
          const parameter = argument.name
            ? candidate.parameters.find((entry) => entry.name === argument.name)
            : candidate.parameters[index];
          return (
            !parameter ||
            this.assignable(this.infer(argument.value, undefined, scope), parameter.type)
          );
        }),
      ) ?? signature;
    this.arguments(
      args,
      selected.parameters,
      scope,
      true,
      !isSourceModuleSymbol(symbol) && !!symbol.contract?.since,
    );
    return this.schemaOutput(args, selected, scope);
  }

  private literalRequest(
    node: Extract<Expression, { kind: 'call' }>,
    args: Argument[],
    symbol: import('./types').ModuleExport,
  ) {
    const textOf = (value: Expression): string | undefined => {
      if (value.kind === 'literal' && value.format === 'text' && typeof value.value === 'string')
        return value.value;
      if (value.kind !== 'binary' || value.operator !== '+') return undefined;
      const left = textOf(value.left),
        right = textOf(value.right);
      return left === undefined || right === undefined ? undefined : left + right;
    };
    const parameters = symbol.signatures?.[0]?.parameters ?? [];
    const values: (string | undefined)[] = [];
    let position = 0;
    for (const argument of args) {
      const index = argument.name
        ? parameters.findIndex((parameter) => parameter.name === argument.name)
        : position++;
      values[index] = textOf(argument.value);
    }
    if (!values.length || values[0] === undefined || (args.length > 1 && values[1] === undefined)) {
      this.report('literal_input', `${symbol.name} needs literal text arguments.`, node);
      return;
    }
    try {
      node.request =
        symbol.target === 'api'
          ? formulaAPIRequest(values[0], values[1], node.from)
          : formulaJSONRequest(values[0], values[1], node.from);
      this.apiRequests.set(node.request.key, node.request);
      this.program.apiRequests = [...this.apiRequests.values()];
    } catch (error) {
      this.report(
        'literal_input',
        error instanceof Error ? error.message : 'Invalid literal data input.',
        node,
      );
    }
  }

  private arguments(
    args: Argument[],
    parameters: { name: string; type: ScriptType; optional?: boolean }[],
    scope: Scope,
    checkTypes = false,
    nativeOptional = false,
  ) {
    let positional = 0;
    const seen = new Set<string>();
    for (const argument of args) {
      const parameter = argument.name
        ? parameters.find((item) => item.name === argument.name)
        : parameters[positional++];
      if (argument.name && !parameter && (argument.name !== 'as' || checkTypes))
        this.report('argument', `There's no input named ${argument.name}.`, argument);
      if (checkTypes && !argument.name && !parameter)
        this.report('argument', 'This action has no input for this extra argument.', argument);
      if (parameter) {
        if (checkTypes && seen.has(parameter.name))
          this.report('argument', `Supply ${parameter.name} only once.`, argument);
        seen.add(parameter.name);
      }
      let expected = parameter ? this.resolve(parameter.type) : undefined;
      if (nativeOptional && parameter?.optional && expected) expected = type('Optional', expected);
      if (checkTypes) this.expression(argument.value, expected, scope);
      else this.infer(argument.value, expected, scope);
    }
    for (const parameter of parameters)
      if (!parameter.optional && !seen.has(parameter.name))
        this.report('argument', `Supply ${parameter.name}.`, args[0] ?? { from: 0, to: 0 });
  }

  private unsafeRetry(block: Block) {
    const actions = new Set<ActionDeclaration>();
    const visit = (node: Expression) => {
      if (node.kind === 'call') {
        const action = this.resolvedActions.get(node);
        if (action && !actions.has(action)) {
          actions.add(action);
          for (const parameter of action.parameters)
            if (parameter.default) visit(parameter.default);
          for (const expression of blockExpressions(action.body)) visit(expression);
        }
        const contract = this.resolvedContracts.get(node);
        if (
          !action &&
          contract &&
          (contract.effects.includes('irreversible') ||
            (contract.retry === 'never' && contract.effects.some((effect) => effect !== 'pure')))
        )
          this.report(
            'retry_unsafe',
            'retry repeats everything inside it, but this step changes another service or cannot be repeated safely. Move it out of the retry block.',
            node,
          );
      }
      for (const child of expressionChildren(node)) visit(child);
    };
    for (const expression of blockExpressions(block)) visit(expression);
  }

  private pure(node: Expression): boolean {
    const summary = this.summary([node], false);
    return [...summary.effects].every((effect) => effect === 'pure') && summary.jobs.length === 0;
  }

  private hostName(name: string, method: boolean): string {
    return hostCallName(name, method);
  }

  private optionalUse(value: ScriptType, node: Expression) {
    const nullable =
      value.name === 'Union' && value.args?.some((item) => ['Null', 'Empty'].includes(item.name));
    if (value.name !== 'Optional' && !nullable) return;
    this.report(
      'maybe_empty',
      `${this.show(value)} may be empty. Check it first with is set, or give it a default with ??.`,
      node,
    );
  }

  private proven(node: Expression, negated: boolean): Map<string, ScriptType> {
    const names = new Map<string, ScriptType>();
    if (node.kind === 'is' && node.value.kind === 'variable') {
      const binding = node.value.name;
      if (typeof node.test === 'object') {
        if (node.negated === negated) names.set(binding, this.resolve(node.test));
        return names;
      }
      const set =
        node.test === 'set' ? !node.negated : node.test === 'empty' ? node.negated : false;
      if (negated ? !set : set) names.set(binding, anyType);
    }
    if (node.kind === 'binary' && node.operator === 'and' && !negated) {
      for (const [name, value] of this.proven(node.left, false)) names.set(name, value);
      for (const [name, value] of this.proven(node.right, false)) names.set(name, value);
    }
    return names;
  }

  private resolve(value: ScriptType): ScriptType {
    const linked = this.graph.annotationType(
      value,
      this.currentModule,
      new Set(),
      this.annotationLocals,
    );
    if (!this.facts) return resolveType(linked, this.types);
    try {
      return resolveType(linked, this.types);
    } catch {
      // An unfinished or cyclic alias must not remove the rest of the document's scope.
      return type('Unknown');
    }
  }

  private unwrap(value: ScriptType): ScriptType {
    if (value.name === 'Optional') return value.args?.[0] ?? anyType;
    if (value.name !== 'Union') return value;
    const args = value.args?.filter((item) => !['Null', 'Empty'].includes(item.name)) ?? [];
    if (args.length === 1) return args[0]!;
    if (args.length === value.args?.length) return value;
    return { ...value, args };
  }

  private collectionType(value: ScriptType): ScriptType {
    const resolved = this.unwrap(this.resolve(value));
    if (resolved.name !== 'Union' || !resolved.args?.length) return resolved;
    const variants = resolved.args.map((item) => this.unwrap(item));
    if (!variants.every((item) => item.name === 'List')) return resolved;
    return type(
      'List',
      this.union(
        variants.map((item) => item.args?.[0] ?? anyType),
        anyType,
      ),
    );
  }

  private assignable(actual: ScriptType, expected: ScriptType): boolean {
    const from = this.resolve(actual);
    const to = this.resolve(expected);
    if (from.name === to.name && from.name.startsWith('file:')) return true;
    if (
      from.name === 'Unknown' ||
      from.name === 'Any' ||
      to.name === 'Any' ||
      to.name === 'Unknown' ||
      from.name === 'Never'
    )
      return true;
    if (from.name === 'Union') return (from.args ?? []).every((item) => this.assignable(item, to));
    if (to.name === 'Optional') {
      if (from.name === 'Empty' || from.name === 'Null') return true;
      return this.assignable(this.unwrap(from), to.args?.[0] ?? anyType);
    }
    if (to.name === 'Union') return (to.args ?? []).some((item) => this.assignable(from, item));
    if (from.name === 'Empty' || from.name === 'Null')
      return to.name === 'Empty' || to.name === 'Null';
    if (from.name === 'Action' && to.name === 'Action') return this.actionAssignable(from, to);
    if (from.name === 'View' && to.name === 'View')
      return (
        !to.args?.length ||
        !!from.args?.every((tag) => to.args!.some((allowed) => allowed.name === tag.name))
      );
    if (to.name === 'Literal') return from.literal === to.literal;
    if (from.name === 'Literal') {
      const primitive =
        typeof from.literal === 'string'
          ? text
          : typeof from.literal === 'boolean'
            ? bool
            : numberType;
      return this.assignable(primitive, to);
    }
    if (from.name === 'Number' && to.name === 'Money') return true;
    if (from.name === 'Percent' && to.name === 'Percentage') return true;
    if (from.name === 'Document' && to.name === 'DocumentRef') return true;
    if (from.name === 'DocumentRef' && to.name === 'Document') return true;
    if (to.name === 'Text' && ['URL', 'Email', 'PhoneNumber', 'TimeZone'].includes(from.name))
      return true;
    if (from.name === 'List' && to.name === 'List')
      return this.assignable(from.args?.[0] ?? anyType, to.args?.[0] ?? anyType);
    if (from.name === to.name && ['Job', 'Load'].includes(from.name))
      return this.assignable(from.args?.[0] ?? anyType, to.args?.[0] ?? anyType);
    if (from.fields && from.fields === to.fields) return true;
    if (to.name === 'Record' && to.args?.[0]) {
      if (from.fields)
        return Object.values(from.fields).every((field) => this.assignable(field, to.args![0]!));
      if (from.name !== 'Record') return false;
      return !from.args?.[0] || this.assignable(from.args[0], to.args[0]);
    }
    if (to.fields && from.fields) {
      const comparing =
        this.comparingFields.get(from.fields) ?? new Set<Record<string, ScriptType>>();
      if (comparing.has(to.fields)) return true;
      this.comparingFields.set(from.fields, comparing);
      comparing.add(to.fields);
      try {
        return Object.entries(to.fields).every(([key, field]) => {
          const value = from.fields?.[key];
          return value ? this.assignable(value, field) : this.resolve(field).name === 'Optional';
        });
      } finally {
        comparing.delete(to.fields);
      }
    }
    if (to.fields && (from.name === 'Record' || from.name === to.name)) return true;
    return from.name === to.name;
  }

  private callableSignatures(
    value: ScriptType,
    declaration?: ActionDeclaration,
  ): readonly ModuleSignature[] {
    const symbol = value.moduleExport ? this.graph.symbol(value.moduleExport) : undefined;
    if (symbol?.signatures?.length) {
      if (!isSourceModuleSymbol(symbol)) return symbol.signatures;
      return symbol.signatures.map((signature) => ({
        ...signature,
        parameters: signature.parameters.map((parameter) => ({
          ...parameter,
          type: this.graph.annotationType(parameter.type, symbol.scope),
        })),
        output: this.graph.annotationType(signature.output, symbol.scope),
      }));
    }
    if (declaration)
      return [
        {
          name: declaration.name,
          description: 'Declared action.',
          parameters: declaration.parameters.map((parameter) => ({
            name: parameter.name,
            type: this.resolve(parameter.type),
            optional: !!parameter.default || this.resolve(parameter.type).name === 'Optional',
          })),
          output: value.args?.[0] ?? anyType,
        },
      ];
    return [
      {
        name: '',
        description: 'Action type.',
        output: value.args?.[0] ?? anyType,
        parameters: (value.parameters ?? []).map((parameter, index) => ({
          name: `input${index + 1}`,
          type: parameter,
        })),
      },
    ];
  }

  private actionAssignable(
    actual: ScriptType,
    expected: ScriptType,
    declaration?: ActionDeclaration,
  ): boolean {
    if (!actual.parameters || !expected.parameters) return true;
    const required = (signature: ModuleSignature) =>
      signature.parameters.reduce(
        (count, parameter, index) => (parameter.optional ? count : index + 1),
        0,
      );
    const candidates = this.callableSignatures(actual, declaration);
    return this.callableSignatures(expected).every((target) =>
      candidates.some((candidate) => {
        if (required(candidate) > required(target)) return false;
        for (
          let index = 0;
          index < Math.min(candidate.parameters.length, target.parameters.length);
          index++
        )
          if (!this.assignable(target.parameters[index]!.type, candidate.parameters[index]!.type))
            return false;
        return target.output.name === 'Unit' || this.assignable(candidate.output, target.output);
      }),
    );
  }

  private union(values: ScriptType[], fallback: ScriptType): ScriptType {
    const variants: ScriptType[] = [];
    for (const inferred of values) {
      const value = { ...inferred };
      if (value.name !== 'Literal') delete value.literal;
      if (
        variants.some(
          (variant) =>
            (variant.literal === undefined || variant.literal === value.literal) &&
            this.assignable(value, variant),
        )
      )
        continue;
      variants.push(value);
    }
    return variants.length > 1 ? { name: 'Union', args: variants } : (variants[0] ?? fallback);
  }

  private show(value: ScriptType): string {
    if (value.name === 'Optional') return `${this.show(value.args?.[0] ?? anyType)}?`;
    if (value.name === 'List') return `List<${this.show(value.args?.[0] ?? anyType)}>`;
    if (value.name === 'Union')
      return (value.args ?? []).map((item) => this.show(item)).join(' | ');
    if (value.name === 'Literal') return JSON.stringify(value.literal);
    if (value.name === 'Empty') return 'empty';
    return value.name;
  }

  private preferenceType(value: ScriptType): boolean {
    const symbol = value.moduleExport ? this.graph.symbol(value.moduleExport) : undefined;
    if (!symbol) return false;
    const resolved = this.graph.resolve(symbol);
    return !isSourceModuleSymbol(resolved) && resolved.context === 'preferences';
  }

  private preferencePlace(target: Expression, scope: Scope): boolean {
    let node = target;
    while (node.kind === 'member') {
      const owner = this.infer(node.object, undefined, scope);
      if (this.preferenceType(owner)) return true;
      const symbol = owner.moduleExport ? this.graph.symbol(owner.moduleExport) : undefined;
      if (
        symbol &&
        !isSourceModuleSymbol(symbol) &&
        node.key.kind === 'literal' &&
        typeof node.key.value === 'string'
      ) {
        const member = this.graph.member(symbol, node.key.value);
        if (member && !isSourceModuleSymbol(member) && member.context === 'preferences')
          return true;
      }
      node = node.object;
    }
    return false;
  }

  private moduleType(symbol: ModuleSymbol, binding?: ScriptType): ScriptType {
    const resolved = this.graph.resolve(symbol);
    const value = this.graph.type(resolved);
    if (!isSourceModuleSymbol(resolved) && resolved.context === 'preferences') {
      const fields = this.options.preferences ?? binding?.fields;
      if (fields) return { ...value, fields: { ...fields } };
    }
    return value;
  }

  private scope(execution: Scope['execution'] = 'script', module = this.graph.entry): Scope {
    const bindings = new Map<string, Binding>();
    if (module.outer)
      for (const [name, binding] of this.scope(execution, module.outer).bindings)
        bindings.set(name, binding);
    for (const [name, symbol] of module.bindings) {
      const value = this.moduleType(symbol);
      bindings.set(name, { type: value, mutable: !!symbol.initializer, origin: symbol.range });
    }
    return { bindings, inLoop: false, execution, module };
  }
  private snapshot(range: SourceRange, scope: Scope): ScopeFact {
    return {
      from: range.from,
      to: range.to,
      path: range.path ?? scope.module.path,
      bindings: new Map(scope.bindings),
      item: scope.item,
      inLoop: scope.inLoop,
      output: scope.output,
      scene: scope.scene,
      mode: scope.mode,
      execution: scope.execution,
      ...(this.recovering ? { recovered: true } : {}),
    };
  }
  private observeScope(range: SourceRange, scope: Scope) {
    if (this.facts) this.facts.scopes.push(this.snapshot(range, scope));
  }
  private observeSignatures(node: Expression, signatures: CallableSignature[]) {
    const fact = this.facts?.expressions.get(node);
    if (fact) fact.signatures = signatures;
  }
  private schemaOutput(args: Argument[], signature: CallableSignature, scope: Scope): ScriptType {
    if (!signature.schemaOutput) return signature.output;
    let positional = 0;
    const argument = args.find((argument) => {
      const name = argument.name ?? signature.parameters[positional++]?.name;
      return name === 'schema' || name === 'as';
    });
    if (!argument) return signature.output;
    const descriptor =
      this.facts?.expressions.get(argument.value)?.type ??
      this.infer(argument.value, undefined, scope);
    if (descriptor?.name !== 'Schema' || !descriptor.args?.[0]) return signature.output;
    const resolved = this.resolve(descriptor.args[0]);
    if (signature.schemaOutput === 'list') return type('List', resolved);
    if (signature.schemaOutput === 'properties') {
      const output = this.resolve(signature.output);
      return { ...output, fields: { ...output.fields, properties: resolved } };
    }
    if (signature.schemaOutput === 'page_properties') {
      const output = this.resolve(signature.output);
      const row = this.resolve(type('DocumentSummary'));
      return {
        ...output,
        fields: {
          ...output.fields,
          items: type('List', { ...row, fields: { ...row.fields, properties: resolved } }),
        },
      };
    }
    return resolved;
  }
  private child(scope: Scope, narrowed?: Map<string, ScriptType>): Scope {
    const bindings = new Map(scope.bindings);
    if (narrowed) {
      for (const [name, narrowedType] of narrowed) {
        const current = bindings.get(name);
        if (current) {
          const value = narrowedType.name === 'Any' ? this.unwrap(current.type) : narrowedType;
          bindings.set(name, { ...current, type: value });
        }
      }
    }
    return { ...scope, bindings };
  }
  private unknown(range: SourceRange, message: string): ScriptType {
    this.report('unknown', message, range);
    return type('Unknown');
  }
  private report(code: string, message: string, range: SourceRange, fix?: string) {
    if (this.recovering) return;
    const path = range.path ?? this.currentModule.path;
    const source = this.graph.sources.files[path] ?? this.program.source;
    const item = diagnostic(source, code, message, { ...range, path });
    if (fix) item.fix = fix;
    if (
      !this.diagnostics.some(
        (existing) =>
          existing.code === code &&
          existing.path === item.path &&
          existing.from === item.from &&
          existing.message === message,
      )
    )
      this.diagnostics.push(item);
  }
  private noteCall(name: string, node: Expression) {
    const contract = this.catalogue.get(name);
    if (!contract) return;
    this.resolvedContracts.set(node, contract);
    for (const effect of contract.effects)
      if (!pure.has(effect) || effect === 'pure') this.effects.add(effect);
    for (const capability of contract.capabilities) this.capabilities.add(capability);
  }
}
