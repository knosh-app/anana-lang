import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repository = fileURLToPath(new URL('../../', import.meta.url));
const limits = { processMs: 10_000, requestMs: 3_000, totalMs: 180_000, concurrency: 1, pendingRequests: 2, outputBytes: 1_048_576, savedResponseChars: 32_768 };
const seed = 0x0a11a014;
const library = 'export module lib {\r\n  action twice(value: Number): Number { value * 2 }\r\n}\r\n';
const source = 'let lib = @import("./lib.ana")\r\naction run(value: Number): Number {\r\n  let emoji = "🍍"\r\n  lib.twice(value)\r\n}\r\nrun(2)\r\n';
const healthyCLI = 'let value = 1\n';
type Files = Record<string, string>;
type Position = { line: number; character: number };
type Range = { start: Position; end: Position };
type Stage = 'baseline' | 'fault' | 'recovery' | 'cleanup';
type Failure = { phase: Stage; error: string; details?: unknown };
type RecordCase = {
  id: string; hypothesis: string; seed: number; status: 'passed' | 'failed' | 'inconclusive';
  phase: Stage; injected: boolean; recovered: boolean; elapsedMs: number;
  inputs: Record<string, unknown>; events: unknown[]; failures: Failure[];
};
// Protocol envelopes vary by LSP method. Each consumed result is asserted below.
type Message = { jsonrpc?: string; id?: number; method?: string; params?: any; result?: any; error?: any };
const hash = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');
function errorText(error: unknown): string {
  if (!(error instanceof Error)) return String(error).slice(0, 1000);
  return `${error.name}: ${error.message.split('\n')[0]}`.slice(0, 1000);
}
function saved(value: unknown): unknown {
  const text = JSON.stringify(value) ?? 'null';
  if (text.length <= limits.savedResponseChars) return value;
  return { truncated: true, chars: text.length, sha256: hash(text), preview: text.slice(0, limits.savedResponseChars) };
}
function failed(phase: Stage, error: unknown): Failure {
  const failure: Failure = { phase, error: errorText(error) };
  if (!error || typeof error !== 'object') return failure;
  if ('actual' in error && 'expected' in error) {
    failure.details = { actual: saved(error.actual), expected: saved(error.expected) };
  } else if ('diagnostics' in error) {
    failure.details = { diagnostics: saved(error.diagnostics) };
  }
  return failure;
}
function position(text: string, offset: number): Position {
  assert.ok(offset >= 0 && offset <= text.length);
  const before = text.slice(0, offset).split('\n');
  return { line: before.length - 1, character: before.at(-1)!.length };
}
function offsetAt(text: string, at: Position): number {
  const lines = text.split('\n');
  assert.ok(Number.isInteger(at.line) && at.line >= 0 && at.line < lines.length, `Line outside source: ${JSON.stringify(at)}`);
  const line = lines[at.line]!.replace(/\r$/, '');
  assert.ok(Number.isInteger(at.character) && at.character >= 0 && at.character <= line.length, `UTF-16 column outside source: ${JSON.stringify(at)}`);
  const offset = lines.slice(0, at.line).reduce((sum, item) => sum + item.length + 1, 0) + at.character;
  const previous = text.charCodeAt(offset - 1);
  const current = text.charCodeAt(offset);
  assert.ok(!(previous >= 0xd800 && previous <= 0xdbff && current >= 0xdc00 && current <= 0xdfff), 'Range splits an emoji surrogate pair');
  return offset;
}
function validRange(text: string, range: Range) {
  assert.ok(range?.start && range?.end, 'Response has a range');
  assert.ok(offsetAt(text, range.start) <= offsetAt(text, range.end), 'Range is ordered');
}
function rawRange(text: string, range: { from: number; to: number }) {
  assert.ok(Number.isInteger(range.from) && Number.isInteger(range.to) && range.from >= 0 && range.to >= range.from && range.to <= text.length,
    `Source span outside ${text.length} UTF-16 units: ${JSON.stringify(range)}`);
  validRange(text, { start: position(text, range.from), end: position(text, range.to) });
}
function checkFiles(files: Files, allowOverflow = false) {
  assert.ok(Object.keys(files).length <= 64);
  assert.ok(Object.values(files).reduce((sum, text) => sum + Buffer.byteLength(text), 0) <= 1_048_576);
  for (const text of Object.values(files)) assert.ok(text.length <= 100_000 + Number(allowOverflow));
}
function seedChoice(value: number, count: number) { return ((Math.imul(value, 1664525) + 1013904223) >>> 0) % count; }
const cut = source.indexOf('lib.twice(value)') + 'lib.twice('.length + seedChoice(seed, 4);
const mutations = [
  { id: 'truncated-call', text: source.slice(0, cut), syntax: true, operation: { kind: 'truncate', offset: cut } },
  { id: 'missing-brace', text: source.replace('\r\n}\r\n', '\r\n'), syntax: true, operation: { kind: 'delete', token: '}' } },
  { id: 'broken-string', text: source.slice(0, source.indexOf('🍍') + '🍍'.length), syntax: true, operation: { kind: 'truncate', after: '🍍' } },
  { id: 'broken-import', text: 'let lib = @import("./lib.', syntax: true, operation: { kind: 'truncate-import' } },
  { id: 'missing-import', text: source.replace('./lib.ana', './absent.ana'), syntax: false, operation: { kind: 'replace-import', value: './absent.ana' } },
  { id: 'utf16-crlf', text: source + 'let label = "🍍"; missing_after_emoji\r\n', syntax: false, operation: { kind: 'append-unknown-after-emoji' } },
] as const;
const corpus = [
  { id: 'comments-crlf', text: '// Keep 🍍\r\naction twice(value:Number):Number {\r\nreturn value*2 // exact comment\r\n}\r\n', keep: ['// Keep 🍍', '// exact comment'] },
  { id: 'multiline-string', text: 'let text="first  \\\n  second 🍍  \\\nthird"\ntext\n', keep: ['first  \\\n  second 🍍  \\\nthird'] },
  { id: 'optional-generic-union', text: 'type Row {title:Text?,tags:List<Text>,choice:Text | Number?,done:Boolean}\n', keep: ['Text?', 'List<Text>', 'Text | Number?'] },
  { id: 'containers-callback', text: 'let rows=[{a:1;b:2},\n{a:3;b:4}]\nrows.map((row)=>{let next=row.a+1;next*2})\n', keep: [] },
  { id: 'scene-interpolation', text: 'let ui=@import("core.ui")\nscene Example {state label:Text="🍍" with persist\nview {let title="https://example.test/{label}"\n<ui.Panel title={title}><ui.Text text="Hello {label}"/></ui.Panel>}}', keep: ['"Hello {label}"', 'with persist', 'https://example.test/{label}'] },
  { id: 'mixed-markup', text: 'let ui=@import("core.ui")\nscene Greeting {view {<ui.Panel><ui.Text>Hello {empty} world 🍍</ui.Text></ui.Panel>}}', keep: ['Hello {empty} world 🍍'] },
] as const;
type Probe = { method: 'completion' | 'hover' | 'signatureHelp'; offset: number; includes: string[]; token?: string };
const complete = (offset: number, ...includes: string[]): Probe => ({ method: 'completion', offset, includes });
const hover = (offset: number, token: string, ...includes: string[]): Probe => ({ method: 'hover', offset, token, includes });
const signature = (offset: number, ...includes: string[]): Probe => ({ method: 'signatureHelp', offset, includes });
const after = (text: string, part: string) => {
  const index = text.lastIndexOf(part);
  assert.ok(index >= 0, `Mutation boundary exists: ${part}`);
  return index + part.length;
};
const scene = (items: string, markup = '<ui.Panel title="🍍" />') => `let ui = @import("core.ui")\r\nscene Example {\r\n${items}\r\nview { ${markup} }\r\n}`;
const attrs = scene('state name: Text = "🍍"\r\naction reset() { name = "" }', '<ui.Panel title="Ready"><ui.TextField title="Name" bind:value={name} /><ui.Actions><ui.Action title="Reset" on:press={reset} /></ui.Actions></ui.Panel>');
const typed = 'let emoji = "🍍"\r\naction identify(value: Number): Number { value }\r\nidentify(1)';
const interpolated = 'let name = "🍍"; let message = "Hello {name}"\r\nmessage';
const state = scene('state count: Number = 0 with persist');
const load = scene('load amount: Number = 1 with debounce(1.seconds)');
const hook = scene('on every(1.seconds) {}');
const job = scene('on mount { let job = async { 1 }\r\nwait for job up to 1.seconds }');
const jobs = scene('on mount { let jobs = [async { 1 }]\r\nwait for all jobs up to 1.seconds }');
const composite = 'let ui = @import("core.ui")\r\ncomponent Field(bind value: Text, on saved: () => Unit) {\r\n<ui.TextField title="🍍" bind:value={value} />\r\n<ui.Actions><ui.Action title="Save" on:press={saved} /></ui.Actions>\r\n}\r\nscene Example { state name: Text = ""\r\naction save() {}\r\nview { <ui.Panel><Field bind:value={name} on:saved={save} /></ui.Panel> } }';
type EditCase = { id: string; valid: string; cut: number; probes: Probe[]; faultProbes: Probe[]; format: boolean; fault?: string; markupDepth?: number };
function editing(id: string, valid: string, boundary: string, probes: Probe[], faultProbes: Probe[], format = true): EditCase {
  return { id, valid, cut: after(valid, boundary), probes, faultProbes, format };
}
const editingCases: EditCase[] = [
  editing('hover-token-boundary', typed, 'identify(', [hover(after(typed, '\r\n'), 'identify', 'Number')], [hover(after(typed, '\r\n'), 'identify', 'Number')]),
  editing('partial-attribute', attrs, '<ui.Panel ti', [complete(after(attrs, '<ui.Panel ti'), 'title')], [complete(after(attrs, '<ui.Panel ti'), 'title')]),
  editing('partial-binding', attrs, 'bind:', [complete(after(attrs, 'bind:'), 'bind:value')], [complete(after(attrs, 'bind:'), 'bind:value')]),
  editing('partial-event', attrs, 'on:', [complete(after(attrs, 'on:'), 'on:press')], [complete(after(attrs, 'on:'), 'on:press')]),
  editing('empty-annotation', typed, 'value: ', [complete(after(typed, 'value: '), 'Number')], [complete(after(typed, 'value: '), 'Number')]),
  editing('interpolation-name', interpolated, '{na', [complete(after(interpolated, '{na'), 'name'), hover(after(interpolated, '{'), 'name', 'Text')], [complete(after(interpolated, '{na'), 'name')]),
  editing('state-with', state, 'with ', [complete(after(state, 'with '), 'persist'), hover(after(state, 'with '), 'persist', 'host-managed')], [complete(after(state, 'with '), 'persist')]),
  editing('load-with', load, 'with ', [complete(after(load, 'with '), 'debounce', 'cache')], [complete(after(load, 'with '), 'debounce', 'cache')]),
  editing('modifier-signature', load, 'debounce(', [signature(after(load, 'debounce('), 'debounce', 'Duration')], [signature(after(load, 'debounce('), 'debounce', 'Duration')]),
  editing('hook-on', hook, 'on ', [complete(after(hook, 'on '), 'mount', 'every', 'unmount')], [complete(after(hook, 'on '), 'mount', 'every', 'unmount')]),
  editing('hook-signature', hook, 'every(', [signature(after(hook, 'every('), 'every', 'Duration')], [signature(after(hook, 'every('), 'every', 'Duration')]),
  editing('wait-for', job, 'wait ', [complete(after(job, 'wait '), 'for')], [complete(after(job, 'wait '), 'for')]),
  editing('wait-all-any', jobs, 'wait for ', [complete(after(jobs, 'wait for '), 'all', 'any')], [complete(after(jobs, 'wait for '), 'all', 'any')]),
  editing('composite-parameter', composite, 'component Field(', [complete(after(composite, 'component Field('), 'bind', 'on')], [complete(after(composite, 'component Field('), 'bind', 'on')]),
  editing('composite-event', composite, 'on:sav', [complete(after(composite, 'on:sav'), 'on:saved')], [complete(after(composite, 'on:sav'), 'on:saved')]),
];
for (const depth of [128, 512]) {
  const expression = `${'('.repeat(depth)}1${')'.repeat(depth)}`;
  const scalar = `let emoji = "🍍"\r\nlet value = ${expression}\r\nvalue`;
  const string = `let value = "🍍 {${expression}}"\r\nvalue`;
  const markup = scene('', `<ui.Panel>${'<>'.repeat(depth)}<ui.Text text="🍍" />${'</>'.repeat(depth)}</ui.Panel>`);
  for (const [kind, valid, boundary] of [
    ['expression', scalar, `${'('.repeat(depth)}1`],
    ['string', string, `${'('.repeat(depth)}1`],
  ]) {
    assert.ok(valid!.length < 4096, 'Nested fixtures stay below 4,096 UTF-16 units');
    editingCases.push(editing(`nested-${kind}-${depth}`, valid!, boundary!, [], [], false));
  }
  const shallow = scene('', '<ui.Panel><><ui.Text text="🍍" /></></ui.Panel>');
  assert.ok(markup.length < 4096, 'Over-depth markup remains a bounded input');
  // scanMarkup rejects depth > 64. Deep markup is a fault, not a valid baseline.
  editingCases.push({ id: `nested-markup-${depth}`, valid: shallow, cut: shallow.length, fault: markup, markupDepth: depth, probes: [], faultProbes: [], format: true });
}
const catalogueCases = [
  { id: 'catalogue-import', text: 'let math = @import("std.', label: 'std.math' },
  { id: 'catalogue-prop', text: 'let ui = @import("core.ui")\nscene Example { view { <ui.Action ', label: 'on:press' },
];
const catalogueSource = 'let math = @import("std.math")\nmath.round(2)\n';
const cliFaults = [
  { id: 'config-json', config: '{' }, { id: 'config-value', config: '{"format":{"tabWidth":0}}' },
  { id: 'stdin-truncated', stdin: 'let value =' }, { id: 'stdin-string', stdin: 'let value = "🍍' }, { id: 'stdin-lexical', stdin: 'let value = #' },
];
const plannedCases = [
  ...[...mutations, ...corpus, { id: 'source-overflow' }].map(item => `api-${item.id}`),
  ...[...mutations, ...catalogueCases].map(item => `lsp-${item.id}`),
  ...editingCases.map(item => `lsp-${item.id}`),
  'lsp-workspace-folder-capability-control',
  ...['rapid-versions', 'module-deleted-restored', 'module-unsaved-overlay', 'module-overlay-shields-disk'].map(id => `lsp-${id}`),
  ...cliFaults.map(item => `cli-${item.id}`),
];

