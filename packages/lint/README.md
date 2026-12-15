# @knosh/anana-lint

Compiler diagnostics for AnanaScript `.ana` files. Requires Node.js 22 or later. Bun is not required to use the published package.

```sh
npm install --save-dev @knosh/anana-lint
npx anana-lint
npx anana-lint extensions/clock 'scripts/**/*.ana'
npx anana-lint --json --max-warnings 0
cat main.ana | npx anana-lint --stdin --stdin-filepath ./main.ana
```

## Commands

`anana-lint [paths...]` checks the current directory when no paths are supplied. Paths can be files, directories, or quoted picomatch globs. Explicit paths resolve from the current directory. Input is read from stdin only with `--stdin`.

- `--json` returns one JSON report on stdout.
- `--max-warnings N` overrides the config warning limit. Warnings are allowed by default.
- `--config PATH` selects a JSON config file.
- `--stdin` checks piped source and returns the JSON report. It does not write a file.
- `--stdin-filepath PATH` requires `--stdin`. It supplies a `.ana` file label and project/import context. The file need not exist. Without it, stdin is a standalone `<stdin>` document.
- `--help` and `--version` show command information.

The tool reports the shared compiler's syntax, type, and effect diagnostics. It has no style rules or `--fix` option. It never executes AnanaScript or calls its host APIs. Formula files are not supported.

## Configuration and project context

The tool finds the nearest `anana.config.json` by searching upward from the current directory. `--config` overrides this search. JSON is the only supported config format. Unknown fields and malformed values are errors.

```json
{
  "include": ["**/*.ana"],
  "ignore": ["fixtures/**"],
  "lint": { "maxWarnings": 0 }
}
```

`include` defaults to `["**/*.ana"]`. `ignore` defaults to `[]`. Patterns use forward slashes and resolve from the config directory, or from the current directory when no config exists. Use `ignore` for exclusions rather than leading `!` patterns. Config filters narrow positional targets too. The default include accepts explicit `.ana` files outside the current directory. A missing path, an excluded explicit file, or an input with no matching source produces an error.

Discovery excludes `.git`, `node_modules`, `.groundwork`, `dist`, `build`, `.cache`, and symlinks. Include and ignore filters select files to report; they do not remove imported files from the compiler context. Diagnostics in excluded or unselected dependencies are not reported. Select those files too to check their diagnostics.

Stdin is an explicit single target and does not use include/ignore filters. Project-wide diagnostics without a source path are attached to a selected file.

The nearest valid extension `manifest.json` defines an isolated project with `main.ana` as its entry and typed preferences. A directory without a manifest uses the existing workspace rules. An explicit file without a manifest loads only its relative import closure. Separate extension manifests support multi-extension repositories. Projects keep the shared limits of 64 files, 100,000 characters per file, and 1 MiB of UTF-8 source, with portable paths and no symlink sources. No project watchers are started.

## Output and exit codes

Human diagnostics are sorted and use `path:line:column: severity code: message`. File paths are relative to the current directory with forward slashes. Lines and UTF-16 columns are one-based.

JSON has this stable shape. `maxWarnings: null` means no limit. On usage, config, or I/O failure, `error` contains the message and the exit code is `2`.

```json
{
  "schemaVersion": 1,
  "summary": {
    "files": 1,
    "errors": 0,
    "warnings": 0,
    "maxWarnings": null,
    "exceededMaxWarnings": false
  },
  "diagnostics": [],
  "error": null
}
```

Each diagnostic contains `file`, `line`, `column`, `severity`, `code`, and `message`. JSON/stdin mode prints no human summary to stdout.

| Exit | Meaning |
| --- | --- |
| `0` | No errors; warning limit satisfied |
| `1` | Compiler errors or warning limit exceeded |
| `2` | Usage, configuration, source-set loading, or I/O failure |

MIT licensed.
