// Extension-host runner for .groundwork/scripts/vscode-host.sh (copied into tmp per run).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vscode = require('vscode');

const EVIDENCE = process.env.ANANA_HOST_EVIDENCE;
const PORT = process.env.ANANA_HOST_CDP_PORT;
const EXT_DIR = process.env.ANANA_HOST_EXT_DIR;
const EXTENSION_ID = 'knosh.anana-vscode';
const TIMEOUT = 20000;
const results = [];

async function check(name, fn) {
  try {
    const detail = await fn();
    results.push({ name, ok: true, detail });
  } catch (error) {
    results.push({ name, ok: false, error: String(error && error.stack || error) });
  }
}

function waitFor(event, predicate, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { sub.dispose(); reject(new Error(`Timed out: ${label}`)); }, TIMEOUT);
    const done = (value) => { clearTimeout(timer); sub.dispose(); resolve(value); };
    const sub = event(() => { const v = predicate(); if (v) done(v); });
    const v = predicate();
    if (v) done(v);
  });
}

const errorsOf = (uri) =>
  vscode.languages.getDiagnostics(uri).filter((d) => d.severity === vscode.DiagnosticSeverity.Error);
const waitDiagnostics = (uri, predicate, label) =>
  waitFor(vscode.languages.onDidChangeDiagnostics, () => predicate(errorsOf(uri)), label);

function positionOf(doc, needle, offset = 0) {
  const index = doc.getText().indexOf(needle);
  assert.ok(index >= 0, `Fixture text not found: ${needle}`);
  return doc.positionAt(index + offset);
}

// Retry provider calls until the language server answers (first request can race startup).
async function provide(command, ...args) {
  const deadline = Date.now() + TIMEOUT;
  for (;;) {
    const value = await vscode.commands.executeCommand(command, ...args);
    const empty = !value || (Array.isArray(value) && value.length === 0) ||
      (value.items && value.items.length === 0) || (value.signatures && value.signatures.length === 0);
    if (!empty || Date.now() > deadline) return value;
    await new Promise((r) => setTimeout(r, 250));
  }
}

const hoverText = (hovers) =>
  hovers.flatMap((h) => h.contents).map((c) => (typeof c === 'string' ? c : c.value)).join('\n');

async function cdp(method, params) {
  const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
  const page = targets.find((t) => t.type === 'page' && t.url.includes('workbench'));
  assert.ok(page, 'Workbench CDP target not found');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`CDP ${method} timeout`)), TIMEOUT);
      ws.onmessage = (m) => {
        const msg = JSON.parse(m.data);
        if (msg.id !== 1) return;
        clearTimeout(timer);
        msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
      };
      ws.send(JSON.stringify({ id: 1, method, params }));
    });
  } finally {
    ws.close();
  }
}

async function screenshot(name) {
  const { data } = await cdp('Page.captureScreenshot', { format: 'png' });
  const file = path.join(EVIDENCE, `${name}.png`);
  fs.writeFileSync(file, Buffer.from(data, 'base64'));
  return file;
}

// Rendered token spans [text, computed colour] of the visible editor line containing `needle`.
async function lineColors(needle) {
  const expression = `(() => {
    const line = [...document.querySelectorAll('.monaco-editor .view-line')]
      .find((l) => l.textContent.replace(/\\u00a0/g, ' ').includes(${JSON.stringify(needle)}));
    return line ? [...line.querySelectorAll('span > span')]
      .map((s) => [s.textContent.replace(/\\u00a0/g, ' '), getComputedStyle(s).color]) : null;
  })()`;
  const { result } = await cdp('Runtime.evaluate', { expression, returnByValue: true });
  return result.value;
}

const spanColor = (spans, text) => (spans.find(([t]) => t.includes(text)) || [])[1];

