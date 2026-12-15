# AnanaScript for Visual Studio Code

Syntax highlighting, snippets and IntelliSense for [AnanaScript](https://github.com/knosh-app/anana-lang) `.ana` files. Diagnostics, completion, hover and other language features come from the bundled AnanaScript language server. Nothing is downloaded when the extension starts.

## Install

Requires Visual Studio Code 1.101 or later.

The npm package contains a ready-made VSIX:

```sh
npx @knosh/anana-vscode install
```

Use `--cli code-insiders` (or `cursor`, `codium`) for another editor. To install the file yourself:

```sh
code --install-extension "$(npx @knosh/anana-vscode path)"
```

## Features

- Highlighting for declarations, `@import`, `export module`, scenes, components, interpolated strings, times, workspace references and `ui.*` markup with `bind:` and `on:` attributes.
- Snippets for common declarations and statements.
- Language server features for `.ana` files on disk and untitled AnanaScript documents, in every workspace folder.
- **AnanaScript: Restart Language Server** command and the `ananascript.trace.server` setting.

## Formatting

Formatting uses the editor's indentation settings. Enable `ananascript.format.blankLineBeforeMarkup` to insert a blank line between preceding code and root markup inside `view { ... }`. It defaults to `false`. Existing blank lines are preserved with either value. The editor does not read CLI `anana.config.json` settings.

## License

MIT
