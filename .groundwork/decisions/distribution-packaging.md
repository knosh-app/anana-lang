# Distribution packaging

- Status: accepted
- Date: 2026-12-15

## Decision

Use Bun 1.3.14 workspaces for development. Use esbuild to create Node 22-compatible CommonJS bundles. Keep `packages/spec` and `packages/language` private. Publish only `@knosh/anana-lsp` and `@knosh/anana-vscode`; neither may depend on the private workspace at runtime.

Build the LSP entry `packages/lsp/src/server.ts` as `packages/lsp/dist/server.cjs`. Build the extension entry `packages/vscode/src/extension.ts` as `packages/vscode/dist/extension.cjs`, with `vscode` external because the extension host supplies it. Place a separate bundled server at `packages/vscode/dist/server.cjs`. Copy the MIT license into each distribution directory.

Keep the npm extension name scoped. The extension packaging script stages a generated manifest with `name: anana-vscode` and `publisher: knosh` for VSIX packaging. Root packaging invokes `bun packages/vscode/scripts/package.ts`. All final `.tgz` and `.vsix` artifacts go in root `artifacts/`.

CI builds, checks, and retains the tarballs and VSIX as artifacts. The owner explicitly chose local publishing for this release. `bun run publish:local` verifies matching public package versions and publishes the exact existing tarballs with public access. It does not rebuild or repackage them. No automatic publishing workflow or plaintext npm token is stored.

## Reason

Bundling keeps consumers independent of Bun and private workspace publication. esbuild provides the standard Node/CommonJS and external-module behaviour documented for VS Code extensions. VSIX identity rules differ from npm scoped names, so a small generated staging manifest preserves both identities.

## Consequences

The VSIX is usable through local installation. Marketplace publication requires a separate publisher setup. Packed-artifact checks must exercise Node consumers and the embedded server; source-only checks are insufficient. npm authentication is required for local publishing. If one package publishes and the second fails, publish only the remaining exact tarball after resolving the error.

## References

- [VS Code bundling guidance](https://code.visualstudio.com/api/working-with-extensions/bundling-extension)
- [esbuild platform and bundling API](https://esbuild.github.io/api/#platform)
- [Bun workspaces](https://bun.sh/docs/pm/workspaces)
- [npm OIDC trusted publishing](https://docs.npmjs.com/trusted-publishers/)
