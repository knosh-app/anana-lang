import {
  analyzeScript,
  analyzeScriptForAuthoring,
  type ExpressionFact,
  type ScopeFact,
  type SemanticFacts,
} from './analyzer';
import { resolveType, typeText } from './ast';
import {
  entrySource,
  scriptModuleGraph,
  adoptModuleGraph,
} from './authoring';
import { type } from './catalogue';
import { builtinModuleSpecifiers, getBuiltinModule } from './modules';
import {
  intrinsicAnnotationTypes,
  isSourceModuleSymbol,
  type ModuleSymbol,
  type ScriptModuleGraph,
} from './module-linking';
import {
  parseScriptForAuthoring,
  locateSource,
  scriptKeywords,
  type ScriptToken,
} from './parser';
import { memberFields, methodSignatures, type CallableSignature } from './signatures';
import { sceneCatalogue } from './scene-catalogue';
import { normalizeScriptSource } from './source-set';
import type {
  AnalysisOptions,
  Diagnostic,
  Expression,
  HostParameter,
  ScriptProgram,
  ScriptSourceInput,
  ScriptSourceSet,
  ScriptType,
  SourceRange,
  Step,
} from './types';

export type ScriptCompletionKind =
  | 'variable'
  | 'parameter'
  | 'field'
  | 'function'
  | 'method'
  | 'keyword'
  | 'constant'
  | 'type'
  | 'module';
export interface ScriptCompletion {
  label: string;
  kind: ScriptCompletionKind;
  detail: string;
  documentation?: string;
  insertText: string;
  insertTextFormat: 'plain' | 'snippet';
  range: SourceRange;
  sortText?: string;
}
export interface ScriptHover {
  range: SourceRange;
  contents: string[];
}
export interface ScriptSignatureHelp {
  range: SourceRange;
  signatures: {
    label: string;
    documentation?: string;
    parameters: { label: string; documentation?: string }[];
  }[];
  activeSignature: number;
  activeParameter: number;
}
export interface ScriptDocument {
  readonly program: ScriptProgram;
  readonly facts: SemanticFacts;
  readonly parsed: ReturnType<typeof parseScriptForAuthoring>;
  diagnostics: Diagnostic[];
  completionAt(offset: number): ScriptCompletion[];
  hoverAt(offset: number): ScriptHover | undefined;
  signatureHelpAt(offset: number): ScriptSignatureHelp | undefined;
}

const any = type('Any');
// Clock, web and context values are module exports (std.data, std.net, core.context), not constants.
const constants: Record<string, ScriptType> = {
  true: type('Boolean'),
  false: type('Boolean'),
  empty: type('Empty'),
};
// The engine's intrinsic annotation vocabulary; native host types need a core.types import.
const builtinTypes = [...intrinsicAnnotationTypes];
const keywordDocumentation: Record<string, string> = {
  type: 'Declare a record shape or a type alias.',
  action: 'Declare a reusable action with typed inputs and an optional result type.',
  automation: 'Declare a triggered automation.',
  on: 'Introduce an automation trigger.',
  where: 'Check a pure condition before an automation starts.',
  let: 'Declare a mutable local value.',
  if: 'Choose a block using a Boolean condition.',
  else: 'Choose this block when the condition is false.',
  for: 'Run a block for each item in a list.',
  in: 'Specify the list for a for loop.',
  repeat: 'Repeat a block a bounded number of times.',
  try: 'Handle ordinary failures with a catch block.',
  catch: 'Handle an ordinary failure.',
  retry: 'Retry eligible transient failures in a safe block.',
  wait: 'Wait for a Job in a scene, or durably suspend an automation.',
  until: 'Specify the time to resume an automation.',
  all: 'Wait for every Job in a list.',
  any: 'Wait for the first settled Job in a list.',
  up: 'Start an upper wait limit.',
  to: 'Specify an upper wait limit.',
  async: 'Start a bounded hot Job in a scene handler or load.',
  fail: 'Raise an ordinary failure.',
  return: 'End the action or run with a value.',
  stop: 'End the run.',
  skip: 'Continue with the next loop item.',
  break: 'Exit the current loop.',
  with: 'Introduce automation activation options.',
  activation: 'Configure who the automation runs as.',
  and: 'Require both Boolean conditions.',
  or: 'Require either Boolean condition.',
  not: 'Negate a Boolean condition.',
  is: 'Test a value for emptiness or a type.',
  set: 'The value is present and not empty.',
  scene: 'Declare an interactive scene with typed inputs and one pure view.',
  component: 'Declare a pure composite tag. Its body expands to catalogue components.',
  state: 'Declare serializable scene state. Handlers can assign it.',
  load: 'Declare cancellable, read-only derived data.',
  view: 'Render a pure catalogue view.',
  bind: 'Forward a writable scene state place.',
  accepts: 'Declare the component tags accepted in the children slot.',
  children: 'Views supplied by the caller.',
  export: "Export this file's one module; importing the file returns its contents directly.",
  module: 'Declare a module namespace.',
  import: "Import a built-in module or a relative source file with @import('name').",
};

const contains = (range: SourceRange, offset: number) => range.from <= offset && offset <= range.to;
const width = (range: SourceRange) => range.to - range.from;
const signatureLabel = (signature: CallableSignature) =>
  `${signature.name}(${signature.parameters.map(parameterLabel).join(', ')}) → ${typeText(signature.output)}`;
const parameterLabel = (parameter: HostParameter) =>
  `${parameter.name}${parameter.optional ? '?' : ''}: ${typeText(parameter.type)}`;
const code = (text: string) => `\`\`\`ananascript\n${text}\n\`\`\``;

interface CallContext {
  fact: ExpressionFact;
  node: Extract<Expression, { kind: 'call' }>;
  signatures: CallableSignature[];
  open: ScriptToken;
  argumentIndex: number;
  parameterIndex: number;
  argument?: Extract<Expression, { kind: 'call' }>['args'][number];
}

const relativeSpecifier = (from: string, to: string) => {
  const source = from.split('/').slice(0, -1);
  const target = to.split('/');
  let shared = 0;
  while (shared < source.length && source[shared] === target[shared]) shared++;
  const up = source.length - shared;
  return `${up ? '../'.repeat(up) : './'}${target.slice(shared).join('/')}`;
};

