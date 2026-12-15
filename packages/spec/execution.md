# Execution, failures, budgets, and host APIs

[Index](README.md) · [Language](ananascript.md) · [API reference](reference/modules.md)

## 1. Execution boundary

Parsing and analysis do not call host services. `parseScript` returns a program or throws `ScriptError` with located diagnostics. `analyzeScript` returns diagnostics and semantic summaries. `executeScript` validates source again even when passed a serialized AST. Syntax/type errors are ScriptError failures before execution. Language outcomes are `succeeded`, `failed`, or `stopped`, with result, cost, trace, diagnostics, and optional failure information.

A host adapter receives only declared operations. Imported native constructors make inert handles, such as a document `{ $type: "page", id }` or connection `{ $type: "connection", id }`. Handles are identities, not access grants. Trusted callable provenance is separate from inert tags: JSON containing a module/callable-looking `$type` and ID cannot become executable code.

The analysis reports transitive effects, capabilities, failures, action/scene inputs and outputs, exact host/UI call identities, trigger configuration, and formula dependencies. A whole-file summary is not the same as one action's summary. Semantic identity matters: a user action named `read_document` does not automatically request native permissions.

| Effect | Meaning |
| --- | --- |
| `pure` | Bounded local computation |
| `read` | Host or external-data observation |
| `write` | Host mutation |
| `irreversible` | Operation that cannot safely be repeated as a normal retry |
| `suspend` | Durable wait boundary |
| `ui` | Interactive session action |

The [module reference](reference/modules.md) includes each callable's canonical target, signature, effects, capabilities, failure families, cost, and retry policy. Signature parameters marked optional can be omitted. Descriptions of cursor, revision, or storage constraints are host contracts; the interpreter does not provide the underlying service by itself.

## 2. Ordinary failure and control signals

```anana
let { expect } = @import("std.testing")
let result = "ready"
try {
  expect(false, "Example failure")
} catch problem {
  result = problem.code
}
result
```

`fail expression` raises an ordinary language failure. A Text message or failure-shaped record supplies its details. `try { ... } catch [name] { ... }` catches ordinary script/host/validation failures; the optional name reads the problem record. Problems expose at least code/message and can carry details and retryability. Catch execution uses its own lexical block.

`return`, `stop`, `skip`, `break`, suspension, cancellation, revocation, hard limits, and invalid resumes are control signals. They escape catch/retry. `ScriptControlError` represents terminal control-plane errors. `ScriptSuspension` transfers execution to the scheduler; it is not a failed retry attempt. A program cannot catch a budget exception and continue to spend work.

Host calls may return a value or `{ ok: true, value }` / `{ ok: false, error: { code, message, retryable } }`. Unit success can return null. Host errors preserve ordinary failure information; ambiguous external outcomes must not be declared safely retryable. The broker owns resolution of “the request might have completed.”

## 3. Retry

```anana
retry(attempts: 3, wait: 5.seconds) {
  // Eligible declared read/idempotent operations.
}
```

Attempts range from 1 through 3, including the first; the default is 3. A body is repeated only after an eligible ScriptFailure explicitly marked retryable. Validation errors and failures without that flag do not repeat. The analyzer follows nested bodies, user actions, and defaults and rejects retry-unsafe or irreversible host effects. Runtime checks enforce the same rule.

Pure constructors are permitted. Eligible host contracts declare `safe` or `idempotent`; `never` forbids retry. A retry gap is a durable wait, so it is not allowed in an interactive scene. Host step identity stays stable across retry; attempt is separate and one-based. Previously successful writes retain their receipt attempt so a later failed read cannot repeat a completed mutation. Nested retries still cannot exceed the host operation's three-attempt bound.

Retry does not imply a transaction or rollback of preceding local/host work. Hosts must implement receipts and idempotency for the declared contract. An external HTTP service's semantics cannot be inferred merely from a method name.

## 4. Wait, clock, and suspension

`wait duration` and `wait until timestamp` dispatch the canonical wait contract to the host. A completed wait produces Unit. The run's `std.data.now` and `today` use a logical clock pinned at execution start. A journalled completed wait observation can advance it; replay uses the recorded observation and never moves backwards. Already-computed values remain checkpointed.

Elapsed waits use elapsed durations. Calendar waits require a timezone, and business-day waits require a versioned calendar. These requirements belong to the canonical broker contract. **At this baseline, the authored wait statement forwards only duration or until. It has no syntax to pass timezone/calendar fields; a calendar-duration statement therefore fails the runtime requirement.** Use an eligible elapsed wait or a fully qualified DateTime instant. A schedule trigger has its own explicit timezone/calendar configuration.

The parser recognizes `wait ... up to limit`; the durable interpreter does not use this limit. It must not be relied on as a timeout. `wait for ...`, `wait for all ...`, `wait for any ...`, and `async` are interactive Scene job operations, not a supported durable child-join facility in this version. Durable execution reports Unsupported for child-job waits.

When a host suspends, the interpreter provides a bounded checkpoint, cumulative cost, and the current segment trace. The scheduler persists these with the pinned source/revision, inputs, event, catalogue, and logical clock. On resume it restores the continuation and cost, not a fresh run from the beginning. Completed operands, action paths, loop cursors, retry/catch phase, module bindings, immutable formula snapshots, API values/errors, and column provenance can be retained. Completed prefixes are pruned. Checkpoints are limited to 1 MiB and tied to source identity and source hash. A lower cumulative ledger is rejected.

