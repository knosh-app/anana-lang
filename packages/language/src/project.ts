import { analyzeDocument, type ScriptDocument } from './snapshot/ananascript/language-service';
import { analyzeScript, analyzeScriptForAuthoring, type SemanticFacts, type ExpressionFact } from './snapshot/ananascript/analyzer';
import { parseScriptForAuthoring } from './snapshot/ananascript/parser';
import { normalizeScriptSource, resolveScriptImport } from './snapshot/ananascript/source-set';
import { isSourceModuleSymbol, type ModuleSymbol, type ScriptModuleGraph } from './snapshot/ananascript/module-linking';
import type { AnalysisOptions, Diagnostic, Expression, ScriptProgram, ScriptSourceSet, ScriptType, SourceRange } from './snapshot/ananascript/types';
import { assertFormulaKey } from './snapshot/formulas-values';

export type ParsedFile = ReturnType<typeof parseScriptForAuthoring>;
export interface NamedSymbol {
  id: string;
  name: string;
  kind: 'variable' | 'parameter' | 'property' | 'function' | 'type' | 'namespace' | 'class';
  path: string;
  range: SourceRange;
  selection: SourceRange;
  type?: ScriptType;
}
export interface Occurrence extends SourceRange {
  path: string;
  symbol: string;
  declaration?: boolean;
  write?: boolean;
  /** Preserve the other identity when renaming a destructured shorthand binding. */
  prefix?: string;
  suffix?: string;
}
type RenameEdit = { path: string; from: number; to: number; text: string };
const contains = (range: SourceRange, offset: number) => range.from <= offset && offset < range.to;
const width = (range: SourceRange) => range.to - range.from;
const namedKinds = new Set(['thing', 'action', 'automation', 'scene', 'component', 'module', 'state', 'load']);
const symbolKind = (kind: string): NamedSymbol['kind'] => {
  if (kind === 'thing' || kind === 'type') return 'type';
  if (kind === 'module' || kind === 'namespace') return 'namespace';
  if (kind === 'scene' || kind === 'component' || kind === 'tag') return 'class';
  if (kind === 'action' || kind === 'automation' || kind === 'callable') return 'function';
  return 'variable';
};

/** Visit parsed objects, not source text. The parser owns syntax and recovery. */
function walk(value: unknown, visit: (node: Record<string, any>) => void) {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) { value.forEach((item) => walk(item, visit)); return; }
  const node = value as Record<string, any>;
  visit(node);
  for (const [key, child] of Object.entries(node)) {
    if (key !== 'files' && key !== 'sourceSet') walk(child, visit);
  }
}

function moduleScopeAt(graph: ScriptModuleGraph, range: SourceRange) {
  let scope = graph.scopeAt(range);
  // A file-wide module has the same span as its file, but is the inner lexical scope.
  for (const candidate of graph.scopes.values()) {
    if (candidate.outer === scope && candidate.container.from === scope.container.from && candidate.container.to === scope.container.to) scope = candidate;
  }
  return scope;
}

/** A bounded, immutable source revision. It never executes a script or calls a host. */
export class SemanticProject {
  readonly sources: ScriptSourceSet;
  readonly parsed = new Map<string, ParsedFile>();
  readonly symbols = new Map<string, NamedSymbol>();
  readonly occurrences: Occurrence[] = [];
  readonly diagnostics: Diagnostic[];
  readonly facts: SemanticFacts;
  private readonly documents = new Map<string, ScriptDocument>();
  private readonly identityTokens = new Map<string, ParsedFile['tokens']>();
  private readonly moduleSymbols = new Map<string, string>();
  private readonly fields = new WeakMap<object, Map<string, string>>();
  private readonly typeFields = new Map<string, Map<string, string>>();
  private readonly fieldGroups = new Map<string, ReadonlyMap<string, string>>();
  private readonly fieldLinks = new Map<string, Set<string>>();
  private readonly components = new Set<string>();
  private readonly sceneActions: { owner: SourceRange; symbol: string }[] = [];
  private readonly occurrenceKeys = new Set<string>();

