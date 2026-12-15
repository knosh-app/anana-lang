import { existsSync, lstatSync, readFileSync, readdirSync, watch, type FSWatcher } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SemanticProject, extensionManifestSchema, scenePreferenceTypes, scriptSourceLimits, parseScriptForAuthoring, programExpressions, walkExpression, canonicalScriptPath, type Diagnostic, type AnalysisOptions } from '@anana/language';

const ignored = new Set(['.git', 'node_modules', '.groundwork', 'dist', 'build', '.cache']);
const inside = (root: string, file: string) => {
  const path = relative(root, file);
  return path === '' || (!path.startsWith(`..${sep}`) && path !== '..' && !isAbsolute(path));
};
export const filePath = (uri: string): string | undefined => {
  try { return uri.startsWith('file:') ? fileURLToPath(uri) : undefined; }
  catch { return undefined; }
};
export const fileURI = (path: string) => pathToFileURL(path).href;
type Manifest = NonNullable<ReturnType<typeof readManifest>>;
type Boundary = { root: string; manifest?: Manifest; standalone?: boolean };
function readManifest(directory: string) {
  const path = join(directory, 'manifest.json');
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > scriptSourceLimits.bytes) return;
    const parsed = extensionManifestSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
    if (parsed.success) return parsed.data;
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
}
export interface ProjectState {
  key: string;
  root?: string;
  files: Record<string, string>;
  uris: Map<string, string>;
  project?: SemanticProject;
  diagnostics: Diagnostic[];
}

/** Disk state plus open-document overlays. Project membership follows manifest boundaries. */
export class Workspace {
  readonly overlays = new Map<string, string>();
  private readonly cache = new Map<string, ProjectState>();
  private readonly watchers = new Map<string, { handle: FSWatcher; recursive: boolean }>();
  private readonly standaloneOwners = new Map<string, string>();
  private roots: string[] = [];
  constructor(private readonly changed: () => void, private readonly report: (message: string) => void, private readonly options: { watch?: boolean } = {}) {}

  configure(uris: string[]) {
    this.roots = uris.flatMap((uri) => { const path = filePath(uri); return path ? [path] : []; });
    for (const [path, watcher] of this.watchers) {
      if (!this.roots.some((root) => inside(root, path))) { watcher.handle.close(); this.watchers.delete(path); }
    }
    this.standaloneOwners.clear();
    this.roots.forEach((root) => this.watch(root));
    this.invalidate();
  }
  folders(): string[] { return this.roots.map(fileURI); }
  open(uri: string, text: string) { this.overlays.set(uri, text); this.invalidate(); }
  close(uri: string) {
    this.overlays.delete(uri);
    if (this.standaloneOwners.get(uri) === uri) this.clearStandaloneOwner(uri);
    this.invalidate();
  }
  invalidate() { this.cache.clear(); }
  dispose() { for (const watcher of this.watchers.values()) watcher.handle.close(); this.watchers.clear(); }

