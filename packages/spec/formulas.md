# Anana Formulas specification

[Index](README.md) · [Grammar](grammar/formulas.ebnf) · [Complete function reference](reference/formulas.md)

## 1. Scope and dialect

A formula is one pure expression evaluated against a caller-supplied snapshot. It can calculate values, transform lists, read accessible page/person metadata, and consume preloaded literal API/JSON inputs. It cannot assign properties, perform arbitrary calls, import modules, declare actions, or mutate the workspace. The caller owns data loading and rendering.

| Feature | Anana Formulas | AnanaScript 2 |
| --- | --- | --- |
| Absence | `null` | `empty` |
| Numbers | finite binary64 | exact decimal Number |
| Conditions | truthiness | Boolean |
| Logic | `and/or/not`, also `&&/||/!` | words only |
| Equality | `==/!=`, aliases `===/!==` | `==/!=` |
| Powers | `^`, `**` | no source operator |
| Choice | `if(...)`, `ifs(...)`, ternary | `if { ... } else { ... }` |
| Locals | `let(...)`, `lets(...)` | statements |
| Item callback | `.field`, `.`, `index` | same contextual shorthand or explicit lambda |
| Standard calls | registered names, receiver-first methods | explicit imported names plus intrinsic receivers |
| Text interpolation | none | `{expression}` in quoted text |
| Failure recovery | lazy branches avoid unused errors; no catch | try/catch and declared retry |

These differences are current behavior, not an automatic compatibility conversion. Formula `empty()` is a function, not a literal. The retired built-in `current` variable is not present; use `.`. A host/local binding named current can still be an ordinary explicit variable.

## 2. Lexical rules and grammar

Identifiers are ASCII `[A-Za-z_][A-Za-z0-9_]*`, case-sensitive. Whitespace, `//` line comments, and non-nesting `/* ... */` comments are trivia. Newlines do not separate statements because there is only one expression. Empty source and trailing extra tokens fail.

Literals are `true`, `false`, `null`, finite decimal numbers, and quoted strings. Numbers support a leading or trailing decimal point, optional exponent, and unary sign, but no digit separators, hexadecimal, NaN, or Infinity. A token converts to a finite JavaScript number immediately; precision is binary64. For example `0.1 + 0.2` is `0.30000000000000004`.

Single/double quoted strings support `\"`, `\'`, `\\`, `\/`, `\b`, `\f`, `\n`, `\r`, `\t`, and four-hex-digit `\uXXXX`. Unknown escapes and raw control characters fail. Braces inside strings are literal; formulas do not interpolate.

Arrays use `[expression, ...]`; objects use `{ identifier: expression, "quoted key": expression }`. Object keys can be bare identifier-shaped words or quoted Text. Object trailing commas are accepted; array and call trailing commas are not. Duplicate object keys keep the last evaluated value. No shorthand, spread, lambda, optional-member, null-coalescing, assignment, or block statement exists.

Function calls use a registered identifier with positional arguments. Member access uses `.name` or `[key]`. `receiver.function(args)` means the registered function with the receiver as first argument; it is not dynamic JavaScript property invocation. `api` and `json` explicitly reject method form. Arity is checked when parsing, including unused branches. Unknown function names fail even if that branch would not execute.

`globalThis`, `window`, `document`, `process`, `Math`, `Object`, `Array`, `Function`, `Date`, `JSON`, `Reflect`, `Proxy`, `eval`, `require`, `import`, `this`, `new`, `undefined`, and prototype-related names are forbidden bare variables. Member access rejects `__proto__`, `prototype`, and `constructor`. Only own data properties are read; executable accessors are rejected.

### Precedence, tightest first

| Level | Operators | Association |
| --- | --- | --- |
| 1 | member/index/method | left |
| 2 | powers `^`, `**` with unary `+`, `-`, `not`/`!` | powers right; unary consumes a power expression |
| 3 | `*`, `/`, `%` | left |
| 4 | `+`, `-` | left |
| 5 | `<`, `<=`, `>`, `>=` | left |
| 6 | `==`, `!=`, `===`, `!==` | left |
| 7 | `and`, `&&` | left |
| 8 | `or`, `||` | left |
| 9 | `condition ? yes : no` | right/nested |

`-2 ^ 2` is `-(2 ^ 2)`; `2 ^ 3 ^ 2` is `2 ^ (3 ^ 2)`. Formula `not a == b` parses as `(not a) == b`, unlike AnanaScript. Comparison chains parse as repeated binary operations, not mathematical range tests; use `a < b and b < c`. `and(...)`, `or(...)`, and `not(...)` also exist as registered forms.