  constructor(sources: ScriptSourceSet, readonly options: AnalysisOptions = {}) {
    this.sources = normalizeScriptSource(sources);
    const files: Record<string, ScriptProgram> = {};
    for (const [path, source] of Object.entries(this.sources.files)) {
      const parsed = parseScriptForAuthoring(source);
      walk(parsed.program, (node) => {
        if (typeof node.from === 'number' && typeof node.to === 'number') node.path = path;
      });
      files[path] = parsed.program;
      this.parsed.set(path, parsed);
      this.identityTokens.set(path, [...parsed.tokens, ...parsed.embeddedTokens].sort((a, b) => a.from - b.from || a.to - b.to));
    }
    const program = { ...files[this.sources.entry]!, files, sourceSet: this.sources };
    this.diagnostics = analyzeScript(this.sources, options).diagnostics;
    this.facts = analyzeScriptForAuthoring(program, options);
    this.indexDeclarations();
    this.indexFieldConstraints();
    this.indexExpressions();
    this.indexAnnotations();
  }

  document(path: string): ScriptDocument {
    let document = this.documents.get(path);
    if (!document) {
      document = analyzeDocument({ ...this.sources, entry: path }, this.options);
      this.documents.set(path, document);
    }
    return document;
  }

  at(path: string, offset: number): Occurrence | undefined {
    const matches = this.occurrences.filter((item) => item.path === path && contains(item, offset));
    return matches.sort((a, b) => width(a) - width(b))[0];
  }
  definition(path: string, offset: number): NamedSymbol | undefined {
    const occurrence = this.at(path, offset);
    return occurrence ? this.symbols.get(occurrence.symbol) : undefined;
  }
  references(path: string, offset: number, includeDeclaration = true): Occurrence[] {
    const occurrence = this.at(path, offset);
    if (!occurrence) return [];
    const symbols = this.relatedFields(occurrence.symbol);
    return this.occurrences.filter((item) => symbols.has(item.symbol) && (includeDeclaration || !item.declaration));
  }
  importAt(path: string, offset: number): string | undefined {
    for (const fact of this.facts.expressions.values()) {
      if (fact.node.path !== path || fact.node.kind !== 'import' || !contains(fact.node, offset)) continue;
      try { return resolveScriptImport(this.sources, path, fact.node.specifier); }
      catch { return undefined; }
    }
  }
  rename(path: string, offset: number, name: string): RenameEdit[] {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error('Use an AnanaScript identifier.');
    const symbol = this.definition(path, offset);
    if (!symbol) throw new Error('This token has no editable source declaration.');
    if (this.components.has(symbol.id) && !/^[A-Z]/.test(name)) throw new Error('Component names start with an uppercase letter.');
    if (symbol.kind === 'property') {
      assertFormulaKey(name);
      for (const id of this.relatedFields(symbol.id)) {
        const sibling = this.fieldGroups.get(id)?.get(name);
        if (sibling && sibling !== id) throw new Error(`The record already has a ${name} field.`);
      }
    }
    const references = this.references(path, offset);
    this.checkCapture(symbol, name, references);
    const edits = new Map<string, RenameEdit>();
    for (const item of references) edits.set(`${item.path}:${item.from}:${item.to}`, { path: item.path, from: item.from, to: item.to, text: `${item.prefix ?? ''}${name}${item.suffix ?? ''}` });
    const result = [...edits.values()];
    this.checkRename(result, references, symbol.name, name);
    return result;
  }
  private checkCapture(symbol: NamedSymbol, name: string, references: Occurrence[]) {
    if (symbol.kind === 'property' || name === symbol.name) return;
    for (const scope of [...this.facts.scopes, ...[...this.facts.expressions.values()].map((fact) => fact.scope)]) {
      const path = scope.path ?? this.sources.entry;
      const current = scope.bindings.get(symbol.name)?.origin;
      const existing = scope.bindings.get(name);
      if (!current || this.originId(symbol.name, current, path) !== symbol.id || !existing) continue;
      if (existing.origin && this.originId(name, existing.origin, path) === symbol.id) continue;
      const usedHere = references.some((item) => !item.declaration && item.path === path && item.from >= scope.from && item.to <= scope.to);
      if (existing.origin || usedHere) throw new Error(`Renaming to ${name} would capture an existing binding.`);
    }
  }
  private checkRename(edits: RenameEdit[], references: Occurrence[], oldName: string, name: string) {
    const files = { ...this.sources.files };
    for (const edit of [...edits].sort((a, b) => b.from - a.from)) files[edit.path] = files[edit.path]!.slice(0, edit.from) + edit.text + files[edit.path]!.slice(edit.to);
    const renamed = new SemanticProject({ entry: this.sources.entry, files }, this.options);
    const moved = (path: string, offset: number) => offset + edits.filter((edit) => edit.path === path && edit.to <= offset).reduce((shift, edit) => shift + edit.text.length - (edit.to - edit.from), 0);
    const errors = this.diagnostics.filter((item) => item.severity === 'error').map((item) => ({
      ...item,
      path: item.path ?? this.sources.entry,
      from: moved(item.path ?? this.sources.entry, item.from),
      to: moved(item.path ?? this.sources.entry, item.to),
      renamedMessage: item.message.replace(/\b[A-Za-z_][A-Za-z0-9_]*\b/g, (identifier) => identifier === oldName ? name : identifier),
    }));
    for (const item of renamed.diagnostics) {
      if (item.severity !== 'error') continue;
      const existing = errors.findIndex((previous) => previous.path === (item.path ?? this.sources.entry) && previous.code === item.code && previous.from === item.from && previous.to === item.to && (previous.message === item.message || previous.renamedMessage === item.message));
      if (existing < 0) throw new Error(`Renaming to ${name} is not valid in this context: ${item.message}`);
      errors.splice(existing, 1);
    }
    for (const item of references) {
      const original = this.symbols.get(item.symbol)!;
      const declaration = references.find((reference) => reference.symbol === item.symbol && reference.declaration);
      const declarationOffset = moved(original.path, original.selection.from) + (declaration?.prefix?.length ?? 0);
      const offset = moved(item.path, item.from) + (item.prefix?.length ?? 0);
      const resolved = renamed.definition(item.path, offset);
      if (resolved?.path !== original.path || resolved.selection.from !== declarationOffset) throw new Error(`Renaming to ${name} would change the meaning of a reference.`);
    }
  }
  scopeAt(path: string, offset: number) {
    return [...this.facts.scopes, ...[...this.facts.expressions.values()].map((fact) => fact.scope)]
      .filter((scope) => scope.path === path && scope.from <= offset && offset <= scope.to)
      .sort((a, b) => width(a) - width(b))[0];
  }