// Polls the DOM until semantic tokens have painted the interpolated name differently from the literal.
async function waitForDistinctInterpolation(needle, literal, name) {
  const deadline = Date.now() + TIMEOUT;
  for (;;) {
    const spans = await lineColors(needle);
    const literalColor = spans && spanColor(spans, literal);
    const nameColor = spans && (spans.find(([t]) => t.replace(/[{}]/g, '').trim() === name) || [])[1];
    if (literalColor && nameColor && literalColor !== nameColor) return { literalColor, nameColor, spans };
    if (Date.now() > deadline) throw new Error(`Interpolation not distinct on "${needle}": ${JSON.stringify(spans)}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

async function setTheme(theme) {
  await vscode.workspace.getConfiguration('workbench').update('colorTheme', theme, vscode.ConfigurationTarget.Global);
  await waitFor(vscode.window.onDidChangeActiveColorTheme, () =>
    vscode.workspace.getConfiguration('workbench').get('colorTheme') === theme, `theme ${theme}`);
  await new Promise((r) => setTimeout(r, 500)); // let the renderer repaint before capture
}

async function run() {
  const root = vscode.workspace.workspaceFolders[0].uri;
  const mainUri = vscode.Uri.joinPath(root, 'main.ana');
  const helperUri = vscode.Uri.joinPath(root, 'lib/release-helpers.ana');
  const helperOriginal = fs.readFileSync(helperUri.fsPath, 'utf8');
  let doc;
  let editor;

  await check('packaged extension installed and activates on .ana', async () => {
    const ext = vscode.extensions.getExtension(EXTENSION_ID);
    assert.ok(ext, `${EXTENSION_ID} not installed`);
    assert.ok(ext.extensionPath.startsWith(EXT_DIR), `Not from isolated VSIX install: ${ext.extensionPath}`);
    assert.ok(fs.existsSync(path.join(ext.extensionPath, 'dist/server.cjs')));
    doc = await vscode.workspace.openTextDocument(mainUri);
    editor = await vscode.window.showTextDocument(doc);
    assert.equal(doc.languageId, 'ananascript');
    await ext.activate();
    assert.ok(ext.isActive, 'extension not active after activate()');
    return { extensionPath: ext.extensionPath, version: ext.packageJSON.version, engines: ext.packageJSON.engines };
  });
  if (!doc) return;

  await check('valid project publishes no errors', async () => {
    await waitDiagnostics(mainUri, (e) => e.length === 0, 'initial clean diagnostics');
    return 'clean';
  });

  await check('in-memory edit raises then clears diagnostics', async () => {
    const end = doc.lineAt(doc.lineCount - 1).range.end;
    await editor.edit((b) => b.insert(end, '\nlet broken = helpers.does_not_exist(\n'));
    let errs;
    try {
      errs = await waitDiagnostics(mainUri, (e) => e.length > 0 && e, 'error after edit');
    } finally {
      await vscode.commands.executeCommand('undo');
    }
    await waitDiagnostics(mainUri, (e) => e.length === 0, 'errors cleared after undo');
    return errs.map((d) => d.message);
  });

  await check('helper module disk change propagates through watcher', async () => {
    let errs;
    try {
      fs.writeFileSync(helperUri.fsPath, helperOriginal.replace('action clip_notes(', 'action clip_notes_gone('));
      errs = await waitDiagnostics(mainUri, (e) => e.length > 0 && e, 'error after helper change');
    } finally {
      fs.writeFileSync(helperUri.fsPath, helperOriginal);
    }
    await waitDiagnostics(mainUri, (e) => e.length === 0, 'errors cleared after helper restore');
    return errs.map((d) => d.message);
  });

  await check('member completion from imported module', async () => {
    const list = await provide('vscode.executeCompletionItemProvider', mainUri, positionOf(doc, 'helpers.label(', 8), '.');
    const labels = list.items.map((i) => (typeof i.label === 'string' ? i.label : i.label.label));
    for (const name of ['label', 'clip', 'clip_notes', 'valid_repository']) assert.ok(labels.includes(name), `missing ${name}: ${labels}`);
    return labels.slice(0, 20);
  });

  await check('hover on imported action', async () => {
    const text = hoverText(await provide('vscode.executeHoverProvider', mainUri, positionOf(doc, 'helpers.label(', 9)));
    assert.match(text, /label/);
    return text;
  });

  await check('signature help on stdlib call', async () => {
    const help = await provide('vscode.executeSignatureHelpProvider', mainUri, positionOf(doc, 'toast(title:', 6), '(');
    assert.ok(help && help.signatures.length > 0, 'no signatures');
    return help.signatures.map((s) => s.label);
  });

  await check('definition crosses into helper module', async () => {
    const locs = await provide('vscode.executeDefinitionProvider', mainUri, positionOf(doc, 'helpers.label(', 9));
    const uris = locs.map((l) => (l.targetUri || l.uri).fsPath);
    assert.ok(uris.some((u) => u === helperUri.fsPath), `definition went to ${uris}`);
    return uris;
  });

  await check('rename edits both files', async () => {
    const edit = await vscode.commands.executeCommand('vscode.executeDocumentRenameProvider', mainUri, positionOf(doc, 'helpers.clip(', 9), 'clip_text');
    const files = edit.entries().map(([uri, edits]) => [uri.fsPath, edits.length]);
    assert.ok(files.some(([f]) => f === mainUri.fsPath) && files.some(([f]) => f === helperUri.fsPath), JSON.stringify(files));
    return files;
  });

  await check('untitled ananascript document is served', async () => {
    const untitled = await vscode.workspace.openTextDocument({ language: 'ananascript', content: 'let x = \n' });
    const errs = await waitDiagnostics(untitled.uri, (e) => e.length > 0 && e, 'untitled diagnostics');
    await vscode.window.showTextDocument(doc);
    return errs.map((d) => d.message);
  });

  await check('restart command brings server back', async () => {
    await vscode.commands.executeCommand('ananascript.restartServer');
    const text = hoverText(await provide('vscode.executeHoverProvider', mainUri, positionOf(doc, 'helpers.label(', 9)));
    assert.match(text, /label/);
    return 'hover after restart ok';
  });

  await check('screenshots', async () => {
    editor = await vscode.window.showTextDocument(doc);
    const shots = [];
    const reveal = (needle) => {
      const pos = positionOf(doc, needle, 8);
      editor.selection = new vscode.Selection(pos, pos);
      editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
    };
    for (const [theme, tag] of [['Default Light Modern', 'light'], ['Default Dark Modern', 'dark']]) {
      await setTheme(theme);
      editor.revealRange(new vscode.Range(0, 0, 0, 0), vscode.TextEditorRevealType.AtTop);
      shots.push(await screenshot(`highlight-top-${tag}`));
      reveal('<List.Item');
      shots.push(await screenshot(`highlight-jsx-${tag}`));
      reveal('helpers.label(');
      await vscode.commands.executeCommand('editor.action.triggerSuggest');
      await new Promise((r) => setTimeout(r, 1200));
      shots.push(await screenshot(`completion-${tag}`));
      await vscode.commands.executeCommand('hideSuggestWidget');
      await vscode.commands.executeCommand('editor.action.showHover');
      await new Promise((r) => setTimeout(r, 1200));
      shots.push(await screenshot(`hover-${tag}`));
    }
    return shots;
  });
}

const INTERPOLATION_CASES = [
  { tag: 'string', needle: 'repos/{name}/', literal: 'repos/', name: 'name' },
  { tag: 'markup', needle: 'description="Check that {name}', literal: 'Check that', name: 'name' },
];

async function runVisualOnly() {
  const mainUri = vscode.Uri.joinPath(vscode.workspace.workspaceFolders[0].uri, 'main.ana');
  let doc;
  let editor;

  await check('packaged extension installed, active, and serving semantic tokens', async () => {
    const ext = vscode.extensions.getExtension(EXTENSION_ID);
    assert.ok(ext, `${EXTENSION_ID} not installed`);
    assert.ok(ext.extensionPath.startsWith(EXT_DIR), `Not from isolated VSIX install: ${ext.extensionPath}`);
    doc = await vscode.workspace.openTextDocument(mainUri);
    editor = await vscode.window.showTextDocument(doc);
    assert.equal(doc.languageId, 'ananascript');
    await ext.activate();
    assert.ok(ext.isActive, 'extension not active after activate()');
    const tokens = await provide('vscode.provideDocumentSemanticTokens', mainUri);
    assert.ok(tokens && tokens.data.length > 0, 'server returned no semantic tokens');
    return { extensionPath: ext.extensionPath, semanticTokenInts: tokens.data.length };
  });
  if (!editor) return;

  for (const [theme, mode] of [['Default Light Modern', 'light'], ['Default Dark Modern', 'dark']]) {
    for (const { tag, needle, literal, name } of INTERPOLATION_CASES) {
      await check(`interpolation distinct: ${tag} ${mode}`, async () => {
        await setTheme(theme);
        const pos = positionOf(doc, needle);
        editor.selection = new vscode.Selection(pos.line, 0, pos.line, 0);
        editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
        try {
          return await waitForDistinctInterpolation(needle, literal, name);
        } finally {
          await screenshot(`interpolation-${tag}-${mode}`);
        }
      });
    }
  }
  await checkFormattedTags(doc, editor);
}

const TAG_LINES = ['<Detail title=', '<Detail.Meta>', '<Detail.Meta.Label title="Tag"', '</Detail.Meta>'];

// Polls until every rendered span overlapping a tag name on the tag lines shares one colour.
async function waitForUniformTags() {
  const deadline = Date.now() + TIMEOUT;
  for (;;) {
    const lines = await Promise.all(TAG_LINES.map(lineColors));
    const colors = lines.flatMap((spans, i) => tagNameColors(spans || [], TAG_LINES[i]));
    const unique = [...new Set(colors)];
    if (lines.every(Boolean) && colors.length >= TAG_LINES.length && unique.length === 1) return { tagColor: unique[0], spans: colors.length };
    if (Date.now() > deadline) throw new Error(`Tag colours not uniform: ${JSON.stringify(lines)}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

// Colours of spans overlapping the tag name that follows `<` or `</` in `needle`.
function tagNameColors(spans, needle) {
  const text = spans.map(([t]) => t).join('');
  const match = /<\/?([A-Za-z_][\w.]*)/.exec(text.slice(text.indexOf(needle)));
  if (text.indexOf(needle) < 0 || !match) return [];
  const from = text.indexOf(needle) + match.index + match[0].length - match[1].length;
  const to = from + match[1].length;
  let offset = 0;
  return spans.flatMap(([t, color]) => {
    const start = offset;
    offset += t.length;
    return start < to && offset > from && t.slice(Math.max(from - start, 0), to - start).replace(/\./g, '') ? [color] : [];
  });
}

async function checkFormattedTags(doc, editor) {
  const scope = { languageId: 'ananascript' };
  await check('format document: tabs and blank line before markup', async () => {
    const editorConfig = vscode.workspace.getConfiguration('editor', scope);
    await editorConfig.update('insertSpaces', false, vscode.ConfigurationTarget.Workspace, true);
    await editorConfig.update('tabSize', 4, vscode.ConfigurationTarget.Workspace, true);
    await editorConfig.update('detectIndentation', false, vscode.ConfigurationTarget.Workspace, true);
    await vscode.workspace.getConfiguration('ananascript').update('format.blankLineBeforeMarkup', true, vscode.ConfigurationTarget.Workspace);
    editor.options = { insertSpaces: false, tabSize: 4 };
    await vscode.commands.executeCommand('editor.action.formatDocument');
    const text = doc.getText();
    assert.match(text, /\n\t+let page = saved\n\n\t+<Detail title=/, 'no blank line between last let and first tag');
    assert.doesNotMatch(text, /\n {2,}<Detail/, 'tag lines are not tab-indented');
    return { blankLineBeforeMarkup: true };
  });
  for (const [theme, mode] of [['Default Light Modern', 'light'], ['Default Dark Modern', 'dark']]) {
    await check(`qualified tag colours uniform after format: ${mode}`, async () => {
      await setTheme(theme);
      const pos = positionOf(doc, '<Detail.Meta>');
      editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
      try {
        return await waitForUniformTags();
      } finally {
        await screenshot(`tags-formatted-${mode}`);
      }
    });
  }
}

exports.run = async function () {
  try {
    await (process.env.ANANA_HOST_VISUAL_ONLY === '1' ? runVisualOnly() : run());
  } finally {
    fs.writeFileSync(path.join(EVIDENCE, 'results.json'), `${JSON.stringify(results, null, 2)}\n`);
  }
  const failed = results.filter((r) => !r.ok);
  if (failed.length) throw new Error(`${failed.length} host checks failed: ${failed.map((f) => f.name).join(', ')}`);
};