## 3. Values, operators, null, and errors

Values are finite numbers, Text, Booleans, null, lists, and own-data records. Rich text/date/page/person values are inert records with semantic fields. Their presence does not allow access beyond the supplied snapshot. Formula date tags use lowercase `date` with start/end; they are not Script Date/DateTime tags.

Truthiness is false for null, false, zero, empty Text, and an empty list. Rich text uses its plain text, and rich date uses its canonical start. Other records, including `{}`, are truthy. `empty(value)` uses the same listed empty scalar/list cases and rich empty Text; it does not make `{}` empty. A list containing null is nonempty.

Arithmetic requires numbers without implicit Text conversion. `+` also concatenates two Text values; mixed Text/Number addition fails. Null arithmetic propagates null. Divide/remainder by zero, nonfinite results, invalid input types, and exceeded limits raise `FormulaError`. `toNumber` is the explicit converter: null/empty Text → 0, Boolean → 0/1, numeric Text → number, rich date → epoch milliseconds. Other conversions must use the documented function.

Arithmetic and ordering broadcast scalars over lists and zip two equal-length lists recursively. Misaligned lists fail. Ordered comparisons require two numbers or two strings; a null on either side returns false. Binary logical operations vectorize when a list is involved, but scalar left operands short-circuit. `and`, `or`, `&&`, `||`, `and()`, and `or()` produce Booleans or lists of Booleans, never an operand value. Unary `not` negates the truthiness of the entire value; it is not an element-by-element list map.

Equality has no coercion. Two lists or records compare structurally. If exactly one equality operand is a list, equality broadcasts against its elements. `equal`/`unequal` always compare whole values structurally. Rich Text/date wrappers can compare to their unwrapped primitive, but two records compare their own complete structures. String operations count UTF-16 code units unless a function states otherwise.

Missing record fields and member access on null yield null. A list or Text supports `.length` and integer indexing; out-of-range and negative bracket indices yield null. `at(list, -1)` differs: it selects from the end. Nonnumeric list members fail unless they are registered methods. A page handle member is resolved through its accessible metadata/schema and can fail for an unavailable field; it is not a generic record fallback.

There is no error-as-null rule. Null, unavailable references, invalid values, and failed API inputs remain distinct. `if`, `ifs`, ternary, and scalar logical short-circuiting avoid evaluating unused expressions. Parsing still validates the entire expression. The caller may show an error or choose a separate product fallback; that policy is not formula evaluation.

## 4. Scope and collection evaluation

`let(name, value, expression)` binds one local. `lets(name, value, ..., expression)` binds left-to-right, making earlier locals visible to later initializers, and returns the final expression. Names are bare identifiers, not quoted strings. Locals shadow outer bindings. The host can supply named top-level `inputs`, such as `answers`; there are no implicit JavaScript globals.

Collection expressions execute in a child scope with `.` as the current item and `index` as a zero-based index. `.price`, `.["Due date"]`, and bare `.` read it. At top level, leading-dot access uses the current page when `pageId` is supplied. Outside an item/current-page scope it fails.

```text
[{price: 5}, {price: 12}].filter(.price > 8).map(.price * 2)
lets(rows, [[1, 2], [3]], rows.map(let(outer, index, .map(. + outer))))
```

Nested callbacks use their nearest item/index. Bind an outer item or index with `let` before entering another callback. Mapping a page handle changes the callback's current page; mapping an ordinary value keeps the enclosing page context for `prop`/`id`.

`map`, `filter`, `find`, `findIndex`, `some`, `every`, and two-argument `sort` evaluate their expression per item. Find/some/every stop when determined. Empty find returns null, findIndex −1, some false, every true. Sort uses stable keys, nulls last, and comparable scalar keys. A plain one-argument sort copies/sorts the list with nulls last.

The legacy global `filter(values, mask)` remains supported if its second expression does not depend on item/index/implicit page calls. A scalar mask keeps all/no items by truthiness; a Boolean list must align exactly and keeps matching positions. The method `.filter(predicate)` always uses item scope. This distinction preserves chart-generated aligned masks. Filtering and slicing a database column preserve column provenance; ordinary arrays do not acquire it. `contains(column, value)` therefore returns an aligned mask, while `contains(ordinaryList, value)` returns one membership Boolean. `includes(list, value)` always returns one Boolean.