  private nameRange(path: string, name: string, range: SourceRange): SourceRange | undefined {
    return this.identityTokens.get(path)?.find((token) => token.kind === 'ident' && token.text === name && token.from >= range.from && token.to <= range.to);
  }
  private originId(name: string, origin: SourceRange, fallback: string): string | undefined {
    const path = origin.path ?? fallback;
    const selection = this.nameRange(path, name, origin);
    return selection ? `${path}:${selection.from}` : undefined;
  }
  private declare(name: string, range: SourceRange, path: string, kind: NamedSymbol['kind'], type?: ScriptType, selection = this.nameRange(path, name, range)): string | undefined {
    if (!selection || !name || selection.from === selection.to) return;
    const id = `${path}:${selection.from}`;
    if (!this.symbols.has(id)) this.symbols.set(id, { id, name, path, kind, range, selection, type });
    this.add(id, path, selection, true, true);
    return id;
  }
  private add(symbol: string | undefined, path: string, range: SourceRange, declaration = false, write = false, prefix?: string, suffix?: string) {
    if (!symbol || !this.symbols.has(symbol) || range.to <= range.from) return;
    const key = `${symbol}:${path}:${range.from}:${range.to}`;
    if (this.occurrenceKeys.has(key)) return;
    this.occurrenceKeys.add(key);
    this.occurrences.push({ symbol, path, from: range.from, to: range.to, declaration, write, prefix, suffix });
  }
  private sourceSymbol(symbol: ModuleSymbol | undefined): string | undefined {
    if (!symbol || !isSourceModuleSymbol(symbol)) return;
    return this.moduleSymbols.get(symbol.id) ?? this.originId(symbol.name, symbol.range, symbol.scope.path);
  }
  private indexDeclarations() {
    for (const symbol of this.facts.graph?.symbols.values() ?? []) {
      const kind = symbol.declaration?.kind ?? symbol.kind;
      const id = this.declare(symbol.name, symbol.range, symbol.scope.path, symbolKind(kind), symbol.type);
      if (id) this.moduleSymbols.set(symbol.id, id);
    }
    for (const [path, parsed] of this.parsed) {
      walk(parsed.program, (node) => {
        if (namedKinds.has(node.kind) && node.name) this.declare(node.name, node as SourceRange, path, symbolKind(node.kind), node.type);
        if (node.kind === 'component') {
          const id = this.originId(node.name, node as SourceRange, path);
          if (id) this.components.add(id);
        }
        if (node.fieldRanges && node.fields) this.declareStructuralFields(node as ScriptType, path);
        if (node.kind === 'thing') {
          const fields = new Map<string, string>();
          for (const field of node.fields) {
            const id = this.declare(field.name, field, path, 'property', field.type);
            if (id) fields.set(field.name, id);
          }
          const id = this.originId(node.name, node as SourceRange, path);
          if (id) this.typeFields.set(id, fields);
          for (const id of fields.values()) this.fieldGroups.set(id, fields);
        }
        if (node.kind === 'scene') {
          for (const item of node.items) {
            if (item.kind !== 'action') continue;
            const symbol = this.declare(item.name, item, path, 'function');
            if (symbol) this.sceneActions.push({ owner: node as SourceRange, symbol });
          }
        }
        if (Array.isArray(node.parameters)) {
          for (const parameter of node.parameters) {
            if (parameter.name) this.declare(parameter.name, parameter, path, 'parameter', parameter.type);
          }
        }
      });
    }
    for (const scope of [...this.facts.scopes, ...[...this.facts.expressions.values()].map((fact) => fact.scope)]) {
      for (const [name, binding] of scope.bindings) {
        if (binding.origin) this.declare(name, binding.origin, binding.origin.path ?? scope.path ?? this.sources.entry, binding.kind ?? 'variable', binding.type);
      }
    }
    for (const fact of this.facts.expressions.values()) {
      if (fact.node.kind !== 'object' || !fact.type.fields) continue;
      const path = fact.node.path ?? this.sources.entry;
      const fields = new Map<string, string>();
      let from = fact.node.from;
      for (const entry of fact.node.entries) {
        const range = { from, to: entry.value.to };
        const token = this.identityTokens.get(path)?.find((token) => token.from >= from && token.to <= entry.value.to && (token.text === entry.key || token.value === entry.key));
        let selection = token;
        if (token?.kind === 'string') selection = { ...token, from: token.from + 1, to: token.to - 1 };
        const id = this.declare(entry.key, range, path, 'property', fact.type.fields[entry.key], selection);
        if (id) fields.set(entry.key, id);
        from = entry.value.to;
      }
      this.fields.set(fact.type.fields, fields);
      for (const id of fields.values()) if (!this.fieldGroups.has(id)) this.fieldGroups.set(id, fields);
    }
  }

