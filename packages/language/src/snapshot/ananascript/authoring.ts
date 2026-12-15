import { formulaAPIRequest, formulaJSONRequest, type FormulaAPIRequest } from '../formulas-api';
import { FormulaError } from '../formulas-types';
import { formulaOwn } from '../formulas-values';
import type { FormulaReference } from '../formulas-types';
import { declarationDescriptors, programExpressions, walkExpression } from './ast';
import { diagnostic, ScriptError } from './errors';
import { getModuleExport } from './modules';
import {
  isSourceModuleSymbol,
  ScriptModuleGraph,
  type ModuleScope,
  type ModuleSymbol,
  type SourceModuleSymbol,
} from './module-linking';
import { parseScript } from './parser';
import { evaluateStandardLibrary } from './stdlib';
import { binary, construct, ScriptBudget, semanticMember, unary } from './values';
import type {
  Argument,
  Declaration,
  Expression,
  ModuleExport,
  ScriptSourceInput,
  ScriptProgram,
  ScriptType,
  Parameter,
  ScriptValue,
  SourceRange,
  TriggerInfo,
} from './types';

export interface SceneCommandInfo extends SourceRange {
  scene: string;
  name: string;
  parameters: Parameter[];
  config: Record<string, ScriptValue>;
}

type CallExpression = Extract<Expression, { kind: 'call' }>;

/** The editable entry file of a source; other files remain available for import analysis. */
export function entrySource(input: ScriptSourceInput): string {
  return typeof input === 'string' ? input : (input.files[input.entry] ?? '');
}

/** Replaces only the entry file, preserving every imported file. */
export function withEntrySource(input: ScriptSourceInput, text: string): ScriptSourceInput {
  return typeof input === 'string'
    ? text
    : { entry: input.entry, files: { ...input.files, [input.entry]: text } };
}

const programInput = (source: ScriptSourceInput | ScriptProgram) =>
  typeof source === 'object' && 'kind' in source ? source : parseScript(source);

const graphs = new WeakMap<ScriptProgram, ScriptModuleGraph | null>();
/** The engine's prelinked graph, shared by every static authoring query over one program. */
export function scriptModuleGraph(program: ScriptProgram): ScriptModuleGraph | undefined {
  if (!graphs.has(program)) {
    let graph: ScriptModuleGraph | null = null;
    try {
      graph = new ScriptModuleGraph(program);
    } catch {
      // Duplicate or missing modules are reported by the analyzer.
    }
    graphs.set(program, graph);
  }
  return graphs.get(program) ?? undefined;
}

/** Reuses an analyzed graph so static queries share the analyzer's exact identities. */
export function adoptModuleGraph(graph: ScriptModuleGraph): ScriptModuleGraph {
  graphs.set(graph.program, graph);
  return graph;
}

/** Resolves an expression to its imported or declared identity, following aliases and destructuring. */
export function resolveSymbol(
  program: ScriptProgram,
  node: Expression,
  scope?: ModuleScope,
): ModuleSymbol | undefined {
  const graph = scriptModuleGraph(program);
  if (!graph) return;
  try {
    return graph.expression(node, scope ?? graph.entry);
  } catch {
    return undefined;
  }
}

/** A call's semantic target. Authored spelling is never consulted when no binding resolves. */
export function resolveCallee(
  program: ScriptProgram,
  node: CallExpression,
  scope?: ModuleScope,
): ModuleSymbol | undefined {
  const graph = scriptModuleGraph(program);
  const known = node.moduleExport
    ? (graph?.symbol(node.moduleExport) ?? getModuleExport(node.moduleExport))
    : undefined;
  if (known) return known;
  const callee: Expression | undefined =
    node.callee ??
    (node.method
      ? undefined
      : { kind: 'variable', name: node.name, from: node.from, to: node.from + node.name.length });
  return callee ? resolveSymbol(program, callee, scope) : undefined;
}

