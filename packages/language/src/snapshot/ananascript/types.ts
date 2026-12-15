import type { FormulaAPIRequest } from '../formulas-api';
import type { FormulaContext, FormulaReference, FormulaValue } from '../formulas-types';

export const languageVersion = 'ananascript-2' as const;
export type ScriptValue = FormulaValue;
export interface ScriptSourceSet {
  readonly entry: string;
  readonly files: Readonly<Record<string, string>>;
}
export type ScriptSourceInput = string | ScriptSourceSet;
export interface SourceRange {
  from: number;
  to: number;
  path?: string;
}
export interface ScriptType {
  name: string;
  /** Identity of an exported value, not the declared type of ordinary data. */
  moduleExport?: string;
  args?: ScriptType[];
  /** Action input types; args[0] remains the result type. */
  parameters?: ScriptType[];
  fields?: Record<string, ScriptType>;
  /** Authored structural field names, retained for source navigation. */
  fieldRanges?: Record<string, SourceRange>;
  /** Literal union member, such as the choice `"Done"`. */
  literal?: string | number | boolean;
  /** Analyzer provenance for formula snapshots, never a permission grant. */
  hydrated?: boolean;
}
export type Effect = 'pure' | 'read' | 'write' | 'irreversible' | 'suspend' | 'ui';
export interface Diagnostic extends SourceRange {
  code: string;
  message: string;
  severity: 'error' | 'warning';
  line: number;
  column: number;
  /** Replacement the editor can apply, when the message includes a fix-it. */
  fix?: string;
}
export interface Argument extends SourceRange {
  name?: string;
  value: Expression;
}
export interface MarkupAttribute extends SourceRange {
  kind: 'prop' | 'bind' | 'on';
  name: string;
  nameRange: SourceRange;
  value: Expression;
}
export interface MarkupText extends SourceRange {
  kind: 'markup_text';
  text: string;
}
export interface ElementExpression extends SourceRange {
  kind: 'element';
  /** null denotes a fragment. Dotted names are catalogue tags. */
  tag: string | null;
  /** Resolved renderer tag; tag keeps the authored spelling for editing/formatting. */
  resolvedTag?: string;
  tagRange: SourceRange;
  attributes: MarkupAttribute[];
  children: (Expression | MarkupText)[];
}
export type Expression = SourceRange &
  (
    | ElementExpression
    | {
        kind: 'literal';
        value: string | number | boolean | null;
        /** number/time/text/boolean/empty distinguish literals that share a JS type. */
        format?: 'number' | 'time' | 'text' | 'boolean' | 'empty';
      }
    | { kind: 'reference'; reference: FormulaReference }
    | { kind: 'import'; specifier: string }
    | { kind: 'variable'; name: string }
    | { kind: 'array'; items: Expression[] }
    | { kind: 'object'; entries: { key: string; value: Expression; shorthand?: boolean }[] }
    | {
        kind: 'member';
        object: Expression;
        key: Expression;
        property?: boolean;
        optional?: boolean;
      }
    | {
        kind: 'is';
        value: Expression;
        negated: boolean;
        test: 'empty' | 'set' | ScriptType;
      }
    | {
        kind: 'lambda';
        parameters: { name: string; type?: ScriptType; from: number; to: number }[];
        body: Expression | Block;
      }
    | { kind: 'async'; body: Expression | Block }
    | { kind: 'try'; body: Block; name?: string; handler: Block }
    | { kind: 'for'; names: string[]; collection: Expression; body: Block }
    | {
        kind: 'wait';
        style: 'duration' | 'until' | 'job' | 'all' | 'any';
        target: Expression;
        limit?: Expression;
      }
    | { kind: 'unary'; operator: string; value: Expression }
    | { kind: 'binary'; operator: string; left: Expression; right: Expression }
    | {
        kind: 'call';
        name: string;
        callee?: Expression;
        /** Resolved built-in identity; never inferred from an alias spelling. */
        moduleExport?: string;
        args: Argument[];
        method?: boolean;
        contextual?: boolean;
        aliases?: string[];
        request?: FormulaAPIRequest;
      }
    | { kind: 'pipeline'; input: Expression; stage: Expression }
    | { kind: 'conditional'; condition: Expression; yes: Expression; no: Expression }
    | { kind: 'if'; condition: Expression; yes: Block; no?: Block | Expression }
    | { kind: 'each'; aliases: string[]; body: Block }
    | { kind: 'repeat'; args: Argument[]; body: Block }
    | { kind: 'recover'; value: Expression; name: string; body: Block }
    | { kind: 'retry'; args: Argument[]; body: Block }
  );