function healthyFixtures() {
  const fixtures = new Map<string, { ids: string[]; files: Files }>();
  const add = (id: string, text: string, includeLibrary = false) => {
    const files: Files = { 'main.ana': text };
    if (includeLibrary) files['lib.ana'] = library;
    const key = JSON.stringify(files);
    const existing = fixtures.get(key);
    if (existing) existing.ids.push(id);
    else fixtures.set(key, { ids: [id], files });
  };
  add('common-api-lsp', source, true);
  for (const sample of corpus) add(`corpus-${sample.id}`, sample.text);
  for (const sample of editingCases) add(`edit-${sample.id}`, sample.valid, true);
  add('catalogue-math', catalogueSource, true);
  add('cli', healthyCLI);
  return [...fixtures.values()];
}

async function preflightFixtures() {
  const api = await import('../../packages/language/src/index.ts');
  return healthyFixtures().map(({ ids, files }) => {
    let diagnostics: ReturnType<typeof api.analyzeScript>['diagnostics'] = [];
    try {
      checkFiles(files);
      const input = { entry: 'main.ana', files };
      api.parseScript(input);
      diagnostics = api.analyzeScript(input).diagnostics;
      const errors = diagnostics.filter(item => item.severity === 'error');
      assert.equal(errors.length, 0, `Healthy fixture has no error diagnostics: ${ids.join(', ')}`);
      return { ids, status: 'passed', diagnostics };
    } catch (error) {
      return { ids, status: 'failed', failure: failed('baseline', error), diagnostics };
    }
  });
}

