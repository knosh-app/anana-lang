#!/usr/bin/env node
import { realpathSync, writeFileSync } from 'node:fs';
import { formatDocument, type Diagnostic, type FormatOptions } from '@anana/language';
import {
  argumentsFor, createWorkspace, discover, errorMessage, fileLabel, fileURI, helpFor, humanDiagnostic,
  loadProject, outputDiagnostic, readConfig, readStdin, sortedDiagnostics, sourcesFor, stdinTarget,
  type OutputDiagnostic, type ProjectState,
} from '@anana/cli';
import { version } from '../package.json';

interface Formatted {
  original: string;
  formatted?: string;
  diagnostics: OutputDiagnostic[];
}

function format(state: ProjectState, uri: string, cwd: string, options: FormatOptions): Formatted {
  const sources = sourcesFor(state, uri);
  const original = sources.files[sources.entry]!;
  try { return { original, formatted: formatDocument(original, sources, options), diagnostics: [] }; }
  catch (error) {
    if (!(error instanceof Error) || error.name !== 'ScriptError' || !('diagnostics' in error) || !Array.isArray(error.diagnostics)) throw error;
    const diagnostics: Diagnostic[] = error.diagnostics;
    return {
      original,
      diagnostics: diagnostics.map(diagnostic => {
        let diagnosticURI = uri;
        if (diagnostic.path) diagnosticURI = state.uris.get(diagnostic.path) ?? uri;
        return outputDiagnostic(diagnostic, fileLabel(diagnosticURI, cwd));
      }),
    };
  }
}

function printDiagnostics(diagnostics: OutputDiagnostic[]) {
  for (const diagnostic of sortedDiagnostics(diagnostics)) console.error(humanDiagnostic(diagnostic));
}

async function fmt(args: string[]): Promise<number> {
  const options = argumentsFor('fmt', args);
  if (options.help) { process.stdout.write(helpFor('fmt')); return 0; }
  if (options.version) { console.log(version); return 0; }
  const cwd = realpathSync(process.cwd());
  const config = readConfig(cwd, options.config);
  const formatOptions: FormatOptions = {
    useTabs: options.useTabs ?? config.format?.useTabs,
    tabWidth: options.tabWidth ?? config.format?.tabWidth,
    blankLineBeforeMarkup: config.format?.blankLineBeforeMarkup,
  };
  if (options.stdin) {
    const target = stdinTarget(cwd, options.stdinFilepath);
    const source = await readStdin();
    const files: string[] = [];
    if (target.file) files.push(target.file);
    const workspace = createWorkspace({ files, directories: [] });
    try {
      workspace.open(target.uri, source);
      const result = format(loadProject(workspace, target.uri), target.uri, cwd, formatOptions);
      if (result.formatted === undefined) { printDiagnostics(result.diagnostics); return 1; }
      process.stdout.write(result.formatted);
      return Number(result.formatted !== source);
    } finally { workspace.dispose(); }
  }
  const selection = discover(options.paths, cwd, config);
  const workspace = createWorkspace(selection);
  let changed = 0;
  let invalid = 0;
  const diagnostics: OutputDiagnostic[] = [];
  try {
    for (const file of selection.files) {
      const uri = fileURI(file);
      const result = format(loadProject(workspace, uri), uri, cwd, formatOptions);
      if (result.formatted === undefined) {
        invalid++;
        diagnostics.push(...result.diagnostics);
        continue;
      }
      if (result.formatted === result.original) continue;
      changed++;
      if (options.write) writeFileSync(file, result.formatted, 'utf8');
      console.log(fileLabel(uri, cwd));
    }
    printDiagnostics(diagnostics);
    let action = 'Checked';
    let differences = 'need formatting';
    if (options.write) { action = 'Processed'; differences = 'written'; }
    console.log(`${action} ${selection.files.length} file(s): ${changed} ${differences}, ${invalid} invalid.`);
    if (invalid || (!options.write && changed)) return 1;
    return 0;
  } finally { workspace.dispose(); }
}

void fmt(process.argv.slice(2)).then(code => { process.exitCode = code; }).catch(error => {
  console.error(`anana-fmt: ${errorMessage(error)}`);
  process.exitCode = 2;
});
