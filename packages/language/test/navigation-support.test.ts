import { expect, test } from 'bun:test';
import { SemanticProject, analyzeScript, parseScript, type ScriptSourceSet } from '../src';
import { executeScript } from '../src/snapshot/ananascript/interpreter';

const entry = 'main.ana';
const sourceSet = (source: string): ScriptSourceSet => ({ entry, files: { [entry]: source } });

function projectFor(source: string | ScriptSourceSet) {
  const sources = typeof source === 'string' ? sourceSet(source) : source;
  parseScript(sources);
  const project = new SemanticProject(sources);
  expect(project.diagnostics.filter((item) => item.severity === 'error')).toEqual([]);
  return project;
}

function renamed(project: SemanticProject, path: string, offset: number, name: string) {
  const files = { ...project.sources.files };
  const edits = project.rename(path, offset, name);
  for (const edit of [...edits].sort((a, b) => b.from - a.from)) {
    files[edit.path] = files[edit.path]!.slice(0, edit.from) + edit.text + files[edit.path]!.slice(edit.to);
  }
  const sources = { entry: project.sources.entry, files };
  parseScript(sources);
  expect(analyzeScript(sources).diagnostics.filter((item) => item.severity === 'error')).toEqual([]);
  return { sources, edits, source: files[entry]! };
}

test('contextual index capture is rejected and safe renames preserve the pure callback result', async () => {
  const source = 'let count = 5\nlet results = [10, 20].map(. + count)\nresults';
  const project = projectFor(source);
  expect(() => project.rename(entry, source.indexOf('count'), 'index')).toThrow('capture');
  const after = renamed(project, entry, source.indexOf('count'), 'total');
  expect(after.edits).toHaveLength(2);
  for (const sources of [project.sources, after.sources]) {
    const result = await executeScript(sources, { preview: true });
    expect(result.status).toBe('succeeded');
    expect(result.result).toEqual([15, 25]);
    expect(result.cost.effects).toBe(0);
  }
  const unrelated = projectFor('let count = 5\nlet results = [10, 20].map(. + 1)\ncount');
  expect(renamed(unrelated, entry, 4, 'index').source).toBe('let index = 5\nlet results = [10, 20].map(. + 1)\nindex');
});

test('implicit event and children bindings reject capture only in their actual contexts', () => {
  const automation = 'let { command } = @import("core.triggers")\nlet count = 5\nautomation Example on command("Run") { count }';
  expect(() => projectFor(automation).rename(entry, automation.indexOf('count'), 'event')).toThrow('capture');
  const component = 'let ui = @import("core.ui")\ncomponent Card(title: Text) { <ui.Panel title={title}/> }';
  expect(() => projectFor(component).rename(entry, component.indexOf('title: Text'), 'children')).toThrow('capture');
  for (const name of ['event', 'children']) {
    expect(renamed(projectFor('let value = 5\nvalue'), entry, 4, name).source).toBe(`let ${name} = 5\n${name}`);
  }
});

test('assignment places navigate and rename every segment while computed indices remain reads', () => {
  const source = 'let count = 1\ncount = count + 1\nlet rows = [{ total: count }]\nlet position = 0\nrows[position].total = count\nrows[position].total';
  const project = projectFor(source);
  expect(project.definition(entry, source.indexOf('count = count'))?.selection.from).toBe(source.indexOf('count'));
  expect(project.at(entry, source.indexOf('count = count'))?.write).toBe(true);
  expect(project.at(entry, source.indexOf('rows[position].total ='))?.write).toBe(true);
  expect(project.at(entry, source.indexOf('position].total ='))?.write).toBe(false);
  const field = source.indexOf('total = count');
  expect(project.definition(entry, field)?.selection.from).toBe(source.indexOf('total:'));
  expect(project.at(entry, field)?.write).toBe(true);
  expect(renamed(project, entry, 4, 'value').edits).toHaveLength(5);
  const after = renamed(project, entry, field, 'amount');
  expect(after.edits).toHaveLength(3);
  expect(after.source).toContain('rows[position].amount = count');
});