export type Step = SourceRange &
  (
    | {
        kind: 'bind';
        name: string;
        bindings?: ObjectBinding[];
        type?: ScriptType;
        value: Expression;
      }
    | { kind: 'assign'; target: Expression; value: Expression }
    | { kind: 'expression'; value: Expression }
    | { kind: 'return'; value?: Expression }
    | { kind: 'fail'; value: Expression }
    | { kind: 'stop' }
    | { kind: 'skip' }
    | { kind: 'break' }
  );
export interface Block extends SourceRange {
  kind: 'block';
  steps: Step[];
}
export interface ObjectBinding extends SourceRange {
  property: string;
  name: string;
}
export interface ModuleDeclaration extends SourceRange {
  kind: 'module';
  name: string;
  exported: boolean;
  declarations: Declaration[];
  modules?: ModuleDeclaration[];
  body: Block;
}
export interface Parameter extends SourceRange {
  name: string;
  type: ScriptType;
  default?: Expression;
}
export interface ThingDeclaration extends SourceRange {
  kind: 'thing';
  name: string;
  fields: Parameter[];
}
export interface ActionDeclaration extends SourceRange {
  kind: 'action';
  name: string;
  parameters: Parameter[];
  output?: ScriptType;
  contract?: Argument[];
  body: Block;
}
export interface Trigger extends SourceRange {
  source: Expression;
  binding?: string;
}
export interface AutomationDeclaration extends SourceRange {
  kind: 'automation';
  name: string;
  parameters: Parameter[];
  activation?: Argument[];
  activationRange?: SourceRange;
  trigger: Trigger;
  /** Pure guard. The run stops before its body when this is false. */
  where?: Expression;
  body: Block;
}
export interface SceneModifier extends SourceRange {
  name: string;
  args: Argument[];
}
export interface StateDeclaration extends SourceRange {
  kind: 'state';
  name: string;
  type: ScriptType;
  initial?: Expression;
  modifiers: SceneModifier[];
}
export interface LoadDeclaration extends SourceRange {
  kind: 'load';
  name: string;
  /** The loaded value's type, rather than the Load handle's type. */
  type?: ScriptType;
  value: Expression;
  modifiers: SceneModifier[];
}
export interface SceneHook extends SourceRange {
  kind: 'hook';
  phase: 'mount' | 'unmount' | 'show' | 'hide' | 'every';
  interval?: Expression;
  body: Block;
}
export interface SceneView extends SourceRange {
  kind: 'view';
  body: Block;
}
export type SceneItem =
  StateDeclaration | LoadDeclaration | ActionDeclaration | ThingDeclaration | SceneHook | SceneView;
export interface SceneDeclaration extends SourceRange {
  kind: 'scene';
  name: string;
  parameters: Parameter[];
  trigger?: Trigger;
  items: SceneItem[];
}
export interface ComponentParameter extends Parameter {
  mode: 'value' | 'bind' | 'on';
}
export interface ComponentDeclaration extends SourceRange {
  kind: 'component';
  name: string;
  parameters: ComponentParameter[];
  acceptsChildren?: ScriptType;
  body: Block;
}
export type Declaration =
  | ThingDeclaration
  | ActionDeclaration
  | AutomationDeclaration
  | SceneDeclaration
  | ComponentDeclaration;
