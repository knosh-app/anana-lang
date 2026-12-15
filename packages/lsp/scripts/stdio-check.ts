import assert from 'node:assert/strict';
import { spawn, fork, type ChildProcess } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const server = resolve(process.argv.find((arg) => arg.startsWith('--server='))?.slice(9) ?? 'packages/lsp/dist/server.cjs');
const fixture = mkdtempSync(join(tmpdir(), 'anana-lsp-journey-'));
const observations: string[] = [];
const regressions: Record<string, unknown> = {};
const check = (condition: unknown, description: string) => { assert.ok(condition, description); observations.push(description); };
type Message = { id?: number; method?: string; params?: any; result?: any; error?: { message: string } };

class Client {
  private next = 1;
  private pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private diagnosticWaiters = new Set<() => void>();
  readonly diagnostics = new Map<string, any[]>();
  readonly errorLogs: string[] = [];
  stderr = '';
  constructor(readonly child: ChildProcess, readonly ipc = false) {
    child.stderr!.on('data', (data) => { this.stderr += data; });
    child.on('error', (error) => this.fail(error));
    child.on('exit', (code) => this.fail(new Error(`Server exited ${code}: ${this.stderr}`)));
    if (ipc) child.on('message', (message) => this.receive(message as Message));
    else {
      let buffer = Buffer.alloc(0);
      child.stdout!.on('data', (data: Buffer) => {
        buffer = Buffer.concat([buffer, data]);
        while (buffer.length) {
          const end = buffer.indexOf('\r\n\r\n');
          if (end < 0) break;
          const header = buffer.subarray(0, end).toString('ascii');
          const match = /^Content-Length: (\d+)/im.exec(header);
          assert.ok(match, `stdout contains only protocol frames: ${header}`);
          const length = Number(match[1]);
          if (buffer.length < end + 4 + length) break;
          this.receive(JSON.parse(buffer.subarray(end + 4, end + 4 + length).toString('utf8')));
          buffer = buffer.subarray(end + 4 + length);
        }
      });
    }
  }
  private fail(error: Error) {
    for (const request of this.pending.values()) { clearTimeout(request.timer); request.reject(error); }
    this.pending.clear();
  }
  private receive(message: Message) {
    if (message.method === 'window/logMessage' && message.params.type === 1) this.errorLogs.push(message.params.message);
    if (message.id !== undefined) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(message.error.message));
      else pending.resolve(message.result);
    }
    if (message.method === 'textDocument/publishDiagnostics') {
      this.diagnostics.set(message.params.uri, message.params.diagnostics);
      for (const waiter of this.diagnosticWaiters) waiter();
    }
  }
  send(message: Message) {
    const body = JSON.stringify({ jsonrpc: '2.0', ...message });
    if (this.ipc) this.child.send!(JSON.parse(body));
    else this.child.stdin!.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  }
  request(method: string, params: unknown = null): Promise<any> {
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${method} timed out: ${this.stderr}`)); }, 10_000);
      this.pending.set(id, { resolve, reject, timer });
      this.send({ id, method, params });
    });
  }
  notify(method: string, params?: unknown) { this.send({ method, params }); }
  waitDiagnostics(uri: string, predicate: (diagnostics: any[]) => boolean): Promise<any[]> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.diagnosticWaiters.delete(check); reject(new Error(`Diagnostics timed out: ${uri} ${JSON.stringify(this.diagnostics.get(uri))} ${this.stderr}`)); }, 10_000);
      const check = () => {
        const diagnostics = this.diagnostics.get(uri);
        if (!diagnostics || !predicate(diagnostics)) return;
        clearTimeout(timer);
        this.diagnosticWaiters.delete(check);
        resolve(diagnostics);
      };
      this.diagnosticWaiters.add(check);
      check();
    });
  }
  async stop() { await this.request('shutdown'); this.notify('exit'); }
}
const position = (source: string, offset: number) => {
  const lines = source.slice(0, offset).split('\n');
  return { line: lines.length - 1, character: lines.at(-1)!.length };
};
const offset = (source: string, position: { line: number; character: number }) =>
  source.split('\n').slice(0, position.line).reduce((length, line) => length + line.length + 1, 0) + position.character;
const applyEdits = (source: string, edits: { range: { start: { line: number; character: number }; end: { line: number; character: number } }; newText: string }[]) => {
  const replacements = edits.map((edit) => ({ from: offset(source, edit.range.start), to: offset(source, edit.range.end), text: edit.newText }));
  for (const edit of replacements.sort((a, b) => b.from - a.from)) source = source.slice(0, edit.from) + edit.text + source.slice(edit.to);
  return source;
};
const source = `let lib = @import("./lib.ana")
action run(value: Number): Number {
  if true { let value = 5; value }
  lib.twice(value)
}
run(2)`;
const library = 'export module lib {\n  action twice(value: Number): Number { value * 2 }\n}';
writeFileSync(join(fixture, 'main.ana'), source);
writeFileSync(join(fixture, 'lib.ana'), library);
const uri = pathToFileURL(join(fixture, 'main.ana')).href;
const helperURI = pathToFileURL(join(fixture, 'lib.ana')).href;
const client = new Client(spawn('node', [server, '--stdio'], { stdio: ['pipe', 'pipe', 'pipe'] }));
let ipc: Client | undefined;
try {
  const initialized = await client.request('initialize', { processId: process.pid, rootUri: pathToFileURL(fixture).href, capabilities: {}, workspaceFolders: [{ uri: pathToFileURL(fixture).href, name: 'fixture' }] });
  check(initialized.capabilities.positionEncoding === 'utf-16' && initialized.capabilities.renameProvider.prepareProvider, 'Initialize advertises UTF-16 and implemented capabilities');
  client.notify('initialized', {});
  client.notify('textDocument/didOpen', { textDocument: { uri, languageId: 'ananascript', version: 1, text: source } });
  const initialDiagnostics = await client.waitDiagnostics(uri, (items) => items.length === 0);
  check(client.errorLogs.length === 0, 'Minimal-capability client initializes and opens its project without server error logs');
  regressions.minimalClient = { capabilities: {}, diagnostics: initialDiagnostics, errorLogs: client.errorLogs };
  const at = (offset: number) => ({ textDocument: { uri }, position: position(source, offset) });
  const completions = await client.request('textDocument/completion', at(source.indexOf('lib.twice') + 4));
  check(completions.some((item: any) => item.label === 'twice'), 'Completion resolves imported source members');
  const hover = await client.request('textDocument/hover', at(source.indexOf('twice') + 2));
  check(hover.contents.value.includes('Number'), 'Hover carries the declared cross-file signature');
  const firstCharacterHover = await client.request('textDocument/hover', at(source.indexOf('twice')));
  check(firstCharacterHover?.contents.value.includes('Number') && offset(source, firstCharacterHover.range.start) === source.indexOf('twice') && offset(source, firstCharacterHover.range.end) === source.indexOf('twice') + 5,
    'Hover at the first character after a member dot targets the member and its exact range');
  regressions.firstCharacterHover = firstCharacterHover;
  const signature = await client.request('textDocument/signatureHelp', at(source.indexOf('twice(value') + 7));
  check(signature.signatures[0].label.includes('value: Number'), 'Signature help resolves callable parameters');
  const definition = await client.request('textDocument/definition', at(source.indexOf('twice') + 2));
  check(definition.uri === helperURI && definition.range.start.line === 1 && definition.range.start.character === 9, 'Definition targets the imported declaration and exact range');
  const references = await client.request('textDocument/references', { ...at(source.indexOf('twice')), context: { includeDeclaration: true } });
  check(references.length === 2, 'References include only the selected declaration and its use');
  const rename = await client.request('textDocument/rename', { ...at(source.indexOf('twice')), newName: 'double' });
  check(rename.changes[uri][0].newText === 'double' && rename.changes[helperURI][0].newText === 'double', 'Rename produces cross-file edits');
  const innerRename = await client.request('textDocument/rename', { ...at(source.indexOf('value }')), newName: 'inner' });
  check(innerRename.changes[uri].length === 2 && innerRename.changes[uri].every((edit: any) => edit.range.start.line === 2), 'Shadowed rename changes only the inner binding');
  const formatted = await client.request('textDocument/formatting', { textDocument: { uri }, options: { tabSize: 2, insertSpaces: true } });
  check(formatted.length === 1 && formatted[0].newText.includes('action run'), 'Formatting returns a complete valid edit');
  const formattedSpaces = await client.request('textDocument/formatting', { textDocument: { uri }, options: { tabSize: 4, insertSpaces: true } });
  check(formattedSpaces.length === 1 && /\n {4}if true\b/.test(formattedSpaces[0].newText), 'Formatting uses the editor four-space indentation setting');
  const formattedTabs = await client.request('textDocument/formatting', { textDocument: { uri }, options: { tabSize: 4, insertSpaces: false } });
  check(formattedTabs.length === 1 && /\n\tif true\b/.test(formattedTabs[0].newText), 'Formatting uses the editor tab indentation setting');
  const viewURI = 'untitled:view-spacing.ana';
  const viewSource = 'let ui=@import("core.ui")\nscene Example { view { let title="Ready"; <ui.Text value={title}/> } }';
  client.notify('textDocument/didOpen', { textDocument: { uri: viewURI, languageId: 'ananascript', version: 1, text: viewSource } });
  const spacedView = await client.request('textDocument/formatting', {
    textDocument: { uri: viewURI }, options: { tabSize: 4, insertSpaces: false, blankLineBeforeMarkup: true },
  });
  check(spacedView.length === 1 && spacedView[0].newText === 'let ui = @import("core.ui")\n\nscene Example {\n\tview {\n\t\tlet title = "Ready";\n\n\t\t<ui.Text value={title} />\n\t}\n}\n',
    'Formatting forwards custom view markup spacing while retaining editor tab indentation');
  client.notify('textDocument/didClose', { textDocument: { uri: viewURI } });
  const symbols = await client.request('textDocument/documentSymbol', { textDocument: { uri } });
  check(symbols.some((symbol: any) => symbol.name === 'run'), 'Document symbols include actions');
  const tokens = await client.request('textDocument/semanticTokens/full', { textDocument: { uri } });
  check(tokens.data.length > 0 && tokens.data.length % 5 === 0, 'Semantic tokens use valid five-integer entries');
  const templateURI = 'untitled:interpolation.ana';
  const template = `let ui = @import("core.ui")
let name = "World"
let url = "https://example.test/{name}"
let persist = 1
scene Preview {
  state count: Number = persist with persist
  view { <ui.Panel title="Hello {name} {<ui.Text text='x'/>}"></ui.Panel> }
}`;
  client.notify('textDocument/didOpen', { textDocument: { uri: templateURI, languageId: 'ananascript', version: 1, text: template } });
  const templateDiagnostics = await client.waitDiagnostics(templateURI, () => true);
  const templateTokens = await client.request('textDocument/semanticTokens/full', { textDocument: { uri: templateURI } });
  const templateSpans: { line: number; start: number; end: number; type: string }[] = [];
  const legend = initialized.capabilities.semanticTokensProvider.legend.tokenTypes;
  let tokenLine = 0;
  let tokenCharacter = 0;
  for (let index = 0; index < templateTokens.data.length; index += 5) {
    const [deltaLine, deltaCharacter, length, type] = templateTokens.data.slice(index, index + 4);
    tokenLine += deltaLine;
    if (deltaLine) tokenCharacter = 0;
    tokenCharacter += deltaCharacter;
    templateSpans.push({ line: tokenLine, start: tokenCharacter, end: tokenCharacter + length, type: legend[type] });
  }
  const embeddedNames = [template.indexOf('{name}') + 1, template.lastIndexOf('{name}') + 1];
  check(embeddedNames.every((offset) => {
    const at = position(template, offset);
    const matches = templateSpans.filter((span) => span.line === at.line && span.start <= at.character && span.end > at.character);
    return matches.length === 1 && matches[0]!.type === 'variable' && matches[0]!.start === at.character && matches[0]!.end === at.character + 'name'.length;
  }), 'URL and quoted markup interpolation names have precise variable tokens without a covering string token');
  const tagOffsets = [template.indexOf('ui.Panel'), template.lastIndexOf('ui.Panel')].flatMap((offset) => [offset, offset + 3]);
  check(tagOffsets.every((offset) => {
    const at = position(template, offset);
    return !templateSpans.some((span) => span.line === at.line && span.start <= at.character && span.end > at.character);
  }), 'Opening and closing qualified tag names keep their grammar tag scope without semantic tokens');
  const nestedTag = position(template, template.indexOf('ui.Text'));
  check(templateDiagnostics.length === 0 && !templateSpans.some((span) => span.line === nestedTag.line && span.start < nestedTag.character + 'ui.Text'.length && span.end > nestedTag.character),
    'Valid quoted-prop interpolation keeps the entire nested qualified tag name grammar-owned');
  regressions.interpolation = { source: template, diagnostics: templateDiagnostics, spans: templateSpans };
  const spanAt = (offset: number) => {
    const at = position(template, offset);
    return templateSpans.find((span) => span.line === at.line && span.start <= at.character && span.end > at.character);
  };
  const persistModifier = template.lastIndexOf('persist');
  check(spanAt(persistModifier)?.type === 'keyword' && spanAt(template.indexOf('persist'))?.type === 'variable' && spanAt(template.indexOf('persist with'))?.type === 'variable',
    'State with persist is a keyword while ordinary persist bindings stay variables');
  const persistHover = await client.request('textDocument/hover', { textDocument: { uri: templateURI }, position: position(template, persistModifier + 2) });
  check(persistHover?.contents.value.includes('host-managed') && persistHover.range.start.character === position(template, persistModifier).character && persistHover.range.end.character - persistHover.range.start.character === 'persist'.length,
    'Hover on with persist explains host-backed state over the exact modifier name');
  client.notify('textDocument/didClose', { textDocument: { uri: templateURI } });

  const navigationURI = 'untitled:semantic-navigation.ana';
  const navigationSource = `type Row { title: Text }
let row = Row { title: "One" }
row is Row
action label(value: Number): Number { value }
let caption = "Result {label(value: 2)}"
action structural(row: { name: Text }): Text { row.name }
let count = 1
count = count + 1
let results = [10, 20].map(. + count)
count`;
  client.notify('textDocument/didOpen', { textDocument: { uri: navigationURI, languageId: 'ananascript', version: 1, text: navigationSource } });
  const navigationDiagnostics = await client.waitDiagnostics(navigationURI, () => true);
  check(navigationDiagnostics.length === 0, 'Navigation regression fixture has no compiler diagnostics');
  const navigationAt = (offset: number) => ({ textDocument: { uri: navigationURI }, position: position(navigationSource, offset) });
  const assignmentDefinition = await client.request('textDocument/definition', navigationAt(navigationSource.indexOf('count = count')));
  const assignmentReferences = await client.request('textDocument/references', { ...navigationAt(navigationSource.indexOf('count = 1')), context: { includeDeclaration: true } });
  check(assignmentDefinition?.uri === navigationURI && offset(navigationSource, assignmentDefinition.range.start) === navigationSource.indexOf('count = 1') && assignmentReferences.length === 5,
    'Assignment targets, reads, and callback captures resolve to the same lexical declaration');
  const assignmentRename = await client.request('textDocument/rename', { ...navigationAt(navigationSource.indexOf('count = 1')), newName: 'total' });
  check(applyEdits(navigationSource, assignmentRename.changes[navigationURI]) === navigationSource.replaceAll('count', 'total'),
    'Rename updates every assignment target and read without losing callback references');
  let captureError = '';
  await assert.rejects(client.request('textDocument/rename', { ...navigationAt(navigationSource.indexOf('count = 1')), newName: 'index' }), (error: Error) => {
    captureError = error.message;
    return /captur|binding|index/i.test(error.message);
  });
  observations.push('Rename rejects capture by the implicit collection index through a protocol error response');
  const contextualRename = await client.request('textDocument/rename', { ...navigationAt(navigationSource.indexOf('count = 1')), newName: 'state' });
  check(applyEdits(navigationSource, contextualRename.changes[navigationURI]) === navigationSource.replaceAll('count', 'state'),
    'Rename accepts state as an ordinary contextual identifier');
  const typeDefinition = await client.request('textDocument/definition', navigationAt(navigationSource.lastIndexOf('Row')));
  const typeRename = await client.request('textDocument/rename', { ...navigationAt(navigationSource.indexOf('Row')), newName: 'Entry' });
  check(typeDefinition?.uri === navigationURI && offset(navigationSource, typeDefinition.range.start) === navigationSource.indexOf('Row') && applyEdits(navigationSource, typeRename.changes[navigationURI]) === navigationSource.replaceAll('Row', 'Entry'),
    'Type-test navigation and rename include the declaration, constructor, and is Type occurrence');
  const argumentDefinition = await client.request('textDocument/definition', navigationAt(navigationSource.lastIndexOf('value:')));
  const parameterRename = await client.request('textDocument/rename', { ...navigationAt(navigationSource.indexOf('value:')), newName: 'input' });
  check(argumentDefinition?.uri === navigationURI && offset(navigationSource, argumentDefinition.range.start) === navigationSource.indexOf('value:') && applyEdits(navigationSource, parameterRename.changes[navigationURI]) === navigationSource.replaceAll('value', 'input'),
    'Interpolation named arguments navigate to their parameter and participate in rename');
  const structuralDefinition = await client.request('textDocument/definition', navigationAt(navigationSource.indexOf('row.name') + 4));
  check(structuralDefinition?.uri === navigationURI && offset(navigationSource, structuralDefinition.range.start) === navigationSource.indexOf('name: Text'),
    'Structural annotation field reads navigate to their declared field');
  regressions.navigation = { source: navigationSource, diagnostics: navigationDiagnostics, assignmentDefinition, assignmentReferences, assignmentRename, captureError, contextualRename, typeDefinition, typeRename, argumentDefinition, parameterRename, structuralDefinition };
  client.notify('textDocument/didClose', { textDocument: { uri: navigationURI } });

  const bindingURI = 'untitled:scene-bindings.ana';
  const bindingSource = `let ui = @import("core.ui")
component Editor(bind value: Text, on saved: () => Unit) {
  <ui.Panel>
    <ui.TextField title="Value" bind:value={value}/>
    <ui.Actions><ui.Action title="Save" on:press={saved}/></ui.Actions>
  </ui.Panel>
}
scene Example {
  state title: Text = "Ready"
  action clear() { title = "" }
  view { <Editor bind:value={title} on:saved={clear}/> }
}`;
  client.notify('textDocument/didOpen', { textDocument: { uri: bindingURI, languageId: 'ananascript', version: 1, text: bindingSource } });
  const bindingDiagnostics = await client.waitDiagnostics(bindingURI, () => true);
  check(bindingDiagnostics.length === 0, 'Scene binding regression fixture has no compiler diagnostics');
  const bindingAt = (offset: number) => ({ textDocument: { uri: bindingURI }, position: position(bindingSource, offset) });
  const stateReferences = await client.request('textDocument/references', { ...bindingAt(bindingSource.indexOf('title: Text')), context: { includeDeclaration: true } });
  const stateRename = await client.request('textDocument/rename', { ...bindingAt(bindingSource.indexOf('title: Text')), newName: 'name' });
  const renamedState = bindingSource.replace('state title:', 'state name:').replace('title = ""', 'name = ""').replace('={title}', '={name}');
  check(stateReferences.length === 3 && applyEdits(bindingSource, stateRename.changes[bindingURI]) === renamedState,
    'State references and rename include its declaration, handler write, and writable binding');
  const bindingRename = await client.request('textDocument/rename', { ...bindingAt(bindingSource.indexOf('value: Text')), newName: 'text' });
  const renamedBinding = bindingSource.replace('bind value:', 'bind text:').replace('bind:value={value}', 'bind:value={text}').replace('<Editor bind:value=', '<Editor bind:text=');
  check(applyEdits(bindingSource, bindingRename.changes[bindingURI]) === renamedBinding,
    'Forwarded bind-parameter rename updates the parameter, inner place, and caller attribute');
  let componentNameError = '';
  await assert.rejects(client.request('textDocument/rename', { ...bindingAt(bindingSource.indexOf('Editor(')), newName: 'editor' }), (error: Error) => {
    componentNameError = error.message;
    return /component|uppercase/i.test(error.message);
  });
  observations.push('Rename rejects a lowercase component name through a protocol error response');
  regressions.bindings = { source: bindingSource, diagnostics: bindingDiagnostics, stateReferences, stateRename, bindingRename, componentNameError };
  client.notify('textDocument/didClose', { textDocument: { uri: bindingURI } });

  const languageURI = 'untitled:compiler-recovery.ana';
  const languageSource = `let { command } = @import("core.triggers")
let trigger = command("Check")
automation Check on trigger { let done = 1 }
action clock(): Time { return 09:30 }
action optional(row: { title: Text }?): Text? { row?.title }
let value = 1
try { let value = "inner" } catch {}
let result: Number = value
let positions: List<Number> = ["a", "b"].map((item, index) => index)
let projected = [10, 20].map(. + index)`;
  client.notify('textDocument/didOpen', { textDocument: { uri: languageURI, languageId: 'ananascript', version: 1, text: languageSource } });
  const languageDiagnostics = await client.waitDiagnostics(languageURI, () => true);
  check(languageDiagnostics.length === 0, 'Diagnostics accept optional access, lexical try shadowing, callback indices, bare automation triggers, and returned Time literals');
  const leakedLocal = languageSource + '\ntry { let hidden = 1 } catch {}\nhidden';
  client.notify('textDocument/didChange', { textDocument: { uri: languageURI, version: 2 }, contentChanges: [{ text: leakedLocal }] });
  const scopeDiagnostics = await client.waitDiagnostics(languageURI, (items) => items.some((item) => item.message.includes('hidden')));
  check(scopeDiagnostics.some((item) => item.code === 'unknown' && offset(leakedLocal, item.range.start) === leakedLocal.lastIndexOf('hidden')),
    'A try-local used outside its block produces an unknown-name diagnostic at the actual use');
  client.notify('textDocument/didChange', { textDocument: { uri: languageURI, version: 3 }, contentChanges: [{ text: languageSource }] });
  const repairedDiagnostics = await client.waitDiagnostics(languageURI, (items) => items.length === 0);
  check(repairedDiagnostics.length === 0, 'Repairing the scoped-name error clears diagnostics on the same live document');
  regressions.compiler = { source: languageSource, diagnostics: languageDiagnostics, invalidSource: leakedLocal, scopeDiagnostics, repairedDiagnostics };
  client.notify('textDocument/didClose', { textDocument: { uri: languageURI } });

  const attributeURI = 'untitled:partial-attributes.ana';
  const attributePrefix = 'let ui = @import("core.ui")\nscene Example { view { <ui.Panel><ui.TextField ';
  const attributeEvidence: unknown[] = [];
  for (const [index, [partial, label]] of [['bind:va', 'bind:value'], ['on:ch', 'on:change']].entries()) {
    const text = attributePrefix + partial;
    if (index === 0) client.notify('textDocument/didOpen', { textDocument: { uri: attributeURI, languageId: 'ananascript', version: 1, text } });
    else client.notify('textDocument/didChange', { textDocument: { uri: attributeURI, version: index + 1 }, contentChanges: [{ text }] });
    const items = await client.request('textDocument/completion', { textDocument: { uri: attributeURI }, position: position(text, text.length) });
    const completion = items.find((item: any) => item.label === label);
    check(completion?.insertTextFormat === 2 && offset(text, completion.textEdit.range.start) === attributePrefix.length && offset(text, completion.textEdit.range.end) === text.length && completion.textEdit.newText.startsWith(`${label}={`),
      `${label} completion replaces the complete partial directive and returns an expression snippet`);
    attributeEvidence.push({ source: text, completion });
  }
  regressions.partialAttributes = attributeEvidence;
  client.notify('textDocument/didClose', { textDocument: { uri: attributeURI } });

  const folding = await client.request('textDocument/foldingRange', { textDocument: { uri } });
  check(folding.some((fold: any) => fold.startLine === 1 && fold.endLine === 4), 'Folding covers the action body');
  const changed = source + '\nlet emoji = "🍍"; unknown_name';
  client.notify('textDocument/didChange', { textDocument: { uri, version: 2 }, contentChanges: [{ text: changed }] });
  const diagnostics = await client.waitDiagnostics(uri, (items) => items.some((item) => item.message.includes('unknown_name')));
  check(diagnostics.some((item) => item.range.start.line === 6 && item.range.start.character === 18), 'Changed-document diagnostics retain UTF-16 columns after emoji');
  writeFileSync(join(fixture, 'lib.ana'), library.replace('value * 2', 'missing_from_disk'));
  const importedDiagnostics = await client.waitDiagnostics(helperURI, (items) => items.some((item) => item.message.includes('missing_from_disk')));
  check(importedDiagnostics.some((item) => item.range.start.line === 1 && item.range.start.character === 40), 'Filesystem watcher publishes imported-file diagnostics at their actual offsets');
  rmSync(join(fixture, 'lib.ana'));
  await client.waitDiagnostics(helperURI, (items) => items.length === 0);
  const deleted = await client.waitDiagnostics(uri, (items) => items.some((item) => item.message.includes('missing (lib.ana)')));
  check(deleted.length > 0, 'Deletion clears old diagnostics and reports the missing import');
  await client.stop();
  ipc = new Client(fork(server, ['--node-ipc'], { execPath: 'node', stdio: ['pipe', 'pipe', 'pipe', 'ipc'] }), true);
  const ipcInit = await ipc.request('initialize', { processId: process.pid, capabilities: {}, rootUri: null });
  check(ipcInit.serverInfo.name === 'anana-lsp', 'Bundled server initializes over Node IPC');
  await ipc.stop();
  const evidence = process.env.GROUNDWORK_EVIDENCE_DIR;
  if (evidence) { mkdirSync(evidence, { recursive: true }); writeFileSync(join(evidence, 'lsp-journey.json'), JSON.stringify({ server, serverInfo: initialized.serverInfo, observations, regressions }, null, 2)); }
  console.log(`LSP journey: ${observations.length} assertions passed (real Node stdio and IPC).`);
} finally {
  client.child.kill();
  ipc?.child.kill();
  rmSync(fixture, { recursive: true, force: true });
}