test('scene state writes and forwarded component bindings share declaration identity', () => {
  const source = `let ui = @import("core.ui")
component Editor(bind value: Text) { <ui.Panel><ui.TextField title="Value" bind:value={value}/></ui.Panel> }
scene Example {
  state title: Text = "Ready"
  action clear() { title = "" }
  view { <Editor bind:value={title}/> }
}`;
  const project = projectFor(source);
  const state = source.indexOf('title: Text');
  expect(project.references(entry, state)).toHaveLength(3);
  expect(project.at(entry, source.indexOf('title}/>'))?.write).toBe(true);
  const stateRename = renamed(project, entry, state, 'heading');
  expect(stateRename.source).toContain('heading = ""');
  expect(stateRename.source).toContain('bind:value={heading}');
  const parameter = source.indexOf('value: Text');
  const parameterRename = renamed(project, entry, parameter, 'text');
  expect(parameterRename.edits).toHaveLength(3);
  expect(parameterRename.source).toContain('bind:value={text}');
  expect(parameterRename.source).toContain('<Editor bind:text={title}/>');
});

test('type references include plain, qualified and negated tests across files', () => {
  const files = {
    'main.ana': 'let lib = @import("./lib.ana")\naction check(row: lib.Row): Boolean { row is not lib.Row }\ncheck({ title: "One" })',
    'lib.ana': 'export module Lib { type Row { title: Text }\naction check(row: Row): Boolean { row is Row } }',
  };
  const project = projectFor({ entry, files });
  const use = files[entry].lastIndexOf('Row');
  expect(project.definition(entry, use)?.path).toBe('lib.ana');
  expect(project.definition('lib.ana', files['lib.ana'].indexOf('row: Row') + 5)?.selection.from).toBe(files['lib.ana'].indexOf('Row'));
  const after = renamed(project, 'lib.ana', files['lib.ana'].indexOf('Row'), 'Entry');
  expect(after.edits).toHaveLength(5);
  expect(after.source).toContain('row is not lib.Entry');
  expect(after.sources.files['lib.ana']).toContain('row is Entry');
});

test('interpolation parameters, local declarations and named labels retain exact UTF-16 identity', () => {
  const source = 'action label(value: Number): Number { value }\r\n"🍍 value {label(value: 2)} {[1, 2].map(value => value + 1)}"';
  const project = projectFor(source);
  const label = source.indexOf('value: 2');
  expect(project.definition(entry, label)?.selection.from).toBe(source.indexOf('value: Number'));
  const parameter = renamed(project, entry, label, 'input');
  expect(parameter.edits).toHaveLength(3);
  expect(parameter.source).toContain('"🍍 value {label(input: 2)}');
  const local = source.lastIndexOf('value');
  expect(project.definition(entry, local)?.selection.from).toBe(source.indexOf('value =>'));
  const lambda = renamed(project, entry, local, 'item');
  expect(lambda.edits).toHaveLength(2);
  expect(lambda.source).toContain('.map(item => item + 1)');
});

test('structural annotations and aliases define their own field identity', () => {
  const source = 'action read(row: { title: Text }): Text { row.title }\ntype Alias = { name: Text }\naction other(row: Alias): Text { row.name }';
  const project = projectFor(source);
  expect(project.definition(entry, source.indexOf('row.title') + 4)?.selection.from).toBe(source.indexOf('title:'));
  expect(project.definition(entry, source.lastIndexOf('name'))?.selection.from).toBe(source.indexOf('name:'));
  expect(renamed(project, entry, source.indexOf('title:'), 'heading').edits).toHaveLength(2);
  expect(renamed(project, entry, source.indexOf('name:'), 'label').edits).toHaveLength(2);
});