export interface ScriptProgram extends SourceRange {
  kind: 'program';
  version: typeof languageVersion;
  source: string;
  declarations: Declaration[];
  modules?: ModuleDeclaration[];
  body: Block;
  apiRequests: FormulaAPIRequest[];
  sourceSet?: ScriptSourceSet;
  /** Parsed sources have no graph back-reference, so the AST remains serializable. */
  files?: Readonly<Record<string, ScriptProgram>>;
}
export interface HostParameter {
  name: string;
  type: ScriptType;
  optional?: boolean;
  description?: string;
  /** Canonical editor suggestions, not a restriction on the parameter's accepted values. */
  completionChoices?: readonly (string | number | boolean)[];
}
export interface HostContract {
  /** Minimum Scene catalogue for this additive built-in. Omitted means 1.0.0. */
  since?: string;
  name: string;
  parameters: HostParameter[];
  output: ScriptType;
  effects: Effect[];
  capabilities: string[];
  failures: string[];
  cost: number;
  retry: 'safe' | 'idempotent' | 'never';
  description: string;
  example?: string;
  trigger?: boolean;
  intrinsic?: boolean;
  /** How a supplied schema refines the static result. Runtime validation belongs to the host. */
  schemaOutput?: 'value' | 'list' | 'properties' | 'page_properties';
}
/** Shared semantic identity for explicit built-in imports. Descriptors contain no executable code. */
export interface ModuleExport {
  /** Canonical qualified identity, independent of the import alias. */
  readonly id: string;
  readonly name: string;
  readonly kind: 'namespace' | 'callable' | 'type' | 'value' | 'tag';
  readonly type: ScriptType;
  readonly signatures?: readonly ModuleSignature[];
  /** Existing canonical interpreter/broker name; aliases never change this name. */
  readonly target?: string;
  readonly contract?: HostContract;
  readonly exports?: Readonly<Record<string, ModuleExport>>;
  readonly value?: ScriptValue;
  /** Execution-owned values are read against the shared clock or host context. */
  readonly context?: 'now' | 'today' | 'web' | 'env' | 'preferences' | 'caller';
}
export interface ModuleSignature {
  name: string;
  parameters: HostParameter[];
  output: ScriptType;
  description: string;
  trigger?: boolean;
  schemaOutput?: HostContract['schemaOutput'];
}
export interface RunCost {
  work: number;
  text: number;
  effects: number;
}
export interface ContinuationFrame {
  kind: 'expression' | 'block' | 'loop';
  parent?: string;
  done?: boolean;
  value?: ScriptValue;
  cursor?: number;
  bindings?: Record<string, ScriptValue>;
  state?: Record<string, ScriptValue>;
}
export type ModuleReferenceKind =
  | 'Module'
  | 'ModuleBuiltin'
  | 'ModuleCallable'
  | 'ModuleLambda'
  | 'ModuleType'
  | 'ModuleContext'
  | 'ModuleUninitialized';
