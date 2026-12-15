# Language-tool checks

## Snapshot integrity

`bun packages/language/scripts/sync.ts --verify` hashes every extracted file listed in `packages/language/provenance.json` and the recorded authoring patch. It requires each hash to match its recorded value. It uses this checkout only; it does not read or modify the sibling Anana repository.

The snapshot contains separate static-tooling and isolated conformance-evaluator dependency closures. The public static barrel excludes the evaluator. Hash consistency establishes recorded snapshot integrity, while conformance checks and source review establish selected behaviour and compatibility rationale.

## Semantic authoring

Entry: `SemanticProject`, `analyzeDocument`, and `formatDocument` from `packages/language/src/index.ts`.

`bun test packages/language/test` asserts these selected behaviours:

- Cross-file module definitions and rename edits preserve lexical identity.
- Shadowed locals, named arguments, type fields, record fields, import aliases, and annotations resolve to the expected declarations.
- Imported diagnostics retain their source path and UTF-16 offsets.
- Incomplete sources provide inferred-property, import, and scene-property completions, plus hover and signature help.
- Formatting lays out original lexer tokens using parser spans. It preserves comments, CRLF and multiline string values, interpolation, quoted attributes, constructors, implicit fragments, optional empty parameter lists, mixed markup text boundaries, type-field separators and authored type names. It normalizes spacing and indentation (two spaces by default), groups imports and state, retains short expressions and authored multiline containers, rejects syntax recovery and remains idempotent. The optional third `FormatOptions` argument selects `useTabs` and positive integer `tabWidth`; the nested-scene cases assert two/four-space and tab output, preserved literal/comment tabs, invalid-width errors and idempotence. The full-scene golden case in `project.test.ts` asserts actual readable output. The [snapshot decision](../decisions/snapshot-compatibility.md) records why the public formatter uses this adapter.

These are authoring checks against the extracted engine. They do not execute the full Anana application or establish every language semantic rule. Review [snapshot provenance](../../packages/language/provenance.json) and [the compatibility decision](../decisions/snapshot-compatibility.md) when claiming source compatibility.

The CLI resolves indentation per field from explicit flags, then `anana.config.json` `format.useTabs` and `format.tabWidth`, then the shared defaults of spaces and width 2. Editor formatting uses `insertSpaces` and `tabSize` from the LSP request instead of CLI config. The [CLI decision](../decisions/command-line-tools.md) records this boundary; the [CLI journey](distribution.md#cli-contract-journey) checks config and flag precedence.

`FormatOptions.blankLineBeforeMarkup` is an optional boolean, default false. It inserts a missing blank line before the first root markup expression following code in a view block. Focused formatter cases cover single tags, sibling tags, explicit fragments, trailing/leading comments, authored spacing, idempotence and option validation. CLI config exposes `format.blankLineBeforeMarkup`; VS Code forwards `ananascript.format.blankLineBeforeMarkup` as a custom LSP formatting option.

## Project discovery

Entry: `Workspace` in `packages/lsp/src/workspace.ts`.

`bun test packages/lsp/test/workspace.test.ts` creates isolated extension fixtures. It asserts that the nearest valid manifest separates projects, uses `main.ana`, includes `.ana` files, applies unsaved overlays, reflects disk changes and deletion, and supports untitled documents.

This check calls the workspace API directly. A real protocol driver must separately establish that requests, notifications, positions, diagnostics, and edits cross the LSP transport correctly.

## Grammar tokenization

Entry: `packages/vscode/syntaxes/ananascript.tmLanguage.json` through `vscode-textmate` and the real Oniguruma WASM tokenizer.

`bun test packages/vscode/test/grammar.test.ts` checks token scopes for imports, modules, declarations, comments, strings, interpolation, numbers, times, generic types, scene markup, directives, embedded expressions, and scene keywords. It also checks that the Release Radar and Budget Planner fixtures finish in the root scope and contain markup tokens.

Token scopes establish syntax-highlighting rules. They do not establish rendered editor colours or live extension activation.

## Specification conformance

Run `bun run --cwd packages/spec check`. Its entry is `packages/spec/scripts/check.ts`, with execution assertions in `conformance.ts` and generated-reference comparison in `reference.ts`.

The check asserts:

- Four generated reference documents match the current catalogue data exactly.
- Both EBNF documents have unique productions and no undefined nonterminal references.
- Local Markdown link target files exist. This check does not validate heading anchors.
- Four pure AnanaScript/source-set fixtures analyze and execute to fixed expected results, including cached lexical modules.
- A Scene fixture has the expected scene, binding, and persistent-state metadata and still analyzes after formatting. This is static Scene analysis, not a Scene runtime exercise.
- Formula examples return expected values. Additional cases check data references, input values, canonicalization, a loaded JSON value, and the divide-by-zero error position and message.
- Every normalized Formula catalogue example parses.

The command prints JSON with reference, production, link, and example counts. Groundwork retains that output in its command log. Use `bun run --cwd packages/spec generate` to intentionally update generated reference documents before verification.

These checks establish selected conformance and document consistency. Full-spec completeness also requires a fresh independent source-backed review of the written syntax, semantics, built-ins, errors, host boundaries, and compatibility limits against the recorded snapshot. Keep the plan's `full-specifications` review obligation active.

### Independent review evidence

The independent judge supplies `.groundwork/tmp/spec-review.md` and `.groundwork/tmp/spec-review-result.json`. The Markdown records the reviewed source state, inspected sections/files, findings, and conclusion. Review the same frozen source that the verification run will capture. Changed reviewed files require the judge to reassess the affected content.

The JSON uses Groundwork's structured-result contract. Its observation must use `kind: "review"`, explicitly cover `full-specifications`, cite `spec-review.md`, and retain the judge's actual `passed`, `failed`, or `inconclusive` conclusion. The judge writes the substantive `observed` text. Do not generate an approval from static checks or file existence.

The judge obtains the reviewed-source fingerprint with `bun .groundwork/scripts/spec-review.ts --fingerprint` and includes it as `context.sourceFingerprint` in the structured result. The fingerprint covers the paths and contents under `packages/spec` and `packages/language`, excluding `node_modules`, `dist`, `artifacts`, and `.git`. Record this fingerprint for the actual reviewed source, not a later unreviewed revision.

`spec-source-review` verifies that fingerprint, then copies the two judge-authored files into the run evidence directory. Groundwork validates and incorporates the structured observation. Missing judge evidence or a changed fingerprint remains inconclusive. The importer makes no review judgement. Keep the original Markdown as evidence rather than substituting a summary written by the implementation agent.

## Protocol review

Build first, then run `bun packages/lsp/scripts/stdio-check.ts`. The driver starts `packages/lsp/dist/server.cjs` with Node against isolated `.ana` files. It exercises initialization, completion, hover, signature help, definition, references, cross-file and shadowed rename, formatting, symbols, semantic tokens, folding, changed-document UTF-16 diagnostics, filesystem changes and deletion, shutdown, and Node IPC initialization.

Formatting assertions request four spaces and tabs through `insertSpaces` and `tabSize`, then inspect the returned source indentation. The server maps these values directly to the shared formatter's `useTabs` and `tabWidth` options. An untitled scene also requests `blankLineBeforeMarkup: true` and checks the complete result, including the blank line and editor-selected tabs.

The driver writes `lsp-journey.json` in `GROUNDWORK_EVIDENCE_DIR` with the server path and asserted observations. Groundwork also retains its command output. The release plan binds both build and protocol checks so the protocol journey follows the build. Inspect that evidence separately from workspace API tests and [packed-consumer startup checks](distribution.md#packed-node-consumers).