  forURI(uri: string): ProjectState {
    const path = filePath(uri);
    if (!path) return this.untitled(uri);
    let boundary: Boundary;
    try {
      boundary = this.boundary(path);
      if (this.hasSymlink(path, boundary.root)) throw new Error('Source files and their relative paths cannot be symlinks.');
    } catch (error) {
      return { key: uri, files: {}, uris: new Map([['main.ana', uri]]), diagnostics: [{ code: 'project', message: String(error instanceof Error ? error.message : error), severity: 'error', from: 0, to: 0, line: 1, column: 1 }] };
    }
    if (boundary.standalone) {
      const owner = this.standaloneOwners.get(uri);
      if (owner && owner !== uri) {
        const state = this.forURI(owner);
        if ([...state.uris.values()].includes(uri)) return state;
        this.standaloneOwners.delete(uri);
      }
    }
    const key = boundary.standalone ? uri : boundary.root;
    const cached = this.cache.get(key);
    if (cached) return cached;
    if (!boundary.standalone) this.watch(boundary.root);
    const state: ProjectState = { key, root: boundary.root, files: {}, uris: new Map(), diagnostics: [] };
    this.cache.set(key, state);
    try {
      let entry = relative(boundary.root, path).split(sep).join('/');
      if (boundary.standalone) {
        this.collectStandalone(boundary.root, entry, state);
      } else {
        this.collect(boundary.root, boundary.root, state);
        for (const [openURI, text] of this.overlays) {
          const openPath = filePath(openURI);
          if (!openPath || !openPath.endsWith('.ana') || this.boundary(openPath).root !== boundary.root || this.hasSymlink(openPath, boundary.root)) continue;
          const name = relative(boundary.root, openPath).split(sep).join('/');
          state.files[name] = text;
          state.uris.set(name, openURI);
        }
        entry = Object.keys(state.files).sort()[0] ?? 'main.ana';
        if (boundary.manifest || Object.hasOwn(state.files, 'main.ana')) entry = 'main.ana';
      }
      const options: AnalysisOptions = {};
      if (boundary.manifest) options.preferences = scenePreferenceTypes(boundary.manifest.preferences);
      state.project = new SemanticProject({ entry, files: state.files }, options);
      state.diagnostics = state.project.diagnostics;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      state.diagnostics = [{ code: 'project', message, severity: 'error', from: 0, to: 0, line: 1, column: 1 }];
      state.uris.set(relative(boundary.root, path).split(sep).join('/'), uri);
      if (!boundary.standalone) {
        for (const openURI of this.overlays.keys()) {
          const openPath = filePath(openURI);
          if (openPath && this.boundary(openPath).root === boundary.root) state.uris.set(relative(boundary.root, openPath).split(sep).join('/'), openURI);
        }
      }
    }
    return state;
  }