## 5. Workspace and input data

Reference forms:

```text
$workspace.databaseId
$workspace.databaseId.Amount
$workspace.databaseId["Due date"]
$workspace.pageId.title
$workspace.pageId["title"]
```

Workspace/page segments use letters, digits, underscores, and hyphens. Dot fields are ASCII identifiers; bracket reference fields use JSON double-quoted Text. `$workspace` is the portable current-workspace alias. The current workspace ID or slug is also accepted; another workspace fails. IDs, not page titles, identify pages. A following method call is parsed as a method on the root rather than as a field reference.

A page root returns an inert page handle. A database root returns its active child page handles, in supplied metadata order. A page field returns one value. A database field returns an aligned column in the same record order, retaining null cells. No per-field sort or drop-null step can change alignment.

Reserved dot metadata is `title`, `id`, `created_at`, `updated_at`, `created_by`, `updated_by`. Brackets select a custom property even when it has a reserved name. Property lookup prefers exact stable ID, then unique case-sensitive name. Duplicate names are ambiguous and fail. Child database records use the parent database schema.

`prop("Field")` reads the current page; `prop(page, "Field")` reads an explicit page. It prefers a custom property ID/name, then supported built-in display aliases such as Title, Name, ID, Created time/Created Time/Created at, Last edited time/Updated at, Created By/Created by, Edited By/Last edited by. `id()` requires a current page; `id(page)` validates that handle. `.field` uses the same active page resolution when the current item is a page handle.

The resolver excludes pages outside the current workspace and pages with archived, deleted, hidden-removal, or cyclic ancestry. The caller must supply only accessible metadata; the pure resolver does not fetch or authorize a larger graph. Missing/unavailable roots fail. Relations include only active supplied targets. Person values can retain an ID with blank name/null email if the supplied person summary is missing. `name`/`email` re-resolve through the supplied people data.

Property values preserve numbers, Booleans, Text, lists, and null. Select/status/multiselect IDs become option names; stale unknown option IDs fail. Empty select values become null. Dates become `{ $type: "date", start }`; empty native date Text is null. Person properties become lists of person handles; relation properties become lists of page handles. Missing ordinary fields stay null. Property errors are not silently deleted from database columns.

`canonicalizeFormula` validates all references, including unused branches, and rewrites property names to stable IDs where statically resolvable. Evaluation alone resolves a reference when consumed. Canonicalization is a save-time operation, not a side effect of every evaluation.

### Literal external inputs

`api("https://...", "jq selector"?)` and `json("literal JSON", "jq selector"?)` require literal strings. The selector defaults to `.`. No computed URL, workspace-derived URL, or method receiver is accepted. `formulaAPIRequests` collects every distinct literal request across all branches before evaluation. The caller loads/selects the data separately and passes apiValues/apiErrors maps keyed by canonical request key.

URLs are complete HTTPS URLs without embedded credentials; normalization removes fragments/default ports. Request identity combines normalized URL and exact selector text. JSON identity combines exact serialized input and selector. At evaluation, a cached error is raised only when consumed; a missing entry reports “data is not loaded.” No network request occurs inside `evaluateFormula`.

jq output is a stream: zero outputs → `[]`; one → that value; multiple → list. Loaded values are copied as bounded inert JSON, rejecting functions, undefined, custom prototypes, getters, and nonfinite numbers. Selector execution and network controls are caller responsibilities. A jq string is not a second formula or arbitrary JavaScript expression.

## 6. Complete standard library

The [generated reference](reference/formulas.md) lists every registered name, signature, accepted total arity, description, example, and receiver-first rule. Groups include lazy/context forms; Text/rich Text; regex; numeric/aggregate; dates; lists; and api/json/chart helpers. The registry is closed. Method spelling does not add unlisted JavaScript methods.

Important library-wide rules:

