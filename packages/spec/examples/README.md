# Specification examples

All examples are MIT licensed: Copyright (c) 2026 Knosh and Anana contributors.

Run the examples with the other specification checks:

```sh
bun run --cwd packages/spec check
```

| Fixture | Behavior and expected observation |
| --- | --- |
| [values.ana](values.ana) | Exact 0.1 + 0.2, large integer precision, Money half-away rounding, interpolation, and empty/set distinctions |
| [control.ana](control.ana) | Typed action defaults/results, ordered loops, skip/break, mutation, and catchable Assertion |
| [data.ana](data.ana) | Dynamic exact JSON, regular expression captures, and month-end date arithmetic |
| [modules/main.ana](modules/main.ana) with [counter.ana](modules/counter.ana) | Relative source set, private lexical capture, cached mutable module state, and an aliased callable |
| [budget.ana](budget.ana) | Imported UI, persisted Money state, composite binding, event action, and a valid Panel root; statically analyzed, not rendered |
| [formulas.json](formulas.json) | Binary64, lazy choice, null propagation, truthiness, vectors, item/index scopes, method/global filter differences, date rounding, and chart rows |

Expected script results are written independently in [the conformance driver](../scripts/conformance.ts). Formula expected results are next to each source expression. The driver also evaluates one accessible database snapshot with ordered values and a missing cell, canonicalizes a property name, consumes a preloaded JSON input, and checks a located division error.

The original engine tests at the [baseline](../PROVENANCE.md) motivated these compact cases. This is a local parser/analyzer/interpreter check, not a new integration suite. No network, live host permissions, storage, app session, or visual rendering is exercised. The source-set corpus remains `.ana`; extension bundle JSON is a different file format.