  private declareStructuralFields(value: ScriptType, path: string) {
    const fields = new Map<string, string>();
    for (const [name, range] of Object.entries(value.fieldRanges ?? {})) {
      const id = this.declare(name, range, range.path ?? path, 'property', value.fields?.[name]);
      if (id) fields.set(name, id);
    }
    if (value.fields) this.fields.set(value.fields, fields);
    for (const id of fields.values()) this.fieldGroups.set(id, fields);
  }
  private relatedFields(id: string): Set<string> {
    const related = new Set([id]);
    for (const field of related) for (const linked of this.fieldLinks.get(field) ?? []) related.add(linked);
    return related;
  }
  private linkFields(left: string | undefined, right: string | undefined) {
    if (!left || !right || left === right) return;
    for (const [from, to] of [[left, right], [right, left]] as const) {
      const links = this.fieldLinks.get(from) ?? new Set<string>();
      links.add(to);
      this.fieldLinks.set(from, links);
    }
  }
  private indexFieldConstraints() {
    for (const fact of this.facts.expressions.values()) {
      if (fact.expected && this.facts.accepts(fact.type, fact.expected)) this.linkFieldTypes(fact.type, fact.expected, fact.node);
    }
  }
  /** Field identities are connected by actual assignments and arguments, never spelling alone. */
  private linkFieldTypes(actual: ScriptType, expected: ScriptType, at: SourceRange, seen = new Map<ScriptType, Set<ScriptType>>()): void {
    const compared = seen.get(actual) ?? new Set<ScriptType>();
    if (compared.has(expected)) return;
    compared.add(expected);
    seen.set(actual, compared);
    if (actual.name === 'Optional' && actual.args?.[0]) return this.linkFieldTypes(actual.args[0], expected, at, seen);
    if (expected.name === 'Optional' && expected.args?.[0]) return this.linkFieldTypes(actual, expected.args[0], at, seen);
    if (actual.name === 'Union') {
      for (const variant of actual.args ?? []) this.linkFieldTypes(variant, expected, at, seen);
      return;
    }
    if (expected.name === 'Union') {
      for (const variant of expected.args ?? []) if (this.facts.accepts(actual, variant)) this.linkFieldTypes(actual, variant, at, seen);
      return;
    }
    if (actual.name === expected.name && actual.args && expected.args) {
      for (const [index, item] of actual.args.entries()) {
        const target = expected.args[index];
        if (target) this.linkFieldTypes(item, target, at, seen);
      }
    }
    const graph = this.facts.graph;
    const scope = graph && moduleScopeAt(graph, at);
    if (graph && scope) {
      if (!actual.fields) actual = graph.annotationType(actual, scope);
      if (!expected.fields) expected = graph.annotationType(expected, scope);
    }
    if (!actual.fields || !expected.fields) return;
    for (const [name, target] of Object.entries(expected.fields)) {
      const source = actual.fields[name];
      if (!source) continue;
      this.linkFields(this.field(actual, name, at), this.field(expected, name, at));
      this.linkFieldTypes(source, target, at, seen);
    }
  }

