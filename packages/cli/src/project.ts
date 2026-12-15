import { lstatSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { analyzeScript, extensionManifestSchema, parseScriptForAuthoring, parseScriptResult, scriptSourceLimits, type Diagnostic, type ScriptSourceSet } from '@anana/language';
import { Workspace, fileURI, type ProjectState } from '../../lsp/src/workspace';
import { hasSymlink, portable, type Selection } from './discovery';

export { fileURI, type ProjectState };

function manifestRoot(file: string): string | undefined {
  let directory = dirname(file);
  while (true) {
    try {
      const path = join(directory, 'manifest.json');
      const stat = lstatSync(path);
      if (stat.isFile() && !stat.isSymbolicLink() && stat.size <= scriptSourceLimits.bytes) {
        const parsed = extensionManifestSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
        if (parsed.success) return directory;
      }
    } catch (error) {
      if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (dirname(directory) === directory) return;
    directory = dirname(directory);
  }
}

export function createWorkspace(selection: Selection): Workspace {
  const roots = new Set(selection.directories);
  for (const file of selection.files) {
    const root = manifestRoot(file);
    if (root) roots.add(root);
  }
  const workspace = new Workspace(() => {}, message => { throw new Error(message); }, { watch: false });
  workspace.configure([...roots].map(fileURI));
  return workspace;
}

export function syntaxDiagnostics(source: string): Diagnostic[] {
  try { return parseScriptForAuthoring(source).diagnostics; }
  catch (error) {
    const diagnostics = parseScriptResult(source).diagnostics;
    if (diagnostics.length) return diagnostics;
    throw error;
  }
}

export function loadProject(workspace: Workspace, uri: string): ProjectState {
  const state = workspace.forURI(uri);
  if (state.project) return state;
  // The authoring lexer can throw before SemanticProject records a syntax error.
  // Recover the compiler diagnostics from the already-loaded sources in that case.
  const syntaxErrors = Object.values(state.files).flatMap(syntaxDiagnostics);
  const failure = state.diagnostics[0]?.message;
  if (syntaxErrors.some(item => failure === item.message || failure === `ScriptError: ${item.message}`)) {
    let entry = workspace.pathIn(state, uri) ?? 'main.ana';
    if (Object.hasOwn(state.files, 'main.ana')) entry = 'main.ana';
    state.diagnostics = analyzeScript({ entry, files: state.files }).diagnostics;
    return state;
  }
  const message = state.diagnostics.map(item => item.message).join('\n') || 'No source project was loaded.';
  throw new Error(message);
}

export function sourcesFor(state: ProjectState, uri: string): ScriptSourceSet {
  const entry = [...state.uris].find(([, candidate]) => candidate === uri)?.[0];
  if (!entry || !Object.hasOwn(state.files, entry)) throw new Error(`Source is outside the loaded project: ${uri}`);
  return { entry, files: state.files };
}

export function stdinTarget(cwd: string, filepath?: string): { uri: string; file?: string; label: string } {
  if (!filepath) return { uri: 'untitled:stdin', label: '<stdin>' };
  const file = resolve(cwd, filepath);
  if (!file.endsWith('.ana')) throw new Error('--stdin-filepath must end in .ana.');
  if (hasSymlink(file)) throw new Error('--stdin-filepath cannot contain a symlink.');
  return { uri: fileURI(file), file, label: portable(relative(cwd, file)) };
}

export async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > scriptSourceLimits.bytes) throw new Error('Stdin exceeds 1 MiB of UTF-8 text.');
    chunks.push(buffer);
  }
  const source = Buffer.concat(chunks).toString('utf8');
  if (source.length > scriptSourceLimits.fileChars) throw new Error('Stdin exceeds 100,000 characters.');
  return source;
}