/** The built-in callable a call resolves to, if any. */
export function builtinCallee(
  program: ScriptProgram,
  node: CallExpression,
  scope?: ModuleScope,
): ModuleExport | undefined {
  const symbol = resolveCallee(program, node, scope);
  return symbol && !isSourceModuleSymbol(symbol) && symbol.kind === 'callable' ? symbol : undefined;
}

/** The user declaration a call resolves to, across files and aliases. */
export function declaredCallee(
  program: ScriptProgram,
  node: CallExpression,
  scope?: ModuleScope,
): Declaration | undefined {
  const symbol = resolveCallee(program, node, scope);
  return symbol && isSourceModuleSymbol(symbol) ? symbol.declaration : undefined;
}

/** Call arguments without a member call's receiver. */
export const callArguments = (node: CallExpression, symbol?: ModuleSymbol): Argument[] =>
  node.method && symbol ? node.args.slice(1) : node.args;

/** Uses manifest type names directly; optional preferences without defaults can be absent. */
export function scenePreferenceTypes(
  preferences: readonly { name: string; type: string; required?: boolean; default?: unknown }[],
): Record<string, ScriptType> {
  return Object.fromEntries(
    preferences.map((preference): [string, ScriptType] => {
      const value: ScriptType = { name: preference.type };
      const available = preference.required || preference.default !== undefined;
      const field: ScriptType = available ? value : { name: 'Optional', args: [value] };
      return [preference.name, field];
    }),
  );
}

/** Command discovery reads declarations only. It never evaluates a scene or calls a host. */
export function extractSceneCommands(
  source: ScriptSourceInput | ScriptProgram,
): SceneCommandInfo[] {
  const program = programInput(source);
  const commands: SceneCommandInfo[] = [];
  for (const declaration of program.declarations) {
    if (declaration.kind !== 'scene' || !declaration.trigger) continue;
    const trigger = triggerCall(program, declaration.trigger.source);
    if (trigger.name !== 'command') continue;
    const config = staticArguments(trigger.args, program, ['name', 'inputs']);
    if (typeof config.name !== 'string')
      throw new ScriptError([
        diagnostic(
          program.source,
          'scene_command',
          'A scene command needs a fixed Text name.',
          declaration.trigger,
        ),
      ]);
    commands.push({
      scene: declaration.name,
      name: config.name,
      parameters: declaration.parameters,
      config,
      from: declaration.trigger.from,
      to: declaration.trigger.to,
    });
  }
  return commands;
}

/** Keyed by canonical broker target, never by the authored alias. */
const referenceTags: Record<string, string> = {
  document: 'page',
  workspace: 'workspace',
  teamspace: 'teamspace',
  connection: 'connection',
  grant: 'grant',
  automation_identity: 'automation_identity',
  person: 'person',
};
const constructors = new Set([
  'Number',
  'Integer',
  'Decimal',
  'Money',
  'Percentage',
  'Date',
  'DateTime',
  'Duration',
  'Email',
  'PhoneNumber',
  'URL',
  'Currency',
  'TimeZone',
  'Address',
  'Text',
]);
const unavailable = (node: Expression): never => {
  throw new FormulaError(
    'Trigger and activation configuration must use static values, imported constructors and declaration descriptors.',
    node.from,
  );
};

/**
 * Declaration descriptors carry graph identity. Entry declarations keep their plain name; imported
 * ones are named by qualified symbol ID, never by an ambient raw name.
 */
