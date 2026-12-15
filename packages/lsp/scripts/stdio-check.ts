import assert from 'node:assert/strict';
import { spawn, fork, type ChildProcess } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const server = resolve(process.argv.find((arg) => arg.startsWith('--server='))?.slice(9) ?? 'packages/lsp/dist/server.cjs');
const fixture = mkdtempSync(join(tmpdir(), 'anana-lsp-journey-'));
const observations: string[] = [];
const check = (condition: unknown, description: string) => { assert.ok(condition, description); observations.push(description); };
type Message = { id?: number; method?: string; params?: any; result?: any; error?: { message: string } };

class Client {
  private next = 1;
  private pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private diagnosticWaiters = new Set<() => void>();
  readonly diagnostics = new Map<string, any[]>();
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
  await client.waitDiagnostics(uri, (items) => items.length === 0);
  const at = (offset: number) => ({ textDocument: { uri }, position: position(source, offset) });
  const completions = await client.request('textDocument/completion', at(source.indexOf('lib.twice') + 4));
  check(completions.some((item: any) => item.label === 'twice'), 'Completion resolves imported source members');
  const hover = await client.request('textDocument/hover', at(source.indexOf('twice') + 2));
  check(hover.contents.value.includes('Number'), 'Hover carries the declared cross-file signature');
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
scene Preview {
  view { <ui.Panel title="Hello {name}"></ui.Panel> }
}`;
  client.notify('textDocument/didOpen', { textDocument: { uri: templateURI, languageId: 'ananascript', version: 1, text: template } });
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
  client.notify('textDocument/didClose', { textDocument: { uri: templateURI } });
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
  if (evidence) { mkdirSync(evidence, { recursive: true }); writeFileSync(join(evidence, 'lsp-journey.json'), JSON.stringify({ server, observations }, null, 2)); }
  console.log(`LSP journey: ${observations.length} assertions passed (real Node stdio and IPC).`);
} finally {
  client.child.kill();
  ipc?.child.kill();
  rmSync(fixture, { recursive: true, force: true });
}