The engine can prepare/restore this data; it does not supply a durable queue, database, or wake-up service. Broker intent/outcome journals and live authority rechecks are required host behavior. Trace history is separately bounded and not copied into every checkpoint.

## 5. Budgets and isolation

All ordinary evaluation, callbacks, native helpers, preload work, restore work, and checkpoint serialization charge a common run ledger. Default script limits:

| Resource | Default |
| --- | ---: |
| Work per hot execution slice | 500,000 |
| Cumulative work | 5,000,000 |
| Cumulative processed Text code units | 20,000,000 |
| One Text value | 100,000 |
| One list | 10,000 items |
| Value depth | 64 |
| Action/lambda call depth | 64 |
| Host attempts | 100 |
| Trace entries | 1,000 |
| Checkpoint bytes | 1,048,576 |

Embedders can supply nonnegative safe-integer limits; they must persist costs across suspension. Source-set limits are separately specified in [AnanaScript](ananascript.md). The parser's expression-node guard uses 8,192; it is not a claim that every AST object is separately counted. Markup/module parsing also has depth guards.

An over-budget pure computation terminates. Replaying it does not create forward progress. Native regular expressions and jq require a worker CPU/wall-time/memory boundary in addition to operation-count limits. The shared interpreter is not itself an OS process sandbox. No authored code runs through `eval` or JavaScript compilation.

Automatic preview permits only proven-pure work. Host calls and suspension fail in preview. Supplying a previously loaded formula context can let calculations use immutable snapshots without new host reads; it does not grant permission to refresh them.

## 6. Host-call identity and authority

The host receives canonical positional args, all supplied named parameters, contract, source range, stepId, one-based attempt, and cumulative cost. Absent interior optional positional parameters are null; absent trailing optionals are omitted. An import alias does not change the canonical operation ID.

The step ID includes pinned source identity, invocation path, source position, loop iteration, and generated wait suffix. A broker journals intent and outcome before returning, reuses completed outcomes (including reads), and rechecks current authority. Capabilities are coarse categories; live workspace/document access, installation working scope, credentials, revisions, and resource state remain host checks. Revocation and cancellation can terminate a previously authorized run.

Native records and pagination envelopes are fully listed in [the generated type reference](reference/modules.md). Cursor pagination is explicit: a page result's next cursor is not an automatic unbounded fetch. Version/precondition fields are part of mutation contracts where provided. Returned receipt metadata does not make unrelated future writes authorized. Media download/upload transport stays with the broker.

The platform groups cover context; documents; workspaces/teamspaces; people; content; calendar; comments; reminders; automation; triggers; navigation; notification; clipboard; UI; and native types. Standard groups cover io, math, fs, net, testing, data, regex, and search. Block edit calls belong to `core.content`, not `core.documents`. API names and overloads must be taken from the generated reference rather than guessed from those group names.

## 7. Private files and attachments

`std.fs.readFile`, `writeFile`, `listFiles`, and `removeFile` map to `read_file`, `write_file`, `list_files`, and `remove_file`. They access installation-private data, not machine files, executable sources, or Scene persistence slots.

- 64 KiB decoded bytes per file; 8 MiB and 256 files per installation.
- Paths: relative NFC, exact case, at most 240 code units; no empty/dot/traversal segments, controls, backslashes, or absolute paths.
- Encoding defaults to `utf8`; `base64` requires canonical padding. Invalid UTF-8 fails a UTF-8 read.
- Writes create or replace, including empty files. Missing reads fail with NotFound. Removing a missing file succeeds.
- Lists are path-ordered. Empty/omitted prefix lists all; a prefix matches the exact path and slash-delimited descendants. One trailing slash is optional.
- FileInfo size is decoded bytes; updated_at is an ISO timestamp. Private data survives extension updates according to the host installation store.

Attachment APIs also live in `std.fs` but use Anana attachment identities and grants. They have separate quotas: read default 64 KiB; base64 chunks at most 64 KiB; whole UTF-8 read may request up to 256 KiB but must fit the 100,000-character Text budget; create_attachment accepts at most 256 KiB decoded and 100,000 characters of `data`; broker-local upload is bounded to 8 MiB. Base64 can reach its character bound before its decoded-byte bound. These are not source-set or private-file quotas.

## 8. Workspace and external-data references

Scripts share `$workspace.page.field` parsing and immutable formula snapshots with Formulas. Without an injected FormulaContext, consuming a reference lazily requests `read_document(..., formula_context: true)`. An inactive branch does not load its unused workspace reference. The host supplies only the accessible dependency graph: requested root, necessary parent schema, ordered records, relation targets, and people. An ordinary document handle's `.rows` is a native read, not a record field that silently grants access.

Literal imported `std.net.api(url, selector?)` and `std.data.json(text, selector?)` dependencies are enumerated before evaluation, including inactive branches. API input failure is retained and raised when consumed. Literal URLs use plain `fetch_json` sources and do not inherit connector credentials. For dynamic local JSON use `std.data.parseJson`; it preserves exact Number values. `stringifyJson` emits exact Numbers as JSON numbers and semantic values as inert tags.

A trusted jq implementation must run in the isolated interpreter environment. `.` needs no jq engine. Selector compilation/output count/output bytes must remain bounded. Zero jq outputs normalize to `[]`, one stays that output, and many become a list. A formula/script request plan is data, never authorization to execute a selector in the privileged broker.
