# Distribution verification

## Bundle and pack

`bun run build` emits CommonJS Node bundles for all four public packages. `bun run pack` first delegates VSIX packaging to the extension workspace, then uses npm to pack the public workspaces. This order includes the generated VSIX in the extension's npm tarball. `bun run package` performs both build and pack steps.

Build, pack, consumer checks, and local publication accept selections such as `lint fmt`. With no selection they handle all four public packages. Selection is defined in `scripts/public-packages.ts`. A selected CLI build writes only that package's distribution. A pack that excludes `vscode` does not stage or regenerate the VSIX.

See [the packaging decision](../decisions/distribution-packaging.md) for workspace and distribution identities. The npm packages remain scoped; the staged VSIX uses the `knosh.anana-vscode` identity.

Each public `dist/` includes the project MIT license and `THIRD_PARTY_NOTICES.txt`. The build derives third-party package identities from esbuild inputs that contribute bytes to the bundles, copies their installed LICENSE/COPYING/NOTICE texts, and sorts the output deterministically. The extension notice covers both its client and bundled server. Existing `dist/` inclusion carries these texts into npm packages and the staged VSIX.

## Packed Node consumers

After packaging, run `bun run check:packages`. The driver creates an isolated consumer under `.groundwork/tmp` and installs the selected exact tarballs offline with lifecycle scripts disabled. The default all-package run checks extension JavaScript syntax, VSIX contents, Node initialize/shutdown handshakes for both LSP bundles, and the lint/format command journeys.

The handshake asserts document-sync and completion capabilities. The npm install log, response capabilities, and summary are written to `GROUNDWORK_EVIDENCE_DIR`, or `artifacts/package-check` for a direct run. The temporary consumer is removed after the check.

This establishes that the packed npm runtime can start with Node, without a build or Bun at install time. It does not establish language feature correctness or live VS Code activation; the language/protocol checks and extension-host evidence cover those claims separately.

## Packed command-line tools

For focused CLI distribution work, run `bun run build lint fmt`, `bun run pack lint fmt`, then `bun run check:packages lint fmt`. Groundwork exposes those as `build-cli`, `pack-cli`, and `packed-cli-consumer`. These commands preserve existing LSP/VS Code artifact bytes and do not replay server or host checks.

The existing consumer driver calls `check-cli-consumers.ts` against the installed Node executables. It checks clean and erroneous lint results, actual compiler warnings and a zero-warning threshold, discovered JSON include/ignore configuration, configuration-error exit status, default nonwriting format checks, formatted file writes, idempotent checks, stdin output, and a formatter-to-linter stdin pipeline. `cli-journey.json` records commands, input, stdout, stderr, and exit status; the ordinary install log and summary are retained too.

The optional JSON configuration and AnanaScript-only scope are recorded in [the CLI decision](../decisions/command-line-tools.md). Package-owned tests cover further CLI contracts. Include affected semantic/conformance, snapshot, source-review, and LSP project/protocol checks when shared formatter or Workspace behaviour changes. Reuse unchanged grammar and full VS Code-host evidence unless the changed behaviour needs a specific editor observation.

## CLI contract journey

After the CLI bundles exist, `bun packages/cli/scripts/check.ts` starts their real Node executables across isolated scenarios. It asserts multi-manifest project isolation and preference/import context, config selection and stable JSON fields, compiler warnings and thresholds, standalone import closure and filename globs, default ignores and symlink handling, comment/CRLF-preserving check/write/check formatting, explicit stdin overlays, and malformed source/config/flag failures.

The indentation cases use fixed expected source strings to assert default two-space output, configured tabs and width, and per-field CLI overrides in file and stdin modes. They also check explicit spaces overriding configured tabs, stdin changed/unchanged exit codes, lint accepting the shared config, and usage errors for malformed widths, unknown format fields, conflicting tab/space flags, and formatter-only flags passed to lint. CLI precedence is flags, then `format.useTabs` and `format.tabWidth` in config, then shared defaults. Editor formatting instead uses the editor's LSP request options; see the [CLI decision](../decisions/command-line-tools.md).

The view-spacing case checks `format.blankLineBeforeMarkup` through file check/write/check and stdin. The default false retains ordinary spacing; true inserts a missing blank line before root markup. False preserves authored blank lines. Malformed boolean values use the existing configuration-error contract.

The formatter journey also copies all three byte-exact marketplace source fixtures into isolated Release Radar and Budget Planner projects. It asserts strict parsing before and after formatting, nonwriting check mode, successful writes through the meaning guard, preserved optional-field separators and `DocumentRef` annotations, unchanged lint diagnostics, and idempotent check/write results. Budget Planner is already canonical: its first check exits 0 and its complete formatted source must equal the original fixture. Release Radar's first check exits 1; after a write, its next check exits 0. With an evidence directory, the journey saves complete before, after and second-pass files under `format-output/`, plus before/after lint reports. Review these full outputs as well as the assertions. Fixture attribution is in [the fixture README](../../packages/vscode/test/fixtures/README.md).