test('field rename follows proven argument and assignment constraints without changing unrelated records', async () => {
  const source = `type Row { title: Text }
action read(row: Row): Text { row.title }
let record = { title: "One" }
let alias = record
let assigned: Row = alias
let unrelated = { title: "Two" }
let result = read(record) + read(assigned) + unrelated.title
result`;
  const project = projectFor(source);
  const after = renamed(project, entry, source.indexOf('title:'), 'heading');
  expect(after.edits).toHaveLength(3);
  expect(after.source).toContain('let record = { heading: "One" }');
  expect(after.source).toContain('let unrelated = { title: "Two" }');
  for (const sources of [project.sources, after.sources]) {
    const result = await executeScript(sources, { preview: true });
    expect(result.status).toBe('succeeded');
    expect(result.result).toBe('OneOneTwo');
    expect(result.cost.effects).toBe(0);
  }
});

test('structural rename rejects a conflicting destination field in a constrained record', () => {
  const source = 'type Row { title: Text }\naction read(row: Row): Text { row.title }\nlet record = { title: "One", heading: "Other" }\nread(record)';
  const project = projectFor(source);
  expect(() => project.rename(entry, source.indexOf('title:'), 'heading')).toThrow('already has');
});

test('destructuring shorthand edits preserve the separate local and field identities', () => {
  const source = 'let row = { title: "One" }\nlet { title } = row\ntitle';
  const project = projectFor(source);
  const field = renamed(project, entry, source.indexOf('title:'), 'heading');
  expect(field.edits).toHaveLength(2);
  expect(field.source).toBe('let row = { heading: "One" }\nlet { heading: title } = row\ntitle');
  const local = renamed(project, entry, source.lastIndexOf('title'), 'label');
  expect(local.edits).toHaveLength(2);
  expect(local.source).toBe('let row = { title: "One" }\nlet { title: label } = row\nlabel');
});

test('safe parameter rename retains existing named and unrelated diagnostics', () => {
  const declaration = 'action f(value: Number): Number { value }\n';
  for (const suffix of ['f()', 'f(value: 2)\nlet broken: Number = "x"']) {
    const source = declaration + suffix;
    const project = new SemanticProject(sourceSet(source));
    expect(project.diagnostics).toHaveLength(1);
    const edits = project.rename(entry, source.indexOf('value'), 'input');
    let after = source;
    for (const edit of [...edits].sort((a, b) => b.from - a.from)) after = after.slice(0, edit.from) + edit.text + after.slice(edit.to);
    parseScript(after);
    const diagnostics = analyzeScript(sourceSet(after)).diagnostics;
    expect(diagnostics).toHaveLength(1);
    if (suffix === 'f()') {
      expect(edits).toHaveLength(2);
      expect(project.diagnostics[0]).toMatchObject({ code: 'argument', message: 'Supply value.' });
      expect(diagnostics[0]).toMatchObject({ path: entry, code: 'argument', message: 'Supply input.' });
    } else {
      expect(edits).toHaveLength(3);
      expect(after).toContain('f(input: 2)');
      expect(diagnostics[0]).toMatchObject({ path: entry, code: 'type', message: project.diagnostics[0]!.message, from: after.indexOf('"x"'), to: after.indexOf('"x"') + 3 });
    }
  }
});

test('rename validates the affected syntax rather than the highlighting keyword list', () => {
  const source = 'let value = 1\nvalue';
  const project = projectFor(source);
  expect(renamed(project, entry, 4, 'state').source).toBe('let state = 1\nstate');
  expect(() => project.rename(entry, 4, 'return')).toThrow();
  expect(() => project.rename(entry, 4, 'true')).toThrow('meaning');
  const property = 'let row = { value: 1 }\nrow.value';
  expect(renamed(projectFor(property), entry, property.indexOf('value:'), 'state').source).toBe('let row = { state: 1 }\nrow.state');
  const component = 'let ui = @import("core.ui")\ncomponent Card() { <ui.Panel/> }\nscene Example { view { <Card/> } }';
  const scene = projectFor(component);
  expect(() => scene.rename(entry, component.indexOf('Card'), 'card')).toThrow('uppercase');
  expect(renamed(scene, entry, component.indexOf('Card'), 'Tile').edits).toHaveLength(2);
});