function sourceDescriptor(
  program: ScriptProgram,
  symbol: SourceModuleSymbol,
): ScriptValue | undefined {
  const declaration = symbol.declaration;
  const graph = scriptModuleGraph(program);
  if (!declaration || !graph) return;
  const entry = symbol.scope === graph.entry;
  const name = entry ? symbol.name : symbol.id;
  if (declaration.kind === 'thing' && !entry) {
    const shape = graph.annotationType({ name: symbol.name }, symbol.scope);
    return {
      $type: 'schema',
      name,
      fields: shape.fields ?? {},
      definitions: {},
      moduleExport: symbol.id,
    } as unknown as ScriptValue;
  }
  const container = symbol.scope.container as ScriptProgram;
  const descriptor = declarationDescriptors(container, declaration.name).get(declaration.name);
  if (!descriptor || typeof descriptor !== 'object' || Array.isArray(descriptor)) return;
  return { ...descriptor, name, moduleExport: symbol.id } as ScriptValue;
}

function symbolValue(
  program: ScriptProgram,
  symbol: ModuleSymbol | undefined,
): ScriptValue | undefined {
  if (!symbol) return;
  if (isSourceModuleSymbol(symbol)) return sourceDescriptor(program, symbol);
  if (symbol.context === 'caller') return { $type: 'caller' };
  if (symbol.kind === 'type')
    return {
      $type: 'schema',
      name: symbol.target ?? symbol.name,
      fields: symbol.type.fields ?? {},
      definitions: {},
      moduleExport: symbol.id,
    } as unknown as ScriptValue;
  if (symbol.kind === 'value' && symbol.value !== undefined) return symbol.value;
}

function staticCall(
  node: CallExpression,
  program: ScriptProgram,
  budget: ScriptBudget,
  scope?: ModuleScope,
): ScriptValue {
  const callee = builtinCallee(program, node, scope);
  if (!callee) return unavailable(node);
  const target = callee.target ?? callee.name;
  const supplied = callArguments(node, callee);
  if (callee.contract?.trigger)
    return {
      $type: 'event_source',
      name: target,
      config: staticArguments(
        supplied,
        program,
        callee.contract.parameters.map((parameter) => parameter.name),
        scope,
      ),
    };
  const args = supplied.map((argument) => staticValue(argument.value, program, budget, scope));
  if (Object.hasOwn(referenceTags, target) && args.length === 1 && typeof args[0] === 'string')
    return { $type: referenceTags[target]!, id: args[0] };
  if (constructors.has(target)) return construct(target, args, budget);
  if (callee.contract?.effects.every((effect) => effect === 'pure')) {
    const result = evaluateStandardLibrary(target, args, budget);
    if (result) return result.value;
  }
  return unavailable(node);
}

/** Trigger configuration is static inert data, never a preview that can perform host I/O. */
export function staticValue(
  node: Expression,
  program: ScriptProgram,
  budget = new ScriptBudget({}),
  scope?: ModuleScope,
): ScriptValue {
  budget.use();
  if (node.kind === 'literal') {
    if (node.format === 'number') {
      const spelling = String(node.value);
      const numeric = Number(spelling);
      if (Number.isFinite(numeric) && spelling.length < 16 && !/[eE]/.test(spelling))
        return numeric;
      return { $type: 'Number', value: spelling };
    }
    if (node.format === 'time') return { $type: 'Time', value: String(node.value) };
    if (node.format === 'empty') return null;
    return node.value;
  }
  if (node.kind === 'array') {
    budget.list(node.items.length);
    return node.items.map((item) => staticValue(item, program, budget, scope));
  }
  if (node.kind === 'object')
    return Object.fromEntries(
      node.entries.map((entry) => [entry.key, staticValue(entry.value, program, budget, scope)]),
    );
  if (node.kind === 'variable' || node.kind === 'member') {
    const value = symbolValue(program, resolveSymbol(program, node, scope));
    if (value !== undefined) return value;
  }
  if (node.kind === 'member' && node.key.kind === 'literal' && typeof node.key.value === 'string') {
    const value = staticValue(node.object, program, budget, scope);
    const semantic = semanticMember(value, node.key.value);
    if (semantic !== undefined) return semantic;
    if (value !== null && typeof value === 'object')
      return formulaOwn(value, node.key.value) ?? null;
  }
  if (node.kind === 'unary')
    return unary(node.operator, staticValue(node.value, program, budget, scope), budget);
  if (node.kind === 'binary')
    return binary(
      node.operator,
      staticValue(node.left, program, budget, scope),
      staticValue(node.right, program, budget, scope),
      budget,
    );
  if (node.kind === 'call') return staticCall(node, program, budget, scope);
  return unavailable(node);
}