function sourceSetOf(source: ScriptSourceInput): ScriptSourceSet | undefined {
  try {
    return normalizeScriptSource(source);
  } catch {
    return undefined;
  }
}

/** Recover every overlay, retaining its path before linking the shared module graph. */
function linkedProgram(entryProgram: ScriptProgram, sources: ScriptSourceSet | undefined) {
  if (!sources) return entryProgram;
  const files: Record<string, ScriptProgram> = {};
  for (const [path, source] of Object.entries(sources.files)) {
    const program = path === sources.entry ? entryProgram : parseScriptForAuthoring(source).program;
    locateSource(program, path);
    files[path] = program;
  }
  return { ...entryProgram, sourceSet: sources, files };
}

/**
 * Analyze once per queried file and source revision. All source files use parser recovery.
 * Query offsets belong to the selected entry; diagnostics retain their own paths and offsets.
 */
export function analyzeDocument(
  source: ScriptSourceInput,
  options: AnalysisOptions = {},
): ScriptDocument {
  return new Document(source, options);
}

class Document implements ScriptDocument {
  readonly diagnostics: Diagnostic[];
  private readonly source: string;
  private readonly sources?: ScriptSourceSet;
  readonly parsed: ReturnType<typeof parseScriptForAuthoring>;
  readonly program: ScriptProgram;
  private readonly graph?: ScriptModuleGraph;
  readonly facts: SemanticFacts;
  private readonly expressions: ExpressionFact[];
  private readonly functions: CallableSignature[];

  constructor(input: ScriptSourceInput, options: AnalysisOptions) {
    this.source = entrySource(input);
    this.sources = sourceSetOf(input);
    const entry = this.sources?.entry ?? 'main.ana';
    this.diagnostics = analyzeScript(input, options).diagnostics;
    this.parsed = parseScriptForAuthoring(this.source);
    this.program = linkedProgram(this.parsed.program, this.sources);
    this.facts = analyzeScriptForAuthoring(this.program, options);
    // Semantic queries use the analyzer's own graph, not a second link of the same sources.
    this.graph = this.facts.graph
      ? adoptModuleGraph(this.facts.graph)
      : scriptModuleGraph(this.program);
    this.expressions = [...this.facts.expressions.values()].filter((fact) => (fact.node.path ?? entry) === entry);
    // Only user declarations are ambient; built-ins arrive through imports.
    const sceneFunctions: CallableSignature[] = this.parsed.program.declarations.flatMap(
      (declaration) => {
        if (declaration.kind !== 'scene') return [];
        return [
          {
            name: declaration.name,
            parameters: declaration.parameters.map((parameter) => ({
              name: parameter.name,
              type: parameter.type,
              optional: !!parameter.default || parameter.type.name === 'Optional',
            })),
            output: type('SceneRef'),
            description: 'Construct a typed scene navigation target.',
          },
        ];
      },
    );
    this.functions = [...this.facts.actions, ...sceneFunctions];
  }

  completionAt(position: number): ScriptCompletion[] {
    const offset = this.offset(position);
    if (this.inComment(offset)) return [];
    const specifiers = this.importCompletions(offset);
    if (specifiers) return specifiers;
    const range = this.wordRange(offset);
    const markup = this.markupCompletions(offset, range);
    if (markup) return markup;
    const destructured = this.destructureCompletions(offset, range);
    if (destructured) return destructured;
    const member = this.memberAt(offset);
    if (member) return this.memberCompletions(member, range);
    if (this.parsed.typeRanges.some((item) => contains(item, offset)))
      return this.typeCompletions(range);
    const preceding = this.parsed.tokens.filter(
      (token) => token.to <= range.from && token.kind !== 'eof',
    );
    if (
      preceding.at(-1)?.text === 'is' ||
      (preceding.at(-2)?.text === 'is' && preceding.at(-1)?.text === 'not')
    ) {
      const words = ['empty', 'set', 'not'];
      return [
        ...this.typeCompletions(range),
        ...words.map((label): ScriptCompletion => ({
          label,
          kind: 'keyword',
          detail: 'value test',
          insertText: label,
          insertTextFormat: 'plain',
          range,
        })),
      ];
    }

    const call = this.callAt(offset);
    const fact = this.expressionAt(offset);
    const scope = this.scopeAt(offset);
    const parameter = call?.signatures[0]?.parameters[call.parameterIndex];
    const expected = this.resolve(fact?.expected ?? parameter?.type ?? any);
    const token = this.tokenAt(offset);
    const literalRange = token?.kind === 'string' || token?.kind === 'number' ? token : range;
    const canonicalChoices = (parameter?.completionChoices ?? []).flatMap((literal) =>
      this.literalCompletions({ name: 'Literal', literal }, literalRange),
    );
    const choices = this.unique([
      ...this.literalCompletions(expected, literalRange),
      ...canonicalChoices,
    ]);
    if (token?.kind === 'string' || token?.kind === 'number') return choices;
    const fields = this.recordCompletions(offset, range);
    if (fields) return fields;

    const result = [...choices];
    for (const [name, binding] of scope?.bindings ?? []) {
      const imported = binding.type.moduleExport ? this.graph?.symbol(binding.type.moduleExport) : undefined;
      if (imported?.signatures?.length) {
        result.push(this.exportCompletion(name, imported, range));
        continue;
      }
      result.push(
        this.valueCompletion(name, binding.kind ?? 'variable', binding.type, range, expected),
      );
    }
    for (const [name, value] of Object.entries(constants))
      result.push(this.valueCompletion(name, 'constant', value, range, expected));
    if (scope?.item)
      for (const [name, value] of Object.entries(memberFields(this.resolve(scope.item)))) {
        const item = this.valueCompletion(
          `.${name}`,
          'field',
          this.resolve(value),
          range,
          expected,
        );
        result.push(item);
      }
    if (call && this.canNameArgument(call, offset)) {
      const args = call.node.args.slice(Number(!!call.node.method));
      let positional = 0;
      const supplied = new Set(
        args
          .filter((argument) => argument !== call.argument && argument.to < offset)
          .map((argument) => argument.name ?? call.signatures[0]?.parameters[positional++]?.name),
      );
      for (const parameter of call.signatures[0]?.parameters ?? []) {
        if (supplied.has(parameter.name)) continue;
        result.push({
          ...this.valueCompletion(parameter.name, 'parameter', parameter.type, range),
          insertText: `${parameter.name}: `,
          sortText: `0:${parameter.name}`,
        });
      }
    }
    const visibleFunctions = this.functions.filter((item) => scope?.bindings.has(item.name));
    result.push(...this.callableCompletions(visibleFunctions, 'function', range));
    const words = this.keywordsAt(offset, scope, !!call);
    // @import is an expression; offer it only where an ordinary value can start.
    if (words.includes('not'))
      result.push({
        label: '@import',
        kind: 'keyword',
        detail: "@import('module')",
        documentation: keywordDocumentation.import,
        insertText: "@import('$1')",
        insertTextFormat: 'snippet',
        range: this.source[range.from - 1] === '@' ? { from: range.from - 1, to: range.to } : range,
        sortText: '5:@import',
      });
    if (
      expected.name === 'Schema' ||
      expected.fields ||
      (expected.name === 'Optional' && expected.args?.[0]?.fields) ||
      !call
    )
      result.push(...this.typeCompletions(range, true));
    for (const word of words)
      result.push({
        label: word,
        kind: 'keyword',
        detail: 'keyword',
        documentation: keywordDocumentation[word],
        insertText: word,
        insertTextFormat: 'plain',
        range,
        sortText: `5:${word}`,
      });
    return this.unique(result);
  }

