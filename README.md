# Anana language tools

Language specifications for **AnanaScript** and **Anana Formulas**, plus **AnanaScript** editor and command-line tools.

| Workspace | Purpose |
| --- | --- |
| [`packages/spec`](packages/spec) | Language specifications, examples, and compatibility notes. Private workspace. |
| [`packages/language`](packages/language) | Semantic engine extracted from Anana. Private workspace. |
| [`packages/cli`](packages/cli) | Shared CLI target selection and JSON configuration. Private workspace. |
| [`packages/lsp`](packages/lsp) | Node.js language server, published as `@knosh/anana-lsp`. |
| [`packages/vscode`](packages/vscode) | VS Code extension, published to npm as `@knosh/anana-vscode`. |
| [`packages/lint`](packages/lint) | AnanaScript project diagnostics, published as `@knosh/anana-lint`. |
| [`packages/fmt`](packages/fmt) | AnanaScript project formatting, published as `@knosh/anana-fmt`. |

The private language and CLI code is bundled into the public packages that use it. Consumers need Node.js 22 or later; they do not need Bun or separate private packages.

## Use the language server

Requires Node.js 22 or later:

```sh
npm install --global @knosh/anana-lsp
anana-lsp --stdio
```

See the [language server documentation](packages/lsp) for editor configuration and supported requests.

## Install the VS Code extension

Build the VSIX locally or download it from a [GitHub release](https://github.com/knosh-app/anana-lang/releases). In VS Code, run **Extensions: Install from VSIX…** and select `anana-vscode-0.1.4.vsix`.

The package's install helper installs its bundled VSIX. Requires VS Code 1.101 or later and the `code` command on your PATH:

```sh
npx @knosh/anana-vscode install
```

Use `npx @knosh/anana-vscode install --cli code-insiders` for VS Code Insiders. `npx @knosh/anana-vscode path` prints the bundled VSIX path for manual installation.

The VS Code extension ID is `knosh.anana-vscode`. The npm package name is `@knosh/anana-vscode`. Installing the npm package alone does not install a VS Code extension.

## Lint and format AnanaScript projects

Run the tools from your project directory. Paths default to `.`:

```sh
npx @knosh/anana-lint .
npx @knosh/anana-lint . --json --max-warnings 0
npx @knosh/anana-fmt --check .
npx @knosh/anana-fmt --write .
```

Lint reports compiler diagnostics without executing your code. It exits with 0 for acceptable diagnostics, 1 for errors or an exceeded warning threshold, and 2 for usage, configuration, or I/O errors. Format defaults to check mode; use `--write` to update files.

Both commands support explicit `--stdin` with `--stdin-filepath` for source context. Format writes formatted stdin to stdout and returns 1 when it changes the input, or 0 when the input is already formatted:

```sh
cat main.ana | npx @knosh/anana-fmt --stdin --stdin-filepath main.ana
cat main.ana | npx @knosh/anana-lint --stdin --stdin-filepath main.ana --json
```

An optional `anana.config.json` is discovered in the working directory or a parent directory. Use `--config <path>` to select a file explicitly:

```json
{
  "include": ["**/*.ana"],
  "ignore": ["vendor/**"],
  "lint": { "maxWarnings": 0 },
  "format": { "useTabs": false, "tabWidth": 2, "blankLineBeforeMarkup": false }
}
```

Configuration selects targets, warning policy, and formatter indentation. Formatting defaults to two spaces. The optional `format.useTabs` boolean selects tabs or spaces, and `format.tabWidth` is a positive safe integer. The fmt-only flags `--use-tabs` or `--use-spaces` and `--tab-width N` override the corresponding config values for files and stdin. `--use-tabs` and `--use-spaces` cannot be combined. Lint accepts the shared config but ignores its formatting settings.

Set `format.blankLineBeforeMarkup` to `true` to insert a blank line between preceding code and root markup inside `view { ... }`. It defaults to `false` and preserves existing blank lines with either value.

Editor formatting uses the editor's `insertSpaces` and `tabSize` settings, not the CLI config. VS Code exposes `ananascript.format.blankLineBeforeMarkup`; other LSP clients can send `blankLineBeforeMarkup` as a boolean formatting option. Ignored targets can still supply imported source context. See the [lint](packages/lint) and [format](packages/fmt) documentation for full command details. These CLI tools target AnanaScript projects; the Formula specification remains in `packages/spec`.

## Develop

Use Bun **1.3.14** and Node.js **22 or later**. CI uses Node.js 22.

```sh
bun install --frozen-lockfile
bun run typecheck
bun run build
bun test packages
bun packages/cli/scripts/check.ts
bun run --cwd packages/spec check
bun run pack
```

`bun run package` builds and packages all deliverables. Output is written to `artifacts/`:

- `knosh-anana-lsp-0.1.4.tgz`
- `knosh-anana-vscode-0.1.4.tgz`
- `knosh-anana-lint-0.1.4.tgz`
- `knosh-anana-fmt-0.1.4.tgz`
- `anana-vscode-0.1.4.vsix`

You can install a local npm artifact with `npm install ./artifacts/knosh-anana-lsp-0.1.4.tgz`.

Build, pack, and consumer checks accept package selections. For a CLI-only change:

```sh
bun run build lint fmt
bun run pack lint fmt
bun run check:packages lint fmt
```

With no selection, each command handles all four packages. Selecting `vscode` packs its VSIX before creating the npm tarball.

Run project verification from the repository root. Read [.groundwork/VERIFY.md](.groundwork/VERIFY.md) first. Use `groundwork view guide` to find behaviour checks and evidence limits.

## Publish locally

CI builds, checks, and retains artifacts. Publishing is a local maintainer action.

After verification, sign in with `npm login` if needed. Check and publish the same existing tarballs from `artifacts/`:

```sh
bun run check:version
bun run check:packages
bun run publish:local
```

The package check must pass before publishing. Do not rebuild, repack, or replace the tarballs between the check and publish commands.

The publish command checks that all four public package versions match the root version. It publishes the existing tarballs with public access and does not rebuild them. No npm credentials are stored in this repository. If publishing stops after some packages succeed, resolve the reported error and select only the remaining verified packages, for example `bun run publish:local lint fmt`.

Marketplace publishing is separate from npm publishing. This repository produces an installable VSIX for local installation or attachment to a GitHub release.

## Compatibility and license

The extracted engine follows a recorded snapshot of Anana. See [the compatibility decision](.groundwork/decisions/snapshot-compatibility.md) and [the packaging decision](.groundwork/decisions/distribution-packaging.md).

Licensed under [MIT](LICENSE). Copyright © 2026 Knosh and Anana contributors.