function runPreflight() {
  const evidence = resolve(process.env.GROUNDWORK_EVIDENCE_DIR ?? join(repository, '.groundwork/tmp/full-support', `chaos-preflight-${new Date().toISOString().replaceAll(':', '-')}`));
  mkdirSync(evidence, { recursive: true });
  const fixtures = healthyFixtures();
  const started = Date.now();
  const run = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--preflight-worker'], { cwd: repository, encoding: 'utf8', timeout: limits.processMs, killSignal: 'SIGKILL', maxBuffer: limits.outputBytes });
  const results = JSON.parse(run.stdout || '[]') as { ids: string[]; status: string; failure?: Failure }[];
  const failures = results.filter(item => item.status !== 'passed');
  writeFileSync(join(evidence, 'preflight.json'), JSON.stringify({ fixtureCount: fixtures.length, elapsedMs: Date.now() - started, error: run.error && errorText(run.error), status: run.status, signal: run.signal, stderr: saved(run.stderr), fixtures, results }, null, 2));
  console.log(`Healthy fixture preflight: ${results.length - failures.length}/${fixtures.length} unique controls passed (${fixtures.reduce((sum, item) => sum + item.ids.length, 0)} named baseline bindings).`);
  for (const item of failures) console.log(`${item.ids.join(', ')}: ${item.failure?.error}`);
  console.log(`Evidence: ${evidence}/preflight.json`);
  if (run.error || run.status !== 0 || results.length !== fixtures.length || failures.length) process.exitCode = 1;
}

// Keep synchronous parser/formatter work in killable workers. No interpreter is imported.
async function apiCase(id: string) {
  const api = await import('../../packages/language/src/index.ts');
  const result: { status: 'passed' | 'failed'; phase: Stage; injected: boolean; recovered: boolean; failures: Failure[]; [key: string]: unknown } = {
    status: 'passed', phase: 'baseline', injected: false, recovered: false, failures: [],
  };
  const inspect = (files: Files) => {
    checkFiles(files);
    const project = new api.SemanticProject({ entry: 'main.ana', files });
    result[result.phase] = { diagnostics: project.diagnostics, symbols: [...project.symbols.values()], occurrences: project.occurrences };
    const pathSource = (path?: string) => {
      const text = files[path ?? 'main.ana'];
      assert.notEqual(text, undefined, `Known source path: ${path}`);
      return text!;
    };
    for (const diagnostic of project.diagnostics) rawRange(pathSource(diagnostic.path), diagnostic);
    for (const occurrence of project.occurrences) rawRange(pathSource(occurrence.path), occurrence);
    for (const symbol of project.symbols.values()) {
      rawRange(pathSource(symbol.path), symbol.range);
      rawRange(pathSource(symbol.path), symbol.selection);
    }
    const document = project.document('main.ana');
    for (const diagnostic of document.diagnostics) rawRange(pathSource(diagnostic.path), diagnostic);
    const text = files['main.ana']!;
    const offsets = [0, text.indexOf('twice'), text.length].filter(value => value >= 0);
    const queries = offsets.map(offset => {
      const completion = document.completionAt(offset);
      const hover = document.hoverAt(offset);
      const signature = document.signatureHelpAt(offset);
      for (const item of completion) rawRange(text, item.range);
      if (hover) rawRange(text, hover.range);
      if (signature) rawRange(text, signature.range);
      return { offset, completion, hover, signature };
    });
    return { diagnostics: project.diagnostics, symbols: [...project.symbols.values()], occurrences: project.occurrences, queries };
  };
  const files = { 'main.ana': source, 'lib.ana': library };
  const fail = (error: unknown) => { result.status = 'failed'; result.failures.push(failed(result.phase, error)); };
  const sample = corpus.find(item => item.id === id);
  const diagnostics = (text: string) => api.analyzeScript(text).diagnostics.map(({ code, message, severity, path }) => ({ code, message, severity, path }));
  let corpusProgram: ReturnType<typeof api.parseScript> | undefined;
  let corpusDiagnostics: ReturnType<typeof diagnostics> = [];
  let baseline: ReturnType<typeof inspect>;
  let baselineJSON: string;
  let baselineFormatting: string;
  try {
    baseline = inspect(files);
    result.baseline = baseline;
    assert.equal(baseline.diagnostics.length, 0, 'Valid seed has no diagnostics');
    assert.ok(baseline.symbols.some(item => item.name === 'run'));
    const call = baseline.queries.find(item => item.offset === source.indexOf('twice'))!;
    assert.ok(call.hover?.contents.join('\n').includes('Number'), 'Valid seed has typed hover');
    baselineJSON = JSON.stringify(baseline);
    baselineFormatting = api.formatDocument(source, { entry: 'main.ana', files });
    result.baselineFormatting = baselineFormatting;
    if (sample) {
      checkFiles({ 'main.ana': sample.text });
      corpusProgram = api.parseScript(sample.text);
      corpusDiagnostics = diagnostics(sample.text);
      result.corpusBaseline = { syntaxValid: true, diagnostics: corpusDiagnostics };
      assert.equal(corpusDiagnostics.filter(item => item.severity === 'error').length, 0, `Valid formatter corpus baseline has no errors: ${sample.id}`);
    }
  } catch (error) { fail(error); return result; }
  result.phase = 'fault'; result.injected = true;
  try {
    const mutation = mutations.find(item => item.id === id);
    if (mutation) {
      const fault = inspect({ ...files, 'main.ana': mutation.text });
      result.fault = fault;
      assert.ok(fault.diagnostics.length > 0, 'Fault reaches the diagnostic boundary');
      if (mutation.syntax) assert.throws(() => api.formatDocument(mutation.text, { entry: 'main.ana', files }), api.ScriptError, 'Malformed syntax cannot produce formatted text');
    } else if (id === 'source-overflow') {
      const overflow = ' '.repeat(100_001);
      checkFiles({ 'main.ana': overflow }, true);
      assert.throws(() => api.normalizeScriptSource(overflow), (error: unknown) => {
        assert.ok(error instanceof api.ScriptError);
        result.fault = { name: error.name, diagnostics: error.diagnostics };
        return error.diagnostics.some(item => item.code === 'source_set' && item.message.includes('100,000'));
      });
    } else {
      assert.ok(sample, `Known corpus case: ${id}`);
      assert.ok(corpusProgram, 'Corpus parsed during its valid baseline');
      const formatted = api.formatDocument(sample.text);
      result.fault = { formatted };
      const after = api.parseScript(formatted);
      // Compare the parser's structure and literal values independently of the formatter's guard.
      const structure = (value: unknown): unknown => {
        if (Array.isArray(value)) return value.map(structure);
        if (!value || typeof value !== 'object') return value;
        const node = value as Record<string, unknown>;
        const omit = new Set<string>();
        if (typeof node.from === 'number' && typeof node.to === 'number') ['from', 'to', 'path'].forEach(key => omit.add(key));
        if (node.kind === 'program') ['source', 'sourceSet', 'files'].forEach(key => omit.add(key));
        return Object.fromEntries(Object.entries(node).filter(([key]) => !omit.has(key)).map(([key, child]) => [key, structure(child)]));
      };
      assert.deepEqual(structure(after), structure(corpusProgram), 'Formatting preserves parsed structure, values and ordering');
      const second = api.formatDocument(formatted);
      assert.equal(second, formatted, 'Formatting is idempotent');
      for (const text of sample.keep) assert.ok(formatted.includes(text), `Preserved authored content: ${text}`);
      if (sample.id === 'comments-crlf') assert.equal(formatted.replaceAll('\r\n', '').includes('\n'), false);
      const afterDiagnostics = diagnostics(formatted);
      result.fault = { formatted, second, diagnostics: { before: corpusDiagnostics, after: afterDiagnostics }, astSHA256: hash(JSON.stringify(structure(after))) };
      assert.deepEqual(afterDiagnostics, corpusDiagnostics, 'Formatting preserves stable static diagnostic fields');
    }
  } catch (error) { fail(error); }
  result.phase = 'recovery';
  try {
    const recovery = inspect(files);
    result.recovery = recovery;
    assert.equal(JSON.stringify(recovery), baselineJSON, 'Fresh healthy analysis equals the frozen baseline after the fault');
    assert.equal(api.formatDocument(source, { entry: 'main.ana', files }), baselineFormatting, 'Healthy formatter recovers');
    result.recovered = true;
  } catch (error) { fail(error); }
  // Keep each response independently inspectable instead of truncating the whole worker report.
  for (const key of ['baseline', 'fault', 'recovery']) result[key] = saved(result[key]);
  return result;
}