  hoverAt(position: number): ScriptHover | undefined {
    const offset = this.offset(position);
    if (this.inComment(offset)) return;
    const token = this.tokenAt(offset);
    if (!token || token.kind === 'eof' || token.kind === 'semi') return;
    const range = { from: token.from, to: token.to };
    const imported = this.importHover(token);
    if (imported) return imported;
    const destructured = this.destructureHover(token);
    if (destructured) return destructured;
    const element = this.expressions.find(
      (fact) => fact.node.kind === 'element' && contains(fact.node.tagRange, offset),
    );
    if (element?.node.kind === 'element' && element.node.tag) {
      const target = this.tagTarget(element.node);
      const definition = target ? sceneCatalogue[target] : undefined;
      if (definition)
        return {
          range: element.node.tagRange,
          contents: [
            code(`<${element.node.tag}>`),
            definition.description,
            `\`core.ui.${target}\``,
          ],
        };
    }
    for (const fact of this.expressions) {
      if (fact.node.kind !== 'element' || !fact.node.tag) continue;
      const attribute = fact.node.attributes.find((attribute) =>
        contains(attribute.nameRange, offset),
      );
      if (!attribute) continue;
      const definition = sceneCatalogue[this.tagTarget(fact.node) ?? ''];
      const value =
        attribute.kind === 'on'
          ? definition?.events[attribute.name]
          : attribute.kind === 'bind'
            ? definition?.bindings[attribute.name]
            : definition?.props[attribute.name]?.type;
      if (value)
        return {
          range: attribute.nameRange,
          contents: [
            code(
              `${attribute.kind === 'prop' ? '' : `${attribute.kind}:`}${attribute.name}: ${typeText(value)}`,
            ),
          ],
        };
    }
    const declaration = this.facts.declarations.find(
      (entry) =>
        (entry.range.path ?? this.sources?.entry ?? 'main.ana') === (this.sources?.entry ?? 'main.ana') &&
        entry.name === token.text &&
        contains(entry.range, token.from) &&
        this.declarationName(entry.range, entry.name)?.from === token.from,
    );
    if (declaration)
      return { range, contents: [code(`${declaration.name}: ${typeText(declaration.type)}`)] };
    const action = this.parsed.program.declarations.find(
      (entry) =>
        entry.kind === 'action' &&
        entry.name === token.text &&
        this.declarationName(entry, entry.name)?.from === token.from,
    );
    if (action)
      return {
        range,
        contents: this.functions
          .filter((entry) => entry.name === action.name)
          .map((entry) => code(signatureLabel(entry))),
      };
    const call = this.expressions.find(
      (fact) => fact.node.kind === 'call' && this.callNameToken(fact.node)?.from === token.from,
    );
    if (call?.node.kind === 'call') {
      const symbol = this.callSymbol(call.node);
      if (symbol) return { range, contents: this.symbolContents(token.text, symbol) };
      if (call.signatures?.length)
        return {
          range,
          contents: call.signatures.flatMap((signature) => [
            code(signatureLabel(signature)),
            signature.description,
          ]),
        };
    }
    const member = this.expressions
      .filter((fact) => fact.node.kind === 'member' && contains(fact.node.key, token.from))
      .sort((a, b) => width(a.node) - width(b.node))[0];
    if (member?.node.kind === 'member') {
      const symbol = this.symbolOf(member.node);
      if (symbol) return { range, contents: this.symbolContents(token.text, symbol) };
      const receiver = this.facts.expressions.get(member.node.object)?.type ?? any;
      const methods = methodSignatures(receiver).filter((entry) => entry.name === token.text);
      if (methods.length && !memberFields(receiver)[token.text])
        return {
          range,
          contents: methods.flatMap((signature) => [
            code(signatureLabel(signature)),
            signature.description,
          ]),
        };
      return { range, contents: [code(`${token.text}: ${typeText(member.type)}`)] };
    }
    const fact = this.expressionAt(offset);
    if (fact?.node.kind === 'variable') {
      const symbol = this.symbolOf(fact.node);
      if (symbol && (!isSourceModuleSymbol(symbol) || symbol.declaration || symbol.namespace))
        return { range, contents: this.symbolContents(token.text, symbol) };
      return { range, contents: [code(`${token.text}: ${typeText(fact.type)}`)] };
    }
    const value = this.facts.types.get(token.text);
    if (value)
      return { range, contents: [code(this.describeType(token.text, this.resolve(value)))] };
    if (keywordDocumentation[token.text])
      return { range, contents: [keywordDocumentation[token.text]!] };
    if (constants[token.text])
      return { range, contents: [code(`${token.text}: ${typeText(constants[token.text]!)}`)] };
    if (builtinTypes.includes(token.text)) return { range, contents: [code(token.text)] };
    return undefined;
  }

