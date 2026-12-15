# Anana language specifications

This workspace specifies **AnanaScript 2** and **Anana Formulas** at the [compatibility baseline](PROVENANCE.md). They share data-reference machinery, but have different syntax, numbers, control flow, and standard libraries.

## Read the specifications

| Document | Contract |
| --- | --- |
| [AnanaScript](ananascript.md) | Source, names, expressions, types, statements, actions, and modules |
| [Scenes](scenes.md) | Scene declarations, state, loads, components, markup, events, and bindings |
| [Execution and host boundary](execution.md) | Effects, failures, retries, waits, budgets, native APIs, and persistence |
| [Anana Formulas](formulas.md) | Formula grammar, evaluation, functions, data references, errors, and limits |
| [Module reference](reference/modules.md) | Every built-in export, overload, host contract, and exported type |
| [Receiver reference](reference/receivers.md) | Script receiver methods and properties |
| [Scene catalogue](reference/scenes.md) | Every tag, property, child slot, event, and binding |
| [Formula reference](reference/formulas.md) | Every registered formula function and its method form |
| [AnanaScript grammar](grammar/ananascript.ebnf) | Closed grammar with lexical rules in the specification |
| [Formula grammar](grammar/formulas.ebnf) | Closed expression grammar for the separate formula dialect |
| [Examples and conformance](examples/README.md) | Small executable examples and expected results |

The prose describes accepted current behavior. A catalogue declaration describes an API contract, not proof that an external host implements it. Host-specific permissions, scheduling, rendering, and storage policies are identified as host behavior. Historical Forma and AnanaScript 1 drafts do not define this version.

## Maintain the reference

From the repository root, after `bun install`:

```sh
bun run --cwd packages/spec generate
bun run --cwd packages/spec check
```

`generate` writes only `packages/spec/reference/*.md`. It reads the checked-in shared language snapshot, not an installed app or network service. `check` checks reference drift, closed grammar symbols, local Markdown file links, and the conformance examples against the real parser/analyzer/interpreter. It does not start a server or contact a broker.

All material in this workspace is MIT licensed. See [provenance](PROVENANCE.md) and the [repository license](../../LICENSE).
