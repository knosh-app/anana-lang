# AnanaScript 2 specification

[Index](README.md) · [Grammar](grammar/ananascript.ebnf) · [Modules](reference/modules.md) · [Scenes](scenes.md) · [Execution](execution.md)

## 1. Program and source model

AnanaScript is an interpreted, non-JavaScript language. Parsing produces inert, source-located data. No authored JavaScript, imports from the machine, HTML, or CSS executes through this grammar.

A program contains declarations and an ordered top-level statement sequence. An embedder either runs that sequence or selects a named action or automation entry. Scene declarations are executed by a Scene session host. A source input is one string or a source set:

```json
{"entry":"main.ana","files":{"main.ana":"let helpers = @import(\"./helpers.ana\")\nhelpers.answer()","helpers.ana":"export module Helpers { action answer(): Number { 42 } }"}}
```

A string is the source set `{ entry: "main.ana", files: { "main.ana": source } }`. A set has 1–64 files, at most 100,000 UTF-16 code units per file, and at most 1,048,576 UTF-8 bytes in total. Every file is parsed. The entry must name a present file. Source positions are zero-based UTF-16 offsets with an exclusive end; diagnostics add one-based line and column and a source path.

Paths are exact-case, well-formed Unicode, relative, slash-separated, and at most 1,024 code units. They reject absolute paths, backslashes, colons, C0/C1 controls, empty final paths, and root escape. File-map keys must already be canonical: no empty, `.` or `..` segments. Import resolution can normalize `.` and `..` while remaining inside the set. Source paths are not NFC-normalized. This differs from [private data-file paths](execution.md).

## 2. Lexical rules

Identifiers match `[A-Za-z_][A-Za-z0-9_]*` and are case-sensitive. Keywords are interpreted in context. `component`, `state`, `load`, `view`, `bind`, `accepts`, and `children` can be ordinary identifiers outside their declaration contexts. The shared `scriptKeywords` list is highlighting vocabulary, not a blanket prohibition on identifier spelling. Names and member access must not expose `__proto__`, `prototype`, or `constructor`.

Spaces, horizontal tabs, and carriage returns are trivia. `//` comments end at a newline. `/* ... */` comments are non-nesting. A newline can end a statement; an explicit `;` also separates statements.

The lexer inserts a separator at a newline outside parentheses and square brackets when the previous token can end a value and the next token does not continue it. Inside parentheses or square brackets, including nested record literals, type fields, and lambda blocks, newlines are not separators: use commas between fields and `;` or explicit structure between statements. Value-ending tokens include identifiers other than incomplete statement/operator words, literals, references, markup ends, and `)`, `]`, `}`. A leading `.`, `?.`, `??`, `and`, `or`, `else`, `catch`, `on`, `where`, `with`, or `in` continues the previous line. Put arithmetic operators at the end of the continued line or use parentheses. A block's opening `{` must be on the header's line for action/control/component/hook/view blocks. A bare `return` ends at its newline where separator insertion is enabled. The parser diagnoses a later statement after an unconditional return.

### Numbers and times

Number tokens use decimal digits, optional separators between digits, an optional fraction, and an optional decimal exponent. Examples: `12`, `1_000`, `12.50`, `1e3`, `2.5e-2`. A sign is an operator, not part of the token. No hexadecimal, binary, `NaN`, or `Infinity` literal exists. The lexer also recognizes leading-dot numeric tokens; the baseline decimal constructor requires a leading digit, so use `0.5` rather than `.5`. Numeric source spelling is preserved until exact-decimal construction.

`09:30` is a Time token where an operand begins. It represents a real 24-hour time, not division or a label. A typed Time boundary also accepts `"09:30:45"`. Seconds are not part of the unquoted time-token grammar.

### Text

Single and double quotes both delimit Text. Standard decoded escapes are `\"`, `\'`, `\\`, `\/`, `\b`, `\f`, `\n`, `\r`, and `\t`. The baseline script decoder does not implement Formula-style `\uXXXX`; unrecognized escape sequences retain their backslash. A physical newline ends scanning outside interpolation; use `\n` in authored text.