  signatureHelpAt(position: number): ScriptSignatureHelp | undefined {
    const call = this.callAt(this.offset(position));
    if (!call?.signatures.length) return;
    const activeSignature = Math.max(
      0,
      call.signatures.findIndex((signature) => {
        const args = call.node.args.slice(Number(!!call.node.method));
        let positional = 0;
        return args.every((argument) => {
          const parameter = argument.name
            ? signature.parameters.find((item) => item.name === argument.name)
            : signature.parameters[positional++];
          const actual = this.facts.expressions.get(argument.value)?.type;
          return !parameter || !actual || this.matches(actual, parameter.type);
        });
      }),
    );
    const active = call.signatures[activeSignature]!;
    let activeParameter = call.parameterIndex;
    if (call.argument?.name)
      activeParameter = Math.max(
        0,
        active.parameters.findIndex((item) => item.name === call.argument!.name),
      );
    return {
      range: { from: call.open.from, to: call.node.to },
      signatures: call.signatures.map((signature) => ({
        label: signatureLabel(signature),
        documentation: signature.description,
        parameters: signature.parameters.map((parameter) => ({
          label: parameterLabel(parameter),
          documentation: parameter.description,
        })),
      })),
      activeSignature,
      activeParameter: Math.min(activeParameter, Math.max(0, active.parameters.length - 1)),
    };
  }

