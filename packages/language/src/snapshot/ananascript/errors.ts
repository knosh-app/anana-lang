import type {
  ActionFailure,
  Diagnostic,
  RunCost,
  ScriptCheckpoint,
  SourceRange,
  TraceEntry,
} from './types';

export function diagnostic(
  source: string,
  code: string,
  message: string,
  range: SourceRange = { from: 0, to: 0 },
): Diagnostic {
  const before = source.slice(0, range.from);
  return {
    ...range,
    code,
    message,
    severity: 'error',
    line: before.split('\n').length,
    column: range.from - before.lastIndexOf('\n'),
  };
}

export class ScriptError extends Error {
  constructor(public diagnostics: Diagnostic[]) {
    super(diagnostics[0]?.message ?? 'Invalid script.');
    this.name = 'ScriptError';
  }
}

/** Host adapters throw this to release the interpreter. Recovery never catches it. */
export class ScriptSuspension extends Error {
  override readonly name = 'ScriptSuspension';
  cost?: RunCost;
  checkpoint?: ScriptCheckpoint;
  trace?: TraceEntry[];
  wakeAt?: string;
  constructor(public state: unknown) {
    super('Execution suspended.');
    if (state && typeof state === 'object' && 'wakeAt' in state && typeof state.wakeAt === 'string')
      this.wakeAt = state.wakeAt;
  }
}

/** Permission revocation, cancellation and hard quotas are outside language failures. */
export class ScriptControlError extends Error {
  override readonly name = 'ScriptControlError';
  cost?: RunCost;
  constructor(
    public code: 'cancelled' | 'limit' | 'permission' | 'invalid_resume',
    message: string,
  ) {
    super(message);
  }
}

export class ScriptFailure extends Error {
  override readonly name = 'ScriptFailure';
  constructor(
    public failure: ActionFailure,
    public range: SourceRange,
  ) {
    super(failure.message);
  }
}
