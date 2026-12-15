import { relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Diagnostic } from '@anana/language';
import type { ProjectState } from './project';
import { portable } from './discovery';

export interface OutputDiagnostic {
  file: string;
  line: number;
  column: number;
  severity: 'error' | 'warning';
  code: string;
  message: string;
}

export function fileLabel(uri: string, cwd: string): string {
  if (!uri.startsWith('file:')) return '<stdin>';
  return portable(relative(cwd, fileURLToPath(uri)));
}

export function outputDiagnostic(diagnostic: Diagnostic, file: string): OutputDiagnostic {
  return { file, line: diagnostic.line, column: diagnostic.column, severity: diagnostic.severity, code: diagnostic.code, message: diagnostic.message };
}

export function projectDiagnostics(state: ProjectState, targets: Set<string>, cwd: string): OutputDiagnostic[] {
  const result: OutputDiagnostic[] = [];
  for (const diagnostic of state.diagnostics) {
    let uri: string | undefined;
    if (diagnostic.path) uri = state.uris.get(diagnostic.path);
    else uri = [...state.uris.values()].find(candidate => targets.has(candidate));
    if (uri && targets.has(uri)) result.push(outputDiagnostic(diagnostic, fileLabel(uri, cwd)));
  }
  return result;
}

export function sortedDiagnostics(diagnostics: OutputDiagnostic[]): OutputDiagnostic[] {
  const unique = new Map(diagnostics.map(item => [JSON.stringify(item), item]));
  return [...unique.values()].sort((a, b) => compare(a.file, b.file) || a.line - b.line || a.column - b.column || compare(a.code, b.code) || compare(a.message, b.message) || compare(a.severity, b.severity));
}

function compare(left: string, right: string): number {
  return left < right ? -1 : Number(left > right);
}

export function humanDiagnostic(item: OutputDiagnostic): string {
  return `${item.file}:${item.line}:${item.column}: ${item.severity} ${item.code}: ${item.message}`;
}
