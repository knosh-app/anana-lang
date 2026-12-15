# Snapshot compatibility and reuse

- Status: accepted
- Date: 2026-12-15

## Decision

Extract the existing Anana semantic implementation into the private `packages/language` workspace. Reuse its parser, semantic analyzer, formatter, metadata, and meaningful existing checks rather than creating a second language implementation. Resolve `@anana/language` to `packages/language/src/index.ts` during development and bundling.

The first release is version 0.1.0. Compatibility describes a concrete source snapshot, including relevant source-file hashes, not every future Anana release. The current upstream Git revision is `d0b48a600d1ee9b914ca0995ef5bb6a66e4a7f4a`. [The provenance manifest](../../packages/language/provenance.json) records upstream, base-extraction, and final snapshot SHA-256 hashes for 49 files, plus fragment-selection notes and the local authoring-patch hash. The language workspace owns subsequent snapshot and authoring changes.

## Baseline succession

The initial extraction used `95fd2b70a89d2350c2996976ef7fa4b55d1a792d`. Before the first public release, the owner requested the bounded advance to `d0b48a600d1ee9b914ca0995ef5bb6a66e4a7f4a` so the tools include the application's newly exposed `nativeHostTypes.Connection`. The earlier baseline remains the provenance of the initial verification records.

Local compiler and authoring changes remain explicit in the recorded patch rather than being presented as upstream code. The formatter uses strict parsing and a meaning-preservation guard, with fixes for markup text and string/control/line-ending preservation. The snapshot keeps separate static-tooling and isolated conformance-evaluator closures; its static barrel excludes the evaluator. Recording this source state is distinct from runtime verification, which is established by the affected checks and their saved evidence.

The 0.1.4 local patch includes bounded parser/type-checker corrections for optional access, lexical `try` scope, callback indices, and writable-place facts. These align the published contract and include observable behavior changes: strict parsing diagnoses unterminated quoted strings, and brace segments that are not one complete expression, such as `"{a b}"`, remain literal text rather than evaluating a valid prefix. The upstream revision stays pinned. The recorded patch identifies these local source and behavior differences; interpreter and host code are unchanged. Accepted embedded tokens and comments stay separate from the top-level formatter token/comment streams. Recovered interpolation metadata serves editor queries only. Permanent regression coverage is in [compiler support](../../packages/language/test/compiler-support.test.ts), [navigation support](../../packages/language/test/navigation-support.test.ts), and [authoring context](../../packages/language/test/authoring-context.test.ts).

Type-field separators are significant: newlines after optional and generic types are not lexer separators. The public formatter preserves authored commas and type names such as `DocumentRef`. The snapshot's earlier explicit-comma and source-type-name printer fixes remain in place; diagnostic type display retains its existing aliases. Strict parse and meaning checks remain required. Generated syntax failures identify the formatter output and its location instead of reporting that location as an input error.

Public `formatDocument` lays out authored lexer tokens with the existing parser's AST and type spans. It does not print the lowered runtime AST: lowering loses string interpolation, record-constructor spelling, quoted attributes, implicit fragments, and optional empty parameter lists. `source-layout.ts` owns indentation, grouped statements and bounded container layout. It preserves literal and comment tokens, authored multiline containers, and short declarations and conditionals. Its 120-column target is soft; literals and comments can exceed it. This formatting guarantee is separate from the local parser/type-checker corrections above. The strict parse and complete meaning comparison still gate every result.

`formatDocument(source, sources?, options?)` accepts readonly `FormatOptions` with `useTabs` and `tabWidth`. Defaults remain two spaces. Space mode emits `tabWidth` spaces per level. Tab mode emits one tab per level and uses `tabWidth` for display-column calculations. Literal and comment tabs remain authored text. Width must be a positive safe integer; invalid widths throw a clear `RangeError` before formatting.

When a previously compact conditional exceeds the soft target, its branches share one multiline layout decision. Authored mixed branch layouts remain independent. Calls retain an authored one-line argument head when it fits and multiline syntax starts only in the final callback body; that body indents one level from the call and closes with `})`.

Authored semicolons remain source punctuation. Only lexer-inserted separators at newline spans are replaced by layout; newlines inside parentheses and brackets cannot replace required record-field separators. Logical word-operator spacing uses AST operand spans, so grouped operands keep their separating space.

Marketplace examples use baseline `28ef735e4f4d74167503ef5f2bacbcc7a7961b06`. Their `.ana` files provide real syntax fixtures. They do not define additional language semantics. AnanaScript project discovery uses the nearest valid extension manifest and the fixed `main.ana` entry.

## Reason

The user needs language tooling that follows Anana's actual behaviour. Shared semantic code reduces drift between diagnostics, completions, language examples, and the host application.

## Consequences

Host services remain explicit contracts. The standalone tools must not import app servers, databases, UI code, or credentials. Subsequent upstream changes require an intentional snapshot update and affected checks. The user approved MIT licensing for extracted language code and new tooling; the root license grants that license.
