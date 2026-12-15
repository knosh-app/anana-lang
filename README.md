# Anana language tools

Language specifications for **AnanaScript** and **Anana Formulas**, plus **AnanaScript** editor tools.

| Workspace | Purpose |
| --- | --- |
| [`packages/spec`](packages/spec) | Language specifications, examples, and compatibility notes. Private workspace. |
| [`packages/language`](packages/language) | Semantic engine extracted from Anana. Private workspace. |
| [`packages/lsp`](packages/lsp) | Node.js language server, published as `@knosh/anana-lsp`. |
| [`packages/vscode`](packages/vscode) | VS Code extension, published to npm as `@knosh/anana-vscode`. |

The language engine is bundled into both public packages. Consumers do not need Bun or a separate language package.

## Use the language server

Requires Node.js 22 or later. After the npm release is published:

```sh
npm install --global @knosh/anana-lsp
anana-lsp --stdio
```

See the [language server documentation](packages/lsp) for editor configuration and supported requests.

## Install the VS Code extension

Build the VSIX locally or download it from a [GitHub release](https://github.com/knosh-app/anana-lang/releases). In VS Code, run **Extensions: Install from VSIX…** and select `anana-vscode-0.1.0.vsix`.

After the npm release is published, the package's install helper can install its bundled VSIX. Requires VS Code 1.101 or later and the `code` command on your PATH:

```sh
npx @knosh/anana-vscode install
```

Use `npx @knosh/anana-vscode install --cli code-insiders` for VS Code Insiders. `npx @knosh/anana-vscode path` prints the bundled VSIX path for manual installation.

The VS Code extension ID is `knosh.anana-vscode`. The npm package name is `@knosh/anana-vscode`. Installing the npm package alone does not install a VS Code extension.

## Develop

Use Bun **1.3.14** and Node.js **22 or later**. CI uses Node.js 22.

```sh
bun install --frozen-lockfile
bun run typecheck
bun run build
bun test packages
bun run --cwd packages/spec check
bun run pack
```

`bun run package` builds and packages all deliverables. Output is written to `artifacts/`:

- `knosh-anana-lsp-0.1.0.tgz`
- `knosh-anana-vscode-0.1.0.tgz`
- `anana-vscode-0.1.0.vsix`

You can install a local npm artifact with `npm install ./artifacts/knosh-anana-lsp-0.1.0.tgz`.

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

The publish command checks that the public package versions match the root version. It publishes both existing tarballs with public access and does not rebuild them. No npm credentials are stored in this repository. If npm publishes the first package but rejects the second, resolve the reported error and publish only the remaining tarball with `npm publish artifacts/<filename>.tgz --access public --ignore-scripts`.

Marketplace publishing is separate from npm publishing. This repository produces an installable VSIX for local installation or attachment to a GitHub release.

## Compatibility and license

The extracted engine follows a recorded snapshot of Anana. See [the compatibility decision](.groundwork/decisions/snapshot-compatibility.md) and [the packaging decision](.groundwork/decisions/distribution-packaging.md).

Licensed under [MIT](LICENSE). Copyright © 2026 Knosh and Anana contributors.
