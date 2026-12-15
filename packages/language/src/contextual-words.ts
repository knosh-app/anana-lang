import { type } from './snapshot/ananascript/catalogue';
import type { ScriptToken } from './snapshot/ananascript/parser';
import type { CallableSignature } from './snapshot/ananascript/signatures';
import type { ScriptProgram, SourceRange } from './snapshot/ananascript/types';

/** A word that is only a keyword at this AST position, such as `persist` in `with persist`. */
export interface ContextualWord extends SourceRange {
  word: string;
  documentation: string;
}

const duration = type('Duration');
const intervalLimit =
  'Intervals use fixed milliseconds, seconds, minutes, hours, days, or weeks, and are at most 2,147,483,647 ms.';

/** Scene modifiers and hooks that take an argument, keyed by their contextual word. */
export const contextualSignatures: Readonly<Record<string, CallableSignature>> = {
  debounce: {
    name: 'debounce',
    parameters: [{ name: 'duration', type: duration }],
    output: type('Unit'),
    description: `Delay starting this load after its dependencies change. ${intervalLimit}`,
  },
  cache: {
    name: 'cache',
    parameters: [{ name: 'duration', type: duration }],
    output: type('Unit'),
    description: `Let the host reuse this load's result for the duration. ${intervalLimit}`,
  },
  every: {
    name: 'every',
    parameters: [{ name: 'interval', type: duration }],
    output: type('Unit'),
    description: `Run this periodic handler on a fixed interval of at least 1,000 ms. A scene has at most four periodic hooks. ${intervalLimit}`,
  },
};

const signatureDocs = (word: string) => {
  const signature = contextualSignatures[word]!;
  const parameters = signature.parameters.map((item) => `${item.name}: Duration`).join(', ');
  return `\`\`\`ananascript\n${word}(${parameters})\n\`\`\`\n\n${signature.description}`;
};

/** Source: packages/spec/scenes.md §3–§5 and ananascript.md §8. */
export const contextualDocumentation: Readonly<Record<string, string>> = {
  persist:
    '```ananascript\nwith persist\n```\n\nStores this Scene state in a host-managed per-user/workspace/extension slot. On start the scene uses a stored value of the declared type when present, otherwise the initializer; an incompatible stored value fails validation instead of resetting. Keys use the scene identity and state name. Slots are limited to 64 KiB each and 256 KiB per scene, and writes count as durable only after host acknowledgement.',
  debounce: signatureDocs('debounce'),
  cache: signatureDocs('cache'),
  hook: 'Declare a scene lifecycle handler: mount, show, hide, every(interval), or unmount.',
  mount: 'Run when the scene frame mounts. Writes are allowed only as declared host effects and are reported for installation review.',
  show: 'Run when the scene frame becomes visible.',
  hide: 'Run when the scene frame becomes hidden.',
  every: signatureDocs('every'),
  unmount: 'Run when the scene frame unmounts. Cleanup may do pure work, persist state, and log, but not new host mutations.',
  bind: 'A binding parameter. It forwards write access to a writable place; callers pass it with bind:name. It cannot have a default.',
  on: 'An event parameter. It forwards a callable; callers pass it with on:name. It cannot have a default.',
  for: 'Wait within the scene session for a Job, or for all or any Jobs in a list.',
};

export const sceneModifiers = { state: ['persist'], load: ['debounce', 'cache'] } as const;
export const hookPhases = ['mount', 'show', 'hide', 'every', 'unmount'] as const;

type Node = Record<string, unknown> & { kind?: string; from?: number };

/**
 * Contextual keyword spans from the AST: scene modifiers, hook `on`/phase words, component
 * parameter modes, and `wait for`. Ordinary bindings with the same spelling are never included.
 */
export function contextualWords(
  program: ScriptProgram,
  tokens: readonly ScriptToken[],
): ContextualWord[] {
  const index = new Map(tokens.map((token, position) => [token.from, position]));
  const words: ContextualWord[] = [];
  const push = (token: ScriptToken | undefined, word: string, key = word) => {
    if (token?.text === word)
      words.push({ word, from: token.from, to: token.to, documentation: contextualDocumentation[key]! });
  };
  const at = (from: number, step = 0) => {
    const position = index.get(from);
    return position === undefined ? undefined : tokens[position + step];
  };
  const visit = (node: Node) => {
    if (node.kind === 'state' || node.kind === 'load')
      for (const modifier of node.modifiers as { name: string; from: number }[])
        if ((sceneModifiers[node.kind] as readonly string[]).includes(modifier.name))
          push(at(modifier.from), modifier.name);
    if (node.kind === 'hook') {
      push(at(node.from!), 'on', 'hook');
      push(at(node.from!, 1), node.phase as string);
    }
    if (node.kind === 'component')
      for (const parameter of node.parameters as { mode: string; from: number }[])
        if (parameter.mode !== 'value') push(at(parameter.from, -1), parameter.mode);
    if (node.kind === 'wait' && ['job', 'all', 'any'].includes(node.style as string))
      push(at(node.from!, 1), 'for');
  };
  const walk = (value: unknown) => {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) return value.forEach(walk);
    visit(value as Node);
    Object.values(value).forEach(walk);
  };
  walk([program.declarations, program.modules, program.body]);
  return words.sort((a, b) => a.from - b.from);
}
