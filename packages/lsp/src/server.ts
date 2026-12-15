#!/usr/bin/env node
import {
  createConnection, ProposedFeatures, TextDocuments, TextDocumentSyncKind,
  CompletionItemKind, InsertTextFormat, MarkupKind, DiagnosticSeverity,
  SymbolKind, DocumentHighlightKind, SemanticTokensBuilder, ResponseError, ErrorCodes,
  type InitializeResult, type Range, type Location, type DocumentSymbol, type CompletionItem,
} from 'vscode-languageserver/node';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { contextualWords, formatDocument, scriptKeywords, type NamedSymbol, type ParsedFile, type SourceRange } from '@anana/language';
import { Workspace, type ProjectState } from './workspace';
import { version } from '../package.json';

const connection = createConnection(ProposedFeatures.all);
const documents = new TextDocuments(TextDocument);
const tokenTypes = ['namespace', 'type', 'class', 'parameter', 'variable', 'property', 'function', 'keyword', 'string', 'number', 'comment', 'operator'];
const tokenModifiers = ['declaration', 'modification'];
let diagnosticTimer: ReturnType<typeof setTimeout> | undefined;
let published = new Set<string>();
let supportsWorkspaceFolders = false;
const workspace = new Workspace(scheduleDiagnostics, (message) => connection.console.error(message));
const symbolKinds: Record<NamedSymbol['kind'], SymbolKind> = { namespace: SymbolKind.Namespace, type: SymbolKind.Struct, class: SymbolKind.Class, parameter: SymbolKind.Variable, variable: SymbolKind.Variable, property: SymbolKind.Property, function: SymbolKind.Function };
const completionKinds: Record<string, CompletionItemKind> = { variable: CompletionItemKind.Variable, parameter: CompletionItemKind.Variable, field: CompletionItemKind.Field, function: CompletionItemKind.Function, method: CompletionItemKind.Method, keyword: CompletionItemKind.Keyword, constant: CompletionItemKind.Constant, type: CompletionItemKind.Struct, module: CompletionItemKind.Module };

function textDocument(state: ProjectState, path: string): TextDocument {
  const uri = state.uris.get(path) ?? '';
  return documents.get(uri) ?? TextDocument.create(uri, 'ananascript', 0, state.files[path] ?? '');
}
function range(document: TextDocument, source: SourceRange): Range {
  return { start: document.positionAt(source.from), end: document.positionAt(source.to) };
}
function context(uri: string) {
  const state = workspace.forURI(uri);
  const path = workspace.pathIn(state, uri);
  if (!path || !state.project) return;
  return { state, path, project: state.project, document: textDocument(state, path) };
}
function location(state: ProjectState, path: string, source: SourceRange): Location | undefined {
  const uri = state.uris.get(path);
  if (!uri) return;
  return { uri, range: range(textDocument(state, path), source) };
}
function scheduleDiagnostics() {
  if (diagnosticTimer) clearTimeout(diagnosticTimer);
  diagnosticTimer = setTimeout(publishDiagnostics, 75);
}
function publishDiagnostics() {
  diagnosticTimer = undefined;
  const current = new Set<string>();
  for (const state of workspace.all()) {
    for (const [path, uri] of state.uris) {
      current.add(uri);
      const document = textDocument(state, path);
      const diagnostics = state.diagnostics.filter((item) => item.path ? item.path === path : !state.project || path === state.project.sources.entry).map((item) => ({
        range: range(document, item), message: item.message, code: item.code, source: 'ananascript',
        severity: item.severity === 'error' ? DiagnosticSeverity.Error : DiagnosticSeverity.Warning,
      }));
      connection.sendDiagnostics({ uri, version: documents.get(uri)?.version, diagnostics });
    }
  }
  for (const uri of published) if (!current.has(uri)) connection.sendDiagnostics({ uri, diagnostics: [] });
  published = current;
}

