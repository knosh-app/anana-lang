# Snapshot compatibility and reuse

- Status: accepted
- Date: 2026-12-15

## Decision

Extract the existing Anana semantic implementation into the private `packages/language` workspace. Reuse its parser, semantic analyzer, formatter, metadata, and meaningful existing checks rather than creating a second language implementation. Resolve `@anana/language` to `packages/language/src/index.ts` during development and bundling.

The first release is version 0.1.0. Compatibility describes a concrete source snapshot, including relevant source-file hashes, not every future Anana release. The upstream Git revision is `95fd2b70a89d2350c2996976ef7fa4b55d1a792d`. [The provenance manifest](../../packages/language/provenance.json) records source and extracted SHA-256 hashes for each file, plus fragment-selection notes where type-only host boundaries were removed. The language workspace owns subsequent snapshot and authoring changes.

Marketplace examples use baseline `28ef735e4f4d74167503ef5f2bacbcc7a7961b06`. Their `.ana` files provide real syntax fixtures. They do not define additional language semantics. AnanaScript project discovery uses the nearest valid extension manifest and the fixed `main.ana` entry.

## Reason

The user needs language tooling that follows Anana's actual behaviour. Shared semantic code reduces drift between diagnostics, completions, language examples, and the host application.

## Consequences

Host services remain explicit contracts. The standalone tools must not import app servers, databases, UI code, or credentials. Subsequent upstream changes require an intentional snapshot update and affected checks. The user approved MIT licensing for extracted language code and new tooling; the root license grants that license.
