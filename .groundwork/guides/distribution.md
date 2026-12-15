# Distribution verification

## Bundle and pack

`bun run build` emits CommonJS Node bundles. `bun run pack` first delegates VSIX packaging to the extension workspace, then uses npm to pack the public workspaces. This order includes the generated VSIX in the extension's npm tarball. `bun run package` performs both build and pack steps.

See [the packaging decision](../decisions/distribution-packaging.md) for workspace and distribution identities. The npm packages remain scoped; the staged VSIX uses the `knosh.anana-vscode` identity.

Each public `dist/` includes the project MIT license and `THIRD_PARTY_NOTICES.txt`. The build derives third-party package identities from esbuild inputs that contribute bytes to the bundles, copies their installed LICENSE/COPYING/NOTICE texts, and sorts the output deterministically. The extension notice covers both its client and bundled server. Existing `dist/` inclusion carries these texts into npm packages and the staged VSIX.

## Packed Node consumers

After packaging, run `bun run check:packages`. The driver creates an isolated consumer under `.groundwork/tmp`, installs both exact tarballs offline with lifecycle scripts disabled, checks extension JavaScript syntax with Node, and runs an initialize/shutdown protocol handshake against both the npm LSP executable and the extension's embedded server.

The handshake asserts document-sync and completion capabilities. The npm install log, response capabilities, and summary are written to `GROUNDWORK_EVIDENCE_DIR`, or `artifacts/package-check` for a direct run. The temporary consumer is removed after the check.

This establishes that the packed npm runtime can start with Node, without a build or Bun at install time. It does not establish language feature correctness or live VS Code activation; the language/protocol checks and extension-host evidence cover those claims separately.

## Bundled VSIX

The same packed-consumer driver invokes the installed `anana-vscode path` command. It requires the returned path to point to the installed package's versioned VSIX. It then uses `unzip` to inspect ZIP entries and `extension/package.json`.

The assertions check the `knosh.anana-vscode` identity, release version, extension entry, grammar registration, and the extension/server/grammar files. `vsix-contents.json` records those values and the ZIP entries. A VSIX that exists only in the source checkout cannot satisfy this check.

Run the check on macOS or Ubuntu with `unzip` available. A correctly staged VSIX does not establish activation in a real VS Code extension host. Use final extension-host evidence with the actual bundled LSP for that claim.

## Actual VS Code host

After packaging, run `zsh .groundwork/scripts/vscode-host.sh` through the `extension-host` check. This bounded local check requires macOS, stock `/Applications/Visual Studio Code.app`, and the sibling public `../anana-marketplace/extensions/release-radar` fixture. The fixture baseline is recorded in [the compatibility decision](../decisions/snapshot-compatibility.md). The check is nonrequired and is not included in Ubuntu CI.

The driver installs the exact versioned root VSIX into an isolated profile under `.groundwork/tmp/vscode-final`. It copies the fixture into that temporary workspace and launches a separate extension-host process. It exercises activation, diagnostics on edits and undo, imported-file watcher updates, completion, hover, signature help, definition, rename, untitled documents, and restart through the real bundled LSP. It also captures highlighting, completion, and hover in light and dark themes.

Inspect `origin.txt` for VSIX and bundle hashes, `install.log`, `vscode.log`, and the assertion array in `results.json`. The array is ordinary driver evidence, not a Groundwork structured result. The driver exits unsuccessfully when an assertion fails. Diagnostic editor logs are also copied into `vscode-logs/` when available.

Inspect all eight screenshots: `highlight-top-{light,dark}.png`, `highlight-jsx-{light,dark}.png`, `completion-{light,dark}.png`, and `hover-{light,dark}.png`. Review highlighting legibility and the actual completion/hover content rather than treating image existence as visual approval. This macOS observation does not establish Windows runtime behaviour.

Groundwork executes checks in merged catalogue order. Numbered fragments keep build before protocol and packaging, the actual host check after packaging, and the independent spec review last.

## Focused interpolation highlighting

After packaging, `interpolation-highlighting` runs `ANANA_HOST_VISUAL_ONLY=1 zsh .groundwork/scripts/vscode-host.sh`. It uses the same isolated macOS profile and installed VSIX as the full host driver. This nonrequired local check is outside CI.

The focused mode first requires the real bundled server to supply semantic tokens. It then inspects rendered editor DOM colours and requires interpolation names to differ from adjacent literal text in ordinary strings and markup attributes, in both light and dark themes. It records those observations in `results.json` and captures `interpolation-{string,markup}-{light,dark}.png`, plus the usual origin hashes and install/editor logs.

Use this check for the affected visual correction without repeating the full host functional journey. Inspect all four screenshots. A caller may set `ANANA_HOST_REJECT_SHA` for one run to reject a known stale VSIX; the permanent check does not pin an old artifact hash.

## Local publish

Run `bun run check:packages` on the same existing tarballs that `bun run publish:local` will publish. The check must pass first. Do not rebuild, repack, or replace those tarballs between checking and publishing.

After verification, `bun run publish:local` checks public manifest versions and publishes the existing tarballs with public access. It does not create, build, commit, push, tag, or publish a VSIX. Publishing uses the maintainer's npm authentication. CI only builds, checks, and retains artifacts.
