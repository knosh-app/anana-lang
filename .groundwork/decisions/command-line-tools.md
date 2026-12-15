# AnanaScript command-line tools

- Status: accepted
- Date: 2026-12-15

## Decision

Publish `@knosh/anana-lint` and `@knosh/anana-fmt` at version 0.1.0, with Node 22-compatible `dist/cli.cjs` binaries named `anana-lint` and `anana-fmt`. Bundle the private `@anana/cli` support workspace and reused semantic code into each public artifact. The private support workspace may reuse the LSP Workspace with watching disabled; the LSP keeps its normal watch behaviour.

The user explicitly confirmed that both CLI packages target AnanaScript projects. Formula documentation remains in the specification workspace; no Formula CLI is part of this decision.

Lint performs static compiler diagnostics and never executes user code. It accepts paths (default `.`), `--json`, `--max-warnings N`, `--stdin`, `--stdin-filepath`, and optional `--config`. Exit codes are 0 for acceptable diagnostics, 1 for errors or an exceeded warning threshold, and 2 for usage, configuration, or I/O errors.

Format defaults to check mode. `--check` reports whether selected files need formatting; `--write` updates them. Explicit stdin mode writes formatted text to stdout and does not support `--write`; it retains check-mode exit semantics (1 when formatting differs, 0 when unchanged). Formatting uses the shared source-aware language formatter, with two-space indentation by default.

An optional `anana.config.json` is discovered upward from the working directory. It supports `include` and `ignore` arrays, `lint.maxWarnings`, and an optional `format` object with optional `useTabs`, `tabWidth`, and `blankLineBeforeMarkup` fields. `useTabs` and `blankLineBeforeMarkup` must be booleans; `tabWidth` must be a positive safe integer. Configuration is JSON-only and rejects unknown fields and malformed values. Target ignores affect selected files; they do not remove imported sources from semantic context. Reuse `.ana` selection and nearest valid extension-manifest project semantics.

The fmt-only flags `--use-tabs`, `--use-spaces`, and `--tab-width N` override the corresponding config fields for files and stdin. `--use-tabs` and `--use-spaces` are mutually exclusive. Explicit spaces override configured tabs. Precedence is CLI flags, then config, then shared formatter defaults. Lint accepts the shared `format` configuration but ignores it and rejects formatter-only flags.

Editor formatting uses LSP request options as its authority: `insertSpaces` maps to `useTabs: !insertSpaces`, and `tabSize` maps to `tabWidth`. The language server does not discover CLI config or depend on the CLI workspace. Editors and command-line users can select matching indentation without separate formatter implementations.

`blankLineBeforeMarkup` defaults to false. When true, the shared formatter inserts a missing blank line between preceding code and the first root markup expression in a view block. It uses existing AST statement spans, keeps leading comments with markup, and leaves sibling-tag spacing intact. Both values preserve authored blank lines. VS Code forwards `ananascript.format.blankLineBeforeMarkup` through document-formatting middleware as the custom boolean LSP option `blankLineBeforeMarkup`; generic clients can send the same field. No additional CLI flag is needed.

## Reason

The requested command-line packages should use the existing language behaviour and project context. A shared private CLI workspace keeps selection and configuration consistent without another public dependency or a separate formatter style policy.

## Consequences

Root tooling lists all four public packages in one small table. Build, pack, and packed-consumer commands can select packages so focused CLI work can preserve prior server/extension artifacts and evidence. Packing generates the VSIX before its npm tarball only when the VS Code package is selected. Local publishing consumes exact existing verified tarballs and does not rebuild them. CI checks all packages and never publishes automatically.
