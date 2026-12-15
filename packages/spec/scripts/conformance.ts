// MIT. Copyright (c) 2026 Knosh and Anana contributors.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { analyzeScript, formatScript, formulaFunctions, type ScriptSourceInput } from '@anana/language';
import { executeScript } from '../../language/src/snapshot/ananascript/interpreter';
import {
  canonicalizeFormula,
  evaluateFormula,
  formulaJSONKey,
  FormulaError,
  parseFormula,
  type FormulaContext,
  type FormulaValue,
} from '../../language/src/snapshot/formulas';
import type { Page } from '../../language/src/snapshot/types';
import { currentFormulaExample, specRoot } from './reference';
import formulaCases from '../examples/formulas.json';

async function source(path: string): Promise<string> {
  return readFile(resolve(specRoot, 'examples', path), 'utf8');
}

function analyze(input: ScriptSourceInput, name: string) {
  const analysis = analyzeScript(input);
  const errors = analysis.diagnostics.filter((item) => item.severity === 'error');
  assert.deepEqual(errors, [], `${name}: analysis`);
  return analysis;
}

async function execute(input: ScriptSourceInput, expected: unknown, name: string) {
  analyze(input, name);
  const result = await executeScript(input, { preview: true, now: '2026-12-15T00:00:00.000Z' });
  assert.equal(result.status, 'succeeded', `${name}: ${JSON.stringify(result.failure)}`);
  assert.deepEqual(result.result, expected, name);
}

function page(id: string, overrides: Partial<Page> = {}): Page {
  return {
    id, workspace_id: 'workspace-id', parent_id: null, teamspace_id: null,
    title: id, icon: '', cover: '', kind: 'page', visibility: 'workspace',
    owner_id: 'owner', created_by: 'owner', updated_by: 'owner', position: 0,
    properties: {}, schema: [], views: [], settings: {}, public_token: null,
    locked: false, archived_at: null, deleted_at: null,
    created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-15T00:00:00Z',
    access: 'view', favorite: false, ...overrides,
  };
}

function dataContext(): FormulaContext {
  return {
    workspace: { id: 'workspace-id', slug: 'example' },
    pages: [
      page('orders', { kind: 'database', schema: [{ id: 'cost-id', name: 'Cost', type: 'number' }] }),
      page('first', { parent_id: 'orders', properties: { 'cost-id': 7 } }),
      page('second', { parent_id: 'orders' }),
      page('third', { parent_id: 'orders', properties: { 'cost-id': 3 } }),
    ],
    pageId: 'first',
    inputs: { answers: { quantity: 4 } },
  };
}

export async function conformance(): Promise<{ scripts: number; scenes: number; formulas: number; referenceExamplesParsed: number }> {
  await execute(await source('values.ana'), {
    sum: 0.3, exact: 1, rounded: -3, amount: { $type: 'Money', amount: '-1.01' },
    label: '12', zero: true, flag: true, record: true, fallback: 'default',
  }, 'values.ana');
  await execute(await source('control.ana'), {
    total: 12, failure: 'Assertion', projected: [2, 4, 6],
  }, 'control.ana');
  await execute(await source('data.ana'), {
    difference: 1, replaced: 'ba ab', month: { $type: 'Date', value: '2024-02-29' },
  }, 'data.ana');
  const modules = {
    entry: 'main.ana',
    files: { 'main.ana': await source('modules/main.ana'), 'counter.ana': await source('modules/counter.ana') },
  };
  await execute(modules, { first: 11, second: 12, count: 2 }, 'cached lexical modules');
  const sceneSource = await source('budget.ana');
  const scene = analyze(sceneSource, 'budget.ana');
  assert.equal(scene.scenes[0]?.name, 'Budget');
  assert.equal(scene.components[0]?.parameters[0]?.mode, 'bind');
  assert.equal(scene.scenes[0]?.state.filter((item) => item.persist).length, 2);
  analyze(formatScript(sceneSource), 'formatted budget.ana');

  const context = dataContext();
  for (const item of formulaFunctions) parseFormula(currentFormulaExample(item.example));
  for (const fixture of formulaCases) {
    const actual = evaluateFormula(fixture.source, context);
    // Formula records deliberately use a null prototype; compare JSON data.
    assert.deepEqual(JSON.parse(JSON.stringify(actual)), fixture.expected, fixture.name);
  }
  assert.deepEqual(evaluateFormula('$workspace.orders.Cost', context), [7, null, 3]);
  assert.equal(evaluateFormula('answers.quantity * prop("Cost")', context), 28);
  assert.equal(canonicalizeFormula('$workspace.orders.Cost', context), '$workspace.orders["cost-id"]');
  const json = '[2,3]';
  const loaded: FormulaContext = {
    ...context, apiValues: new Map<string, FormulaValue>([[formulaJSONKey(json), [2, 3]]]),
  };
  assert.equal(evaluateFormula('sum(json("[2,3]"))', loaded), 5);
  assert.throws(() => evaluateFormula('1 / 0', context), (error: unknown) => {
    assert.ok(error instanceof FormulaError);
    assert.equal(error.position, 2);
    assert.match(error.message, /divide by zero/i);
    return true;
  });
  return { scripts: 4, scenes: 1, formulas: formulaCases.length + 5, referenceExamplesParsed: formulaFunctions.length };
}