  private binding(name: string, fact: ExpressionFact): string | undefined {
    const path = fact.node.path ?? fact.scope.path ?? this.sources.entry;
    const binding = fact.scope.bindings.get(name);
    if (binding?.origin) return this.originId(name, binding.origin, path);
    if (binding && !binding.type.moduleExport && !binding.declaration && binding.storage !== 'handler') return;
    const sceneAction = this.sceneActions.find((item) => item.owner.path === path && contains(item.owner, fact.node.from) && this.symbols.get(item.symbol)?.name === name);
    if (sceneAction) return sceneAction.symbol;
    const graph = this.facts.graph;
    if (!graph) return;
    return this.sourceSymbol(graph.lookup(moduleScopeAt(graph, { ...fact.node, path }), name));
  }
  private moduleOf(node: Expression): ModuleSymbol | undefined {
    const graph = this.facts.graph;
    const fact = this.facts.expressions.get(node);
    if (!graph || !fact) return;
    if (fact.type.moduleExport) return graph.symbol(fact.type.moduleExport);
    const locals = new Map([...fact.scope.bindings].map(([name, value]) => [name, value.type.moduleExport ? graph.symbol(value.type.moduleExport) : undefined]));
    return graph.expression(node, moduleScopeAt(graph, node), locals);
  }
  private member(owner: ModuleSymbol | undefined, name: string): ModuleSymbol | undefined {
    const graph = this.facts.graph;
    if (!graph || !owner) return;
    const resolved = graph.resolve(owner);
    if (isSourceModuleSymbol(resolved)) return resolved.namespace?.bindings.get(name);
    return resolved.exports?.[name];
  }
  private field(value: ScriptType | undefined, name: string, at?: SourceRange): string | undefined {
    if (!value) return;
    if (value.name === 'Optional') return this.field(value.args?.[0], name, at);
    if (value.name === 'Union') {
      const fields = new Set((value.args ?? []).map((item) => this.field(item, name, at)).filter(Boolean));
      if (fields.size === 1) return [...fields][0];
      return;
    }
    const range = value.fieldRanges?.[name];
    if (range) return this.originId(name, range, range.path ?? at?.path ?? this.sources.entry);
    const symbol = this.facts.graph?.symbol(value.name);
    if (symbol && isSourceModuleSymbol(symbol) && symbol.declaration?.kind === 'thing') {
      const alias = symbol.declaration.fields[0];
      if (alias?.name === '*alias') return this.field(alias.type, name, { ...symbol.range, path: symbol.scope.path });
      const field = symbol.declaration.fields.find((field) => field.name === name);
      if (field) return this.originId(name, field, symbol.scope.path);
    }
    if (at) {
      const path = at.path ?? this.sources.entry;
      const type = this.scopeAt(path, at.from)?.bindings.get(value.name)?.origin;
      const id = type && this.originId(value.name, type, path);
      const field = id && this.typeFields.get(id)?.get(name);
      if (field) return field;
    }
    if (value.fields) return this.fields.get(value.fields)?.get(name);
  }
  private indexExpressions() {
    for (const fact of this.facts.expressions.values()) {
      const node = fact.node;
      const path = node.path ?? this.sources.entry;
      if (node.kind === 'variable') this.add(this.binding(node.name, fact), path, node, false, !!fact.write);
      if (node.kind === 'member' && node.key.kind === 'literal' && typeof node.key.value === 'string') {
        const name = node.key.value;
        const symbol = this.sourceSymbol(this.member(this.moduleOf(node.object), name)) ?? this.field(this.facts.expressions.get(node.object)?.type, name, node.object);
        const token = this.identityTokens.get(path)?.find((token) => token.from === node.key.from);
        let range = node.key;
        if (token?.kind === 'string') range = { ...node.key, from: token.from + 1, to: token.to - 1 };
        this.add(symbol, path, range, false, !!fact.write);
      }
      if (node.kind === 'call') this.callReferences(fact);
      if (node.kind === 'element') this.tagReferences(fact);
    }
    for (const step of this.facts.statements) {
      const path = step.path ?? this.sources.entry;
      if (step.kind !== 'bind' || !step.bindings) continue;
      for (const binding of step.bindings) {
        const symbol = this.sourceSymbol(this.member(this.moduleOf(step.value), binding.property)) ?? this.field(this.facts.expressions.get(step.value)?.type, binding.property, step.value);
        const selection = this.nameRange(path, binding.property, binding);
        const local = this.occurrences.find((item) => item.path === path && item.symbol === this.originId(binding.name, binding, path) && item.declaration);
        const shorthand = selection && local?.from === selection.from;
        if (shorthand && local) local.prefix = `${binding.property}: `;
        if (selection) this.add(symbol, path, selection, false, false, undefined, shorthand ? `: ${binding.name}` : undefined);
      }
    }
  }
  private callReferences(fact: ExpressionFact) {
    const node = fact.node;
    if (node.kind !== 'call') return;
    const path = node.path ?? this.sources.entry;
    let id: string | undefined;
    if (node.callee?.kind === 'variable') id = this.binding(node.callee.name, fact);
    if (!node.callee) {
      const token = this.nameRange(path, node.name, node);
      id = this.binding(node.name, fact);
      if (token) this.add(id, path, token);
    }
    const resolved = node.callee ? this.moduleOf(node.callee) : undefined;
    const symbol = resolved && this.facts.graph?.resolve(resolved);
    let declaration = symbol && isSourceModuleSymbol(symbol) ? symbol.declaration : undefined;
    if (!declaration && id) {
      const selected = this.symbols.get(id);
      if (selected) walk(this.parsed.get(selected.path)?.program, (item) => {
        if (item.kind === 'action' && item.from === selected.range.from) declaration = item as any;
      });
    }
    if (!declaration || !('parameters' in declaration)) return;
    for (const argument of node.args) {
      if (!argument.name) continue;
      const parameter = declaration.parameters.find((parameter) => parameter.name === argument.name);
      const token = this.nameRange(path, argument.name, { from: argument.from, to: argument.value.from });
      if (parameter && token) this.add(this.originId(parameter.name, parameter, parameter.path ?? path), path, token);
    }
  }
  private tagReferences(fact: ExpressionFact) {
    const node = fact.node;
    if (node.kind !== 'element' || !node.tag) return;
    const path = node.path ?? this.sources.entry;
    const fileTokens = this.identityTokens.get(path)!;
    const tokens = fileTokens.filter((token) => token.kind === 'ident' && token.from >= node.tagRange.from && token.to <= node.tagRange.to);
    const closing = fileTokens.findLast((token) => token.kind === 'markup_close' && token.from >= node.tagRange.to && token.to < node.to);
    const closingTokens = closing ? fileTokens.filter((token) => token.kind === 'ident' && token.from >= closing.to && token.to < node.to) : [];
    let owner: ModuleSymbol | undefined;
    for (const [index, token] of tokens.entries()) {
      if (index === 0) {
        this.add(this.binding(token.text, fact), path, token);
        if (closingTokens[index]?.text === token.text) this.add(this.binding(token.text, fact), path, closingTokens[index]!);
        const binding = fact.scope.bindings.get(token.text)?.type.moduleExport;
        owner = binding ? this.facts.graph?.symbol(binding) : this.facts.graph?.lookup(moduleScopeAt(this.facts.graph, node), token.text);
      } else {
        owner = this.member(owner, token.text);
        this.add(this.sourceSymbol(owner), path, token);
        if (closingTokens[index]?.text === token.text) this.add(this.sourceSymbol(owner), path, closingTokens[index]!);
      }
    }
    const resolved = owner && this.facts.graph?.resolve(owner);
    if (!resolved || !isSourceModuleSymbol(resolved) || resolved.declaration?.kind !== 'component') return;
    for (const attribute of node.attributes) {
      const parameter = resolved.declaration.parameters.find((parameter) => parameter.name === attribute.name);
      if (parameter) this.add(this.originId(parameter.name, parameter, resolved.scope.path), path, { from: attribute.nameRange.to - attribute.name.length, to: attribute.nameRange.to });
    }
  }
  private indexAnnotations() {
    const graph = this.facts.graph;
    if (!graph) return;
    for (const [path, parsed] of this.parsed) {
      for (const range of parsed.typeRanges) {
        const tokens = this.identityTokens.get(path)!.filter((token) => token.from >= range.from && token.to <= range.to);
        let owner: ModuleSymbol | undefined;
        for (let index = 0; index < tokens.length; index++) {
          const token = tokens[index]!;
          if (token.kind !== 'ident' || tokens[index + 1]?.text === ':') continue;
          const scope = moduleScopeAt(graph, { ...token, path });
          if (tokens[index - 1]?.text === '.') owner = this.member(owner, token.text);
          else owner = graph.lookup(scope, token.text);
          const binding = this.scopeAt(path, token.from)?.bindings.get(token.text);
          const id = tokens[index - 1]?.text === '.' ? this.sourceSymbol(owner) : binding?.origin ? this.originId(token.text, binding.origin, path) : this.sourceSymbol(owner);
          this.add(id, path, token);
        }
      }
    }
  }
}