export function staticArguments(
  args: Argument[],
  program: ScriptProgram,
  parameters: string[] = [],
  scope?: ModuleScope,
): Record<string, ScriptValue> {
  const result: Record<string, ScriptValue> = Object.create(null);
  let positional = 0;
  for (const argument of args) {
    const name = argument.name ?? parameters[positional++];
    if (!name) throw new FormulaError('This configuration needs named arguments.', argument.from);
    if (Object.hasOwn(result, name))
      throw new FormulaError(`The option ${name} is supplied more than once.`, argument.from);
    result[name] = staticValue(argument.value, program, undefined, scope);
  }
  return result;
}

export function extractTriggers(source: ScriptSourceInput | ScriptProgram): TriggerInfo[] {
  const program = programInput(source);
  const graph = scriptModuleGraph(program);
  return program.declarations.flatMap((declaration) => {
    if (declaration.kind !== 'automation') return [];
    const scope = graph?.declarations.get(declaration);
    const expression = declaration.trigger.source;
    const { name, args, contract } = triggerCall(program, expression, scope);
    let config: Record<string, ScriptValue> | undefined;
    let activationConfig: Record<string, ScriptValue> | undefined;
    try {
      config = staticArguments(
        args,
        program,
        contract?.parameters.map((parameter) => parameter.name),
        scope,
      );
      if (config && name === 'webhook' && config.schema === undefined && config.body !== undefined)
        config.schema = config.body;
      activationConfig = staticArguments(declaration.activation ?? [], program, [], scope);
    } catch (error) {
      if (!(error instanceof FormulaError)) throw error;
      // The analyzer reports the source diagnostic; the editor still gets lossless ranges.
    }
    return [
      {
        ...declaration.trigger,
        automation: declaration.name,
        name,
        source: expression,
        arguments: args,
        activation: declaration.activation ?? [],
        activationRange: declaration.activationRange,
        bodyRange: { from: declaration.body.from, to: declaration.body.to },
        config,
        activationConfig,
      },
    ];
  });
}

function apiRequest(target: string, args: Argument[]): FormulaAPIRequest | undefined {
  const values = args.map((argument) =>
    argument.value.kind === 'literal' && typeof argument.value.value === 'string'
      ? argument.value.value
      : undefined,
  );
  if (!values.length || values.length > 2 || values.some((value) => value === undefined)) return;
  try {
    return target === 'api'
      ? formulaAPIRequest(values[0]!, values[1])
      : formulaJSONRequest(values[0]!, values[1]);
  } catch {
    return undefined; // The parser and analyzer report invalid literal inputs.
  }
}

/** References and preloaded inputs across every file, keyed by resolved import identity. */
export function formulaDependencies(source: ScriptSourceInput | ScriptProgram) {
  const program = programInput(source);
  const graph = scriptModuleGraph(program);
  const references: FormulaReference[] = [];
  const requests = new Map(program.apiRequests.map((request) => [request.key, request]));
  const files = graph ? [...graph.files.values()] : [undefined];
  for (const scope of files) {
    const file = (scope?.container as ScriptProgram | undefined) ?? program;
    for (const root of programExpressions(file))
      walkExpression(root, (node) => {
        if (node.kind === 'reference') references.push(node.reference);
        if (node.kind !== 'call') return;
        const callee = builtinCallee(program, node, scope);
        const target = callee?.target;
        if (target !== 'api' && target !== 'json') return;
        const request = apiRequest(target, callArguments(node, callee));
        if (request) requests.set(request.key, request);
      });
  }
  return { references, apiRequests: [...requests.values()] };
}

