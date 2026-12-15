# @knosh/anana-fmt

Comment-preserving formatting for AnanaScript `.ana` files. Requires Node.js 22 or later. Bun is not required to use the published package.

```sh
npm install --save-dev @knosh/anana-fmt
npx anana-fmt
npx anana-fmt --check extensions
npx anana-fmt --write 'extensions/**/*.ana'
cat main.ana | npx anana-fmt --stdin --stdin-filepath ./main.ana
```

## Commands

`anana-fmt [paths...]` checks formatting. It does not write files by default. No paths means the current directory. Paths can be files, directories, or quoted picomatch globs.

- `--check` is the explicit default.
- `--write` formats selected files in place. It cannot be combined with `--check` or `--stdin`.
- `--config PATH` selects a JSON config file.
- `--stdin` reads source explicitly and emits formatted source on stdout. It returns `1` if formatting differs, or `0` if it is already formatted. Diagnostics go to stderr. Invalid source produces no formatted output.
- `--stdin-filepath PATH` requires `--stdin`. It supplies a `.ana` file label and project/import context. The file need not exist. Without it, stdin is a standalone `<stdin>` document.
- `--help` and `--version` show command information.

The shared formatter validates source and output before a write. Invalid source is reported, not silently skipped or overwritten. Valid selected files can still be written when another file fails. A syntax error in the loaded source-set context can prevent formatting. Type and effect diagnostics are checked separately by `anana-lint`.

The formatter preserves comments and the source's line-ending convention. For files with comments, it normalizes indentation and surrounding whitespace rather than reprinting the program. It does not promise byte-for-byte preservation of comment whitespace. Repeated formatting is stable. There are no style configuration options. Formula files are not supported.

## Configuration and selection

The tool searches upward from the current directory for `anana.config.json`. `--config` overrides that search. JSON is the only supported format. Unknown fields and malformed values are errors.

```json
{
  "include": ["**/*.ana"],
  "ignore": ["fixtures/**"],
  "lint": { "maxWarnings": 0 }
}
```

Both CLIs share this config. The optional `lint.maxWarnings` field affects only `anana-lint`. `include` defaults to `["**/*.ana"]` and `ignore` to `[]`. Patterns use forward slashes and resolve from the config directory, or from the current directory when no config exists. Use `ignore` for exclusions rather than leading `!` patterns. Explicit CLI paths resolve from the current directory. Config filters narrow those targets too. The default include accepts explicit `.ana` files outside the current directory.

Discovery excludes `.git`, `node_modules`, `.groundwork`, `dist`, `build`, `.cache`, and symlinks. It formats selected `.ana` files only. Imported dependencies remain available for source validation but are not written unless selected. Missing paths, excluded explicit files, and inputs with no matching source are errors.

Stdin is an explicit single target and does not use include/ignore filters.

Project context uses the same workspace rules as the language server: the nearest valid extension manifest, separate projects in multi-extension repositories, and relative-import closure for standalone files. Project limits are 64 files, 100,000 characters per file, and 1 MiB of UTF-8 source. Stdin overlays use the supplied path without creating temporary source files. No watchers are started, and no scripts or host calls are executed.

## Output and exit codes

File mode prints each filename that differs or was written, followed by a summary. Paths are relative to the current directory and use forward slashes. Stdin mode reserves stdout for formatted source.

| Exit | Meaning |
| --- | --- |
| `0` | Already formatted, or all requested writes succeeded |
| `1` | Check differences or invalid source |
| `2` | Usage, configuration, source-set loading, or I/O failure |

MIT licensed.
