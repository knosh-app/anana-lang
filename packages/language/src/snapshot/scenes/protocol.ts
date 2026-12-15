import type { ScriptType, ScriptValue, SourceRange } from '../ananascript/types';
export interface SceneBinding {
  type: string;
  schema: ScriptType;
  secret?: boolean;
}
export interface ViewNode {
  type: string;
  props: Record<string, ScriptValue>;
  children: string[];
  /** The authored key's typed value, independent of the encoded tree address. */
  itemKey?: ScriptValue;
  on?: string[];
  bind?: Record<string, SceneBinding>;
  source?: SourceRange;
  composite?: string[];
}
export interface SceneTree {
  root: string;
  elements: Record<string, ViewNode>;
}
export interface SceneLimits {
  viewWork: number;
  sliceWork: number;
  wallMs: number;
  handlerMs: number;
  workPerMinute: number;
  workBurst: number;
  callsInFlight: number;
  callsPerMinute: number;
  transferBytes: number;
  responseBytes: number;
  jobs: number;
  loads: number;
  timers: number;
  timerMinMs: number;
  treeElements: number;
  treeDepth: number;
  compositeDepth: number;
  treeBytes: number;
  patchBytes: number;
  snapshotBytes: number;
  persistSlotBytes: number;
  persistBytes: number;
  cacheBytes: number;
  stackDepth: number;
  hiddenMs: number;
  heartbeatMs: number;
  snapshotMs: number;
}
export const sceneLimits: Readonly<SceneLimits> = Object.freeze({
  viewWork: 100_000,
  sliceWork: 500_000,
  wallMs: 1_000,
  handlerMs: 30_000,
  workPerMinute: 2_000_000,
  workBurst: 5_000_000,
  callsInFlight: 6,
  callsPerMinute: 120,
  transferBytes: 20 * 1024 * 1024,
  responseBytes: 2 * 1024 * 1024,
  jobs: 10,
  loads: 8,
  timers: 4,
  timerMinMs: 1_000,
  treeElements: 2_000,
  treeDepth: 16,
  compositeDepth: 32,
  treeBytes: 512 * 1024,
  patchBytes: 256 * 1024,
  snapshotBytes: 256 * 1024,
  persistSlotBytes: 64 * 1024,
  persistBytes: 256 * 1024,
  cacheBytes: 5 * 1024 * 1024,
  stackDepth: 16,
  hiddenMs: 10 * 60_000,
  heartbeatMs: 30_000,
  snapshotMs: 500,
});
