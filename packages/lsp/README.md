# @knosh/anana-lsp

The AnanaScript language server. Requires Node.js 22 or later.

```sh
npm install -g @knosh/anana-lsp
anana-lsp --stdio
```

Use the language ID `ananascript` for `.ana` files. The bundled VS Code client uses `--node-ipc`. The server writes only LSP frames to stdout. It analyzes source without executing scripts or calling Anana hosts.

## Features

- Compiler diagnostics for all project source files, including unopened dependencies.
- Contextual completion, hover, signatures, module imports, scene tags and props.
- Source definitions, references, rename, document/workspace symbols, highlights.
- Semantic tokens, folding, and comment-preserving formatting.
- Unsaved source overlays, file watching, import updates, and deletion handling.

Navigation uses lexical declaration identity and the compiler's type/module graph. Built-in APIs have hover and completion metadata but no editable source definition. Rename rejects invalid identifiers and binding capture. Formatting lays out the original source tokens while preserving authored syntax, literal values, comments, and the document's line-ending style, including CRLF. It respects the editor's LSP `insertSpaces` and `tabSize` settings. CLI configuration does not override editor settings.

Clients can send the custom boolean `blankLineBeforeMarkup` in `textDocument/formatting` options. Set it to `true` to insert a blank line between preceding code and root markup inside `view { ... }`. It defaults to `false`; existing blank lines are preserved with either value. VS Code forwards its `ananascript.format.blankLineBeforeMarkup` setting through this option.

## Projects

The nearest `manifest.json` that passes Anana's extension manifest schema defines an extension project. Its entry is always `main.ana`. Each project includes every `.ana` file recursively, excluding nested extension projects, symlinks, and build/dependency directories. An unrelated or invalid JSON manifest does not create an extension boundary. Each directory under a marketplace monorepo therefore remains a separate project.

Without a valid manifest, the containing LSP workspace folder is the project root. Its entry is `main.ana` when present; otherwise it is the first source path in sorted order.

With no workspace folder or valid manifest, the opened file is the entry. Only that file and its parser-resolved relative `.ana` imports are loaded. Imports can use subdirectories such as `./lib/helper.ana`, and their own relative dependencies, within the entry file's parent directory. Unrelated sibling files and nested directories are not scanned. Discovery obeys the source limits below and watches only the discovered paths' directories, non-recursively. Open imported helpers retain the entry project's context and use their unsaved text.

An untitled document is an isolated `main.ana` project. Save a document to use relative file imports.

Imports use exact filenames. No extension inference, case folding, or Unicode normalization occurs. Source sets retain the upstream limits: 64 files, 100,000 UTF-16 characters per file, 1 MiB aggregate UTF-8 bytes, and 1,024 characters per relative path. A project that exceeds a limit reports a project diagnostic instead of silently omitting sources.

The server validates manifests structurally and uses their actual `preferences` array to type `core.context.preferences`. Configuration and source changes refresh the project. Open buffers take precedence over disk until closed.

## Compatibility

This release targets the exact Anana source revision in `packages/language/provenance.json` in the source repository. The public bundle includes the private semantic workspace and its dependencies. It has no dependency on the Anana app or a separately published language package.

## Development checks

From the repository root:

```sh
bun test packages/language/test packages/lsp/test
bun run build:lsp
bun packages/lsp/scripts/stdio-check.ts
```

The last command is a bounded real-protocol journey. Groundwork records its assertions and evidence. It does not start or replace an Anana app server.