class AbortRun extends Error {}
class Client {
  private next = 1;
  private buffer = Buffer.alloc(0);
  private pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private listeners = new Set<() => void>();
  private fatal?: Error;
  private stopping = false;
  private outputBytes = 0;
  private lifetime: ReturnType<typeof setTimeout>;
  private exited: Promise<void>;
  readonly diagnostics = new Map<string, { sequence: number; version?: number; diagnostics: any[] }>();
  readonly texts = new Map<string, string>();
  readonly history = new Map<string, Map<number, string>>();
  sequence = 0;
  stderr = '';
  legend: string[] = [];
  readonly child: ChildProcess;

  constructor(server: string, readonly cwd: string, readonly record: RecordCase, timeout: number) {
    this.child = spawn('node', [server, '--stdio'], { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    this.lifetime = setTimeout(() => this.fail(new AbortRun('LSP process exceeded its 10-second budget')), timeout);
    this.exited = new Promise(resolveExit => this.child.once('close', () => resolveExit()));
    this.child.on('error', error => this.fail(error));
    this.child.on('exit', (code, signal) => {
      this.record.events.push({ exit: { code, signal } });
      if (!this.stopping || code !== 0) this.fail(new Error(`Unexpected LSP exit: ${code}/${signal}`));
    });
    this.child.stdin!.on('error', error => this.fail(error));
    this.child.stderr!.on('data', (data: Buffer) => {
      this.stderr += data.toString('utf8');
      if (this.stderr.length > limits.savedResponseChars) this.fail(new AbortRun('LSP stderr budget exceeded'));
    });
    this.child.stdout!.on('data', (data: Buffer) => {
      try { this.frames(data); } catch (error) { this.fail(new Error(`Invalid LSP stdout: ${errorText(error)}`)); }
    });
  }
  private fail(error: Error) {
    this.fatal ??= error;
    for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(error); }
    this.pending.clear();
    for (const listener of this.listeners) listener();
    this.child.kill('SIGKILL');
  }
  private frames(data: Buffer) {
    this.outputBytes += data.length;
    assert.ok(this.outputBytes <= limits.outputBytes, 'LSP output stays bounded');
    this.buffer = Buffer.concat([this.buffer, data]);
    while (this.buffer.length) {
      const end = this.buffer.indexOf('\r\n\r\n');
      if (end < 0) { assert.ok(this.buffer.length <= 8192, 'Bounded protocol header'); return; }
      const header = this.buffer.subarray(0, end).toString('ascii');
      const lengthHeader = /^Content-Length: (\d+)$/im.exec(header);
      assert.ok(lengthHeader, `Only LSP frames on stdout: ${header.slice(0, 100)}`);
      const length = Number(lengthHeader[1]);
      assert.ok(length > 0 && length <= limits.outputBytes);
      if (this.buffer.length < end + 4 + length) return;
      const message: Message = JSON.parse(this.buffer.subarray(end + 4, end + 4 + length).toString('utf8'));
      this.buffer = this.buffer.subarray(end + 4 + length);
      assert.equal(message.jsonrpc, '2.0');
      this.record.events.push({ direction: 'receive', phase: this.record.phase, message: saved(message) });
      this.receive(message);
    }
  }
  private receive(message: Message) {
    if (message.id !== undefined) {
      const pending = this.pending.get(message.id);
      assert.ok(pending, `Response matches a live request: ${message.id}`);
      clearTimeout(pending.timer);
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(`LSP request error: ${JSON.stringify(message.error)}`));
      else pending.resolve(message.result);
    }
    if (message.method === 'textDocument/publishDiagnostics') {
      const { uri, version, diagnostics } = message.params;
      let text = this.texts.get(uri);
      if (version !== undefined) text = this.history.get(uri)?.get(version) ?? text;
      assert.ok(text !== undefined || diagnostics.length === 0, `Diagnostics belong to known source: ${uri}`);
      for (const diagnostic of diagnostics) validRange(text!, diagnostic.range);
      this.diagnostics.set(uri, { sequence: ++this.sequence, version, diagnostics });
      for (const listener of this.listeners) listener();
    }
    if (message.method === 'window/logMessage' && message.params.type === 1) this.fail(new Error(`LSP error log: ${message.params.message}`));
  }
  notify(method: string, params?: unknown) {
    if (this.fatal) throw this.fatal;
    this.send({ method, params });
  }
  private send(message: Message) {
    this.record.events.push({ direction: 'send', phase: this.record.phase, message: saved(message) });
    const body = JSON.stringify({ jsonrpc: '2.0', ...message });
    this.child.stdin!.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  }
  request(method: string, params: unknown = null): Promise<any> {
    if (this.fatal) return Promise.reject(this.fatal);
    assert.ok(this.pending.size < limits.pendingRequests, 'At most two requests in flight');
    const id = this.next++;
    return new Promise((resolveRequest, reject) => {
      const timer = setTimeout(() => this.fail(new AbortRun(`LSP request timed out: ${method}`)), limits.requestMs);
      this.pending.set(id, { resolve: resolveRequest, reject, timer });
      this.send({ id, method, params });
    });
  }
  open(uri: string, text: string, version = 1) {
    this.texts.set(uri, text);
    this.history.set(uri, new Map([[version, text]]));
    this.notify('textDocument/didOpen', { textDocument: { uri, languageId: 'ananascript', version, text } });
  }
  change(uri: string, text: string, version: number) {
    this.texts.set(uri, text);
    this.history.get(uri)!.set(version, text);
    this.notify('textDocument/didChange', { textDocument: { uri, version }, contentChanges: [{ text }] });
  }
  waitDiagnostics(uri: string, after: number, predicate: (items: any[]) => boolean, version?: number): Promise<any[]> {
    return new Promise((resolveDiagnostics, reject) => {
      const finish = () => { clearTimeout(timer); this.listeners.delete(check); };
      const check = () => {
        if (this.fatal) { finish(); reject(this.fatal); return; }
        const value = this.diagnostics.get(uri);
        if (!value || value.sequence <= after || (version !== undefined && value.version !== version) || !predicate(value.diagnostics)) return;
        finish(); resolveDiagnostics(value.diagnostics);
      };
      const timer = setTimeout(() => {
        finish(); reject(new Error(`Diagnostics did not reach expected state: ${uri} version=${version} ${JSON.stringify(this.diagnostics.get(uri))}`));
      }, limits.requestMs);
      this.listeners.add(check);
      check();
    });
  }
  async stop() {
    try {
      if (!this.fatal) { await this.request('shutdown'); this.stopping = true; this.notify('exit'); }
      await this.exited;
      if (this.fatal) throw this.fatal;
      assert.equal(this.buffer.length, 0, 'No incomplete stdout frame at exit');
      assert.equal(this.pending.size, 0, 'No dropped requests');
      assert.equal(this.stderr, '', 'LSP stderr remains clean');
    } finally { clearTimeout(this.lifetime); this.child.kill('SIGKILL'); }
  }
}