connection.onInitialize((params): InitializeResult => {
  supportsWorkspaceFolders = params.capabilities.workspace?.workspaceFolders === true;
  const roots = params.workspaceFolders?.map((folder) => folder.uri) ?? (params.rootUri ? [params.rootUri] : []);
  workspace.configure(roots);
  return {
    serverInfo: { name: 'anana-lsp', version },
    capabilities: {
      positionEncoding: 'utf-16', textDocumentSync: TextDocumentSyncKind.Incremental,
      completionProvider: { triggerCharacters: ['.', '@', '"', "'", '/', '<', ':'] },
      hoverProvider: true, signatureHelpProvider: { triggerCharacters: ['(', ','], retriggerCharacters: [')'] },
      definitionProvider: true, referencesProvider: true, renameProvider: { prepareProvider: true },
      documentSymbolProvider: true, workspaceSymbolProvider: true,
      documentFormattingProvider: true, foldingRangeProvider: true, documentHighlightProvider: true,
      semanticTokensProvider: { legend: { tokenTypes, tokenModifiers }, full: true },
      workspace: { workspaceFolders: { supported: true, changeNotifications: true } },
    },
  };
});
connection.onInitialized(() => {
  if (supportsWorkspaceFolders) {
    connection.workspace.onDidChangeWorkspaceFolders((event) => {
      const removed = new Set(event.removed.map((folder) => folder.uri));
      workspace.configure([...workspace.folders().filter((uri) => !removed.has(uri)), ...event.added.map((folder) => folder.uri)]);
      scheduleDiagnostics();
    });
  }
  scheduleDiagnostics();
});
documents.onDidOpen(({ document }) => { workspace.open(document.uri, document.getText()); scheduleDiagnostics(); });
documents.onDidChangeContent(({ document }) => { workspace.open(document.uri, document.getText()); scheduleDiagnostics(); });
documents.onDidClose(({ document }) => { workspace.close(document.uri); scheduleDiagnostics(); });
connection.onDidChangeWatchedFiles(() => { workspace.invalidate(); scheduleDiagnostics(); });
connection.onDidChangeConfiguration(() => { workspace.invalidate(); scheduleDiagnostics(); });

connection.onCompletion((params): CompletionItem[] => {
  const ctx = context(params.textDocument.uri);
  if (!ctx) return [];
  return ctx.project.document(ctx.path).completionAt(ctx.document.offsetAt(params.position)).map((item) => ({
    label: item.label, kind: completionKinds[item.kind], detail: item.detail,
    documentation: item.documentation ? { kind: MarkupKind.Markdown, value: item.documentation } : undefined,
    textEdit: { range: range(ctx.document, item.range), newText: item.insertText },
    insertTextFormat: item.insertTextFormat === 'snippet' ? InsertTextFormat.Snippet : InsertTextFormat.PlainText,
    sortText: item.sortText,
  }));
});
connection.onHover((params) => {
  const ctx = context(params.textDocument.uri);
  if (!ctx) return null;
  const offset = ctx.document.offsetAt(params.position);
  const hover = ctx.project.document(ctx.path).hoverAt(offset);
  if (!hover) return null;
  return { range: range(ctx.document, hover.range), contents: { kind: MarkupKind.Markdown, value: hover.contents.join('\n\n') } };
});
connection.onSignatureHelp((params) => {
  const ctx = context(params.textDocument.uri);
  if (!ctx) return null;
  const signature = ctx.project.document(ctx.path).signatureHelpAt(ctx.document.offsetAt(params.position));
  if (!signature) return null;
  return { signatures: signature.signatures, activeSignature: signature.activeSignature, activeParameter: signature.activeParameter };
});
connection.onDefinition((params) => {
  const ctx = context(params.textDocument.uri);
  if (!ctx) return null;
  const offset = ctx.document.offsetAt(params.position);
  const definition = ctx.project.definition(ctx.path, offset);
  if (definition) return location(ctx.state, definition.path, definition.selection) ?? null;
  const imported = ctx.project.importAt(ctx.path, offset);
  if (imported) return location(ctx.state, imported, { from: 0, to: 0 }) ?? null;
  return null;
});
connection.onReferences((params) => {
  const ctx = context(params.textDocument.uri);
  if (!ctx) return [];
  return ctx.project.references(ctx.path, ctx.document.offsetAt(params.position), params.context.includeDeclaration).flatMap((item) => {
    const found = location(ctx.state, item.path, item);
    return found ? [found] : [];
  });
});
connection.onPrepareRename((params) => {
  const ctx = context(params.textDocument.uri);
  if (!ctx) return null;
  const occurrence = ctx.project.at(ctx.path, ctx.document.offsetAt(params.position));
  if (!occurrence) return null;
  return { range: range(ctx.document, occurrence), placeholder: ctx.project.symbols.get(occurrence.symbol)!.name };
});
connection.onRenameRequest((params) => {
  const ctx = context(params.textDocument.uri);
  if (!ctx) return null;
  try {
    const changes: Record<string, { range: Range; newText: string }[]> = {};
    for (const edit of ctx.project.rename(ctx.path, ctx.document.offsetAt(params.position), params.newName)) {
      const uri = ctx.state.uris.get(edit.path)!;
      (changes[uri] ??= []).push({ range: range(textDocument(ctx.state, edit.path), edit), newText: edit.text });
    }
    return { changes };
  } catch (error) { throw new ResponseError(ErrorCodes.InvalidParams, String(error instanceof Error ? error.message : error)); }
});

