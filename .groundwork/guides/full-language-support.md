# Full language-tool support

## Contract and acceptance boundary

The contract is the documented AnanaScript 2 surface and the advertised language-tool operations. Use [AnanaScript](../../packages/spec/ananascript.md), [Scenes](../../packages/spec/scenes.md), [Execution](../../packages/spec/execution.md), the [grammar](../../packages/spec/grammar/ananascript.ebnf), generated [modules](../../packages/spec/reference/modules.md), [receivers](../../packages/spec/reference/receivers.md), and [scene catalogue](../../packages/spec/reference/scenes.md). Package READMEs define editor and CLI contracts. Formula CLI support is outside this scope.

A full-support claim needs a contract-family inventory, current assertion evidence, critical output/rendered-editor review, and no unresolved confirmed in-scope defect. Record each family's actual outcome as verified, failed, or unverified. A passing suite is not proof for every possible program or every host/runtime behavior.

Use the [snapshot decision](../decisions/snapshot-compatibility.md), [CLI decision](../decisions/command-line-tools.md), and [packaging decision](../decisions/distribution-packaging.md). Preserve running environments and sibling repositories. Use isolated synthetic or copied fixtures. Do not execute authored host calls for an authoring check.

## Coverage inventory

The table maps contract families to source owners and existing checks. It is an investigation and verification inventory, not a recorded pass. Paths beginning with `snapshot/` are relative to `packages/language/src/`.

| Contract families and operations | Source owners | Existing checks |
| --- | --- | --- |
| Programs, declarations, imports/aliases, nested/exported modules, source sets, references | `snapshot/ananascript/{parser,source-set}.ts`; `packages/lsp/src/workspace.ts` | `semantic-authoring`, `project-discovery`, `lsp-protocol`, `grammar-tokenization` |
| Record declarations/aliases, structural/generic/optional/union/literal/function types, constructors, fields and defaults | `snapshot/ananascript/{parser,analyzer,type-resolution}.ts`; `packages/language/src/project.ts` | `semantic-authoring`, `grammar-tokenization` |
| Numbers/Time, suffixes, strings/escapes, Unicode/CRLF, interpolation, precedence, member/index access | `snapshot/ananascript/{parser,analyzer,language-service}.ts` | `semantic-authoring`, `grammar-tokenization`, `lsp-protocol` |
| Actions/defaults/named arguments, writable places, blocks, conditionals, loops/callbacks, control/failure/retry/wait forms, automations | `snapshot/ananascript/{parser,analyzer}.ts`; `packages/language/src/project.ts` | `semantic-authoring`, `lsp-protocol` |
| Scenes, parameters, state/persist, load/debounce/cache, local types/actions, hooks, jobs and waits | `snapshot/ananascript/{parser,analyzer,language-service}.ts`; `packages/lsp/src/server.ts` | `semantic-authoring`, `grammar-tokenization`, `lsp-protocol`, `editor-support` |
| Components, children restrictions, fragments, qualified/paired tags, text slots, attributes, events, bindings and keys | `snapshot/ananascript/{parser,analyzer,language-service,scene-catalogue}.ts` | `semantic-authoring`, `grammar-tokenization`, `lsp-protocol` |
| Built-in callables/types/values/namespaces, receivers/suffix properties, scene catalogue members | `snapshot/ananascript/{modules,catalogue,language-service,scene-catalogue}.ts`; `packages/language/test/authoring-surface.test.ts` | `semantic-authoring` |
| Definition/references/highlights/rename, symbols/folding, diagnostics, overlays, manifests, file changes and transport lifecycle | `packages/language/src/project.ts`; `packages/lsp/src/{workspace,server}.ts` | `semantic-authoring`, `project-discovery`, `lsp-protocol` |
| Formatting, comments/literals/meaning, readable layout and idempotence; lint/config/project/stdin/selection/write/error contracts | `packages/language/src/{formatting,source-layout}.ts`; `packages/{cli,lint,fmt}/src/` | `semantic-authoring`, `cli-journey` |
| Rendered contextual highlighting/hover, partial/directive completion, interpolation and formatted tags | `packages/vscode/`; `.groundwork/scripts/vscode-host{.sh,-runner.cjs}` | `editor-support` |
| Incomplete input, document churn, import/overlay faults, unusual text, invalid configuration and recovery | `.groundwork/scripts/language-chaos.ts` through the language API and built Node tools | `language-chaos` |
| Bundle/pack/exact consumers; snapshot integrity and selected prose/reference conformance | `scripts/{build,pack}.ts`; `.groundwork/scripts/check-packages.ts`; `packages/language/scripts/sync.ts`; `packages/spec/scripts/` | Preparatory `build` and `pack`; acceptance `packed-node-consumer`, `snapshot-integrity`, `spec-conformance` |