function validateTokens(text: string, result: any, legend: string[]) {
  assert.ok(Array.isArray(result?.data) && result.data.length % 5 === 0, 'Semantic tokens use five-integer entries');
  let line = 0;
  let character = 0;
  let previousEnd = 0;
  for (let index = 0; index < result.data.length; index += 5) {
    const [deltaLine, deltaCharacter, length, type, modifiers] = result.data.slice(index, index + 5);
    assert.ok([deltaLine, deltaCharacter, length, type, modifiers].every(value => Number.isInteger(value) && value >= 0));
    if (deltaLine) { character = 0; previousEnd = 0; }
    line += deltaLine;
    character += deltaCharacter;
    assert.ok(length > 0 && type < legend.length && modifiers <= 3, 'Semantic token length/type/modifiers are valid');
    assert.ok(character >= previousEnd, 'Semantic tokens do not overlap');
    validRange(text, { start: { line, character }, end: { line, character: character + length } });
    previousEnd = character + length;
  }
}
function responseRanges(value: any, texts: Map<string, string>, uri: string) {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) { value.forEach(item => responseRanges(item, texts, uri)); return; }
  const target = value.uri ?? uri;
  for (const [key, child] of Object.entries(value)) {
    if (key === 'range' || key === 'selectionRange') {
      assert.ok(texts.has(target), `Range targets a known document: ${target}`);
      validRange(texts.get(target)!, child as Range);
    } else if (key === 'changes') {
      for (const [changedURI, edits] of Object.entries(child as Record<string, unknown>)) responseRanges(edits, texts, changedURI);
    } else responseRanges(child, texts, target);
  }
}
async function authoring(client: Client, uri: string, healthy = false) {
  const text = client.texts.get(uri)!;
  const call = text.indexOf('twice');
  const offset = Math.max(0, call);
  const at = { textDocument: { uri }, position: position(text, offset) };
  const tokens = await client.request('textDocument/semanticTokens/full', { textDocument: { uri } });
  validateTokens(text, tokens, client.legend);
  const results: Record<string, any> = { tokens: { data: tokens.data } };
  const requests: [string, unknown][] = [
    ['completion', at], ['hover', at], ['documentSymbol', { textDocument: { uri } }],
    ['definition', at], ['references', { ...at, context: { includeDeclaration: true } }],
    ['documentHighlight', at], ['foldingRange', { textDocument: { uri } }],
  ];
  if (healthy) requests.push(
    ['signatureHelp', { ...at, position: position(text, text.indexOf('twice(value') + 'twice('.length) }],
    ['prepareRename', at], ['rename', { ...at, newName: 'double' }],
    ['formatting', { textDocument: { uri }, options: { tabSize: 2, insertSpaces: true } }],
  );
  for (const [method, params] of requests) {
    results[method] = await client.request(`textDocument/${method}`, params);
    responseRanges(results[method], client.texts, uri);
  }
  for (const fold of results.foldingRange) {
    offsetAt(text, { line: fold.startLine, character: fold.startCharacter ?? 0 });
    offsetAt(text, { line: fold.endLine, character: fold.endCharacter ?? 0 });
    assert.ok(fold.endLine >= fold.startLine);
  }
  if (healthy) {
    assert.ok(results.completion.some((item: any) => item.label === 'twice'), 'Valid context completes imported member');
    assert.ok(results.hover?.contents.value.includes('Number'), 'Valid context hovers a typed member');
    assert.ok(results.documentSymbol.some((item: any) => item.name === 'run'));
    assert.equal(results.references.length, 2, 'Valid references include declaration and call');
    assert.equal(results.definition.uri, pathToFileURL(join(client.cwd, 'lib.ana')).href);
    assert.deepEqual(results.definition.range.start, position(library, library.indexOf('twice')));
    assert.ok(results.signatureHelp.signatures[0].label.includes('value: Number'));
    assert.equal(results.prepareRename.placeholder, 'twice');
    assert.equal(Object.keys(results.rename.changes).length, 2);
    assert.equal(results.formatting.length, 1, 'Valid unformatted source returns an edit');
    assert.ok(results.formatting[0].newText.includes('lib.twice(value)'));
  }
  return results;
}

async function editSnapshot(client: Client, uri: string, probes: Probe[], format: boolean) {
  const text = client.texts.get(uri)!;
  const tokens = await client.request('textDocument/semanticTokens/full', { textDocument: { uri } });
  validateTokens(text, tokens, client.legend);
  assert.ok(tokens.data.length > 0, 'Nonempty authored source has actual semantic tokens');
  const symbols = await client.request('textDocument/documentSymbol', { textDocument: { uri } });
  responseRanges(symbols, client.texts, uri);
  const responses: unknown[] = [];
  for (const probe of probes) {
    const response = await client.request(`textDocument/${probe.method}`, { textDocument: { uri }, position: position(text, probe.offset) });
    responseRanges(response, client.texts, uri);
    responses.push(response);
    if (probe.method === 'completion') {
      assert.ok(Array.isArray(response));
      for (const expected of probe.includes) assert.ok(response.some((entry: any) => entry.label === expected), `Completion contains ${expected}`);
    } else if (probe.method === 'hover') {
      // Positive hover probes name real identifier spans, never punctuation or EOF.
      assert.equal(text.slice(probe.offset, probe.offset + probe.token!.length), probe.token);
      assert.ok(response?.contents?.value, `Hover exists on ${probe.token}`);
      for (const expected of probe.includes) assert.ok(response.contents.value.includes(expected), `Hover contains ${expected}`);
      assert.deepEqual(response.range, { start: position(text, probe.offset), end: position(text, probe.offset + probe.token!.length) });
    } else {
      assert.ok(response?.signatures?.length, 'Signature help is present in the argument context');
      for (const expected of probe.includes) assert.ok(response.signatures.some((entry: any) => entry.label.includes(expected)), `Signature contains ${expected}`);
    }
  }
  if (format) {
    const edits = await client.request('textDocument/formatting', { textDocument: { uri }, options: { tabSize: 2, insertSpaces: true } });
    responseRanges(edits, client.texts, uri);
    assert.equal(edits.length, 1, 'Valid unformatted syntax must not be rejected by the strict formatter guard');
    assert.ok(edits[0].newText.endsWith('\n'));
    responses.push(edits);
  }
  return { tokens: tokens.data, symbols, responses };
}