  all(): ProjectState[] {
    const candidates = new Set(this.overlays.keys());
    for (const root of this.roots) {
      this.findSources(root, candidates);
    }
    const result = new Map<string, ProjectState>();
    for (const uri of candidates) {
      const state = this.forURI(uri);
      result.set(state.key, state);
    }
    return [...result.values()];
  }
  pathIn(state: ProjectState, uri: string): string | undefined {
    for (const [path, candidate] of state.uris) if (candidate === uri) return path;
  }
  private untitled(uri: string): ProjectState {
    const cached = this.cache.get(uri);
    if (cached) return cached;
    const files = { 'main.ana': this.overlays.get(uri) ?? '' };
    const state: ProjectState = { key: uri, files, uris: new Map([['main.ana', uri]]), diagnostics: [] };
    try { state.project = new SemanticProject({ entry: 'main.ana', files }); state.diagnostics = state.project.diagnostics; }
    catch (error) { state.diagnostics = [{ code: 'project', message: String(error), severity: 'error', from: 0, to: 0, line: 1, column: 1 }]; }
    this.cache.set(uri, state);
    return state;
  }
  private boundary(path: string): Boundary {
    const workspace = this.roots.filter((root) => inside(root, path)).sort((a, b) => b.length - a.length)[0];
    const fallback = workspace ?? dirname(path);
    let directory = dirname(path);
    while (true) {
      const manifest = readManifest(directory);
      if (manifest) return { root: directory, manifest };
      if (directory === fallback || dirname(directory) === directory) break;
      directory = dirname(directory);
    }
    return { root: fallback, standalone: !workspace };
  }
  private clearStandaloneOwner(owner: string) {
    for (const [uri, candidate] of this.standaloneOwners) if (candidate === owner) this.standaloneOwners.delete(uri);
  }
  private collectStandalone(root: string, entry: string, state: ProjectState) {
    this.clearStandaloneOwner(state.key);
    const pending = new Set([canonicalScriptPath(entry)]);
    let bytes = 0;
    for (const name of pending) {
      const path = join(root, name);
      if (!name.endsWith('.ana') || this.hasSymlink(path, root)) continue;
      if (this.crossesManifest(root, path)) continue;
      this.watchStandalonePath(root, path);
      const uri = fileURI(path);
      let source = this.overlays.get(uri);
      if (source === undefined) {
        try {
          const stat = lstatSync(path);
          if (!stat.isFile()) continue;
          if (stat.size > scriptSourceLimits.bytes) throw new Error(`Source "${name}" exceeds 100,000 characters.`);
          source = readFileSync(path, 'utf8');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
          throw error;
        }
      }
      if (source.length > scriptSourceLimits.fileChars) throw new Error(`Source "${name}" exceeds 100,000 characters.`);
      bytes += Buffer.byteLength(source, 'utf8');
      if (bytes > scriptSourceLimits.bytes) throw new Error('The source set exceeds 1 MiB of UTF-8 text.');
      state.files[name] = source;
      state.uris.set(name, uri);
      if (!this.standaloneOwners.has(uri)) this.standaloneOwners.set(uri, state.key);
      const program = parseScriptForAuthoring(source).program;
      for (const expression of programExpressions(program)) {
        walkExpression(expression, (node) => {
          if (node.kind !== 'import' || (!node.specifier.startsWith('./') && !node.specifier.startsWith('../'))) return;
          let dependency: string;
          try { dependency = canonicalScriptPath(name.slice(0, name.lastIndexOf('/') + 1) + node.specifier); }
          catch { return; } // The compiler reports invalid or escaping import paths.
          if (!dependency.endsWith('.ana') || pending.has(dependency)) return;
          if (pending.size >= scriptSourceLimits.files) throw new Error('Standalone source discovery supports at most 64 source paths.');
          pending.add(dependency);
        });
      }
    }
  }
  private watchStandalonePath(root: string, path: string) {
    let directory = dirname(path);
    while (inside(root, directory)) {
      if (existsSync(directory)) this.watch(directory, false);
      if (directory === root) break;
      directory = dirname(directory);
    }
  }
  private crossesManifest(root: string, path: string): boolean {
    let directory = dirname(path);
    while (directory !== root && inside(root, directory)) {
      if (readManifest(directory)) return true;
      directory = dirname(directory);
    }
    return false;
  }
  private hasSymlink(path: string, root: string): boolean {
    let current = path;
    while (current !== root && inside(root, current)) {
      try { if (lstatSync(current).isSymbolicLink()) return true; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      current = dirname(current);
    }
    return false;
  }
  private collect(directory: string, root: string, state: ProjectState) {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (ignored.has(entry.name) || entry.isSymbolicLink()) continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!readManifest(path)) this.collect(path, root, state);
      } else if (entry.isFile() && entry.name.endsWith('.ana')) {
        if (state.uris.size >= scriptSourceLimits.files) throw new Error('A source set must contain 1–64 files. Use separate extension manifests to define separate projects.');
        const name = relative(root, path).split(sep).join('/');
        state.uris.set(name, fileURI(path));
        const overlay = this.overlays.get(fileURI(path));
        if (overlay !== undefined) state.files[name] = overlay;
        else {
          if (lstatSync(path).size > scriptSourceLimits.bytes) throw new Error(`Source "${name}" exceeds 100,000 characters.`);
          state.files[name] = readFileSync(path, 'utf8');
        }
      }
    }
  }
  private findSources(directory: string, uris: Set<string>) {
    if (!existsSync(directory)) return;
    try {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        if (ignored.has(entry.name) || entry.isSymbolicLink()) continue;
        const path = join(directory, entry.name);
        if (entry.isDirectory()) this.findSources(path, uris);
        else if (entry.isFile() && entry.name.endsWith('.ana')) uris.add(fileURI(path));
      }
    } catch (error) { this.report(`Cannot scan ${directory}: ${String(error)}`); }
  }
  private watch(root: string, recursive = true) {
    if (this.options.watch === false) return;
    const existing = this.watchers.get(root);
    if (existing?.recursive || (existing && !recursive)) return;
    if ([...this.watchers].some(([path, watcher]) => watcher.recursive && inside(path, root))) return;
    existing?.handle.close();
    try {
      const watcher = watch(root, { recursive }, (event, file) => {
        if (!file) return;
        const name = file.toString();
        if (name.split(sep).some((part) => ignored.has(part))) return;
        if (event !== 'rename' && !name.endsWith('.ana') && !name.endsWith('manifest.json')) return;
        this.invalidate();
        this.changed();
      });
      watcher.on('error', (error) => this.report(`Cannot watch ${root}: ${error.message}`));
      this.watchers.set(root, { handle: watcher, recursive });
    } catch (error) { this.report(`Cannot watch ${root}: ${String(error)}`); }
  }
}