/** Runtime-written provenance. Paths are relative to the containing checkpoint value. */
export interface ModuleReferencePosition {
  path: string[];
  kind: ModuleReferenceKind;
  id: string;
}
/** Trusted, bounded interpreter state. Persist alongside the pinned source and cumulative ledger. */
export interface ScriptCheckpoint {
  version: 1;
  sourceId: string;
  sourceHash: string;
  clock: string;
  cost: RunCost;
  frames: Record<string, ContinuationFrame>;
  formulaContext?: ScriptValue;
  /** Paths into the checkpoint whose arrays retain legacy database-column semantics. */
  columns?: string[][];
  modules?: Record<string, ModuleCheckpoint>;
  references?: ModuleReferencePosition[];
}
export interface ModuleCheckpoint {
  status: 'initializing' | 'ready' | 'failed';
  bindings: Record<string, ScriptValue>;
  failure?: ActionFailure;
  failureRange?: SourceRange;
  result?: ScriptValue;
  references?: ModuleReferencePosition[];
}
export interface HostCall {
  name: string;
  /** Canonical parameter order, omitting absent trailing optionals. */
  args: ScriptValue[];
  /** All supplied parameters, including positional arguments, keyed by contract name. */
  named: Record<string, ScriptValue>;
  /** Stable across replay; includes source identity, invocation and iteration path. */
  stepId: string;
  /** One-based; retries retain stepId and use a distinct attempt. */
  attempt: number;
  source: SourceRange;
  cost: RunCost;
  contract: HostContract;
}
export interface ActionFailure {
  code: string;
  message: string;
  details?: ScriptValue;
  retryable?: boolean;
}
export type HostOutcome = { ok: true; value: ScriptValue } | { ok: false; error: ActionFailure };
export interface HostAdapter {
  call(call: HostCall): Promise<ScriptValue | HostOutcome>;
}
export interface ExecutionLimits {
  work: number;
  sliceWork: number;
  textWork: number;
  textChars: number;
  listLength: number;
  depth: number;
  callDepth: number;
  effects: number;
  trace: number;
}
export interface ExecuteOptions {
  inputs?: Readonly<Record<string, ScriptValue>>;
  formulaContext?: FormulaContext;
  /** Runs jq in the same isolated computation environment, returning normalized formula data. */
  selectJSON?: (json: string, query: string) => Promise<ScriptValue>;
  host?: HostAdapter;
  /** Action or automation name. Omitting it executes the top-level sequence. */
  entry?: string;
  /** Delivered event snapshot for an automation's trigger binding. */
  event?: ScriptValue;
  /** Actual initial execution instant. Resumes restore the checkpoint clock and advance on recorded wait observations. */
  now?: string;
  /** Immutable revision identity. Source hashing is used when omitted. */
  sourceId?: string;
  limits?: Partial<ExecutionLimits>;
  /** Persist on every host call/suspension and pass back on resume. Never reset on replay. */
  cost?: RunCost;
  checkpoint?: ScriptCheckpoint;
  signal?: AbortSignal;
  /** If supplied, a coarse preflight boundary; the host must still recheck live ACLs. */
  capabilities?: readonly string[];
  /** Additional trusted host contracts; cannot replace built-ins. */
  catalogue?: readonly HostContract[];
  /** Only proven-pure programs may run in preview mode. */
  preview?: boolean;
}
export interface TraceEntry extends SourceRange {
  kind: 'step' | 'call' | 'branch' | 'iteration' | 'recover';
  name?: string;
  stepId?: string;
  value?: ScriptValue;
}
export interface ExecutionResult {
  status: 'succeeded' | 'failed' | 'stopped';
  result: ScriptValue;
  cost: RunCost;
  trace: TraceEntry[];
  diagnostics: Diagnostic[];
  failure?: ActionFailure;
}
export interface ActionAnalysis {
  name: string;
  moduleExport?: string;
  parameters: Parameter[];
  output: ScriptType;
  effects: Effect[];
  capabilities: string[];
  failures: string[];
  /** Exact contract names, distinct from permission capability labels. */
  hostActions?: string[];
  /** A scene helper cannot be selected as a durable script entrypoint. */
  sceneOnly?: boolean;
}
export interface SceneAnalysis {
  name: string;
  moduleExport?: string;
  parameters: Parameter[];
  state: { name: string; type: ScriptType; persist: boolean; range: SourceRange }[];
  loads: { name: string; type: ScriptType; dependencies: string[]; range: SourceRange }[];
  effects: Effect[];
  capabilities: string[];
  hostActions: string[];
  uiActions: string[];
  mountWrites: SourceRange[];
}
export interface ComponentAnalysis {
  name: string;
  moduleExport?: string;
  parameters: ComponentParameter[];
  acceptsChildren?: ScriptType;
  usesChildren: boolean;
  output: ScriptType;
}
export interface TriggerInfo extends SourceRange {
  automation: string;
  name: string;
  binding?: string;
  source: Expression;
  arguments: Argument[];
  activation: Argument[];
  activationRange?: SourceRange;
  bodyRange: SourceRange;
  config?: Record<string, ScriptValue>;
  activationConfig?: Record<string, ScriptValue>;
}
export interface AnalysisOptions {
  inputs?: Record<string, ScriptType>;
  /** Manifest-derived field types for the read-only preferences global. Omit for source-only authoring. */
  preferences?: Readonly<Record<string, ScriptType>>;
  catalogue?: readonly HostContract[];
  formulaContext?: boolean;
  loadedAPIKeys?: readonly string[];
}
export interface ScriptAnalysis {
  /** Derived from resolved built-ins/types, never raw function-name text. */
  minimumCatalogue?: string;
  program?: ScriptProgram;
  diagnostics: Diagnostic[];
  effects: Effect[];
  capabilities: string[];
  /** Exact semantically resolved host/UI contracts across scenes and durable entry paths. */
  hostActions?: string[];
  uiActions?: string[];
  /** Resolved built-in connection constructors, for manifest literal-template checks. */
  connectionCalls?: Extract<Expression, { kind: 'call' }>[];
  initialization?: {
    effects: Effect[];
    capabilities: string[];
    hostActions: string[];
    uiActions: string[];
  };
  actions: ActionAnalysis[];
  scenes: SceneAnalysis[];
  components: ComponentAnalysis[];
  triggers: TriggerInfo[];
  apiRequests: FormulaAPIRequest[];
  type: ScriptType;
}