`"Hello {name}"` interpolates expressions. `{{` and `}}` produce literal braces. Interpolation always produces Text, including `"{1}"` and `"{1}{2}"` (respectively `"1"` and `"12"`). Embedded expressions use normal language scope. The baseline template parser leaves an unparseable brace segment as literal text rather than treating it as executable code. Use doubled braces for deliberate literal braces.

Markup has separate tag/text modes; see [Scenes](scenes.md). `$workspace.page.field` references use the [shared reference syntax](formulas.md#5-workspace-and-input-data), not string interpolation.

## 3. Values and expressions

The literals are Number, Text, Time, `true`, `false`, and `empty`. `empty` is the absence value, transported as JSON null. Unit is a distinct value returned by effect-only operations. Lists use `[a, b]`. Records use `{ name: value, count: 2 }`; field names are identifiers, separated by commas, explicit semicolons, or inserted newline separators. Inside parentheses or square brackets, use commas or explicit semicolons between record/type fields; newlines do not separate them. Records do not use JavaScript shorthand or spreads. Trailing commas are accepted in script lists, arguments, parameters, and records.

Member operations are `value.field`, `value?.field`, and `value[key]`. A key is Text or an exact integer. Missing record fields and absent list indices yield empty. Lists are zero-indexed; negative indices do not wrap. `.length` reads the list length or Text UTF-16 length. Script Text bracket indexing is not a character-extraction API. Optional access returns empty for an empty receiver; ordinary missing-member reads also return empty in this baseline. Type analysis can diagnose a field missing from a known shape before execution.

### Precedence, tightest first

| Level | Operators/forms | Association |
| --- | --- | --- |
| 1 | member, index, call | left |
| 2 | unary `+`, `-` | right |
| 3 | `*`, `/`, `%` | left |
| 4 | `+`, `-` | left |
| 5 | `??` | left, lazy right operand |
| 6 | `==`, `!=`, `<`, `<=`, `>`, `>=`, `is [not] empty`, `is [not] set`, `is [not] Type` | one comparison; chains are diagnosed |
| 7 | `not` | right; includes a following comparison |
| 8 | `and` | left, short-circuit |
| 9 | `or` | left, short-circuit |

Thus `not a == b` means `not (a == b)`. `a ?? b == c` compares `(a ?? b)` with `c`. Parentheses override precedence. `=`, `=>`, type `|`, and markup delimiters are not binary expression operators. Script source has no exponentiation operator even though internal value helpers support powers. `&&`, `||`, `!`, `===`, `!==`, the ternary `?:`, and pipelines are not current script syntax. Do not copy Formula operator syntax into a script.

`and`, `or`, `not`, and conditional tests require Boolean values in valid typed programs. `and` and `or` evaluate only the needed operand. `??` evaluates its right operand only if the left is empty by the test below.

`is empty` recognizes absent values, `""`, `[]`, and untagged `{}`. Zero, false, Unit, and tagged semantic values are set. `is set` is the inverse. This is intentionally different from Formula `empty(0)` and `empty(false)`. An `is Type` runtime test compares the runtime kind; it is not recursive schema validation and does not expand arbitrary user aliases into structural predicates. Use typed boundaries to validate shapes.

`+` concatenates display text if either operand is Text. Otherwise arithmetic uses compatible numeric/date/duration operations. List arithmetic broadcasts a scalar over a list; two lists must align at each level. Two lists compared with `==` use structural equality; list-versus-scalar comparison broadcasts. Record equality uses own-data structural equality. Access never invokes JavaScript prototype members or getters.

## 4. Types and numeric semantics

Intrinsic annotation names include `Any`, `Unknown`, `Never`, `Unit`, `Empty`, `Boolean`, `Number`, `Text`, `Money`, `Percent`, `Date`, `DateTime`, `Time`, `Duration`, `Email`, `URL`, `PhoneNumber`, `TimeZone`, `List`, `Record`, `Optional`, `Union`, `Literal`, `Action`, `Result`, `Schema`, `View`, `Load`, `Job`, `Binding`, and `Document`. This vocabulary does not make constructors ambient. Import constructors from `std.data` and native host types from `core.types`.

```anana
let { Money } = @import("std.data")
let { DocumentRef } = @import("core.types")
type Status = "Open" | "Done"
type Item { title: Text, amount: Money, status: Status, page: DocumentRef? }
action total(items: List<Item>): Money { items.sum(.amount) }
let item = Item { title: "Paper", amount: 12.50, status: "Open", page: empty }
```

Annotations support `T?`, `List<T>`, `Record<T>` (each record value has type T), structural `{ field: T }`, `A | B`, literal Text/Number/Boolean choices, parentheses, and `(Input, Input) => Result`. `T?` means T or absent, not “any empty collection.” `type Name { fields }` defines a record shape; `type Name = T` defines an alias. Type declarations are not general user-defined generic functions. Shape validation requires nonoptional fields, validates known fields, and retains additional fields. Native optional fields can stay absent. User record optional omissions become empty. Field default syntax is parsed, but runtime record-shape coercion does not apply those defaults; supply required fields explicitly.

Static analysis resolves known types, aliases, lists, unions, action inputs/results, and schema-backed host outputs. Unknown external data can remain Any. At execution boundaries, coercion validates dynamic values, action defaults, explicit returns, implicit results, and schema payloads. Runtime Number/Money boundaries can convert decimal text; ordinary arithmetic does not implicitly convert Text into numbers. `Result<T>` currently validates as T; it does not introduce an authored success/error wrapper. Failures use the control model in [Execution](execution.md).

Alias cycles fail. Recursive record shapes can refer to themselves through fields; recursive value validation remains bounded by the value-depth limit. This does not permit recursive actions.

### Number

Number arithmetic is exact decimal arithmetic with at most 34 coefficient digits and 18 decimal places. Excess fractional precision rounds half to even. Arithmetic overflow and division/remainder by zero fail. Number literals keep their spelling until construction; large integers do not first round through a JavaScript number. At an external JSON boundary, a Number becomes a plain finite number only if converting it and printing it preserves the exact decimal spelling; otherwise its exact tag remains.

### Money and Percent

Money stores an exact amount with no currency. It rounds half away from zero to two decimal places when displayed, written to the host, or explicitly money-rounded. Typed money inputs retain sub-cent precision internally. A numeric source literal can become Money in a Money boundary or alongside Money in additive/remainder/comparison contexts. A Number variable must be converted with imported `Money(amount)` for those operations.

- Money +/− Money → Money.
- Money × Number and Money ÷ Number → Money.
- Money ÷ Money → Number.
- Money × Money and Number ÷ Money fail.
- `20.percent` stores 20 percentage points; multiplication uses a ratio of 0.2.
- Money + Percent fails. Express a price increase as `price + price * 20.percent`.
- Percent +/− Percent is supported; Percent × Percent remains Percent. Other compatible percentage multiplication/division applies percentage ratios.

The explicit `std.math.round(Number)` rounds to an integer, half away from zero. The receiver `number.round()` and `number.round` keep a Number unchanged in this baseline. Money receiver rounding uses two decimal places. `std.math.sum/min/max` take one homogeneous list of Numbers or Money; `sum([])` is Number zero, while min/max of an empty list fail.

`Integer`, `Decimal`, and `Percentage` constructors remain exports, but `Integer` and `Decimal` annotations are diagnosed in favor of `Number`. `Percentage` annotations normalize to `Percent`. `String` is diagnosed in favor of `Text`.

The imported `Text(value)` constructor preserves Text, uses string conversion for scalar values, and JSON-encodes object values (including semantic tags). Interpolation uses display conversion instead: Number/Percent show their decimal value, Money shows its rounded amount, Time/Date/DateTime show their value, Duration shows amount plus unit, and empty shows no text. Do not assume `Text(semanticValue)` and `"{semanticValue}"` have identical output.

### Dates, time, and durations

`Date("2026-12-15")` requires a real ISO calendar date. `DateTime` requires an ISO timestamp with an explicit Z/offset and normalizes to UTC. Time values validate HH:mm or HH:mm:ss in the 24-hour range. `date.at(09:30)` combines a date and minute-resolution time in UTC. The baseline `.at` implementation uses midnight for a seconds-bearing Time value; use a minute-resolution literal with `.at`.

Elapsed suffixes are `millisecond(s)`, `second(s)`, `minute(s)`, and `hour(s)`. Calendar suffixes are `day(s)`, `week(s)`, `month(s)`, `year(s)`, `business_day(s)`, and `workday(s)` (business-day aliases). Elapsed quantities can be fractional; calendar quantities must be safe whole integers. Scaling preserves the duration kind and validates the resulting quantity.

Date ± calendar Duration yields Date; Date has no elapsed time. DateTime ± Duration uses UTC arithmetic. Month/year changes clamp to the final valid day. Date − Date yields calendar days; subtraction involving DateTime yields elapsed milliseconds. Calendar and elapsed durations cannot be mixed. Business-day arithmetic requires a versioned host calendar and is not ordinary pure date arithmetic. Same-unit durations combine with +/−; differing elapsed units are converted for +/− or a ratio. The scheduler's timezone/DST policy is separate from UTC value arithmetic.

## 5. Bindings, blocks, and actions

`let name[: Type] = expression` creates a mutable lexical binding. Reassignment uses `name = expression` or a writable record/list place. Assignment is a statement with no expression value. `let { exported, original: local } = module` binds named members and diagnoses unknown exports. There is no `const`, `var`, increment operator, or destructuring rest pattern.

A block establishes scope and returns its final step's result. An empty block produces empty. A local binding is not visible outside its block. Assignment can update an enclosing mutable binding. Imports and callable values retain lexical identity; a same-named local action is not a built-in host call. Read-only preferences and loads cannot be assigned.

```anana
action adjusted(value: Number, extra: Number = 2): Number {
  let result = value + extra
  if result < 0 { return 0 }
  result
}
```

Action parameters require declared types. They can have defaults. Calls support positional and named arguments; supplied arguments evaluate in source order. Defaults run in the action's scope with earlier parameters available. A missing optional input is empty. Duplicate, unknown, missing required, and excess inputs are diagnosed. A declared result applies to both final-expression and explicit-return paths. `return [value]` exits the current action/lambda, or the run if at run level. Recursive actions/lambdas, including indirect recursion, are rejected; use bounded iteration.

`if condition { ... } else { ... }` chooses one block lazily. `else if` chains conditions. A missing else produces empty when false in the baseline parser/runtime, including expression position. Include else when a nonoptional result must exist.

`for item[, index] in list { ... }` visits items in order. The optional index is zero-based. In the baseline runtime, a non-list receiver produces zero iterations. `repeat count { ... }` takes a finite Number and increments an index from zero while index < count. Use a nonnegative whole count for intentional iteration; the implementation also accepts a fraction (rounding the effective positive iteration count upward) or a negative count (zero iterations). Work budgets still bound the loop. Both loops yield empty. `skip` continues the current loop; `break` exits it. `stop` ends the entire run. Control signals are not ordinary failures and cannot be caught.

Lambdas are `item => expression`, `(item, index) => expression`, or `(item: Type) => { statements }`. Collection callbacks can instead use the nearest current item `.`: `items.filter(.amount > 0).map(.title)`. `.["field"]` uses a computed member; `index` is the callback index. Nested callbacks bind a new item/index. Capture outer values with a named lambda or a local binding. General module lambdas snapshot their local captured bindings while retaining their lexical module; they do not become JavaScript closures or serializable broker data.

Collection `map` produces one output per item, `filter` keeps true predicates, `find` returns the first matching item or empty, `some` returns false for an empty list, `every` returns true for one, and `sum` supports an optional projection. Predicates are Boolean in analyzed code. Sort uses a projected key and keeps equal keys in original order. Baseline keyless `.sort()` returns the receiver order; write `.sort(.)` for natural-key sorting. The [receiver reference](reference/receivers.md) lists the exact script method surface; Formula functions are not additional script methods.

Native receiver methods lower to declared host calls. Document `.read`, `.update`, `.append`, and parent `.add` seed the receiver as target/parent. Read/fetch methods accept `as:` as an alias for the schema parameter. Document `.update` merges named fields that are not canonical update parameters into the properties record. A single record argument to parent `.add` supplies its title (or `"Untitled"`) and other properties. Connection `.post` fixes method to POST and takes path/body. These conveniences preserve the same host permissions, receipt identity, and schema boundaries as explicit imported operations.

## 6. Modules and explicit imports

Only core syntax, primitive annotation vocabulary, receiver methods, duration/percent suffixes, and contextual item syntax are intrinsic. Every built-in function, constructor, host type, component, and context value is imported.

```anana
let std = @import("std")
let { log } = std.io
let core = @import("core")
let { read_document, document: page } = core.documents
let helpers = @import("./lib/helpers.ana")
```

`@import` accepts one quoted literal specifier without interpolation. Accepted built-in specifiers are `std`, `core`, their direct qualified children, and each direct child's bare alias, such as `math`, `documents`, or `ui`. A deeper namespace such as `core.triggers.events` is obtained through members, not an additional import specifier. The [generated reference](reference/modules.md) lists every accepted specifier and member.

Relative imports start with `./` or `../`, resolve against the importing file, and name an exact source-set file. There is no extension inference, package registry lookup, network import, or access to private data files. An imported file must have exactly one top-level `export module Name { ... }`. The imported value contains that module's members directly, with no `.Name` wrapper. Top-level items outside the exported module are private lexical support. Unexported `module Name { ... }` and nested modules provide local namespaces. Module bodies contain let, type, action, automation, component, scene, or nested module declarations.

Each execution has one cached instance of each linked module. Module `let` members are mutable per-execution state. Action and other declaration references are prelinked, so modules can reference each other's callables through an import cycle. Eagerly reading a value before its initializer completes fails with `module_uninitialized`, location, and import-chain information. Import cycles do not permit recursive action execution.

Durable checkpoints retain module state. Interactive Scene sessions retain their runtime module state during that session. Ordinary module bindings do not persist across separate runs/sessions. Scene `state ... with persist` is a separate host-backed facility.

The whole source-set identity includes the entry, all paths, and all bytes. A sleeping run must resume the pinned graph. The engine's deterministic `scriptSourceIdentity` is a source identity, not a cryptographic package-integrity guarantee; extension distribution separately verifies exact package bytes.

## 7. Automations and remaining forms

```anana
let { command } = @import("core.triggers")
let { log } = @import("std.io")
automation report(message: Text = "Ready") on command("Report") {
  log(message)
}
```

An automation declares optional typed inputs, optional `with activation(...)`, a required `on trigger`, an optional pure `where` guard, and a body. The delivered snapshot is named `event`. A false guard stops before the body. `command`, `schedule`, `webhook`, and `events.document/workspace/teamspace.*` are imported trigger descriptors. Trigger configuration and activation are read as inert metadata; calling a trigger is not an ordinary runtime host action. Activation options are named arguments, each supplied once, with static values (literals, imported constructors, or declaration descriptors); the host defines which option names it accepts. The [module reference](reference/modules.md) defines exact trigger parameters.

Activation identity, grants, schedules, event delivery, deduplication, and credential ownership belong to the host. A reference constructor creates an inert handle, never permission. `core.automation.start` requests a durable child through the broker. Scene-only helpers cannot be selected as durable actions or called from automation/top-level durable paths.

`try/catch`, `fail`, `retry`, `wait`, and `async` are specified with their execution restrictions in [Execution](execution.md). Scene, component, state, load, view, hook, markup, event, and binding forms are specified in [Scenes](scenes.md). These linked documents complete this language contract.
