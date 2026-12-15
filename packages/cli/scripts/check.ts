import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseScript } from '@anana/language';
import { version } from '../../../package.json';

const repository = fileURLToPath(new URL('../../../', import.meta.url));
const root = realpathSync(mkdtempSync(join(tmpdir(), 'anana-cli-')));
const commands: { command: string; args: string[]; cwd: string; status: number | null; stdout: string; stderr: string }[] = [];
const cases: { name: string; status: 'passed' | 'failed'; error?: string }[] = [];

function write(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function fixture(name: string): string {
  const directory = join(root, name);
  write(join(directory, 'anana.config.json'), '{}');
  return directory;
}

function run(command: 'lint' | 'fmt', cwd: string, args: string[], expected: number, input?: string) {
  const entry = resolve(repository, `packages/${command}/dist/cli.cjs`);
  const result = spawnSync('node', [entry, ...args], { cwd, input, encoding: 'utf8', timeout: 15_000 });
  commands.push({ command, args, cwd, status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' });
  assert.ifError(result.error);
  assert.equal(result.status, expected, `${command} ${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
  return result;
}

function check(name: string, exercise: () => void) {
  try { exercise(); cases.push({ name, status: 'passed' }); }
  catch (error) { cases.push({ name, status: 'failed', error: String(error) }); }
}

function manifest(name: string) {
  return JSON.stringify({
    id: `test/${name}`, name, title: name, description: '', version: '1.0.0', icon: 'square',
    requires: { language: 'ananascript-2', catalogue: '1.0.0', protocol: 1 },
    scenes: ['Example'], commands: [{ name: 'Example', scene: 'Example', placement: ['panel'] }],
    capabilities: { actions: [], ui: [], connections: [] },
    preferences: [{ name: 'title', title: 'Title', type: 'Text', required: true }],
  });
}

try {
  check('multi-file lint, manifest isolation, preferences, config selection and stable JSON', () => {
    const cwd = fixture('projects');
    const first = join(cwd, 'extensions/first');
    const second = join(cwd, 'extensions/second');
    const helper = 'export module Helpers { action twice(value: Number): Number { value * 2 } }';
    for (const [directory, name] of [[first, 'first'], [second, 'second']] as const) write(join(directory, 'manifest.json'), manifest(name));
    write(join(first, 'lib/helper.ana'), helper);
    const source = 'let context = @import("core.context")\nlet ui = @import("core.ui")\nlet helpers = @import("./lib/helper.ana")\nhelpers.twice("bad")\nscene Example() {\n  view {\n    let title: Text = context.preferences.title\n    <ui.Panel title={title} />\n  }\n}\n';
    write(join(first, 'main.ana'), source);
    write(join(second, 'main.ana'), 'let broken: Number = "text"\n');
    write(join(cwd, 'anana.config.json'), JSON.stringify({ include: ['extensions/first/**/*.ana'], ignore: ['extensions/first/lib/**'] }));
    const result = JSON.parse(run('lint', cwd, ['--json'], 1).stdout);
    assert.deepEqual(Object.keys(result), ['schemaVersion', 'summary', 'diagnostics', 'error']);
    assert.equal(result.schemaVersion, 1);
    assert.equal(result.summary.files, 1);
    assert.equal(result.error, null);
    assert.ok(result.diagnostics.length > 0);
    assert.ok(result.diagnostics.every((item: any) => item.file === 'extensions/first/main.ana' && item.line > 0 && item.column > 0));
    assert.ok(result.diagnostics.some((item: any) => item.message.includes('Number')));
    assert.deepEqual(Object.keys(result.diagnostics[0]), ['file', 'line', 'column', 'severity', 'code', 'message']);
    assert.equal(run('lint', cwd, ['--json'], 1).stdout, `${JSON.stringify(result)}\n`);
    const human = run('lint', cwd, [], 1).stdout;
    assert.match(human, /extensions\/first\/main\.ana:\d+:\d+: error /);
    const valid = source.replace('twice("bad")', 'twice(2)');
    write(join(first, 'main.ana'), valid);
    run('lint', cwd, ['--json'], 0);
    run('lint', first, ['--json', 'main.ana'], 0);
    write(join(first, 'main.ana'), valid.replace('let title: Text', 'let title: Number'));
    const preferenceType = JSON.parse(run('lint', cwd, ['--json'], 1).stdout);
    assert.ok(preferenceType.diagnostics.some((item: any) => item.line === 7 && item.code === 'type' && item.message === 'This is Text, but Number is expected.'));
    write(join(first, 'main.ana'), valid);
    write(join(cwd, 'all.json'), '{}');
    const all = JSON.parse(run('lint', cwd, ['--config', 'all.json', '--json', 'extensions'], 1).stdout);
    assert.equal(all.summary.files, 3);
    assert.ok(all.diagnostics.some((item: any) => item.file === 'extensions/second/main.ana'));
  });

  check('warning limits and compiler effect diagnostics without host execution', () => {
    const cwd = fixture('warnings');
    const source = 'let docs = @import("core.documents")\nlet ui = @import("core.ui")\nscene Example() {\n  on mount { docs.create_document(title: "Example") }\n  view { <ui.Panel><ui.Text>Example</ui.Text></ui.Panel> }\n}\n';
    write(join(cwd, 'main.ana'), source);
    const report = JSON.parse(run('lint', cwd, ['--json'], 0).stdout);
    assert.equal(report.summary.errors, 0);
    assert.ok(report.diagnostics.some((item: any) => item.code === 'mount_write' && item.severity === 'warning'));
    write(join(cwd, 'anana.config.json'), '{"lint":{"maxWarnings":0}}');
    const limited = JSON.parse(run('lint', cwd, ['--json'], 1).stdout);
    assert.equal(limited.summary.exceededMaxWarnings, true);
    run('lint', cwd, ['--json', '--max-warnings', '1'], 0);
    write(join(cwd, 'main.ana'), source.replace('on mount', 'on unmount'));
    assert.ok(JSON.parse(run('lint', cwd, ['--json'], 1).stdout).summary.errors > 0);
  });

  check('explicit standalone closure, filename globs, default ignores and symlink exclusion', () => {
    const cwd = fixture('standalone');
    write(join(cwd, 'notes.ana'), 'let helper = @import("./lib/helper.ana")\nhelper.twice(2)\n');
    write(join(cwd, 'lib/helper.ana'), 'export module Helpers { action twice(value: Number): Number { value * 2 } }');
    for (let index = 0; index < 65; index++) write(join(cwd, 'unrelated', `${index}.ana`), 'missing');
    run('lint', cwd, ['--json', 'notes.ana'], 0);
    run('lint', cwd, ['--json', '*.ana'], 0);
    const target = fixture('ignored');
    write(join(target, 'main.ana'), 'let value = 1\n');
    for (const name of ['.git', 'node_modules', '.groundwork', 'dist', 'build', '.cache']) write(join(target, name, 'bad.ana'), 'let broken =');
    symlinkSync(join(cwd, 'unrelated'), join(target, 'linked'));
    assert.equal(JSON.parse(run('lint', target, ['--json'], 0).stdout).summary.files, 1);
    run('lint', target, ['linked'], 2);
    run('fmt', target, ['--write', 'linked/0.ana'], 2);
    run('lint', cwd, ['missing.ana'], 2);
    run('lint', cwd, ['none/*.ana'], 2);
    run('lint', target, ['--json', '.git/bad.ana'], 2);
    const nested = fixture('.groundwork/projects/nested');
    write(join(nested, 'main.ana'), 'let value = 1\n');
    write(join(nested, 'node_modules/bad.ana'), 'let value =');
    assert.equal(JSON.parse(run('lint', nested, ['--json'], 0).stdout).summary.files, 1);
    run('fmt', nested, ['--check'], 0);
    run('lint', target, ['--json', nested], 0);
  });

  check('format check/write/check preserves comments and CRLF and changes selected files only', () => {
    const cwd = fixture('format');
    const source = '// Keep this comment\r\naction twice(value: Number): Number {\r\nreturn value*2 // trailing comment\r\n}\r\n';
    const file = join(cwd, 'main.ana');
    write(file, source);
    write(join(cwd, 'other.ana'), 'let other=2');
    const first = run('fmt', cwd, ['main.ana'], 1);
    assert.match(first.stdout, /^main\.ana\n/);
    assert.equal(readFileSync(file, 'utf8'), source);
    run('fmt', cwd, ['--check', 'main.ana'], 1);
    run('fmt', cwd, ['--write', 'main.ana'], 0);
    const formatted = readFileSync(file, 'utf8');
    assert.match(formatted, /  return value \* 2 \/\/ trailing comment\r\n/);
    assert.ok(formatted.startsWith('// Keep this comment\r\n'));
    assert.equal(formatted.replaceAll('\r\n', '').includes('\n'), false);
    assert.equal(readFileSync(join(cwd, 'other.ana'), 'utf8'), 'let other=2');
    run('fmt', cwd, ['main.ana'], 0);
    run('fmt', cwd, ['--write', 'main.ana'], 0);
    assert.equal(readFileSync(file, 'utf8'), formatted);
    write(join(cwd, 'imports.ana'), 'let helper=@import("./helper.ana")\nhelper.twice(2)');
    write(join(cwd, 'helper.ana'), 'export module Helpers { action twice(value: Number): Number { value * 2 } }');
    run('fmt', cwd, ['--write', 'imports.ana'], 0);
    run('fmt', cwd, ['--check', 'imports.ana'], 0);
  });

  check('default exclusions apply to explicit files, directories and globs before writing', () => {
    const cwd = fixture('explicit-exclusions');
    const source = 'let value=1';
    for (const name of ['.git', 'node_modules', '.groundwork', 'dist', 'build', '.cache']) {
      const file = join(cwd, name, 'main.ana');
      write(file, source);
      for (const target of [`${name}/main.ana`, name, `${name}/*.ana`]) {
        const lint = JSON.parse(run('lint', cwd, ['--json', target], 2).stdout);
        assert.match(lint.error, /No .ana files matched/);
        assert.match(run('fmt', cwd, ['--write', target], 2).stderr, /No .ana files matched/);
        assert.equal(readFileSync(file, 'utf8'), source);
      }
    }
  });

  check('comment closers and wide types format through stdin and check/write/check', () => {
    const cwd = fixture('formatter-boundaries');
    const source = 'let value=(1 // closing comment\n)\ntype Rows=List<{title:Text,description:Text,category:Text,status:Text,completed:Boolean,parent:Text?,children:List<Text>}>\nlet rows:Rows=[]';
    const file = join(cwd, 'main.ana');
    write(file, source);
    run('fmt', cwd, ['--check', 'main.ana'], 1);
    assert.equal(readFileSync(file, 'utf8'), source);
    const output = run('fmt', cwd, ['--stdin', '--stdin-filepath', 'main.ana'], 1, source).stdout;
    parseScript(output);
    assert.match(output, /\/\/ closing comment\n/);
    assert.match(output, /}>/);
    assert.equal(readFileSync(file, 'utf8'), source);
    run('fmt', cwd, ['--write', 'main.ana'], 0);
    assert.equal(readFileSync(file, 'utf8'), output);
    run('fmt', cwd, ['--check', 'main.ana'], 0);
    assert.equal(JSON.parse(run('lint', cwd, ['--json', 'main.ana'], 0).stdout).summary.errors, 0);
  });

  check('file indentation uses defaults, config, and explicit CLI overrides', () => {
    const cwd = fixture('file-indentation');
    const file = join(cwd, 'main.ana');
    const source = 'action twice(value: Number): Number {\n// Keep comment\nreturn value*2\n}\n';
    const twoSpaces = 'action twice(value: Number): Number {\n  // Keep comment\n  return value * 2\n}\n';
    const tabs = 'action twice(value: Number): Number {\n\t// Keep comment\n\treturn value * 2\n}\n';
    const fourSpaces = 'action twice(value: Number): Number {\n    // Keep comment\n    return value * 2\n}\n';
    const threeSpaces = 'action twice(value: Number): Number {\n   // Keep comment\n   return value * 2\n}\n';
    write(file, source);
    run('fmt', cwd, ['--write', 'main.ana'], 0);
    assert.equal(readFileSync(file, 'utf8'), twoSpaces);
    write(join(cwd, 'anana.config.json'), JSON.stringify({
      include: ['*.ana'], ignore: ['ignored/**'], lint: { maxWarnings: 0 }, format: { useTabs: true, tabWidth: 4 },
    }));
    run('fmt', cwd, ['--check', 'main.ana'], 1);
    assert.equal(readFileSync(file, 'utf8'), twoSpaces);
    run('fmt', cwd, ['--write', 'main.ana'], 0);
    assert.equal(readFileSync(file, 'utf8'), tabs);
    run('fmt', cwd, ['--check', 'main.ana'], 0);
    const lint = JSON.parse(run('lint', cwd, ['--json', 'main.ana'], 0).stdout);
    assert.equal(lint.summary.errors, 0);
    run('fmt', cwd, ['--write', '--use-spaces', 'main.ana'], 0);
    assert.equal(readFileSync(file, 'utf8'), fourSpaces);
    run('fmt', cwd, ['--check', '--use-spaces', 'main.ana'], 0);
    run('fmt', cwd, ['--write', '--use-spaces', '--tab-width', '3', 'main.ana'], 0);
    assert.equal(readFileSync(file, 'utf8'), threeSpaces);
    run('fmt', cwd, ['--check', '--use-spaces', '--tab-width', '3', 'main.ana'], 0);
  });

  check('stdin indentation uses config and per-field overrides with check exit codes', () => {
    const cwd = fixture('stdin-indentation');
    const source = 'action twice(value: Number): Number {\n// Keep comment\nreturn value*2\n}\n';
    const fourSpaces = 'action twice(value: Number): Number {\n    // Keep comment\n    return value * 2\n}\n';
    const threeSpaces = 'action twice(value: Number): Number {\n   // Keep comment\n   return value * 2\n}\n';
    const tabs = 'action twice(value: Number): Number {\n\t// Keep comment\n\treturn value * 2\n}\n';
    write(join(cwd, 'anana.config.json'), '{"format":{"tabWidth":4}}');
    assert.equal(run('fmt', cwd, ['--stdin'], 1, source).stdout, fourSpaces);
    run('fmt', cwd, ['--stdin'], 0, fourSpaces);
    assert.equal(run('fmt', cwd, ['--stdin', '--tab-width', '3'], 1, source).stdout, threeSpaces);
    write(join(cwd, 'anana.config.json'), '{"format":{"useTabs":false,"tabWidth":4}}');
    assert.equal(run('fmt', cwd, ['--stdin', '--use-tabs'], 1, source).stdout, tabs);
    run('fmt', cwd, ['--stdin', '--use-tabs'], 0, tabs);
  });

  check('view markup spacing config applies to files and stdin and preserves authored spacing', () => {
    const cwd = fixture('view-markup-spacing');
    const file = join(cwd, 'main.ana');
    const source = 'let ui = @import("core.ui")\n\nscene Example {\n  view {\n    let title = "Ready"\n    <ui.Text value={title} />\n  }\n}\n';
    const expected = 'let ui = @import("core.ui")\n\nscene Example {\n  view {\n    let title = "Ready"\n\n    <ui.Text value={title} />\n  }\n}\n';
    write(file, source);
    run('fmt', cwd, ['--check', 'main.ana'], 0);
    write(join(cwd, 'anana.config.json'), '{"format":{"blankLineBeforeMarkup":true}}');
    run('fmt', cwd, ['--check', 'main.ana'], 1);
    run('fmt', cwd, ['--write', 'main.ana'], 0);
    assert.equal(readFileSync(file, 'utf8'), expected);
    run('fmt', cwd, ['--check', 'main.ana'], 0);
    assert.equal(run('fmt', cwd, ['--stdin'], 1, source).stdout, expected);
    write(join(cwd, 'anana.config.json'), '{"format":{"blankLineBeforeMarkup":false}}');
    assert.equal(run('fmt', cwd, ['--stdin'], 0, expected).stdout, expected);
  });

  check('format flags and config reject malformed input with usage exit codes', () => {
    const cwd = fixture('invalid-indentation');
    const source = 'let value = 1\n';
    for (const width of ['0', '-1', '1.5', 'many', '9007199254740992']) {
      assert.match(run('fmt', cwd, ['--stdin', `--tab-width=${width}`], 2, source).stderr, /--tab-width must be a positive safe integer/);
    }
    run('fmt', cwd, ['--stdin', '--tab-width'], 2, source);
    assert.match(run('fmt', cwd, ['--stdin', '--use-tabs', '--use-spaces'], 2, source).stderr, /Choose either --use-tabs or --use-spaces/);
    for (const flag of ['--use-tabs', '--use-spaces', '--tab-width=4']) run('lint', cwd, ['--stdin', flag], 2, source);
    for (const format of [null, { useTabs: 'yes' }, { tabWidth: 0 }, { tabWidth: 1.5 }, { tabWidth: '4' }, { blankLineBeforeMarkup: 'yes' }, { indent: 4 }]) {
      write(join(cwd, 'anana.config.json'), JSON.stringify({ format }));
      const result = run('fmt', cwd, ['--stdin'], 2, source);
      assert.match(result.stderr, /Cannot load config.*format/);
      assert.equal(result.stdout, '');
    }
  });

  check('real marketplace source sets format safely and remain idempotent', () => {
    const fixtures = resolve(repository, 'packages/vscode/test/fixtures');
    for (const name of ['release-radar', 'budget-planner']) {
      const cwd = fixture(name);
      const files: Record<string, string> = { 'main.ana': readFileSync(join(fixtures, `${name}.ana`), 'utf8') };
      if (name === 'release-radar') files['lib/release-helpers.ana'] = readFileSync(join(fixtures, 'lib/release-helpers.ana'), 'utf8');
      for (const [path, source] of Object.entries(files)) write(join(cwd, path), source);
      parseScript({ entry: 'main.ana', files });
      const lintBefore = JSON.parse(run('lint', cwd, ['--json'], 0).stdout);
      const initialStatus = name === 'budget-planner' ? 0 : 1;
      const initial = run('fmt', cwd, ['--check'], initialStatus);
      assert.equal(initial.stderr, '');
      assert.match(initial.stdout, /0 invalid\./);
      for (const [path, source] of Object.entries(files)) assert.equal(readFileSync(join(cwd, path), 'utf8'), source);
      run('fmt', cwd, ['--write'], 0);
      const formatted = Object.fromEntries(Object.keys(files).map(path => [path, readFileSync(join(cwd, path), 'utf8')]));
      parseScript({ entry: 'main.ana', files: formatted });
      if (name === 'budget-planner') assert.equal(formatted['main.ana'], files['main.ana']);
      if (name === 'release-radar') {
        assert.notEqual(formatted['main.ana'], files['main.ana']);
        assert.match(formatted['main.ana']!, /name: Text\?,\n  body: Text\?,/);
        assert.match(formatted['main.ana']!, /page: DocumentRef\?/);
      }
      run('fmt', cwd, ['--check'], 0);
      const lintAfter = JSON.parse(run('lint', cwd, ['--json'], 0).stdout);
      const messages = (report: typeof lintBefore) => report.diagnostics.map(({ line, column, ...item }: { line: number; column: number }) => item);
      assert.deepEqual(messages(lintAfter), messages(lintBefore));
      run('fmt', cwd, ['--write'], 0);
      for (const [path, source] of Object.entries(formatted)) assert.equal(readFileSync(join(cwd, path), 'utf8'), source);
      const evidence = process.env.GROUNDWORK_EVIDENCE_DIR ?? process.env.VERIFY_ARTIFACTS;
      if (evidence) {
        for (const [path, source] of Object.entries(files)) {
          write(join(evidence, 'format-output', name, 'before', path), source);
          write(join(evidence, 'format-output', name, 'after', path), formatted[path]!);
          write(join(evidence, 'format-output', name, 'second', path), readFileSync(join(cwd, path), 'utf8'));
        }
        write(join(evidence, 'format-output', name, 'lint.json'), JSON.stringify({ before: lintBefore, after: lintAfter }, null, 2));
      }
    }
  });

  check('stdin overlays use real path/import context, emit source or JSON, and keep disk unchanged', () => {
    const cwd = fixture('stdin');
    write(join(cwd, 'manifest.json'), manifest('stdin'));
    write(join(cwd, 'main.ana'), 'let original = 1\n');
    write(join(cwd, 'lib/helper.ana'), 'export module Helpers { action twice(value: Number): Number { value * 2 } }');
    const source = 'let helper=@import("./lib/helper.ana")\nhelper.twice(2)';
    const lint = JSON.parse(run('lint', cwd, ['--stdin', '--stdin-filepath', 'main.ana'], 0, source).stdout);
    assert.equal(lint.summary.errors, 0);
    const invalid = JSON.parse(run('lint', cwd, ['--stdin', '--stdin-filepath', 'main.ana'], 1, source.replace('twice(2)', 'twice("bad")')).stdout);
    assert.equal(invalid.diagnostics[0].file, 'main.ana');
    const output = run('fmt', cwd, ['--stdin', '--stdin-filepath', 'main.ana'], 1, source);
    assert.equal(output.stderr, '');
    assert.match(output.stdout, /let helper = @import/);
    run('fmt', cwd, ['--stdin', '--stdin-filepath', 'main.ana'], 0, output.stdout);
    assert.equal(readFileSync(join(cwd, 'main.ana'), 'utf8'), 'let original = 1\n');
    run('fmt', cwd, ['--stdin'], 1, 'let value=1');
    run('lint', cwd, ['--stdin'], 0, 'let value = 1');
    assert.equal(run('fmt', cwd, ['--stdin'], 1, 'let value =').stdout, '');
    run('fmt', cwd, ['--stdin', '--write'], 2, 'let value=1');
  });

  check('invalid syntax is reported and never written; malformed configs and flags fail clearly', () => {
    const cwd = fixture('failures');
    for (const [name, source] of [['incomplete', 'let value ='], ['lexical', 'let value = #']] as const) {
      const file = join(cwd, `${name}.ana`);
      write(file, source);
      const report = JSON.parse(run('lint', cwd, ['--json', `${name}.ana`], 1).stdout);
      assert.ok(report.diagnostics.some((item: any) => item.file === `${name}.ana` && item.code === 'value' && item.severity === 'error'));
      run('fmt', cwd, ['--write', `${name}.ana`], 1);
      assert.equal(readFileSync(file, 'utf8'), source);
    }
    const empty = fixture('empty');
    run('lint', empty, ['--json'], 2);
    run('fmt', empty, [], 2);
    for (const config of ['{', '{"fmt":{"indent":4}}', '{"lint":{"maxWarnings":-1}}', '{"include":"*.ana"}']) {
      write(join(empty, 'anana.config.json'), config);
      const result = JSON.parse(run('lint', empty, ['--json'], 2).stdout);
      assert.match(result.error, /Cannot load config/);
      run('fmt', empty, [], 2);
    }
    for (const command of ['lint', 'fmt'] as const) {
      run(command, cwd, ['--unknown'], 2);
      run(command, cwd, ['--stdin-filepath', 'main.ana'], 2);
      assert.match(run(command, cwd, ['--help'], 0).stdout, /AnanaScript/);
      assert.equal(run(command, cwd, ['--version'], 0).stdout.trim(), version);
    }
    run('lint', cwd, ['--max-warnings', '1.5'], 2);
    run('fmt', cwd, ['--check', '--write'], 2);
  });
} finally {
  const evidence = process.env.GROUNDWORK_EVIDENCE_DIR ?? process.env.VERIFY_ARTIFACTS;
  if (evidence) {
    mkdirSync(evidence, { recursive: true });
    writeFileSync(join(evidence, 'cli-journey.json'), JSON.stringify({ runtime: process.version, cases, commands }, null, 2));
  }
  rmSync(root, { recursive: true, force: true });
}

console.log(JSON.stringify({ cases }, null, 2));
if (cases.some(item => item.status === 'failed')) process.exitCode = 1;
