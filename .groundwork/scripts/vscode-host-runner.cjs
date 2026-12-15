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

const PERSIST_LINE = 'Money(5000) with persist';

// Semantic token type at `pos`, decoded from the real provider's relative encoding.
async function semanticTypeAt(uri, pos) {
  const legend = await provide('vscode.provideDocumentSemanticTokensLegend', uri);
  const { data } = await provide('vscode.provideDocumentSemanticTokens', uri);
  let line = 0;
  let character = 0;
  for (let i = 0; i < data.length; i += 5) {
    line += data[i];
    character = data[i] ? data[i + 1] : character + data[i + 1];
    if (line === pos.line && character <= pos.character && character + data[i + 2] > pos.character) return legend.tokenTypes[data[i + 3]];
  }
  return undefined;
}

async function waitForKeywordPersist() {
  const deadline = Date.now() + TIMEOUT;
  for (;;) {
    const spans = await lineColors(PERSIST_LINE);
    const withColor = spans && (spans.find(([t]) => t.trim() === 'with') || [])[1];
    const persistColor = spans && (spans.find(([t]) => t.trim() === 'persist') || [])[1];
    const moneyColor = spans && spanColor(spans, 'Money');
    if (persistColor && persistColor === withColor && persistColor !== moneyColor) return { withColor, persistColor, moneyColor };
    if (Date.now() > deadline) throw new Error(`persist not keyword-coloured: ${JSON.stringify(spans)}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

async function runPersistOnly() {
  const uri = vscode.Uri.joinPath(vscode.workspace.workspaceFolders[0].uri, 'budget/main.ana');
  const doc = await vscode.workspace.openTextDocument(uri);
  const editor = await vscode.window.showTextDocument(doc);
  const pos = positionOf(doc, PERSIST_LINE, PERSIST_LINE.length - 5);
  await check('persist modifier: semantic keyword and exact hover', async () => {
    const ext = vscode.extensions.getExtension(EXTENSION_ID);
    assert.ok(ext && ext.extensionPath.startsWith(EXT_DIR), 'extension not from isolated VSIX install');
    const type = await semanticTypeAt(uri, pos);
    assert.equal(type, 'keyword');
    const hovers = await provide('vscode.executeHoverProvider', uri, pos);
    assert.match(hoverText(hovers), /host-managed/);
    const { start, end } = hovers[0].range;
    assert.equal(doc.getText(new vscode.Range(start, end)), 'persist');
    return { type, hoverRange: [start.character, end.character] };
  });
  for (const [theme, mode] of [['Default Light Modern', 'light'], ['Default Dark Modern', 'dark']]) {
    await check(`persist rendered as keyword with hover: ${mode}`, async () => {
      await setTheme(theme);
      editor.selection = new vscode.Selection(pos, pos);
      editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
      try {
        return await waitForKeywordPersist();
      } finally {
        await vscode.commands.executeCommand('editor.action.showHover');
        await new Promise((r) => setTimeout(r, 1200));
        await screenshot(`persist-hover-${mode}`);
      }
    });
  }
}

const LIGHT = ['Default Light Modern', 'light'];
const DARK = ['Default Dark Modern', 'dark'];
const labelOf = (i) => (typeof i.label === 'string' ? i.label : i.label.label);
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

// Visible (computed style + viewport rect) editor widget text, and whether non-scrollable content is clipped.
async function widget(selector) {
  const expression = `(() => {
    const visible = (e) => {
      const s = getComputedStyle(e);
      const r = e.getBoundingClientRect();
      return s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity) > 0 && r.width > 0 && r.height > 0 &&
        r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
    };
    const w = [...document.querySelectorAll(${JSON.stringify(selector)})].find(visible);
    if (!w) return null;
    const clipped = [...w.querySelectorAll('*'), w].some((e) => !e.closest('.monaco-scrollable-element') &&
      getComputedStyle(e).overflow === 'hidden' && (e.scrollWidth > e.clientWidth + 1 || e.scrollHeight > e.clientHeight + 1));
    return { text: w.textContent.replace(/\\u00a0/g, ' ').slice(0, 400), clipped };
  })()`;
  const { result } = await cdp('Runtime.evaluate', { expression, returnByValue: true });
  return result.value;
}

async function waitWidget(selector) {
  const deadline = Date.now() + TIMEOUT;
  for (;;) {
    const shown = await widget(selector);
    if (shown) return shown;
    if (Date.now() > deadline) throw new Error(`Widget not visible: ${selector}`);
    await pause(200);
  }
}

async function revert(doc, original) {
  await vscode.window.showTextDocument(doc);
  await vscode.commands.executeCommand('workbench.action.files.revert');
  assert.equal(doc.getText(), original, 'fixture not restored');
}

// Replaces `from` with `to` (caret at `|`), runs fn(position), then reverts the document.
async function withPartialEdit(doc, editor, from, to, fn) {
  const original = doc.getText();
  const start = doc.offsetAt(positionOf(doc, from));
  await editor.edit((b) => b.replace(new vscode.Range(doc.positionAt(start), doc.positionAt(start + from.length)), to.replace('|', '')));
  const pos = doc.positionAt(start + to.indexOf('|'));
  editor.selection = new vscode.Selection(pos, pos);
  editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
  try {
    return await fn(pos);
  } finally {
    await vscode.commands.executeCommand('hideSuggestWidget');
    await revert(doc, original);
  }
}

const completionItems = async (doc, pos) => (await provide('vscode.executeCompletionItemProvider', doc.uri, pos)).items;
const completionLabels = async (doc, pos) => (await completionItems(doc, pos)).map(labelOf);

// Accepts the real suggest widget's selection, types `fill` into the snippet placeholder,
// and requires the exact `want` line with zero errors before the document is reverted.
async function acceptSuggestion(doc, editor, { from, to, expected, fill, want, shot, acceptedShot }) {
  return withPartialEdit(doc, editor, from, to, async (pos) => {
    const labels = await completionLabels(doc, pos);
    assert.ok(labels.includes(expected), `missing ${expected}: ${labels}`);
    await vscode.commands.executeCommand('editor.action.triggerSuggest');
    const shown = await waitWidget('.suggest-widget');
    assert.match(shown.text, new RegExp(expected), `suggest widget lacks ${expected}: ${shown.text}`);
    if (shot) await screenshot(shot);
    await vscode.commands.executeCommand('acceptSelectedSuggestion');
    await pause(300);
    const accepted = doc.lineAt(pos.line).text.trim();
    await vscode.commands.executeCommand('type', { text: fill });
    const line = doc.lineAt(pos.line).text.trim();
    let errors = [];
    try {
      await pause(300); // past the server's 75ms change debounce before trusting an empty set
      await waitDiagnostics(doc.uri, (e) => e.length === 0, 'zero errors after filled completion');
      await provide('vscode.provideDocumentSemanticTokens', doc.uri); // server round-trip on the latest version
    } catch {
      // recorded below
    }
    errors = errorsOf(doc.uri).map((d) => d.message);
    const detail = { widget: shown, accepted, line, errors };
    if (acceptedShot) {
      await vscode.commands.executeCommand('hideSuggestWidget');
      editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
      await pause(300);
      await screenshot(acceptedShot);
    }
    assert.equal(line, want, `filled line wrong: ${JSON.stringify(detail)}`);
    assert.deepEqual(errors, [], `errors after fill: ${JSON.stringify(detail)}`);
    return detail;
  });
}

async function waitForSameColor(needle, words, contrast) {
  const deadline = Date.now() + TIMEOUT;
  for (;;) {
    const spans = await lineColors(needle);
    const colors = spans && words.map((w) => (spans.find(([t]) => t.trim() === w) || [])[1]);
    const other = spans && contrast && spanColor(spans, contrast);
    if (colors && colors[0] && new Set(colors).size === 1 && (!contrast || other !== colors[0])) return { words, color: colors[0], contrast: other };
    if (Date.now() > deadline) throw new Error(`${words} not uniform on "${needle}": ${JSON.stringify(spans)}`);
    await pause(250);
  }
}

async function showHoverShot(editor, pos, shot) {
  editor.selection = new vscode.Selection(pos, pos);
  editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
  await vscode.commands.executeCommand('editor.action.showHover');
  const shown = await waitWidget('.monaco-hover');
  if (shot) await screenshot(shot);
  await vscode.commands.executeCommand('editor.action.hideHover');
  assert.ok(shown && !shown.clipped, `hover missing or clipped: ${JSON.stringify(shown)}`);
  return shown;
}

async function hoverAt(doc, needle, offset, word) {
  const pos = positionOf(doc, needle, offset);
  const hovers = await provide('vscode.executeHoverProvider', doc.uri, pos);
  const { start, end } = hovers[0].range;
  assert.equal(doc.getText(new vscode.Range(start, end)), word);
  return { pos, text: hoverText(hovers) };
}

async function supportPreconditions(doc) {
  const ext = vscode.extensions.getExtension(EXTENSION_ID);
  assert.ok(ext && ext.extensionPath.startsWith(EXT_DIR), 'extension not from isolated VSIX install');
  await ext.activate();
  assert.equal(doc.languageId, 'ananascript');
  const tokens = await provide('vscode.provideDocumentSemanticTokens', doc.uri);
  assert.ok(tokens && tokens.data.length > 0, 'no semantic tokens');
  const diags = await waitFor(vscode.languages.onDidChangeDiagnostics, () => {
    const all = vscode.languages.getDiagnostics(doc.uri);
    return all.length === 0 && all;
  }, 'zero-diagnostic support fixture');
  return { version: ext.packageJSON.version, semanticOn: vscode.workspace.getConfiguration('editor', doc).get('semanticHighlighting.enabled'), diagnostics: diags.length };
}

const CONTEXTUAL = [
  ['with persist', 5, 'keyword'], ['with debounce', 5, 'keyword'], ['cache(5', 0, 'keyword'],
  ['on mount', 0, 'keyword'], ['on mount', 3, 'keyword'], ['let persist', 4, 'variable'],
];

const STATEMENT_WORDS = ['let', 'state', 'load', 'action', 'view', 'return', 'component', 'scene', 'wait'];
const GENERIC_KINDS = [vscode.CompletionItemKind.Text, vscode.CompletionItemKind.Snippet];

// The LSP `spent` item replaces exactly `sp`; keyword items exclude statement words.
// Word-based Text/Snippet items and imported constructors such as Money are legal and ignored.
async function interpolationCompletion(doc, pos) {
  const items = await completionItems(doc, pos);
  const spent = items.find((i) => labelOf(i) === 'spent' && !GENERIC_KINDS.includes(i.kind));
  assert.ok(spent, `no LSP spent item: ${items.map((i) => `${labelOf(i)}:${i.kind}`)}`);
  const range = spent.range && (spent.range.replacing || spent.range);
  assert.ok(range, 'spent item has no range');
  assert.equal(doc.getText(range), 'sp', 'spent item range');
  const keywords = items.filter((i) => i.kind === vscode.CompletionItemKind.Keyword).map(labelOf);
  const illegal = keywords.filter((l) => STATEMENT_WORDS.includes(l));
  assert.deepEqual(illegal, [], `statement keywords in interpolation: ${keywords}`);
  return { spent: { kind: vscode.CompletionItemKind[spent.kind], detail: spent.detail }, keywords };
}

async function supportApiChecks(doc, editor) {
  await check('contextual words: semantic types (keyword vs ordinary binding)', async () => {
    const out = [];
    for (const [needle, offset, want] of CONTEXTUAL) {
      const type = await semanticTypeAt(doc.uri, positionOf(doc, needle, offset));
      assert.equal(type, want, `${needle}@${offset}`);
      out.push([needle, offset, type]);
    }
    return out;
  });
  await check('hover: first-character boundaries and embedded interpolation name', async () => {
    const persist = await hoverAt(doc, 'with persist', 5, 'persist');
    assert.match(persist.text, /host-managed/);
    const mount = await hoverAt(doc, 'on mount', 3, 'mount');
    assert.doesNotMatch(mount.text, /mount: Number/);
    const receiver = await hoverAt(doc, '.replace(', 1, 'replace');
    assert.match(receiver.text, /replace/);
    const name = await hoverAt(doc, 'value="{spent}"', 9, 'spent');
    assert.match(name.text, /spent: Money/);
    assert.doesNotMatch(name.text, /Text/);
    return { persist: persist.text, mount: mount.text, receiver: receiver.text, interpolation: name.text };
  });
  await check('completion: contextual modifier, hook, and interpolation positions', async () => {
    const at = (from, to) => withPartialEdit(doc, editor, from, to, (pos) => completionLabels(doc, pos));
    const state = await at('Money(0) with persist', 'Money(0) with |');
    assert.ok(state.includes('persist'), `state with: ${state}`);
    const load = await at(', cache(5.minutes)', ', |');
    assert.deepEqual(load.filter((l) => ['cache', 'debounce', 'persist'].includes(l)), ['cache']);
    const hook = await at('on mount {', 'on | {');
    assert.ok(hook.includes('mount') && hook.includes('every'), `hook: ${hook}`);
    const interp = await withPartialEdit(doc, editor, 'value="{spent}"', 'value="{sp|}"', (pos) => interpolationCompletion(doc, pos));
    return { state, load, hook: hook.slice(0, 10), interp };
  });
  await check('signature help: debounce duration', async () => {
    const help = await provide('vscode.executeSignatureHelpProvider', doc.uri, positionOf(doc, 'debounce(', 9), '(');
    const labels = help.signatures.map((s) => s.label);
    assert.ok(labels.some((l) => /debounce/.test(l) && /Duration/.test(l)), JSON.stringify(labels));
    return labels;
  });
}

async function supportVisualChecks(doc, editor) {
  for (const [theme, mode] of [LIGHT, DARK]) {
    await check(`rendered contextual keywords and interpolation: ${mode}`, async () => {
      await setTheme(theme);
      editor.revealRange(new vscode.Range(positionOf(doc, 'with persist'), positionOf(doc, 'with persist')), vscode.TextEditorRevealType.InCenter);
      const persist = await waitForSameColor('Money(5000) with persist', ['with', 'persist'], 'Money');
      const load = await waitForSameColor('with debounce', ['with', 'debounce', 'cache']);
      const hook = await waitForSameColor('on mount', ['on', 'mount']);
      const pos = positionOf(doc, 'value="Left {');
      editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
      const interpolation = await waitForDistinctInterpolation('value="Left {', 'Left', 'remaining');
      return { persist, load, hook, interpolation: [interpolation.literalColor, interpolation.nameColor] };
    });
    await check(`persist hover rendered: ${mode}`, () => showHoverShot(editor, positionOf(doc, 'with persist', 5), `persist-hover-${mode}`));
    if (mode === 'light') {
      await check('interpolation hover rendered: light', () => showHoverShot(editor, positionOf(doc, 'value="{spent}"', 9), 'interpolation-hover-light'));
    }
  }
  await supportAcceptedCompletions(doc, editor);
  await check('signature help rendered: dark', async () => {
    const pos = positionOf(doc, 'debounce(', 9);
    editor.selection = new vscode.Selection(pos, pos);
    await vscode.commands.executeCommand('editor.action.triggerParameterHints');
    const shown = await waitWidget('.parameter-hints-widget');
    await screenshot('signature-debounce-dark');
    await vscode.commands.executeCommand('closeParameterHints');
    assert.ok(shown && /Duration/.test(shown.text) && !shown.clipped, JSON.stringify(shown));
    return shown;
  });
}

async function supportAcceptedCompletions(doc, editor) {
  const cases = [
    { name: 'bind:', from: 'bind:value={spent} commit', to: 'bind:| commit', expected: 'bind:value', fill: 'spent',
      want: '<MoneyField title="Spent so far" bind:value={spent} commit="blur" />', shot: 'completion-bind-dark', acceptedShot: 'completion-accepted-dark' },
    { name: 'on:', from: 'on:press={reset_spent} />', to: 'on:| />', expected: 'on:press', fill: 'reset_spent',
      want: '<Action title="Reset spent" tone="danger" on:press={reset_spent} />' },
    { name: 'partial attribute', from: 'value="{spent}" />', to: 'value="{spent}" det| />', expected: 'detail', fill: '"Over"',
      want: '<Metric label="Spent" value="{spent}" detail={"Over"} />' },
  ];
  for (const c of cases) {
    await check(`accepted completion: ${c.name}`, () => acceptSuggestion(doc, editor, c));
  }
}

async function runSupportOnly() {
  const root = vscode.workspace.workspaceFolders[0].uri;
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(root, 'support/main.ana'));
  const editor = await vscode.window.showTextDocument(doc);
  await check('support fixture: packaged extension, semantic tokens, zero diagnostics', () => supportPreconditions(doc));
  if (!results[0].ok) return;
  await supportApiChecks(doc, editor);
  await supportVisualChecks(doc, editor);
  const radar = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(root, 'main.ana'));
  await checkFormattedTags(radar, await vscode.window.showTextDocument(radar));
}

const MODES = { visual: runVisualOnly, persist: runPersistOnly, support: runSupportOnly };

exports.run = async function () {
  try {
    const env = process.env;
    const mode = env.ANANA_HOST_SUPPORT_ONLY === '1' ? 'support' : env.ANANA_HOST_PERSIST_ONLY === '1' ? 'persist' : env.ANANA_HOST_VISUAL_ONLY === '1' ? 'visual' : 'full';
    await (MODES[mode] || run)();
  } finally {
    fs.writeFileSync(path.join(EVIDENCE, 'results.json'), `${JSON.stringify(results, null, 2)}\n`);
  }
  const failed = results.filter((r) => !r.ok);
  if (failed.length) throw new Error(`${failed.length} host checks failed: ${failed.map((f) => f.name).join(', ')}`);
};