- Numeric aggregates flatten nested lists and ignore null. `sum` of no numbers is 0; min/max/mean/average/median without a number fail. `count` counts non-null items, including false, zero, and blank Text; it is not a numeric aggregate or recursive flatten.
- Formula `round` accepts decimal places −12 through 12 and uses JavaScript half-toward-positive-infinity rounding. `round(-1.5)` is −1. This differs from Script math rounding. Unary/binary math helpers vectorize and preserve nulls; domain failures cannot produce NaN/Infinity.
- List `concat` and `flat` flatten one level, not all levels. `unique` preserves first occurrences using structural equality. `slice` clamps and supports negative bounds. `substring` clamps negatives to zero and returns empty if end ≤ start.
- Text styles are b/u/i/c/s plus gray, brown, orange, yellow, green, blue, purple, pink, red and each `_background`. Rich Text is inert `{ $type: "text", text, styles?, href? }`. `unstyle` preserves hyperlinks.
- `link` permits http/https/mailto/tel, local single-slash paths, and fragments, without credentials, controls, or backslashes. It performs no fetch. Rendering/sanitization is a host concern.
- `format` uses English/UTC dates, comma-separated list values, empty Text for null, person name, page ID, and compact JSON for other records. `formatNumber` uses en-US, decimal/number/commas, percent/%, or a three-letter currency; optional fractional digits 0–20.
- Regex calls use bounded case-sensitive, non-Unicode ECMAScript regular expressions, internally with the global flag, not `/pattern/flags` literals. Pattern limit is 4,000. `match` returns all full matches; capture groups are not extra list entries. `replace` changes the first match; `replaceAll` changes every match. Replacement supports numbered captures, named `$<name>` captures, `$&` (match), `$$` (dollar), dollar-backtick (prefix), and dollar-apostrophe (suffix). Zero-width matches advance by one UTF-16 code unit. Worker CPU bounds remain necessary for native regex evaluation.
- `series` takes aligned labels/values and optional series name; null values omit rows. `group` takes aligned lists and sum/average/mean/median/min/max/count; groups preserve first-seen label order. `countBy` counts labels. Null/blank formatted labels become `Empty`.

### Date details and format tokens

Dates validate real ISO dates or timezone-qualified timestamps, including HH:mmZ timestamps. Computation normalizes timestamps to UTC and accepts years 0000–9999. Date amounts must be whole integers. Units are years, quarters, months, weeks, days, hours, minutes. Month/year shifts clamp to the final valid day. Fixed units use elapsed UTC milliseconds. DateBetween returns whole first-minus-second units truncated toward zero, with complete calendar-month handling for month-based units. FromTimestamp drops seconds/milliseconds by flooring to a minute.

`now()` and `today()` share one instant per evaluation. `parseDate`, `dateRange`, `dateStart`, `dateEnd`, and date arithmetic return inert date tags. Ranges require end ≥ start. Formatting and operators use the start unless an end-specific function is called. `dateOnly` returns UTC YYYY-MM-DD Text, maps lists, and preserves null.

`formatDate` uses longest-token matching and deterministic English/UTC. `[literal]`, single/double quoted literal spans, and backslash-escaped next characters avoid token interpretation. Unclosed literal spans fail. All supported tokens:

| Category | Tokens |
| --- | --- |
| Year / ISO week-year | Y YY YYYY / gggg GGGG |
| Quarter | Q Qo |
| Month | M Mo MM MMM MMMM |
| Day of month/year | D Do DD / DDD DDDD |
| Weekday | d dd ddd dddd E e |
| ISO week | w ww wo W WW Wo |
| Hour | H HH h hh k kk |
| Minute/second/fraction | m mm s ss S SS SSS |
| Meridiem | A a |
| Unix seconds/milliseconds | X x |
| UTC zone text | Z ZZ z zz |
| English date/time presets | LT LTS L LL LLL LLLL l ll lll llll |

`d/e` use Sunday 0; E uses Monday 1 through Sunday 7. The `day()` function also uses Monday 1–Sunday 7. H is 0–23, h is 1–12, and k is 1–24 with midnight 24. Zone tokens output UTC constants, not the host's local timezone.

## 7. Limits and embedding contract

| Resource | Limit |
| --- | ---: |
| Formula source UTF-16 code units | 256,000 |
| Expression nodes | 8,192 |
| Expression/value nesting | 64 |
| List items | 10,000 |
| Evaluation work | 500,000 |
| One Text value | 100,000 |
| Cumulative Text work | 2,000,000 |
| Distinct API inputs | 4 |
| Total constant API/JSON inputs | 8 |
| URL characters | 2,000 |
| jq selector characters | 4,000 |
| Literal serialized JSON characters | 90,000 |

One budget spans reference resolution, callbacks, all operations, and expanded final output. Shared in-memory values do not evade final output measurement. Errors carry an optional zero-based source position; nested operations add a location when absent. Results and caches are scoped to one evaluation. The host supplies workspace/pages, optional pageId/people, inputs, preloaded values/errors, and appropriate worker isolation. Formula source does not obtain credentials, filesystem access, arbitrary modules, or mutable application objects.
