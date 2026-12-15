# Compatibility baseline and provenance

## Baseline

- Anana source: [`knosh-app/anana` at `d0b48a600d1ee9b914ca0995ef5bb6a66e4a7f4a`](https://github.com/knosh-app/anana/tree/d0b48a600d1ee9b914ca0995ef5bb6a66e4a7f4a).
- Marketplace examples: [`knosh-app/anana-marketplace` at `28ef735e4f4d74167503ef5f2bacbcc7a7961b06`](https://github.com/knosh-app/anana-marketplace/tree/28ef735e4f4d74167503ef5f2bacbcc7a7961b06).
- Specification package: `@anana/spec` version `0.1.0`.
- Script language identifier: `ananascript-2`. Scene catalogue identifier: `2.0.0`. Native API additions retain their `1.1.0` introduction metadata. These identifiers have different purposes.
- Anana Formulas has no independent language-version constant in this baseline. Its compatibility identity is the source revision above and the vendored snapshot in `packages/language`.

The checked-in shared snapshot is the executable authority for this repository. Reference generation reads that snapshot. Commit links identify the source of the extraction; they do not depend on access to a private GitHub repository to build locally.

The [language snapshot provenance record](../language/provenance.json) tracks source/snapshot hashes and extraction or authoring adaptations. The specification's engine conformance examples use that checked-in snapshot, while hosted Scene/broker behavior is sourced from the baseline implementation and explicitly identified as a host boundary.

## Evidence map

Paths below are relative to the baseline Anana repository. The specification is based on current implementation and its existing tests, with user documentation used as explanatory evidence.

| Specification area | Source evidence |
| --- | --- |
| Lexing, precedence, grammar, markup | `src/shared/ananascript/parser.ts` |
| Scopes, declarations, type/effect checking | `src/shared/ananascript/analyzer.ts`, `module-linking.ts`, `type-resolution.ts` |
| Values and boundary coercion | `src/shared/ananascript/values.ts`, `stdlib.ts`, `json.ts` |
| Execution and continuation | `src/shared/ananascript/interpreter.ts`, `continuation.ts`, `errors.ts`, `effects.ts` |
| Module/source-set contract | `src/shared/ananascript/modules.ts`, `source-set.ts`, `module-references.ts` |
| API signatures and native shapes | `src/shared/ananascript/catalogue.ts`, `native-types.ts`, `file-contracts.ts`, `signatures.ts` |
| Scene contract | `src/shared/ananascript/scene-catalogue.ts`, `src/shared/scenes/protocol.ts`, Scene runtime files |
| Formula grammar and execution | `src/shared/formulas-parser.ts`, `formulas.ts`, `formulas-values.ts`, `formulas-scope.ts`, `formulas-iteration.ts` |
| Formula data | `src/shared/formulas-references.ts`, `formulas-resolver.ts`, `formulas-canonical.ts`, `formulas-api.ts` |
| Formula library | `src/shared/formulas-functions.ts`, `formulas-standard-{context,text,regex,math,dates,lists,values}.ts` |
| Meaningful conformance cases | `ananascript.test.ts`, `module-engine.test.ts`, `language-review.test.ts`, `stdlib.test.ts`, `scenes.test.ts`, `formulas.test.ts`, `formulas-standard.test.ts` in the same source directories |
| Current decisions | `.groundwork/decisions/ananascript-modules.md`, `ananascripts-current-language.md` |
| Author examples | `src/docs/ananascript.tsx`, `ananascript-scenes.tsx`, `ananascript-native.tsx`, `module-reference.tsx`; Marketplace Budget Planner and Release Radar `.ana` source sets |

Source links:

- [Current script implementation](https://github.com/knosh-app/anana/tree/d0b48a600d1ee9b914ca0995ef5bb6a66e4a7f4a/src/shared/ananascript)
- [Formula implementation](https://github.com/knosh-app/anana/blob/d0b48a600d1ee9b914ca0995ef5bb6a66e4a7f4a/src/shared/formulas.ts)
- [Module decision](https://github.com/knosh-app/anana/blob/d0b48a600d1ee9b914ca0995ef5bb6a66e4a7f4a/.groundwork/decisions/ananascript-modules.md)

The earlier `docs/ananascript/DESIGN.md`, initial grammar, and Forma documents describe replaced designs. The grammar in this workspace is newly closed against the current parser; it is not a copy of the incomplete historical EBNF.

## License and examples

Copyright (c) 2026 Knosh and Anana contributors. The user explicitly approved MIT licensing for the extracted implementation and new specification. The [MIT license](../../LICENSE) applies to these documents, generated tables, scripts, and examples.

The local examples are small original specification fixtures informed by the existing engine tests. The larger Budget Planner and Release Radar applications remain in the marketplace baseline above. `.ana` identifies AnanaScript source. `.anana-extension.json` identifies a JSON extension bundle, not a script file. Bundle schema 2 contains `source: { entry, files }`; marketplace index schema remains 1.

## Completeness and verification boundary

The reference generator traverses all `std` and `core` export descriptors recursively, including nested tags and event namespaces. It emits every callable overload, parameter, output, effect, capability, failure family, retry policy, cost, exported native field shape, and Scene property/slot/event/binding. It also emits all registered formula functions and receiver signatures.

The prose covers lexical rules, precedence, values, typing, scope, control, modules, scenes, host boundaries, failures, and budgets. Conformance examples exercise representative high-value differences and source-set behavior. They are not an exhaustive proof of all host implementations, all parser edge cases, the privileged broker, or rendered UI. No claim of live product or marketplace execution is made by this workspace's checks.

Known baseline details that must not be silently “corrected” in documentation are called out where relevant: formula catalogue examples still use the retired `current` spelling; the generator normalizes those examples to `.`. Script receiver `.round()` differs from `std.math.round`; keyless `.sort()` returns the original order; durable `wait ... up to ...` has no implemented timeout handling. Source-observed compatibility details are separate from suggested authoring style.
