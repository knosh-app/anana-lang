# Snapshot compatibility and reuse

- Status: accepted
- Date: 2026-12-15

## Decision

Extract the existing Anana semantic implementation into the private `packages/language` workspace. Reuse its parser, semantic analyzer, formatter, metadata, and meaningful existing checks rather than creating a second language implementation. Resolve `@anana/language` to `packages/language/src/index.ts` during development and bundling.

The first release is version 0.1.0. Compatibility describes a concrete source snapshot, including relevant source-file hashes, not every future Anana release. The current upstream Git revision is `d0b48a600d1ee9b914ca0995ef5bb6a66e4a7f4a`. [The provenance manifest](../../packages/language/provenance.json) records upstream, base-extraction, and final snapshot SHA-256 hashes for 49 files, plus fragment-selection notes and the local authoring-patch hash. The language workspace owns subsequent snapshot and authoring changes.

## Baseline succession

The initial extraction used `95fd2b70a89d2350c2996976ef7fa4b55d1a792d`. Before the first public release, the owner requested the bounded advance to `d0b48a600d1ee9b914ca0995ef5bb6a66e4a7f4a` so the tools include the application's newly exposed `nativeHostTypes.Connection`. The earlier baseline remains the provenance of the initial verification records.

Local authoring changes and the safer formatter remain explicit in the recorded patch rather than being presented as upstream code. The formatter now uses strict parsing and a meaning-preservation guard, with fixes for markup text and string/control/line-ending preservation. The snapshot keeps separate static-tooling and isolated conformance-evaluator closures; its static barrel excludes the evaluator. Recording this source state is distinct from runtime verification, which is established by the affected checks and their saved evidence.

The formatter prints explicit commas between type fields because newlines after optional and generic types are not lexer separators. Type source printing preserves authored names such as `DocumentRef`; diagnostic type display retains its existing aliases. Strict parse and meaning checks remain required. Generated syntax failures identify the formatter output and its location instead of reporting that location as an input error.

Marketplace examples use baseline `28ef735e4f4d74167503ef5f2bacbcc7a7961b06`. Their `.ana` files provide real syntax fixtures. They do not define additional language semantics. AnanaScript project discovery uses the nearest valid extension manifest and the fixed `main.ana` entry.

## Reason

The user needs language tooling that follows Anana's actual behaviour. Shared semantic code reduces drift between diagnostics, completions, language examples, and the host application.

## Consequences

Host services remain explicit contracts. The standalone tools must not import app servers, databases, UI code, or credentials. Subsequent upstream changes require an intentional snapshot update and affected checks. The user approved MIT licensing for extracted language code and new tooling; the root license grants that license.