  private offset(value: number) {
    return Math.max(0, Math.min(this.source.length, Math.trunc(value)));
  }
  private markupCompletions(offset: number, range: SourceRange): ScriptCompletion[] | undefined {
    const prefix = this.source.slice(0, offset);
    const tag = /<\/?([A-Za-z_][\w.]*|)$/.exec(prefix);
    if (tag && this.tagPosition(offset - tag[0].length))
      return this.tagCompletions(offset, tag[1]!, range);
    const element = this.expressions
      .filter(
        (fact) =>
          fact.node.kind === 'element' &&
          fact.node.tagRange.to < offset &&
          contains(fact.node, offset),
      )
      .sort((a, b) => width(a.node) - width(b.node))[0];
    if (!element || element.node.kind !== 'element' || !element.node.tag) return;
    const node = element.node;
    const tagName = node.tag;
    if (!tagName) return;
    const between = this.source.slice(node.tagRange.to, offset);
    const attribute = node.attributes.find((attribute) => contains(attribute.value, offset));
    if (attribute && offset > attribute.value.from) return;
    if (!/\s(?:[A-Za-z_][\w:]*)?$/.test(between) || between.includes('>')) return;
    const definition = sceneCatalogue[this.tagTarget(node) ?? ''];
    const tagSymbol = node.resolvedTag ? this.graph?.symbol(node.resolvedTag) : undefined;
    const composite = tagSymbol && isSourceModuleSymbol(tagSymbol) ? tagSymbol.declaration : this.parsed.program.declarations.find(
      (declaration) => declaration.kind === 'component' && declaration.name === tagName,
    );
    const fields: [string, ScriptType][] = [['key', type('Union', type('Text'), type('Number'))]];
    if (definition) {
      fields.push(
        ...Object.entries(definition.props).map(([name, prop]): [string, ScriptType] => [
          name,
          prop.type,
        ]),
      );
      fields.push(
        ...Object.entries(definition.bindings).map(([name, value]): [string, ScriptType] => [
          `bind:${name}`,
          value,
        ]),
      );
      fields.push(
        ...Object.entries(definition.events).map(([name, value]): [string, ScriptType] => [
          `on:${name}`,
          value,
        ]),
      );
    }
    if (composite?.kind === 'component')
      fields.push(
        ...composite.parameters.map((parameter): [string, ScriptType] => [
          parameter.mode === 'value' ? parameter.name : `${parameter.mode}:${parameter.name}`,
          parameter.type,
        ]),
      );
    const partial = /[A-Za-z_][\w:]*$/.exec(between)?.[0] ?? '';
    const replacement = { from: offset - partial.length, to: range.to };
    return fields
      .filter(
        ([name]) =>
          !node.attributes.some(
            (attribute) =>
              attribute.to < replacement.from &&
              (attribute.kind === 'prop'
                ? attribute.name
                : `${attribute.kind}:${attribute.name}`) === name,
          ),
      )
      .map(([label, value]) => ({
        label,
        kind: 'field',
        detail: `${label}: ${typeText(value)}`,
        insertText: `${label}={\${1}}`,
        insertTextFormat: 'snippet',
        range: replacement,
        sortText: `0:${label}`,
      }));
  }
  /** `<` opens markup only where an operand is expected, mirroring the engine lexer. */
  private tagPosition(at: number) {
    const before = this.source.slice(0, at).trimEnd();
    return !/[\w)\]"']$/.test(before) || /\breturn$/.test(before);
  }
  /** Tags are imported: `ui` and its namespaces, `ui.` members, and declared components. */
  private tagCompletions(offset: number, typed: string, range: SourceRange): ScriptCompletion[] {
    const dot = typed.lastIndexOf('.');
    const from = offset - typed.length + dot + 1;
    const replace = { from, to: range.to };
    const tagLike = (symbol: ModuleSymbol) =>
      symbol.kind === 'tag' ||
      (symbol.kind === 'namespace' &&
        this.exportsOfSymbol(this.graph?.resolve(symbol) ?? symbol).some(
          ([, item]) => item.kind === 'tag',
        ));
    const item = (label: string, symbol?: ModuleSymbol): ScriptCompletion => ({
      label,
      kind: symbol?.kind === 'namespace' ? 'module' : 'type',
      detail: symbol ? symbol.id : 'declared component',
      documentation:
        symbol && !isSourceModuleSymbol(symbol) && symbol.target
          ? sceneCatalogue[symbol.target]?.description
          : undefined,
      insertText: label,
      insertTextFormat: 'plain',
      range: replace,
      sortText: `0:${label}`,
    });
    if (dot >= 0) {
      const parts = typed.slice(0, dot).split('.');
      let node: Expression = { kind: 'variable', name: parts[0]!, from, to: from };
      for (const key of parts.slice(1))
        node = {
          kind: 'member',
          object: node,
          key: { kind: 'literal', value: key, format: 'text', from, to: from },
          from,
          to: from,
        };
      const owner = this.symbolOf(node);
      const members = owner ? this.exportsOfSymbol(this.graph?.resolve(owner) ?? owner) : [];
      return members
        .filter(([, symbol]) => tagLike(symbol))
        .map(([label, symbol]) => item(label, symbol));
    }
    const result: ScriptCompletion[] = [];
    const names = new Set([
      ...(this.scopeAt(offset)?.bindings.keys() ?? []),
      ...(this.graph?.entry.bindings.keys() ?? []),
    ]);
    for (const name of names) {
      const symbol = this.symbolOf({ kind: 'variable', name, from: offset, to: offset });
      if (symbol && tagLike(symbol)) result.push(item(name, this.graph?.resolve(symbol) ?? symbol));
    }
    for (const declaration of this.parsed.program.declarations)
      if (declaration.kind === 'component') result.push(item(declaration.name));
    return this.unique(result);
  }
  private resolve(value: ScriptType): ScriptType {
    try {
      return resolveType(value, this.facts.types);
    } catch {
      return any;
    }
  }
  private inComment(offset: number) {
    return this.parsed.comments.some((range) => range.from < offset && offset <= range.to);
  }
  private tokenAt(offset: number) {
    return (
      this.parsed.tokens.find((token) => token.from < offset && offset <= token.to) ??
      this.parsed.tokens.find((token) => token.from === offset)
    );
  }
  private wordRange(offset: number): SourceRange {
    const token = this.tokenAt(offset);
    if (token?.kind === 'ident') return { from: token.from, to: token.to };
    return { from: offset, to: offset };
  }
  private expressionAt(offset: number) {
    return this.expressions
      .filter((fact) => contains(fact.node, offset))
      .sort((a, b) => width(a.node) - width(b.node))[0];
  }
  private scopeAt(offset: number): ScopeFact | undefined {
    const entry = this.sources?.entry ?? 'main.ana';
    return [...this.facts.scopes, ...this.expressions.map((fact) => fact.scope)]
      .filter((scope) => (scope.path ?? entry) === entry && contains(scope, offset))
      .sort((a, b) => width(a) - width(b))[0];
  }
  private declarationName(range: SourceRange, name: string) {
    return this.parsed.tokens.find(
      (token) => token.text === name && token.from >= range.from && token.to <= range.to,
    );
  }

  private memberAt(offset: number): { type: ScriptType; object?: Expression } | undefined {
    const candidates = this.expressions
      .filter((fact) => {
        if (fact.node.kind === 'variable')
          return fact.node.name === '.' && contains(fact.node, offset);
        if (fact.node.kind !== 'member' || fact.node.property) return false;
        const key = fact.node.key;
        return (
          contains(key, offset) ||
          (key.from === key.to &&
            offset >= key.to &&
            /^\s*$/.test(this.source.slice(key.to, offset)))
        );
      })
      .sort((a, b) => width(a.node) - width(b.node));
    const fact = candidates[0];
    if (!fact) return;
    if (fact.node.kind === 'variable') return { type: this.resolve(fact.scope.item ?? any) };
    if (fact.node.kind !== 'member') return;
    const object = fact.node.object;
    let receiver = this.facts.expressions.get(object)?.type ?? any;
    // The scope binding carries host-injected fields (manifest preferences) for the same identity.
    const bound =
      object.kind === 'variable' ? fact.scope.bindings.get(object.name)?.type : undefined;
    if (bound?.fields && bound.moduleExport && bound.moduleExport === receiver.moduleExport)
      receiver = bound;
    return { type: this.resolve(receiver), object };
  }
  private memberCompletions(member: { type: ScriptType; object?: Expression }, range: SourceRange) {
    const exports = this.exportsOf(member.type, member.object);
    if (exports)
      return this.unique(
        exports.map(([name, symbol]) => this.exportCompletion(name, symbol, range)),
      );
    const receiver = member.type;
    const fields = memberFields(receiver);
    const result = Object.entries(fields).map(([name, value]) =>
      this.valueCompletion(name, 'field', this.resolve(value), range),
    );
    result.push(
      ...this.callableCompletions(
        methodSignatures(receiver).filter((entry) => !fields[entry.name]),
        'method',
        range,
      ),
    );
    return this.unique(result);
  }

  /** Prefer the inferred identity; graph fallback uses the actual lexical bindings. */
  private symbolOf(node: Expression): ModuleSymbol | undefined {
    const id = this.facts.expressions.get(node)?.type.moduleExport;
    if (id) return this.graph?.symbol(id);
    if (!this.graph) return;
    const scope = this.scopeAt(node.from);
    const locals = new Map([...scope?.bindings ?? []].map(([name, binding]) => [name, binding.type.moduleExport ? this.graph?.symbol(binding.type.moduleExport) : undefined]));
    const path = node.path ?? this.sources?.entry ?? 'main.ana';
    return this.graph.expression(node, this.graph.scopeAt({ ...node, path }), locals);
  }
  private callSymbol(node: Extract<Expression, { kind: 'call' }>): ModuleSymbol | undefined {
    if (node.moduleExport) return this.graph?.symbol(node.moduleExport);
    const callee = node.callee ?? { kind: 'variable' as const, name: node.name, from: node.from, to: node.from + node.name.length, path: node.path };
    return this.symbolOf(callee);
  }
  /** Exports of a module-valued receiver, or undefined for ordinary values. */
  private exportsOf(value: ScriptType, node?: Expression): [string, ModuleSymbol][] | undefined {
    let symbol = node ? this.symbolOf(node) : undefined;
    if (!symbol && value.moduleExport) symbol = this.graph?.symbol(value.moduleExport);
    if (!symbol || !this.graph) return;
    const resolved = this.graph.resolve(symbol);
    if (isSourceModuleSymbol(resolved))
      return resolved.namespace ? [...resolved.namespace.bindings] : undefined;
    return resolved.exports ? Object.entries(resolved.exports) : undefined;
  }
  private signaturesOf(name: string, symbol: ModuleSymbol): CallableSignature[] {
    return (symbol.signatures ?? []).map((signature) => ({ ...signature, name }));
  }
  private symbolType(symbol: ModuleSymbol) {
    return this.graph ? this.graph.type(symbol) : symbol.type;
  }
  private exportCompletion(
    name: string,
    symbol: ModuleSymbol,
    range: SourceRange,
  ): ScriptCompletion {
    const signatures = this.signaturesOf(name, symbol);
    if (symbol.kind === 'callable' && signatures.length) {
      const item = this.callableCompletions(signatures, 'function', range)[0]!;
      return {
        ...item,
        documentation: [item.documentation, `\`${symbol.id}\``].filter(Boolean).join('\n\n'),
      };
    }
    const kinds: Record<ModuleSymbol['kind'], ScriptCompletionKind> = {
      namespace: 'module',
      type: 'type',
      tag: 'type',
      value: 'constant',
      callable: 'function',
    };
    const value = symbol.kind === 'namespace' ? { name: 'Module' } : this.symbolType(symbol);
    return {
      ...this.valueCompletion(name, kinds[symbol.kind], value, range),
      documentation: `\`${symbol.id}\``,
      sortText: `${symbol.kind === 'namespace' ? 1 : 2}:${name}`,
    };
  }
  private symbolContents(name: string, symbol: ModuleSymbol): string[] {
    const resolved = this.graph ? this.graph.resolve(symbol) : symbol;
    const signatures = this.signaturesOf(name, resolved);
    const identity = `\`${resolved.id}\``;
    if (signatures.length)
      return [
        ...signatures.flatMap((item) => [code(signatureLabel(item)), item.description]),
        identity,
      ];
    if (resolved.kind === 'namespace') {
      const members = this.exportsOfSymbol(resolved);
      return [code(`module ${name}`), members.map(([member]) => member).join(', '), identity];
    }
    if (resolved.kind === 'tag') {
      const target = isSourceModuleSymbol(resolved) ? undefined : resolved.target;
      return [
        code(`<${name}>`),
        target ? (sceneCatalogue[target]?.description ?? '') : 'Declared component.',
        identity,
      ];
    }
    return [code(`${name}: ${typeText(this.symbolType(resolved))}`), identity];
  }
  private exportsOfSymbol(symbol: ModuleSymbol): [string, ModuleSymbol][] {
    if (isSourceModuleSymbol(symbol)) return [...(symbol.namespace?.bindings ?? [])];
    return Object.entries(symbol.exports ?? {});
  }
  /** Canonical renderer tag; the engine's resolvedTag first, then the import graph. */
  private tagTarget(node: Extract<Expression, { kind: 'element' }>): string | undefined {
    if (node.resolvedTag) return node.resolvedTag;
    if (!node.tag) return;
    const parts = node.tag.split('.');
    let expression: Expression = { kind: 'variable', name: parts[0]!, ...node.tagRange };
    for (const key of parts.slice(1))
      expression = {
        kind: 'member',
        object: expression,
        key: { kind: 'literal', value: key, format: 'text', ...node.tagRange },
        ...node.tagRange,
      };
    const symbol = this.symbolOf(expression);
    if (!symbol || isSourceModuleSymbol(symbol) || symbol.kind !== 'tag') return;
    return symbol.target;
  }

  /** `@import('¦')`: built-in specifiers and the source set's other files, relative to the entry. */
  private importCompletions(offset: number): ScriptCompletion[] | undefined {
    const index = this.parsed.tokens.findIndex(
      (token) => token.kind === 'string' && token.from < offset && offset <= token.to,
    );
    const token = this.parsed.tokens[index];
    const before = this.parsed.tokens.slice(Math.max(0, index - 3), index).map((item) => item.text);
    if (!token || before.join(' ') !== '@ import (') return;
    const closed = token.to - token.from > 1 && /['"]$/.test(token.text);
    const range = { from: token.from + 1, to: closed ? token.to - 1 : token.to };
    const entry = this.sources?.entry ?? 'main.ana';
    const files = Object.keys(this.sources?.files ?? {}).filter((path) => path !== entry);
    const builtins = builtinModuleSpecifiers.map((label): ScriptCompletion => {
      const module = getBuiltinModule(label)!;
      return {
        label,
        kind: 'module',
        detail: module.id,
        documentation: Object.keys(module.exports ?? {}).join(', '),
        insertText: label,
        insertTextFormat: 'plain',
        range,
        sortText: `${label.includes('.') ? 2 : 1}:${label}`,
      };
    });
    const relative = files.map((path): ScriptCompletion => {
      const label = relativeSpecifier(entry, path);
      return {
        label,
        kind: 'module',
        detail: path,
        insertText: label,
        insertTextFormat: 'plain',
        range,
        sortText: `0:${label}`,
      };
    });
    return [...relative, ...builtins];
  }
  private importHover(token: ScriptToken): ScriptHover | undefined {
    const node = this.expressions.find(
      (fact) => fact.node.kind === 'import' && contains(fact.node, token.from),
    )?.node;
    if (node?.kind !== 'import') return;
    const symbol = this.symbolOf(node);
    const contents = symbol
      ? this.symbolContents(node.specifier, symbol)
      : [`Unknown module "${node.specifier}".`];
    return { range: { from: node.from, to: node.to }, contents };
  }
  /** `let { a, b: alias } = value` while naming properties before the value. */
  private destructureAt(offset: number) {
    return [...this.facts.statements, ...this.parsed.program.body.steps]
      .filter(
        (step): step is Extract<Step, { kind: 'bind' }> =>
          step.kind === 'bind' &&
          (step.path ?? this.sources?.entry ?? 'main.ana') === (this.sources?.entry ?? 'main.ana') &&
          !!step.bindings &&
          step.from <= offset &&
          offset <= step.value.from,
      )
      .sort((a, b) => width(a) - width(b))[0];
  }
  private destructureCompletions(
    offset: number,
    range: SourceRange,
  ): ScriptCompletion[] | undefined {
    const step = this.destructureAt(offset);
    if (!step || offset >= step.value.from) return;
    const before = this.parsed.tokens
      .filter((token) => token.kind !== 'eof' && token.to <= range.from)
      .at(-1);
    if (!before || !['{', ','].includes(before.text)) return;
    const supplied = new Set(
      step.bindings!.filter((item) => !contains(item, offset)).map((item) => item.property),
    );
    const value = this.facts.expressions.get(step.value)?.type ?? any;
    const exports = this.exportsOf(value, step.value);
    if (exports)
      return exports
        .filter(([name]) => !supplied.has(name))
        .map(([name, symbol]) => ({
          ...this.exportCompletion(name, symbol, range),
          insertText: name,
          insertTextFormat: 'plain' as const,
        }));
    return Object.entries(memberFields(this.resolve(value)))
      .filter(([name]) => !supplied.has(name))
      .map(([name, field]) => this.valueCompletion(name, 'field', this.resolve(field), range));
  }
  private destructureHover(token: ScriptToken): ScriptHover | undefined {
    const step = this.destructureAt(token.from);
    const binding = step?.bindings?.find((item) => contains(item, token.from));
    if (!step || !binding) return;
    const object = this.symbolOf(step.value);
    const member = object && this.graph ? this.graph.member(object, binding.property) : undefined;
    const range = { from: token.from, to: token.to };
    if (member) return { range, contents: this.symbolContents(binding.name, member) };
    const field = memberFields(this.resolve(this.facts.expressions.get(step.value)?.type ?? any))[
      binding.property
    ];
    if (field) return { range, contents: [code(`${binding.name}: ${typeText(field)}`)] };
  }
  private valueCompletion(
    label: string,
    kind: ScriptCompletionKind,
    value: ScriptType,
    range: SourceRange,
    expected = any,
  ): ScriptCompletion {
    let rank = '2';
    if (expected.name !== 'Any' && this.matches(value, expected)) rank = '1';
    return {
      label,
      kind,
      detail: `${label}: ${typeText(value)}`,
      insertText: label,
      insertTextFormat: 'plain',
      range,
      sortText: `${rank}:${label}`,
    };
  }
  private callableCompletions(
    signatures: readonly CallableSignature[],
    kind: 'function' | 'method',
    range: SourceRange,
  ): ScriptCompletion[] {
    const groups = new Map<string, CallableSignature[]>();
    for (const signature of signatures)
      groups.set(signature.name, [...(groups.get(signature.name) ?? []), signature]);
    return [...groups].map(([label, overloads]): ScriptCompletion => {
      const signature = overloads[0]!;
      const required = signature.parameters.filter((parameter) => !parameter.optional);
      const args = required
        .map((parameter, index) => `${parameter.name}: \${${index + 1}}`)
        .join(', ');
      return {
        label,
        kind,
        detail: overloads.map(signatureLabel).join('\n'),
        documentation: [...new Set(overloads.map((entry) => entry.description))].join('\n\n'),
        insertText: `${label}(${args})$0`,
        insertTextFormat: 'snippet',
        range,
        sortText: `4:${label}`,
      };
    });
  }
  private typeCompletions(range: SourceRange, descriptorsOnly = false): ScriptCompletion[] {
    const scope = this.scopeAt(range.from);
    const authored = [...(scope?.bindings ?? [])].filter(([, binding]) => binding.type.name === 'Schema').map(([name]) => name);
    const module = this.graph?.scopeAt({ ...range, path: this.sources?.entry });
    for (let current = module; current; current = current.outer) {
      for (const [name, symbol] of current.bindings) {
        if (this.graph?.resolve(symbol).kind === 'type') authored.push(name);
      }
    }
    const intrinsic = descriptorsOnly ? [] : builtinTypes;
    const names = [...new Set([...intrinsic, ...authored])];
    return names.map((name): ScriptCompletion => ({
      label: name,
      kind: 'type',
      detail: this.describeType(name, this.resolve(type(name))),
      insertText: name === 'List' ? 'List<${1:Any}>' : name,
      insertTextFormat: name === 'List' ? 'snippet' : 'plain',
      range,
      sortText: `3:${name}`,
    }));
  }
  private describeType(name: string, value: ScriptType) {
    if (value.fields)
      return `type ${name} { ${Object.entries(value.fields)
        .map(([key, field]) => `${key}: ${typeText(field)}`)
        .join(', ')} }`;
    if (value.name !== name) return `type ${name} = ${typeText(value)}`;
    return name;
  }
  private literalCompletions(value: ScriptType, range: SourceRange): ScriptCompletion[] {
    if (value.name === 'Optional')
      return [
        ...this.literalCompletions(value.args?.[0] ?? any, range),
        this.valueCompletion('empty', 'constant', type('Empty'), range, value),
      ];
    if (value.name === 'Union')
      return (value.args ?? []).flatMap((item) =>
        this.literalCompletions(this.resolve(item), range),
      );
    if (value.name !== 'Literal') return [];
    const label = JSON.stringify(value.literal);
    return [
      {
        label,
        kind: 'constant',
        detail: typeText(value),
        insertText: label,
        insertTextFormat: 'plain',
        range: { from: range.from, to: range.to },
        sortText: `0:${label}`,
      },
    ];
  }
  private matches(actual: ScriptType, expected: ScriptType): boolean {
    return this.facts.accepts(actual, expected);
  }
  private unique(items: ScriptCompletion[]) {
    const seen = new Set<string>();
    return items.filter((item) => {
      if (seen.has(item.label)) return false;
      seen.add(item.label);
      return true;
    });
  }

  private callNameToken(node: Extract<Expression, { kind: 'call' }>) {
    const key = node.callee?.kind === 'member' ? node.callee.key : node.callee;
    if (key?.kind === 'variable' || key?.kind === 'literal')
      return this.parsed.tokens.find((token) => token.kind === 'ident' && token.from === key.from);
    const from = node.method ? (node.args[0]?.to ?? node.from) : node.from;
    const name = node.name.split('.').at(-1);
    return this.parsed.tokens.find(
      (token) => token.from >= from && token.to <= node.to && token.text === name,
    );
  }
  private callAt(offset: number): CallContext | undefined {
    const candidates = this.expressions
      .filter((fact) => fact.node.kind === 'call' && contains(fact.node, offset))
      .sort((a, b) => width(a.node) - width(b.node));
    for (const fact of candidates) {
      if (fact.node.kind !== 'call') continue;
      const node = fact.node;
      const name = this.callNameToken(node);
      if (!name) continue;
      const open = this.parsed.tokens.find(
        (token) => token.from >= name.to && token.to <= node.to && token.text === '(',
      );
      if (!open || offset < open.to) continue;
      const last = this.parsed.tokens.find((token) => token.to === node.to && token.text === ')');
      if (last && offset > last.from) continue;
      const signatures = this.callSignatures(fact, node);
      const args = node.args.slice(Number(!!node.method));
      let argumentIndex = 0;
      let depth = 0;
      for (const token of this.parsed.tokens) {
        if (token.from < open.to || token.from >= offset) continue;
        if (['(', '[', '{'].includes(token.text)) depth++;
        else if ([')', ']', '}'].includes(token.text)) depth--;
        else if (token.text === ',' && depth === 0) argumentIndex++;
      }
      const argument = args[argumentIndex];
      let parameterIndex = args.slice(0, argumentIndex).filter((argument) => !argument.name).length;
      if (argument?.name)
        parameterIndex = Math.max(
          0,
          signatures[0]?.parameters.findIndex((parameter) => parameter.name === argument.name) ?? 0,
        );
      return { fact, node, signatures, open, argumentIndex, parameterIndex, argument };
    }
  }
  /** Resolved callees keep canonical parameter names; Action-typed fallbacks are a last resort. */
  private callSignatures(fact: ExpressionFact, node: Extract<Expression, { kind: 'call' }>) {
    const symbol = this.callSymbol(node);
    const resolved = symbol && this.graph ? this.graph.resolve(symbol) : symbol;
    if (resolved?.signatures?.length) return this.signaturesOf(node.name, resolved);
    return fact.signatures ?? this.functions.filter((entry) => entry.name === node.name);
  }
  private canNameArgument(call: CallContext, offset: number) {
    const argument = call.argument;
    if (!argument) return true;
    if (argument.name) return offset <= argument.from + argument.name.length;
    return argument.value.kind === 'variable' || argument.from === argument.to;
  }
  private recordCompletions(offset: number, range: SourceRange): ScriptCompletion[] | undefined {
    const fact = this.expressions
      .filter((fact) => fact.node.kind === 'object' && contains(fact.node, offset))
      .sort((a, b) => width(a.node) - width(b.node))[0];
    if (!fact || fact.node.kind !== 'object') return;
    const before = this.parsed.tokens
      .filter(
        (token) => token.kind !== 'eof' && token.to <= range.from && token.from >= fact.node.from,
      )
      .at(-1);
    if (!before || !['{', ',', ';'].includes(before.text)) return;
    const expected = this.resolve(fact.expected ?? any);
    const supplied = new Set(
      fact.node.entries.filter((entry) => entry.value.to < offset).map((entry) => entry.key),
    );
    return Object.entries(memberFields(expected))
      .filter(([name]) => !supplied.has(name))
      .map(([name, value]) => ({
        ...this.valueCompletion(name, 'field', this.resolve(value), range),
        insertText: `${name}: `,
      }));
  }
  private keywordsAt(offset: number, scope: ScopeFact | undefined, inCall: boolean): string[] {
    const word = this.wordRange(offset);
    const before = this.parsed.tokens
      .filter((token) => token.to <= word.from && token.kind !== 'eof')
      .at(-1);
    const contextual = this.parsed.keywordContexts.filter(
      (context) => offset > context.from && offset <= context.to,
    );
    if (contextual.length) return [...new Set(contextual.map((context) => context.word))];
    const childWait = this.expressions.some(
      ({ node }) =>
        node.kind === 'wait' &&
        ['job', 'all', 'any'].includes(node.style) &&
        contains(node, offset),
    );
    if (childWait) return [];
    if (before?.text === 'is') return ['empty', 'set', 'not'];
    if (before?.text === 'with')
      return scope?.scene ? ['persist', 'debounce', 'cache'] : ['activation'];
    if (inCall) return ['if', 'not'];
    const step = this.facts.statements
      .filter((step) => (step.path ?? this.sources?.entry ?? 'main.ana') === (this.sources?.entry ?? 'main.ana') && contains(step, offset))
      .sort((a, b) => width(a) - width(b))[0];
    const inValue =
      step &&
      'value' in step &&
      step.value &&
      step.kind !== 'expression' &&
      offset >= step.value.from;
    if (
      inValue ||
      (before &&
        ['=', 'and', 'or', 'not', '(', '[', ',', ':', '+', '-', '*', '/', '??'].includes(
          before.text,
        ))
    )
      return scope?.scene ? ['if', 'not', 'async'] : ['if', 'not'];
    const result = [
      'let',
      'if',
      'for',
      'repeat',
      'try',
      'retry',
      'wait',
      'fail',
      'return',
      'stop',
      'not',
    ];
    if (scope?.inLoop) result.push('skip', 'break');
    const scene = this.parsed.program.declarations.find(
      (declaration) => declaration.kind === 'scene' && contains(declaration, offset),
    );
    const nested = this.parsed.program.declarations.some(
      (declaration) => 'body' in declaration && contains(declaration.body, offset),
    );
    if (
      scene?.kind === 'scene' &&
      !scene.items.some((item) => 'body' in item && contains(item.body, offset))
    )
      return ['state', 'load', 'action', 'on', 'view', 'type'];
    if (!nested && !scene)
      result.push('type', 'action', 'automation', 'scene', 'component', 'module', 'export');
    if (before?.text === '}') result.push('else', 'catch');
    if (before?.kind === 'ident' || before?.text === ')') result.push('and', 'or', 'is');
    return result.filter((word) => scriptKeywords.includes(word));
  }
}
