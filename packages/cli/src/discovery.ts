import { lstatSync, readdirSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import picomatch from 'picomatch';
import { matcher, type Config } from './config';

const ignored = new Set(['.git', 'node_modules', '.groundwork', 'dist', 'build', '.cache']);
export const portable = (path: string) => path.split(sep).join('/');

function exclusionRoot(path: string, cwd: string, externalRoot: string): string {
  const fromCwd = relative(cwd, path);
  if (fromCwd === '..' || fromCwd.startsWith(`..${sep}`) || isAbsolute(fromCwd)) return externalRoot;
  return cwd;
}

export function hasSymlink(path: string): boolean {
  let current = path;
  while (dirname(current) !== current) {
    try { if (lstatSync(current).isSymbolicLink()) return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    current = dirname(current);
  }
  return false;
}

export interface Selection {
  files: string[];
  directories: string[];
}

export function discover(paths: string[], cwd: string, config: Config): Selection {
  const files = new Set<string>();
  const directories = new Set<string>();
  const include = matcher(config.include);
  const ignore = matcher(config.ignore);
  const defaultInclude = config.include.length === 1 && config.include[0] === '**/*.ana';
  const excluded = (path: string, root: string) => portable(relative(root, path)).split('/').some(part => ignored.has(part)) || ignore(portable(relative(config.root, path)));
  const selected = (path: string, root: string) => path.endsWith('.ana') && (defaultInclude || include(portable(relative(config.root, path)))) && !excluded(path, root);

  function collect(directory: string, root: string, accept: (path: string) => boolean, matched: Set<string>) {
    if (excluded(directory, root)) return;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const path = join(directory, entry.name);
      if (excluded(path, root)) continue;
      if (entry.isDirectory()) collect(path, root, accept, matched);
      else if (entry.isFile() && selected(path, root) && accept(path)) matched.add(path);
    }
  }

  const inputs = paths.length ? paths : ['.'];
  for (const input of inputs) {
    const path = resolve(cwd, input);
    const matched = new Set<string>();
    let stat;
    try { stat = lstatSync(path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (stat) {
      if (hasSymlink(path)) throw new Error(`Symlink targets are excluded: ${input}`);
      if (stat.isDirectory()) {
        directories.add(path);
        collect(path, exclusionRoot(path, cwd, path), () => true, matched);
      } else if (stat.isFile()) {
        const root = exclusionRoot(path, cwd, dirname(path));
        if (selected(path, root)) matched.add(path);
      }
    } else {
      const pattern = portable(path);
      const scan = picomatch.scan(pattern, { nonegate: true });
      if (!scan.isGlob) throw new Error(`Path does not exist: ${input}`);
      const base = resolve(scan.base || cwd);
      const accept = matcher([pattern]);
      if (hasSymlink(base)) throw new Error(`Symlink targets are excluded: ${input}`);
      collect(base, exclusionRoot(base, cwd, base), candidate => accept(portable(candidate)), matched);
    }
    if (!matched.size) throw new Error(`No .ana files matched ${JSON.stringify(input)}. Check the path and config include/ignore patterns.`);
    for (const file of matched) files.add(file);
  }
  return { files: [...files].sort(), directories: [...directories].sort() };
}