export interface SourceEdit extends SourceRange {
  text: string;
}
export function applySourceEdits(source: string, edits: SourceEdit[]): string {
  let end = 0;
  const parts: string[] = [];
  for (const edit of [...edits].sort((a, b) => a.from - b.from)) {
    if (
      !Number.isInteger(edit.from) ||
      !Number.isInteger(edit.to) ||
      edit.from < end ||
      edit.to < edit.from ||
      edit.to > source.length
    )
      throw new Error('Source edits overlap or fall outside the source.');
    parts.push(source.slice(end, edit.from), edit.text);
    end = edit.to;
  }
  return parts.join('') + source.slice(end);
}
export interface TriggerEdit {
  expression?: string;
  binding?: string | null;
  activation?: string | null;
}
const resourceEvents = new Set(['document', 'workspace', 'teamspace']);
/** Lowers a trigger by resolved identity, including `documents.document(id).created`. */
function triggerCall(
  program: ScriptProgram,
  expression: Expression,
  scope?: ModuleScope,
): { name: string; args: Argument[]; contract?: ModuleExport['contract'] } {
  if (expression.kind === 'call') {
    const callee = builtinCallee(program, expression, scope);
    if (callee?.contract?.trigger)
      return {
        name: callee.target ?? callee.name,
        args: callArguments(expression, callee),
        contract: callee.contract,
      };
    return { name: '', args: [] };
  }
  if (
    expression.kind === 'member' &&
    expression.key.kind === 'literal' &&
    typeof expression.key.value === 'string' &&
    expression.object.kind === 'call'
  ) {
    const resource = builtinCallee(program, expression.object, scope)?.target;
    if (!resource || !resourceEvents.has(resource)) return { name: '', args: [] };
    const name = `events.${resource}.${expression.key.value}`;
    const event = getModuleExport(`core.triggers.${name}`);
    return {
      name,
      args: [
        {
          name: resource,
          value: expression.object,
          from: expression.object.from,
          to: expression.object.to,
        },
      ],
      contract: event?.contract,
    };
  }
  return { name: '', args: [] };
}

/** Edits the entry file; imported files only provide resolution and validation context. */
export function editTrigger(
  input: ScriptSourceInput,
  automationName: string,
  edit: TriggerEdit,
): string {
  const source = entrySource(input);
  const program = parseScript(input);
  const declaration = program.declarations.find(
    (item) => (item.kind === 'automation' || item.kind === 'scene') && item.name === automationName,
  );
  if (
    !declaration ||
    (declaration.kind !== 'automation' && declaration.kind !== 'scene') ||
    !declaration.trigger
  )
    throw new ScriptError([
      diagnostic(source, 'automation', `Unknown automation "${automationName}".`),
    ]);
  const edits: SourceEdit[] = [];
  if (edit.expression !== undefined)
    edits.push({ ...declaration.trigger.source, text: edit.expression });
  if (edit.binding !== undefined && edit.binding !== null)
    throw new Error('The event is named event. Triggers no longer use => bindings.');
  if (edit.activation !== undefined) {
    if (declaration.kind === 'scene')
      throw new Error(
        'Scenes run as the caller. Configure installation permissions outside the source.',
      );
    const text = edit.activation === null ? '' : `with activation(${edit.activation}) `;
    if (declaration.activationRange)
      edits.push({ ...declaration.activationRange, text: text.trim() });
    else {
      const on = source.lastIndexOf('on', declaration.trigger.source.from);
      edits.push({
        from: on < 0 ? declaration.trigger.source.from : on,
        to: on < 0 ? declaration.trigger.source.from : on,
        text,
      });
    }
  }
  const result = applySourceEdits(source, edits);
  parseScript(withEntrySource(input, result));
  return result;
}