async function runDriver() {
  const started = Date.now();
  const evidence = resolve(process.env.GROUNDWORK_EVIDENCE_DIR ?? process.env.VERIFY_ARTIFACTS ?? join(repository, '.groundwork/tmp/language-chaos', new Date().toISOString().replaceAll(':', '-')));
  mkdirSync(evidence, { recursive: true });
  let temporary = tmpdir();
  if (existsSync(join(temporary, 'opencode'))) temporary = join(temporary, 'opencode');
  const root = realpathSync(mkdtempSync(join(temporary, 'anana-language-chaos-')));
  const cases: RecordCase[] = [];
  let active: Client | undefined;
  let aborted: string | undefined;
  const remaining = () => {
    const ms = limits.totalMs - (Date.now() - started);
    if (ms <= 0) throw new AbortRun('Total 180-second budget reached');
    return Math.min(limits.processMs, ms);
  };
  const record = (id: string, hypothesis: string): RecordCase => {
    const item: RecordCase = { id, hypothesis, seed, status: 'passed', phase: 'baseline', injected: false, recovered: false, elapsedMs: 0, inputs: {}, events: [], failures: [] };
    cases.push(item);
    return item;
  };
  const failure = (item: RecordCase, error: unknown) => {
    item.status = 'failed';
    item.failures.push(failed(item.phase, error));
  };
  async function phases<T>(item: RecordCase, baseline: () => Promise<T>, fault: (before: T) => Promise<void>, recover: (before: T) => Promise<void>) {
    const start = Date.now();
    let before: T;
    try { before = await baseline(); }
    catch (error) { failure(item, error); item.elapsedMs = Date.now() - start; if (error instanceof AbortRun) throw error; return; }
    try {
      item.phase = 'fault'; item.injected = true;
      await fault(before);
    } catch (error) { failure(item, error); if (error instanceof AbortRun) aborted = errorText(error); }
    finally {
      item.phase = 'recovery';
      try { await recover(before); item.recovered = true; }
      catch (error) { failure(item, error); throw new AbortRun(`Recovery failed for ${item.id}: ${errorText(error)}`); }
      item.elapsedMs = Date.now() - start;
    }
    if (aborted) throw new AbortRun(aborted);
  }
  function command(item: RecordCase, binary: string, args: string[], cwd: string, input?: string) {
    const result = spawnSync(binary, args, { cwd, input, encoding: 'utf8', timeout: remaining(), killSignal: 'SIGKILL', maxBuffer: limits.outputBytes });
    item.events.push({ phase: item.phase, command: binary, args, input, status: result.status, signal: result.signal, stdout: saved(result.stdout), stderr: saved(result.stderr) });
    if (result.error) throw new AbortRun(`Bounded subprocess failed: ${errorText(result.error)}`);
    if (result.signal) throw new AbortRun(`Subprocess crashed: ${result.signal}`);
    return result;
  }
  const server = join(repository, 'packages/lsp/dist/server.cjs');
  const cli = (name: 'lint' | 'fmt') => join(repository, `packages/${name}/dist/cli.cjs`);
  async function lsp(id: string, hypothesis: string, exercise: (item: RecordCase, client: Client, uri: string, helperURI: string) => Promise<void>, initialSource = source, capabilities: Record<string, unknown> = {}) {
    remaining();
    const item = record(`lsp-${id}`, hypothesis);
    const cwd = join(root, item.id);
    mkdirSync(cwd);
    checkFiles({ 'main.ana': initialSource, 'lib.ana': library });
    writeFileSync(join(cwd, 'main.ana'), initialSource);
    writeFileSync(join(cwd, 'lib.ana'), library);
    item.inputs = { files: { 'main.ana': initialSource, 'lib.ana': library } };
    const uri = pathToFileURL(join(cwd, 'main.ana')).href;
    const helperURI = pathToFileURL(join(cwd, 'lib.ana')).href;
    const client = new Client(server, cwd, item, remaining());
    active = client;
    client.texts.set(helperURI, library);
    try {
      const initialized = await client.request('initialize', { processId: process.pid, rootUri: pathToFileURL(cwd).href, capabilities, workspaceFolders: [{ uri: pathToFileURL(cwd).href, name: 'synthetic-chaos' }] });
      assert.equal(initialized.capabilities.positionEncoding, 'utf-16');
      client.legend = initialized.capabilities.semanticTokensProvider.legend.tokenTypes;
      client.notify('initialized', {});
      client.open(uri, initialSource);
      await exercise(item, client, uri, helperURI);
    } catch (error) { failure(item, error); if (error instanceof AbortRun) throw error; }
    finally {
      item.phase = 'cleanup';
      try { await client.stop(); }
      catch (error) { failure(item, error); aborted = errorText(error); }
      item.events.push({ stderr: saved(client.stderr) });
      active = undefined;
    }
    if (aborted) throw new AbortRun(aborted);
  }
  const baseline = async (client: Client, uri: string) => {
    await client.waitDiagnostics(uri, 0, items => items.length === 0, 1);
    return authoring(client, uri, true);
  };
  const restore = async (client: Client, uri: string, before: unknown, version = 100) => {
    const mark = client.sequence;
    client.change(uri, source, version);
    await client.waitDiagnostics(uri, mark, items => items.length === 0, version);
    assert.deepEqual(await authoring(client, uri, true), before, 'Recovered authoring responses equal healthy baseline');
    assert.equal(readFileSync(join(client.cwd, 'main.ana'), 'utf8'), source, 'Editor requests preserve disk source');
    assert.equal(readFileSync(join(client.cwd, 'lib.ana'), 'utf8'), library, 'Module disk source is restored');
  };
  const watched = (client: Client, uri: string, type: number) => client.notify('workspace/didChangeWatchedFiles', { changes: [{ uri, type }] });

  try {
    const artifacts = [server, cli('lint'), cli('fmt')].map(path => {
      if (!existsSync(path)) return { path, missing: true };
      return { path, sha256: hash(readFileSync(path)) };
    });
    writeFileSync(join(evidence, 'manifest.json'), JSON.stringify({ seed, limits, plannedCases, target: 'synthetic local workspace; static APIs and real Node stdio/CLI', artifacts, mutations, corpus, editingCases, catalogueCases, cliFaults, overflow: { char: ' ', count: 100_001 }, hypotheses: ['Malformed source reports located errors and never produces replacement text.', 'Restored source produces the healthy baseline responses.', 'Document versions and overlays retain the latest valid source.', 'Identifier hover, partial attributes/types/interpolation and contextual completions/signatures survive syntax-boundary edits.', '128/512-level expression, interpolation and markup cuts remain located and recover in the same process.', 'Valid unusual formatting preserves structure, literals, comments and static diagnostics and is idempotent; guard rejection of valid syntax is a defect.', 'Invalid CLI config and stdin never write the source.'], abort: ['process/request/total budget', 'output cap', 'process crash', 'malformed stdout frames', 'failed recovery'], cleanup: 'Stop only owned processes and remove only the mkdtemp workspace.', excluded: ['host evaluation', 'network/API calls', 'marketplace writes', 'user apps or editor profiles'] }, null, 2));
    for (const artifact of artifacts) if (artifact.missing) throw new AbortRun(`Missing prebuilt artifact; parent must complete the build first: ${artifact.path}`);
    for (const spec of [...mutations, ...corpus, { id: 'source-overflow', text: ' '.repeat(100_001) }]) {
      const item = record(`api-${spec.id}`, 'Static analysis stays located and recovers; strict formatting rejects invalid syntax or preserves valid program structure and is idempotent.');
      item.inputs = { baseline: { 'main.ana': source, 'lib.ana': library }, fault: spec.text };
      const start = Date.now();
      try {
        const result = command(item, process.execPath, [fileURLToPath(import.meta.url), `--api=${spec.id}`], root);
        const response = JSON.parse(result.stdout);
        item.events.push({ api: response });
        assert.ok(response.status === 'passed' || response.status === 'failed');
        assert.ok(Array.isArray(response.failures), 'Static worker supplies phase-specific failures');
        item.status = response.status;
        item.phase = response.phase;
        item.injected = response.injected;
        item.recovered = response.recovered;
        item.failures.push(...response.failures);
        if (response.injected && !response.recovered) throw new AbortRun(`Static recovery failed: ${spec.id}`);
        const expectedStatus = response.status === 'passed' ? 0 : 1;
        assert.equal(result.status, expectedStatus, `${result.stdout.slice(0, 1000)}\n${result.stderr}`);
      } catch (error) { failure(item, error); if (error instanceof AbortRun) throw error; }
      item.elapsedMs = Date.now() - start;
    }
    await lsp('workspace-folder-capability-control', 'A client that explicitly supports workspace-folder events completes the same baseline/edit/recovery control as the minimal client.', async (item, client, uri) => {
      const incomplete = mutations[0].text;
      item.inputs.fault = incomplete;
      await phases(item, () => baseline(client, uri), async () => {
        const mark = client.sequence;
        client.change(uri, incomplete, 2);
        await client.waitDiagnostics(uri, mark, items => items.length > 0, 2);
        await authoring(client, uri);
      }, before => restore(client, uri, before));
    }, source, { workspace: { workspaceFolders: true } });
    for (const mutation of mutations) {
      await lsp(mutation.id, 'A single incomplete edit produces located diagnostics and safe authoring responses; restoring text reproduces the baseline.', async (item, client, uri) => {
        item.inputs.fault = mutation;
        await phases(item, () => baseline(client, uri), async () => {
          const mark = client.sequence;
          client.change(uri, mutation.text, 2);
          const diagnostics = await client.waitDiagnostics(uri, mark, items => items.length > 0, 2);
          if (mutation.id === 'utf16-crlf') {
            const diagnostic = diagnostics.find((entry: any) => entry.message.includes('missing_after_emoji'));
            assert.ok(diagnostic);
            const start = position(mutation.text, mutation.text.indexOf('missing_after_emoji'));
            assert.deepEqual(diagnostic.range.start, start, 'Diagnostic uses UTF-16 columns after emoji and CRLF');
          }
          await authoring(client, uri);
          if (mutation.syntax) {
            const edits = await client.request('textDocument/formatting', { textDocument: { uri }, options: { tabSize: 2, insertSpaces: true } });
            assert.deepEqual(edits, [], 'Broken source has no formatting edit');
          }
        }, before => restore(client, uri, before));
      });
    }
    for (const sample of editingCases) {
      await lsp(sample.id, 'A valid authored context has positive results; its syntax-boundary truncation stays located and useful; restoring the same source reproduces the baseline in the same process.', async (item, client, uri) => {
        const faultSource = sample.fault ?? sample.valid.slice(0, sample.cut);
        let operation: unknown = { kind: 'truncate', offset: sample.cut };
        if (sample.markupDepth) {
          operation = { kind: 'markup-depth-limit', depth: sample.markupDepth, scannerLimit: 64 };
          item.hypothesis = 'Shallow valid markup has a healthy baseline; injected markup beyond the scanner depth limit reports located rejection; the same process restores the shallow baseline.';
        }
        item.inputs.edit = { ...sample, faultSource, operation };
        await phases(item, async () => {
          await client.waitDiagnostics(uri, 0, items => items.length === 0, 1);
          return editSnapshot(client, uri, sample.probes, sample.format);
        }, async () => {
          const mark = client.sequence;
          client.change(uri, faultSource, 2);
          await client.waitDiagnostics(uri, mark, items => items.length > 0, 2);
          await editSnapshot(client, uri, sample.faultProbes, false);
          const edits = await client.request('textDocument/formatting', { textDocument: { uri }, options: { tabSize: 2, insertSpaces: true } });
          assert.deepEqual(edits, [], 'Incomplete syntax has no formatting edit');
        }, async before => {
          const mark = client.sequence;
          client.change(uri, sample.valid, 3);
          await client.waitDiagnostics(uri, mark, items => items.length === 0, 3);
          assert.deepEqual(await editSnapshot(client, uri, sample.probes, sample.format), before, 'The same process recovers the exact positive baseline');
          assert.equal(readFileSync(join(client.cwd, 'main.ana'), 'utf8'), sample.valid);
          assert.equal(readFileSync(join(client.cwd, 'lib.ana'), 'utf8'), library);
        });
      }, sample.valid);
    }
    await lsp('rapid-versions', 'Ordered bad-to-good versions retain the last valid edit and answer every valid request.', async (item, client, uri) => {
      await phases(item, () => baseline(client, uri), async () => {
        for (let version = 2; version <= 12; version += 2) {
          client.change(uri, mutations[seedChoice(seed + version, 4)]!.text, version);
          client.change(uri, source, version + 1);
          const [tokens, completions] = await Promise.all([
            client.request('textDocument/semanticTokens/full', { textDocument: { uri } }),
            client.request('textDocument/completion', { textDocument: { uri }, position: position(source, source.indexOf('twice')) }),
          ]);
          validateTokens(source, tokens, client.legend);
          responseRanges(completions, client.texts, uri);
          assert.ok(completions.some((entry: any) => entry.label === 'twice'), 'Valid request after each edit pair is retained');
        }
        await client.waitDiagnostics(uri, 0, items => items.length === 0, 13);
      }, before => restore(client, uri, before));
    });
    await lsp('module-deleted-restored', 'Deleting an imported file reports the missing module; restoring it clears diagnostics and restores navigation.', async (item, client, uri, helperURI) => {
      await phases(item, () => baseline(client, uri), async () => {
        const mark = client.sequence;
        rmSync(join(client.cwd, 'lib.ana'));
        watched(client, helperURI, 3);
        await client.waitDiagnostics(uri, mark, items => items.some(item => item.message.includes('missing (lib.ana)')));
        const responses = await authoring(client, uri);
        assert.equal(responses.definition, null, 'Deleted module cannot retain a stale definition');
      }, async before => {
        writeFileSync(join(client.cwd, 'lib.ana'), library);
        watched(client, helperURI, 1);
        await restore(client, uri, before);
      });
    });
    await lsp('module-unsaved-overlay', 'An unsaved module edit changes imported completion without writing disk; reverting it restores the baseline.', async (item, client, uri, helperURI) => {
      const overlay = library.replace('twice', 'triple');
      item.inputs.overlay = overlay;
      await phases(item, () => baseline(client, uri), async () => {
        const mark = client.sequence;
        client.open(helperURI, overlay);
        await client.waitDiagnostics(uri, mark, items => items.length > 0);
        const completion = await client.request('textDocument/completion', { textDocument: { uri }, position: position(source, source.indexOf('twice')) });
        responseRanges(completion, client.texts, uri);
        assert.ok(completion.some((entry: any) => entry.label === 'triple'));
        assert.ok(!completion.some((entry: any) => entry.label === 'twice'));
        assert.equal(readFileSync(join(client.cwd, 'lib.ana'), 'utf8'), library);
      }, async before => {
        client.change(helperURI, library, 2);
        await restore(client, uri, before);
        client.notify('textDocument/didClose', { textDocument: { uri: helperURI } });
      });
    });
    await lsp('module-overlay-shields-disk', 'An open module overlay shields a disk fault; closing it reveals the fault, and disk restoration recovers.', async (item, client, uri, helperURI) => {
      const broken = library.replace('value * 2', 'missing_on_disk');
      item.inputs.diskFault = broken;
      await phases(item, async () => {
        client.open(helperURI, library);
        return baseline(client, uri);
      }, async before => {
        const mark = client.sequence;
        writeFileSync(join(client.cwd, 'lib.ana'), broken);
        watched(client, helperURI, 2);
        await client.waitDiagnostics(helperURI, mark, items => items.length === 0, 1);
        assert.deepEqual(await authoring(client, uri, true), before, 'Open overlay preserves baseline despite disk fault');
        const closed = client.sequence;
        client.texts.set(helperURI, broken);
        client.notify('textDocument/didClose', { textDocument: { uri: helperURI } });
        await client.waitDiagnostics(helperURI, closed, items => items.some(entry => entry.message.includes('missing_on_disk')));
      }, async before => {
        writeFileSync(join(client.cwd, 'lib.ana'), library);
        client.texts.set(helperURI, library);
        watched(client, helperURI, 2);
        await restore(client, uri, before);
      });
    });
    for (const sample of catalogueCases) {
      await lsp(sample.id, 'Documented incomplete import and scene contexts retain their catalogue completion, then recover.', async (item, client, uri) => {
        item.inputs.fault = sample;
        await phases(item, async () => {
          const before = await baseline(client, uri);
          if (sample.id === 'catalogue-import') {
            const valid = catalogueSource;
            item.inputs.catalogueBaseline = valid;
            const mark = client.sequence;
            client.change(uri, valid, 2);
            await client.waitDiagnostics(uri, mark, items => items.length === 0, 2);
            const at = { textDocument: { uri }, position: position(valid, valid.indexOf('round')) };
            const completion = await client.request('textDocument/completion', at);
            const hover = await client.request('textDocument/hover', at);
            responseRanges(completion, client.texts, uri);
            responseRanges(hover, client.texts, uri);
            assert.ok(completion.some((entry: any) => entry.label === 'round'));
            assert.ok(hover?.contents.value.includes('Number'), 'Valid catalogue member has typed hover');
          }
          return before;
        }, async () => {
          client.change(uri, sample.text, 3);
          const completion = await client.request('textDocument/completion', { textDocument: { uri }, position: position(sample.text, sample.text.length) });
          responseRanges(completion, client.texts, uri);
          assert.ok(completion.some((entry: any) => entry.label === sample.label), `Catalogue completion includes ${sample.label}`);
        }, before => restore(client, uri, before));
      });
    }
    for (const fault of cliFaults) {
      const item = record(`cli-${fault.id}`, 'Bad config or stdin returns a clear error without changing source; healthy input then returns the baseline.');
      item.inputs = { baseline: healthyCLI, fault };
      const cwd = join(root, item.id);
      mkdirSync(cwd);
      writeFileSync(join(cwd, 'anana.config.json'), '{}');
      writeFileSync(join(cwd, 'main.ana'), healthyCLI);
      const run = (name: 'lint' | 'fmt', args: string[], expected: number, input?: string) => {
        const result = command(item, 'node', [cli(name), ...args], cwd, input);
        assert.equal(result.status, expected, `${name}: ${result.stdout}\n${result.stderr}`);
        return result;
      };
      const healthy = async () => {
        const lint = run('lint', ['--stdin', '--stdin-filepath', 'main.ana'], 0, healthyCLI);
        const fmt = run('fmt', ['--stdin', '--stdin-filepath', 'main.ana'], 0, healthyCLI);
        const report = JSON.parse(lint.stdout);
        assert.equal(report.summary.errors, 0);
        assert.equal(report.error, null);
        assert.equal(fmt.stdout, healthyCLI);
        assert.equal(lint.stderr, '');
        assert.equal(fmt.stderr, '');
        assert.equal(readFileSync(join(cwd, 'main.ana'), 'utf8'), healthyCLI);
        return { lint: lint.stdout, fmt: fmt.stdout, stderr: [lint.stderr, fmt.stderr] };
      };
      await phases(item, healthy, async () => {
        if ('config' in fault) {
          writeFileSync(join(cwd, 'anana.config.json'), fault.config!);
          const lint = run('lint', ['--json', 'main.ana'], 2);
          const fmt = run('fmt', ['--write', 'main.ana'], 2);
          assert.match(JSON.parse(lint.stdout).error, /Cannot load config/);
          assert.match(fmt.stderr, /Cannot load config/);
          assert.equal(fmt.stdout, '');
        } else {
          const lint = run('lint', ['--stdin', '--stdin-filepath', 'main.ana'], 1, fault.stdin);
          const fmt = run('fmt', ['--stdin', '--stdin-filepath', 'main.ana'], 1, fault.stdin);
          assert.ok(JSON.parse(lint.stdout).summary.errors > 0);
          assert.equal(fmt.stdout, '', 'Malformed stdin emits no replacement source');
          assert.ok(fmt.stderr.trim().length > 0, 'Malformed stdin has an actionable error');
        }
        assert.equal(readFileSync(join(cwd, 'main.ana'), 'utf8'), healthyCLI, 'CLI fault never writes source');
      }, async before => {
        writeFileSync(join(cwd, 'anana.config.json'), '{}');
        assert.deepEqual(await healthy(), before);
      });
    }
  } catch (error) { aborted = errorText(error); }
  finally {
    active?.child.kill('SIGKILL');
    rmSync(root, { recursive: true, force: true });
    const cleanup = { fixtureRemoved: !existsSync(root), activeProcess: active?.child.pid ?? null };
    const unexecuted = plannedCases.filter(id => !cases.some(item => item.id === id));
    writeFileSync(join(evidence, 'language-chaos.json'), JSON.stringify({ seed, limits, elapsedMs: Date.now() - started, aborted, cleanup, unexecuted, cases }, null, 2));
    const observations = cases.map(item => ({ id: item.id, status: item.status, observed: `${item.hypothesis} Injected=${item.injected}; recovered=${item.recovered}. ${item.failures.map(value => `${value.phase}: ${value.error}`).join(' ')}`, evidence: ['language-chaos.json', 'manifest.json'] }));
    if (aborted) observations.push({ id: 'aborted', status: 'inconclusive', observed: aborted, evidence: ['language-chaos.json'] });
    if (!observations.length) observations.push({ id: 'setup', status: 'inconclusive', observed: aborted ?? 'No experiments ran.', evidence: ['language-chaos.json'] });
    writeFileSync(join(evidence, 'result.json'), JSON.stringify({ observations, context: { seed, fixture: 'synthetic-local-only', concurrency: limits.concurrency } }, null, 2));
    const summary = ['# Language chaos', '', `Seed: ${seed}. Time: ${Date.now() - started} ms.`, `Cleanup: ${cleanup.fixtureRemoved}.`, '', ...cases.map(item => `- ${item.status}: ${item.id}; injected=${item.injected}; recovered=${item.recovered}${item.failures.length ? `; ${item.failures.map(value => `${value.phase}: ${value.error}`).join('; ')}` : ''}`)];
    if (aborted) summary.push('', `Aborted: ${aborted}`);
    if (unexecuted.length) summary.push('', `Unexecuted: ${unexecuted.join(', ')}`);
    writeFileSync(join(evidence, 'summary.md'), summary.join('\n') + '\n');
    console.log(summary.join('\n'));
    console.log(`Evidence: ${evidence}`);
    if (cases.some(item => item.status === 'failed')) process.exitCode = 1;
    else if (aborted) process.exitCode = 2;
  }
}

const api = process.argv.find(arg => arg.startsWith('--api='));
if (process.argv.includes('--preflight-worker')) {
  console.log(JSON.stringify(await preflightFixtures()));
} else if (process.argv.includes('--preflight')) {
  runPreflight();
} else if (api) {
  try {
    const result = await apiCase(api.slice(6));
    console.log(JSON.stringify(result));
    if (result.status !== 'passed') process.exitCode = 1;
  }
  catch (error) {
    console.log(JSON.stringify({ status: 'failed', phase: 'baseline', injected: false, recovered: false, failures: [failed('baseline', error)] }));
    process.exitCode = 1;
  }
} else {
  await runDriver();
}
