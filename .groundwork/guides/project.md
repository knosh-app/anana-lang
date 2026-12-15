# Project context

This repository contains AnanaScript and Formula specifications, private semantic/CLI workspaces, a Node language server, a VS Code extension, and AnanaScript lint/format commands. It has no application UI or app server.

## Setup and ownership

- Install dependencies with Bun 1.3.14: `bun install --frozen-lockfile`.
- Run published code with Node.js 22 or later. Development tooling may use Bun.
- `packages/spec` owns the written language contract. `packages/language` owns parser, semantic analysis, and evaluation behaviour.
- `packages/lsp` owns protocol handling. `packages/vscode` owns extension activation, language configuration, TextMate grammars, and VSIX staging.
- `packages/lint` and `packages/fmt` own the public AnanaScript commands. Private `packages/cli` owns shared target selection and optional JSON configuration.
- Root scripts bundle and pack artifacts. Root CI and release workflows use those same commands.
- Preserve sibling Anana and marketplace repositories and all running app environments. No migrations or app runtime changes are part of this repository.

## Verification

Finish coherent changes across affected workspaces before running the selected checks. Use `groundwork view guide` to discover checks. Run one bounded `groundwork verify` invocation, then inspect its specific saved run and evidence.

Type checking and builds establish static and bundling compatibility. Semantic examples and real LSP messages establish language and protocol behaviour. Install packed tarballs into an isolated consumer before claiming that distribution works. Tokenize grammar fixtures through TextMate before claiming syntax highlighting works.

The full specifications require a source-backed review of syntax, semantics, built-ins, host boundaries, examples, and known differences. File existence, links, or a few examples do not establish completeness. A VSIX package check does not establish activation inside a live VS Code extension host. Record those evidence limits explicitly.

## Durable decisions

- [Snapshot compatibility and reuse](../decisions/snapshot-compatibility.md)
- [Distribution packaging](../decisions/distribution-packaging.md)
- [Command-line tools](../decisions/command-line-tools.md)
