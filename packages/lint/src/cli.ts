#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import {
  argumentsFor, createWorkspace, discover, errorMessage, fileURI, helpFor, humanDiagnostic,
  loadProject, projectDiagnostics, readConfig, readStdin, sortedDiagnostics, stdinTarget,
  type OutputDiagnostic, type ProjectState,
} from '@anana/cli';
import { version } from '../package.json';

interface Report {
  schemaVersion: 1;
  summary: { files: number; errors: number; warnings: number; maxWarnings: number | null; exceededMaxWarnings: boolean };
  diagnostics: OutputDiagnostic[];
  error: string | null;
}

function report(files: number, diagnostics: OutputDiagnostic[], maxWarnings?: number): Report {
  const errors = diagnostics.filter(item => item.severity === 'error').length;
  const warnings = diagnostics.filter(item => item.severity === 'warning').length;
  return {
    schemaVersion: 1,
    summary: { files, errors, warnings, maxWarnings: maxWarnings ?? null, exceededMaxWarnings: maxWarnings !== undefined && warnings > maxWarnings },
    diagnostics,
    error: null,
  };
}

function printReport(result: Report, json: boolean) {
  if (json) { process.stdout.write(`${JSON.stringify(result)}\n`); return; }
  for (const diagnostic of result.diagnostics) console.log(humanDiagnostic(diagnostic));
  const { files, errors, warnings, exceededMaxWarnings, maxWarnings } = result.summary;
  console.log(`Checked ${files} file(s): ${errors} error(s), ${warnings} warning(s).`);
  if (exceededMaxWarnings) console.log(`Warning limit exceeded: ${warnings} > ${maxWarnings}.`);
}

async function lint(args: string[]): Promise<number> {
  const options = argumentsFor('lint', args);
  if (options.help) { process.stdout.write(helpFor('lint')); return 0; }
  if (options.version) { console.log(version); return 0; }
  const cwd = realpathSync(process.cwd());
  const config = readConfig(cwd, options.config);
  const maxWarnings = options.maxWarnings ?? config.maxWarnings;
  if (options.stdin) {
    const target = stdinTarget(cwd, options.stdinFilepath);
    const source = await readStdin();
    const files: string[] = [];
    if (target.file) files.push(target.file);
    const workspace = createWorkspace({ files, directories: [] });
    try {
      workspace.open(target.uri, source);
      const state = loadProject(workspace, target.uri);
      const diagnostics = sortedDiagnostics(projectDiagnostics(state, new Set([target.uri]), cwd));
      const result = report(1, diagnostics, maxWarnings);
      printReport(result, true);
      return exitCode(result);
    } finally { workspace.dispose(); }
  }
  const selection = discover(options.paths, cwd, config);
  const workspace = createWorkspace(selection);
  try {
    const targets = new Set(selection.files.map(fileURI));
    const states = new Map<string, ProjectState>();
    for (const uri of targets) {
      const state = loadProject(workspace, uri);
      states.set(state.key, state);
    }
    const diagnostics = sortedDiagnostics([...states.values()].flatMap(state => projectDiagnostics(state, targets, cwd)));
    const result = report(targets.size, diagnostics, maxWarnings);
    printReport(result, options.json);
    return exitCode(result);
  } finally { workspace.dispose(); }
}

function exitCode(result: Report): number {
  if (result.summary.errors || result.summary.exceededMaxWarnings) return 1;
  return 0;
}

const args = process.argv.slice(2);
void lint(args).then(code => { process.exitCode = code; }).catch(error => {
  const end = args.indexOf('--');
  let flags = args;
  if (end >= 0) flags = args.slice(0, end);
  const message = errorMessage(error);
  if (flags.includes('--json') || flags.includes('--stdin')) {
    const result = report(0, []);
    result.error = message;
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } else console.error(`anana-lint: ${message}`);
  process.exitCode = 2;
});