See [language tools](language-tools.md), [distribution and CLI journeys](distribution.md), and [bounded chaos](language-chaos.md) for assertions and evidence. `semantic-authoring` runs `packages/language/test`. Confirm actual assertions before binding a requirement. Use valid fixtures to distinguish a tool defect from an input error; test identifier starts and interiors, proper dotted tag prefixes, and contextual names used as ordinary identifiers.

Review complete complex and marketplace formatter outputs, not only parser success. Check meaning, literals, comments, readable layout, idempotence, and nonwriting/error paths. `editor-support` uses one support-only host journey for contextual hover/completion, persist, interpolation, signature help, and representative formatted tags. Inspect actual light/dark captures and origin hashes; token scopes and image existence alone do not establish rendered quality.

## Requirement bindings

| Exact requirement ID | Bound checks | Additional review obligation |
| --- | --- | --- |
| `documented-authoring-surface` | `semantic-authoring`, `grammar-tokenization`, `lsp-protocol` | Inventory completeness, current source/assertions, and confirmed defect closure |
| `navigation-diagnostics` | `semantic-authoring`, `lsp-protocol`, `project-discovery` | No separate mandatory review observation; retain the actual regression and lifecycle evidence |
| `formatter-lint-contracts` | `semantic-authoring`, `cli-journey` | Complete complex/marketplace before, after, and second-pass outputs; readability and preservation |
| `actual-rendered-editor` | `editor-support` | Actual rendered light/dark states, contextual hover/completion, interpolation/tag preservation, and artifact identity |
| `fault-recovery` | `language-chaos` | Distinguish baseline failure, expected rejection, invariant failure, and failed restoration |
| `distribution` | `packed-node-consumer` | Require successful preparatory build/pack evidence; preserve source and exact artifact hashes through acceptance and delivery |
| `snapshot-prose-compatibility` | `snapshot-integrity`, `spec-conformance` | Run only after the complete authoring patch and provenance are current |

Capture the complete snapshot authoring patch and hashes after snapshot changes are coherent, before integrity/conformance checks. Follow the [snapshot update instructions](../../packages/language/README.md#update-and-drift-checks). Hash consistency and selected conformance examples do not prove universal runtime behavior.

## Independent review

Independent reviewers supply `.groundwork/tmp/full-support-review.md` and `.groundwork/tmp/full-support-review-result.json`. The Markdown records reviewed source, inventory, assertions, exact runtime run IDs/evidence paths, inspected formatter outputs/editor captures, findings, and gaps. Preserve each reviewer's scope and conclusion; implementation summaries are not review approvals.

Obtain the fingerprint of the actual reviewed source with:

```sh
bun .groundwork/scripts/full-support-review.ts --fingerprint
```

Set `context.sourceFingerprint` to that value. The importer hashes paths and bytes under `packages/`, `scripts/`, `.github/`, and durable `.groundwork/`, plus root manifests, lockfile, TypeScript configuration, README, instructions, license, and ignore rules. New files are included. Generated distributions, dependencies, artifacts, Git data, temporary/task/plan/run/cache data and build archives are excluded. Review files do not hash themselves. Finalize durable documentation before obtaining the reviewed fingerprint.

Structured observations retain the reviewer's actual `passed`, `failed`, or `inconclusive` status, substantive `observed` text, `kind: "review"`, and `evidence: ["full-support-review.md"]`. `covers` must name the exact assessed requirement IDs. `documented-authoring-surface`, `formatter-lint-contracts`, and `actual-rendered-editor` require review coverage. Use separate observations for different scopes or conclusions; do not generate approval from passing commands.

The optional `full-support-review` agent check compares the fingerprint and copies the original review files without choosing their status. Missing files or a fingerprint mismatch return exit 2. Groundwork validates structured results and exact-ID coverage. `spec-source-review` remains a separate check.

Use a preparatory run to build, pack, and exercise feature checks, bounded chaos, and `editor-support` on the frozen source. Build/pack are prerequisites, with their run ID and source/artifact hashes retained as evidence. Independent reviewers inspect those exact artifacts and runtime captures before final acceptance. Source fingerprinting does not prove artifact identity; record bundle, VSIX, and tarball hashes separately.

Select `full-support-review` explicitly with the final acceptance plan. Plan bindings rerun feature checks, one `editor-support` journey, chaos, and `packed-node-consumer`; they exclude `build` and `pack` to preserve reviewed artifacts. Use named selection rather than an all-check run. The review importer follows runtime checks in fragment order. Inspect the final captures and confirm source and all artifact hashes still match before acceptance and publication. Changed source or artifacts require reassessment. Retain both preparatory and acceptance run IDs; no automatic receipt reuse or artifact regeneration is part of this strategy.
