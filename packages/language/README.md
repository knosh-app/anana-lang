# Private semantic workspace

`@anana/language` is private. The public LSP bundles its static tooling entry point, `src/index.ts`.

The engine snapshot comes from Anana commit `d0b48a600d1ee9b914ca0995ef5bb6a66e4a7f4a`. `provenance.json` records every original source path, its complete SHA-256 hash, extraction selections, base snapshot hashes, current snapshot hashes, and the authoring patch hash. The user approved MIT licensing for the extracted source and new code.

## Static dependency boundary

The static-tooling closure contains the language service, formatter, extension manifest validator, pure constant evaluation helpers used by the analyzer, and complete function/type/catalog metadata. `src/index.ts` does not import or export the AnanaScript interpreter or Formula evaluator.

The private snapshot also includes the portable AnanaScript and Formula evaluator closure for specification conformance. Spec scripts import these modules directly from `src/snapshot/ananascript/interpreter.ts` and `src/snapshot/formulas.ts`. These entry points remain separate from the public LSP bundle. They use caller-supplied contexts and host adapters; the conformance examples execute pure code without app hosts. The snapshot excludes app services, the native bridge, database code, and the full Scene runtime. `provenance.json` lists the static and conformance entry points separately.

The extraction keeps portable fragments of extension validation, scene tree types, calendar validation, and the exact `hasHiddenPageRemoval` predicate used by Formula reference resolution. It keeps the exact Page property/schema/options/hidden-removal contracts and the PersonSummary field projection used by Formula context types. These fragments cut imports into unrelated app and server files. Each selection is recorded in the manifest.

## Authoring additions

`patches/authoring.patch` records changes to the extracted files:

- Binding facts expose declaration origins. Narrowed scopes retain those identities.
- Document queries expose parsed syntax and semantic facts to the project index.
- Diagnostics retain original file paths and UTF-16 offsets.
- All files use recovery for authoring; strict compiler diagnostics remain unchanged.
- Entry-file queries filter multi-file facts by path.
- Symbol queries use lexical scope and inferred identities before graph fallback.
- Type completions use intrinsic names and lexically imported/declared types.
- Imported composite props resolve through the module graph.
- Duplicate declarations remain recoverable for editor queries.
- The printer retains mixed markup text boundaries and uses the language's supported text escapes.

`src/project.ts` indexes these facts for navigation and rename. `src/formatting.ts` strictly parses input and output and rejects a changed AST meaning with a located `ScriptError`. It preserves literal values, markup text, import specifiers, and declaration/statement order. Commented files use leading-indentation edits that retain comment content and multiline quoted values. Neither changes runtime execution semantics. Built-ins retain metadata but have no source-editable definition. Structural field navigation follows declared type or inferred record identity; it does not merge unrelated records because their fields have the same spelling.

## Update and drift checks

Run from the repository root:

```sh
# Verify the checked-in snapshot without access to the private upstream repository.
bun packages/language/scripts/sync.ts --verify

# Compare the pinned upstream revision and original source-file hashes.
bun packages/language/scripts/sync.ts --check --source=../anana

# After intentional edits to extracted authoring code, capture the minimal patch.
bun packages/language/scripts/sync.ts --capture-patch --source=../anana --revision=d0b48a600d1ee9b914ca0995ef5bb6a66e4a7f4a

# Explicit upstream update: extract the dependency closure and reapply the patch.
bun packages/language/scripts/sync.ts --source=../anana
```

`--revision` reads committed blobs from Git, including when the upstream working tree has unrelated edits. Capture local snapshot changes against the pinned source before updating. An update fails if the authoring patch no longer applies. Review the upstream delta, resolve the patch against the new source, and rerun the semantic and LSP checks before recording compatibility with the new revision. New adapter files outside `src/snapshot/` remain ordinary source files.