connection.onDocumentSymbol((params) => {
  const ctx = context(params.textDocument.uri);
  if (!ctx) return [];
  const symbols = [...ctx.project.symbols.values()].filter((symbol) => symbol.path === ctx.path).sort((a, b) => a.range.from - b.range.from || b.range.to - a.range.to);
  const roots: DocumentSymbol[] = [];
  const stack: { symbol: NamedSymbol; item: DocumentSymbol }[] = [];
  for (const symbol of symbols) {
    while (stack.length && !(stack.at(-1)!.symbol.range.from <= symbol.range.from && stack.at(-1)!.symbol.range.to > symbol.range.to)) stack.pop();
    const item: DocumentSymbol = { name: symbol.name, kind: symbolKinds[symbol.kind], range: range(ctx.document, symbol.range), selectionRange: range(ctx.document, symbol.selection), children: [] };
    const parent = stack.at(-1)?.item;
    if (parent) parent.children!.push(item);
    else roots.push(item);
    stack.push({ symbol, item });
  }
  return roots;
});
connection.onWorkspaceSymbol((params) => workspace.all().flatMap((state) => {
  if (!state.project) return [];
  return [...state.project.symbols.values()].filter((symbol) => symbol.name.toLowerCase().includes(params.query.toLowerCase())).flatMap((symbol) => {
    const found = location(state, symbol.path, symbol.selection);
    return found ? [{ name: symbol.name, kind: symbolKinds[symbol.kind], location: found }] : [];
  });
}));
connection.onDocumentHighlight((params) => {
  const ctx = context(params.textDocument.uri);
  if (!ctx) return [];
  return ctx.project.references(ctx.path, ctx.document.offsetAt(params.position)).filter((item) => item.path === ctx.path).map((item) => ({ range: range(ctx.document, item), kind: item.write ? DocumentHighlightKind.Write : DocumentHighlightKind.Read }));
});
connection.onDocumentFormatting((params) => {
  const ctx = context(params.textDocument.uri);
  if (!ctx) return [];
  try {
    const source = ctx.document.getText();
    const blankLineBeforeMarkup = params.options.blankLineBeforeMarkup;
    if (blankLineBeforeMarkup !== undefined && typeof blankLineBeforeMarkup !== 'boolean') {
      throw new RangeError('blankLineBeforeMarkup must be a boolean.');
    }
    const formatted = formatDocument(source, { ...ctx.project.sources, entry: ctx.path }, {
      useTabs: !params.options.insertSpaces,
      tabWidth: params.options.tabSize,
      blankLineBeforeMarkup,
    });
    if (formatted === source) return [];
    return [{ range: range(ctx.document, { from: 0, to: source.length }), newText: formatted }];
  } catch (error) { connection.console.warn(`Formatting unavailable: ${String(error)}`); return []; }
});
connection.onFoldingRanges((params) => {
  const ctx = context(params.textDocument.uri);
  if (!ctx) return [];
  const parsed = ctx.project.parsed.get(ctx.path)!;
  const candidates: SourceRange[] = [...parsed.comments];
  const walk = (value: unknown) => {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) { value.forEach(walk); return; }
    const node = value as Record<string, any>;
    if (['block', 'module', 'scene', 'thing', 'object', 'array', 'element'].includes(node.kind)) candidates.push(node as SourceRange);
    Object.values(node).forEach(walk);
  };
  walk(parsed.program);
  const unique = new Map<string, { startLine: number; endLine: number }>();
  for (const candidate of candidates) {
    const startLine = ctx.document.positionAt(candidate.from).line;
    const endLine = ctx.document.positionAt(candidate.to).line;
    if (endLine > startLine) unique.set(`${startLine}:${endLine}`, { startLine, endLine });
  }
  return [...unique.values()];
});
function markupTagNames(parsed: ParsedFile): SourceRange[] {
  const ranges: SourceRange[] = [];
  const walk = (value: unknown) => {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) { value.forEach(walk); return; }
    const node = value as Record<string, any>;
    if (node.kind === 'element' && node.tag && node.tagRange) ranges.push(node.tagRange);
    Object.values(node).forEach(walk);
  };
  walk(parsed.program);
  // Closing tag names, in the file stream and in each accepted interpolation's own stream.
  const streams = [parsed.tokens, ...parsed.interpolations.filter((item) => !item.recovered).map((item) => item.tokens)];
  for (const tokens of streams)
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i]!.kind !== 'markup_close') continue;
      let end = i + 1;
      while (tokens[end] && (tokens[end]!.kind === 'ident' || tokens[end]!.text === '.')) end++;
      if (end > i + 1) ranges.push({ from: tokens[i + 1]!.from, to: tokens[end - 1]!.to });
    }
  return ranges;
}
connection.languages.semanticTokens.on((params) => {
  const ctx = context(params.textDocument.uri);
  const builder = new SemanticTokensBuilder();
  if (!ctx) return builder.build();
  const parsed = ctx.project.parsed.get(ctx.path)!;
  const spans: { range: SourceRange; type: string; modifiers: number }[] = parsed.comments.map((range) => ({ range, type: 'comment', modifiers: 0 }));
  // The parser lowers interpolation to concatenations starting at the opening quote.
  // Keep the surrounding text lexical, and emit only embedded symbol identities.
  const concatenations = [...ctx.project.facts.expressions.values()]
    .map((fact) => fact.node)
    .filter((node) => node.path === ctx.path && node.kind === 'binary' && node.operator === '+');
  const tagNames = markupTagNames(parsed);
  const contextual = contextualWords(parsed.program, parsed.tokens);
  for (const token of parsed.tokens) {
    if (token.kind === 'eof' || token.kind === 'semi' || token.to <= token.from) continue;
    // Tag names keep the grammar's entity.name.tag scope; symbol kinds would recolour them per segment.
    if (tagNames.some((range) => token.from >= range.from && token.to <= range.to)) continue;
    if (token.kind === 'string' && concatenations.some((node) => node.from === token.from && node.to <= token.to)) {
      for (const occurrence of ctx.project.occurrences) {
        if (occurrence.path !== ctx.path || occurrence.from <= token.from || occurrence.to > token.to) continue;
        if (tagNames.some((range) => occurrence.from >= range.from && occurrence.to <= range.to)) continue;
        if (ctx.project.at(ctx.path, occurrence.from) !== occurrence) continue;
        const symbol = ctx.project.symbols.get(occurrence.symbol);
        if (!symbol) continue;
        const modifiers = Number(!!occurrence.declaration) | (Number(!!occurrence.write) << 1);
        spans.push({ range: occurrence, type: symbol.kind, modifiers });
      }
      continue;
    }
    const occurrence = ctx.project.at(ctx.path, token.from);
    const symbol = occurrence ? ctx.project.symbols.get(occurrence.symbol) : undefined;
    // Contextual words (hooks, modifiers, parameter modes, wait for) win over same-named bindings.
    let type: string | undefined = contextual.some((range) => range.from === token.from) ? 'keyword' : symbol?.kind;
    if (!type && token.kind === 'ident' && parsed.typeRanges.some((range) => token.from >= range.from && token.to <= range.to)) type = 'type';
    if (!type && (scriptKeywords.includes(token.text))) type = 'keyword';
    if (!type && ['string', 'time', 'markup_text'].includes(token.kind)) type = 'string';
    if (!type && token.kind === 'number') type = 'number';
    if (!type) continue;
    const modifiers = Number(!!occurrence?.declaration) | (Number(!!occurrence?.write) << 1);
    spans.push({ range: token, type, modifiers });
  }
  spans.sort((a, b) => a.range.from - b.range.from);
  for (const span of spans) {
    const start = ctx.document.positionAt(span.range.from);
    const end = ctx.document.positionAt(span.range.to);
    for (let line = start.line; line <= end.line; line++) {
      const character = line === start.line ? start.character : 0;
      let length = end.character - character;
      if (line < end.line) length = ctx.document.getText({ start: { line, character }, end: { line: line + 1, character: 0 } }).replace(/\r?\n$/, '').length;
      if (length > 0) builder.push(line, character, length, tokenTypes.indexOf(span.type), span.modifiers);
    }
  }
  return builder.build();
});
connection.onShutdown(() => { if (diagnosticTimer) clearTimeout(diagnosticTimer); workspace.dispose(); });
connection.onExit(() => workspace.dispose());
documents.listen(connection);
connection.listen();
