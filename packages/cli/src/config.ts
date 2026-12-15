import { lstatSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import picomatch from 'picomatch';
import type { FormatOptions } from '@anana/language';

export interface Config {
  root: string;
  include: string[];
  ignore: string[];
  maxWarnings?: number;
  format?: FormatOptions;
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be a JSON object.`);
  return value as Record<string, unknown>;
}

function knownKeys(value: Record<string, unknown>, keys: string[], label: string) {
  const unknown = Object.keys(value).filter(key => !keys.includes(key));
  if (unknown.length) throw new Error(`Unknown ${label} field: ${unknown.join(', ')}.`);
}

function formatOptions(value: unknown): FormatOptions | undefined {
  if (value === undefined) return;
  const format = object(value, 'format');
  knownKeys(format, ['useTabs', 'tabWidth', 'blankLineBeforeMarkup'], 'format');
  const { useTabs, tabWidth, blankLineBeforeMarkup } = format;
  if (useTabs !== undefined && typeof useTabs !== 'boolean') {
    throw new Error('format.useTabs must be a boolean.');
  }
  if (tabWidth !== undefined && (typeof tabWidth !== 'number' || !Number.isSafeInteger(tabWidth) || tabWidth < 1)) {
    throw new Error('format.tabWidth must be a positive safe integer.');
  }
  if (blankLineBeforeMarkup !== undefined && typeof blankLineBeforeMarkup !== 'boolean') {
    throw new Error('format.blankLineBeforeMarkup must be a boolean.');
  }
  return { useTabs, tabWidth, blankLineBeforeMarkup };
}

export function matcher(patterns: string[]): (path: string) => boolean {
  if (!patterns.length) return () => false;
  return picomatch(patterns, { dot: true, nonegate: true, strictBrackets: true });
}

function patterns(value: unknown, label: string, fallback: string[]): string[] {
  if (value === undefined) return fallback;
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || !item.trim())) {
    throw new Error(`${label} must be an array of nonempty glob strings.`);
  }
  const result = value as string[];
  for (const pattern of result) {
    const negated = pattern.startsWith('!') && !pattern.startsWith('!(');
    if (isAbsolute(pattern) || /^[A-Za-z]:/.test(pattern) || negated || pattern.split('/').includes('..')) {
      throw new Error(`${label} patterns must be root-relative. Use ignore instead of a leading !.`);
    }
  }
  matcher(result);
  return result;
}

function findConfig(cwd: string): string | undefined {
  let directory = cwd;
  while (true) {
    const path = join(directory, 'anana.config.json');
    try { lstatSync(path); return path; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (dirname(directory) === directory) return;
    directory = dirname(directory);
  }
}

export function readConfig(cwd: string, explicit?: string): Config {
  let path: string | undefined;
  if (explicit !== undefined) path = resolve(cwd, explicit);
  else path = findConfig(cwd);
  if (!path) return { root: cwd, include: ['**/*.ana'], ignore: [] };
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Config must be a regular JSON file, not a symlink.');
    const config = object(JSON.parse(readFileSync(path, 'utf8')), 'Config');
    knownKeys(config, ['include', 'ignore', 'lint', 'format'], 'config');
    let maxWarnings: number | undefined;
    if (config.lint !== undefined) {
      const lint = object(config.lint, 'lint');
      knownKeys(lint, ['maxWarnings'], 'lint');
      if (lint.maxWarnings !== undefined) {
        if (typeof lint.maxWarnings !== 'number' || !Number.isSafeInteger(lint.maxWarnings) || lint.maxWarnings < 0) {
          throw new Error('lint.maxWarnings must be a nonnegative safe integer.');
        }
        maxWarnings = lint.maxWarnings;
      }
    }
    return {
      root: dirname(path),
      include: patterns(config.include, 'include', ['**/*.ana']),
      ignore: patterns(config.ignore, 'ignore', []),
      maxWarnings,
      format: formatOptions(config.format),
    };
  } catch (error) {
    throw new Error(`Cannot load config ${path}: ${errorMessage(error)}`);
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
