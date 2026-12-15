import { expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Workspace, fileURI } from '../src/workspace';

export const manifest = (name: string) => ({
  id: `test/${name}`, name, title: name, description: '', version: '1.0.0', icon: 'square',
  requires: { language: 'ananascript-2', catalogue: '1.0.0', protocol: 1 },
  scenes: ['Example'], commands: [{ name: 'Example', scene: 'Example', placement: ['panel'] }],
  capabilities: { actions: [], ui: [], connections: [] },
  preferences: [{ name: 'title', title: 'Title', type: 'Text', required: true }],
});

test('nearest extension manifests isolate projects; every .ana file, overlays and disk changes are included', () => {
  const root = mkdtempSync(join(tmpdir(), 'anana-projects-'));
  const workspace = new Workspace(() => {}, (message) => { throw new Error(message); });
  try {
    for (const name of ['first', 'second']) {
      const directory = join(root, 'extensions', name);
      mkdirSync(join(directory, 'lib'), { recursive: true });
      writeFileSync(join(directory, 'manifest.json'), JSON.stringify(manifest(name)));
      writeFileSync(join(directory, 'main.ana'), 'let context = @import("core.context")\ncontext.preferences.title');
      writeFileSync(join(directory, 'lib/unused.ana'), 'let value = 2');
    }
    writeFileSync(join(root, 'manifest.json'), '{"name":"not-an-extension"}');
    writeFileSync(join(root, 'scratch.ana'), 'let top = 1');
    symlinkSync(join(root, 'scratch.ana'), join(root, 'ignored.ana'));
    workspace.configure([fileURI(root)]);
    const first = fileURI(join(root, 'extensions/first/main.ana'));
    const second = fileURI(join(root, 'extensions/second/main.ana'));
    expect(workspace.forURI(first).project?.sources.entry).toBe('main.ana');
    expect(Object.keys(workspace.forURI(first).files).sort()).toEqual(['lib/unused.ana', 'main.ana']);
    expect(workspace.forURI(first).key).not.toBe(workspace.forURI(second).key);
    expect(Object.keys(workspace.forURI(fileURI(join(root, 'scratch.ana'))).files)).toEqual(['scratch.ana']);
    const helper = fileURI(join(root, 'extensions/first/lib/unused.ana'));
    workspace.open(helper, 'let changed = missing');
    expect(workspace.forURI(first).diagnostics.some((item) => item.path === 'lib/unused.ana' && item.message.includes('missing'))).toBe(true);
    workspace.close(helper);
    writeFileSync(join(root, 'extensions/first/lib/unused.ana'), 'let changed = 3');
    workspace.invalidate();
    expect(workspace.forURI(first).files['lib/unused.ana']).toBe('let changed = 3');
    rmSync(join(root, 'extensions/first/lib/unused.ana'));
    workspace.invalidate();
    expect(Object.keys(workspace.forURI(first).files)).toEqual(['main.ana']);
    workspace.open('untitled:Untitled-1', 'let value = 1\nvalue');
    expect(workspace.forURI('untitled:Untitled-1').project?.definition('main.ana', 14)?.name).toBe('value');
  } finally { workspace.dispose(); rmSync(root, { recursive: true, force: true }); }
});

test('standalone files load only their parsed relative import closure and helper overlays', () => {
  const root = mkdtempSync(join(tmpdir(), 'anana-standalone-'));
  const workspace = new Workspace(() => {}, (message) => { throw new Error(message); });
  try {
    mkdirSync(join(root, 'lib'));
    mkdirSync(join(root, 'unrelated/deep'), { recursive: true });
    for (let index = 0; index < 65; index++) writeFileSync(join(root, 'unrelated/deep', `${index}.ana`), 'unrelated_error');
    const source = 'let helpers = @import("./lib/helper.ana")\nhelpers.twice(2)';
    const helper = 'let math = @import("./math.ana")\nexport module Helpers { action twice(value: Number): Number { math.twice(value) } }';
    writeFileSync(join(root, 'notes.ana'), source);
    writeFileSync(join(root, 'lib/helper.ana'), helper);
    writeFileSync(join(root, 'lib/math.ana'), 'export module Math { action twice(value: Number): Number { value * 2 } }');
    const uri = fileURI(join(root, 'notes.ana'));
    const helperURI = fileURI(join(root, 'lib/helper.ana'));
    workspace.open(uri, source);
    const state = workspace.forURI(uri);
    expect(state.project?.sources.entry).toBe('notes.ana');
    expect(Object.keys(state.files).sort()).toEqual(['lib/helper.ana', 'lib/math.ana', 'notes.ana']);
    expect(state.diagnostics).toEqual([]);
    expect(state.project?.definition('notes.ana', source.indexOf('twice'))?.path).toBe('lib/helper.ana');
    workspace.open(helperURI, helper.replace('math.twice(value)', 'math.twice(missing)'));
    const changed = workspace.forURI(helperURI);
    expect(changed.project?.sources.entry).toBe('notes.ana');
    expect(changed.diagnostics.some((item) => item.path === 'lib/helper.ana' && item.message.includes('missing'))).toBe(true);
  } finally { workspace.dispose(); rmSync(root, { recursive: true, force: true }); }
});
