// MIT. Copyright (c) 2026 Knosh and Anana contributors.
import assert from 'node:assert/strict';
import { readFile, readdir, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { checkReference, specRoot } from './reference';
import { conformance } from './conformance';

async function checkGrammar(path: string): Promise<number> {
  const text = await readFile(resolve(specRoot, path), 'utf8');
  const grammar = text.replace(/\(\*[\s\S]*?\*\)/g, '')
    .replace(/"[^"]*"/g, ' ')
    .replace(/\?[^?]*\?/g, ' ');
  const productions = [...grammar.matchAll(/^\s*([a-z_]+)\s*=/gm)].map((match) => match[1]!);
  const defined = new Set(productions);
  assert.equal(defined.size, productions.length, `${path}: duplicate production`);
  const used = new Set(grammar.match(/\b[a-z_]+\b/g) ?? []);
  const missing = [...used].filter((name) => !defined.has(name));
  assert.deepEqual(missing, [], `${path}: undefined nonterminals`);
  assert.ok(defined.has('eof') && defined.has('expression'), `${path}: closed start/lexical rules`);
  return defined.size;
}

async function markdownFiles(directory: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) files.push(...await markdownFiles(path));
    else if (entry.name.endsWith('.md')) files.push(path);
  }
  return files;
}

async function checkLinks(): Promise<number> {
  let count = 0;
  for (const path of await markdownFiles(specRoot)) {
    const source = await readFile(path, 'utf8');
    for (const match of source.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
      const target = match[1]!;
      if (/^(?:https?:|mailto:|#)/.test(target)) continue;
      const file = target.split('#')[0]!;
      assert.ok((await stat(resolve(dirname(path), file))).isFile(), `${path}: ${target}`);
      count++;
    }
  }
  return count;
}

const referenceDocuments = await checkReference();
const grammarProductions = await Promise.all([
  checkGrammar('grammar/ananascript.ebnf'),
  checkGrammar('grammar/formulas.ebnf'),
]);
const links = await checkLinks();
const examples = await conformance();
console.log(JSON.stringify({ status: 'passed', referenceDocuments, grammarProductions, links, examples }, null, 2));