The driver records scenario outcomes and command stdout, stderr, arguments, and exit status in `cli-journey.json` under `GROUNDWORK_EVIDENCE_DIR`. It reports failures after exercising the independent scenarios. The journey uses built workspace bundles; the packed-consumer check separately proves the npm artifacts install and run.

Formatter stdin follows check-mode exit semantics: it emits formatted source but exits 1 when that source differs, then exits 0 when given the already-formatted result. The packed consumer verifies that output can still be passed directly to the lint binary.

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

The focused mode first requires the real bundled server to supply semantic tokens. It then inspects rendered editor DOM colours and requires interpolation names to differ from adjacent literal text in ordinary strings and markup attributes, in both light and dark themes. It records those observations in `results.json` and captures `interpolation-{string,markup}-{light,dark}.png`. It then sets tab indentation and `ananascript.format.blankLineBeforeMarkup` in the isolated workspace, runs Format Document, and requires a blank line before the first tag and one rendered colour for every opening, closing, and qualified tag-name segment. It captures `tags-formatted-{light,dark}.png`, plus the usual origin hashes and install/editor logs.

Use this check for the affected visual correction without repeating the full host functional journey. Inspect all four screenshots. A caller may set `ANANA_HOST_REJECT_SHA` for one run to reject a known stale VSIX; the permanent check does not pin an old artifact hash.

## Focused persist modifier

After packaging, `persist-modifier` runs `ANANA_HOST_PERSIST_ONLY=1 zsh .groundwork/scripts/vscode-host.sh` in the same isolated profile. It also copies the marketplace `budget-planner` extension read-only into the workspace. It requires the real semantic token at `with persist` to be `keyword` and the hover to explain host-backed state over exactly `persist`. In light and dark themes, rendered `persist` must match `with` and differ from `Money`. It captures `persist-hover-{light,dark}.png`. The LSP protocol check covers ordinary `persist` bindings as variables.

## Focused editor support

After packaging, `editor-support` runs `ANANA_HOST_SUPPORT_ONLY=1 zsh .groundwork/scripts/vscode-host.sh` in the same isolated profile. It covers the persist, interpolation, and tag checks in one host start. The driver writes a controlled fixture to `support/main.ana` in the temporary workspace. The fixture uses core imports, a scene, `with persist`, a load `with debounce(…), cache(…)`, `on mount`, a component with `bind` inputs, and an ordinary `let persist` binding. It also reuses the `budget-planner` manifest. The fixture must have zero diagnostics before any edit.

Through the real provider commands, the check requires `keyword` tokens for the contextual words and `variable` for the ordinary binding. Hovers must resolve at the first character of `persist`, `mount`, and `.replace`. An interpolation hover must show `spent: Money`, not the whole string. Completion is checked for `with |`, the remaining load modifier, and `on |` hook phases. In an interpolation, the language-server `spent` item must replace exactly `sp`, and no keyword item may be a statement word. Word-based Text/Snippet items and imported constructors such as `Money` are legal there. `debounce(` signature help must include Duration. Every partial edit is reverted with `workbench.action.files.revert`, and the check asserts that the text is restored.

For partial attribute, `bind:`, and `on:` completions, the check accepts the selection in the real suggest widget. It first waits for the visible widget to show the item. After acceptance, it types a real value into the snippet placeholder (`spent`, `reset_spent`, `"Over"`). It then requires the exact expected line, with following attributes preserved, and zero errors. The zero-error observation waits past the server's change debounce and a provider round trip. `results.json` records the widget text, the accepted line, the filled line, and any errors. In light and dark themes, the check compares rendered DOM colours. `persist`/`debounce`/`cache` must match `with`, and `mount` must match `on`. Interpolation names must differ from literal text. Widgets count as visible by computed style and viewport rectangle. Hovers, suggestions, and parameter hints must appear, and their non-scrollable content must not be clipped. The check finishes with the existing Format Document tag check on `release-radar`.

Inspect `persist-hover-{light,dark}.png`, `interpolation-hover-light.png`, `completion-bind-dark.png` (widget before accepting), `completion-accepted-dark.png` (filled `bind:value={spent}` with `commit="blur"` intact and no error squiggles), `signature-debounce-dark.png`, and `tags-formatted-{light,dark}.png` for legibility. The stdio protocol check owns the full LSP lifecycle.

## Local publish

Run `bun run check:packages` on the same existing tarballs that `bun run publish:local` will publish. The check must pass first. Do not rebuild, repack, or replace those tarballs between checking and publishing.

After verification, `bun run publish:local` checks public manifest versions and publishes the existing tarballs with public access. It does not create, build, commit, push, tag, or publish a VSIX. Publishing uses the maintainer's npm authentication. CI only builds, checks, and retains artifacts.
