import { formulaOwn, measureFormulaValue } from '../formulas-values';
import { ScriptControlError } from './errors';
import { copyValue, ScriptBudget } from './values';
import type { ModuleReferences } from './module-references';
import type { ContinuationFrame, ModuleCheckpoint, ScriptCheckpoint, ScriptValue } from './types';

const checkpointBytes = 1_048_576;

/** Active DSL frames only. Finished steps/iterations are pruned as their cursor advances. */
export class Continuation {
  private frames = new Map<string, ContinuationFrame>();
  private children = new Map<string, Set<string>>();
  private stack: string[] = [];
  formulaContext?: ScriptValue;
  moduleSnapshot?: () => Record<string, ModuleCheckpoint>;

  constructor(
    private sourceId: string,
    private sourceHash: string,
    private budget: ScriptBudget,
    checkpoint?: ScriptCheckpoint,
    private references?: ModuleReferences,
  ) {
    if (!checkpoint) return;
    const previousCost = budget.snapshot();
    const copied = copyValue(
      checkpoint as unknown as ScriptValue,
      budget,
    ) as unknown as ScriptCheckpoint;
    if (copied.version !== 1 || copied.sourceId !== sourceId || copied.sourceHash !== sourceHash)
      throw new ScriptControlError(
        'invalid_resume',
        'This checkpoint belongs to another source revision.',
      );
    if (!copied.frames || typeof copied.frames !== 'object' || Array.isArray(copied.frames))
      throw new ScriptControlError('invalid_resume', 'The checkpoint frame table is invalid.');
    for (const key of ['work', 'text', 'effects'] as const) {
      if (
        !Number.isSafeInteger(copied.cost?.[key]) ||
        copied.cost[key] < 0 ||
        copied.cost[key] > previousCost[key]
      )
        throw new ScriptControlError(
          'invalid_resume',
          'The cumulative ledger cannot be reset on resume.',
        );
    }
    if (new TextEncoder().encode(JSON.stringify(copied)).length > checkpointBytes)
      throw new ScriptControlError('limit', 'The checkpoint exceeds 1 MiB.');
    if (copied.references?.length && !references)
      throw new ScriptControlError(
        'invalid_resume',
        'Module references need their pinned runtime context.',
      );
    references?.restore(copied, copied.references, budget);
    for (const [key, frame] of Object.entries(copied.frames)) {
      if (
        !frame ||
        typeof frame !== 'object' ||
        Array.isArray(frame) ||
        !['expression', 'block', 'loop'].includes(frame.kind) ||
        (frame.parent !== undefined && typeof frame.parent !== 'string') ||
        (frame.done !== undefined && typeof frame.done !== 'boolean') ||
        (frame.done && !Object.hasOwn(frame, 'value')) ||
        (frame.bindings !== undefined &&
          (!frame.bindings ||
            typeof frame.bindings !== 'object' ||
            Array.isArray(frame.bindings))) ||
        (frame.state !== undefined &&
          (!frame.state || typeof frame.state !== 'object' || Array.isArray(frame.state))) ||
        (frame.cursor !== undefined && (!Number.isSafeInteger(frame.cursor) || frame.cursor < 0))
      )
        throw new ScriptControlError(
          'invalid_resume',
          'The checkpoint contains an invalid execution frame.',
        );
      this.frames.set(key, frame);
      if (frame.parent) this.link(frame.parent, key);
    }
    this.formulaContext = copied.formulaContext;
    for (const path of copied.columns ?? []) {
      if (!Array.isArray(path) || path.some((key) => typeof key !== 'string'))
        throw new ScriptControlError('invalid_resume', 'Invalid column provenance.');
      let value: ScriptValue = copied as unknown as ScriptValue;
      for (const key of path) {
        budget.use();
        if (value === null || typeof value !== 'object')
          throw new ScriptControlError('invalid_resume', 'Invalid column provenance path.');
        value = formulaOwn(value, key) ?? null;
      }
      if (!Array.isArray(value))
        throw new ScriptControlError('invalid_resume', 'Column provenance must identify a list.');
      budget.columns.add(value);
    }
    budget.restoreClock(copied.clock);
  }
  private columnPaths(
    value: ScriptValue,
    path: string[] = [],
    result: string[][] = [],
  ): string[][] {
    this.budget.use();
    if (value === null || typeof value !== 'object') return result;
    if (Array.isArray(value) && this.budget.columns.has(value)) result.push(path);
    for (const key of Object.keys(value))
      this.columnPaths(formulaOwn(value, key)!, [...path, key], result);
    return result;
  }

  private link(parent: string, key: string) {
    const children = this.children.get(parent) ?? new Set<string>();
    children.add(key);
    this.children.set(parent, children);
  }

  async enter<T>(
    key: string,
    kind: ContinuationFrame['kind'],
    run: (frame: ContinuationFrame) => Promise<T>,
  ): Promise<T> {
    this.budget.use();
    let frame = this.frames.get(key);
    if (frame && frame.kind !== kind)
      throw new ScriptControlError(
        'invalid_resume',
        'The checkpoint position does not match this program.',
      );
    if (frame && frame.parent !== this.stack.at(-1))
      throw new ScriptControlError(
        'invalid_resume',
        'The checkpoint call stack does not match this program.',
      );
    if (!frame) {
      const parent = this.stack.at(-1);
      frame = { kind, ...(parent ? { parent } : {}) };
      this.frames.set(key, frame);
      if (parent) this.link(parent, key);
    }
    this.stack.push(key);
    try {
      return await run(frame);
    } finally {
      this.stack.pop();
    }
  }

  clearChildren(key: string) {
    const pending = [...(this.children.get(key) ?? [])];
    this.children.delete(key);
    while (pending.length) {
      const child = pending.pop()!;
      this.budget.use();
      if (!this.frames.has(child)) continue;
      pending.push(...(this.children.get(child) ?? []));
      this.children.delete(child);
      this.frames.delete(child);
    }
  }

  complete(key: string, frame: ContinuationFrame, value: ScriptValue) {
    this.clearChildren(key);
    frame.done = true;
    frame.value = value;
    delete frame.bindings;
    delete frame.state;
  }

  snapshot(formulaContext?: ScriptValue): ScriptCheckpoint {
    const result: ScriptCheckpoint = {
      version: 1,
      sourceId: this.sourceId,
      sourceHash: this.sourceHash,
      clock: this.budget.timestamp,
      cost: this.budget.snapshot(),
      frames: Object.fromEntries(this.frames),
      ...(this.moduleSnapshot ? { modules: this.moduleSnapshot() } : {}),
      ...(formulaContext ? { formulaContext } : {}),
    };
    const references = this.references?.positions(
      { frames: result.frames, formulaContext },
      this.budget,
    );
    if (references?.length) result.references = references;
    // Account for logical expansion before serialization; shared values cannot evade the bound.
    measureFormulaValue(result as unknown as ScriptValue, this.budget);
    const columns = this.columnPaths(result as unknown as ScriptValue);
    if (columns.length) result.columns = columns;
    const bytes = new TextEncoder().encode(JSON.stringify(result)).length;
    this.budget.use(Math.ceil(bytes / 16));
    if (bytes > checkpointBytes - 64)
      throw new ScriptControlError(
        'limit',
        'The checkpoint exceeds 1 MiB. Retain fewer values across waits.',
      );
    result.cost = this.budget.snapshot();
    return result;
  }
}
