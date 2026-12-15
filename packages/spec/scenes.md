# Scenes, components, and bindings

[Index](README.md) · [Script language](ananascript.md) · [Complete tag reference](reference/scenes.md)

## 1. Scene declaration and lifetime

A Scene is an interactive declaration in the same AnanaScript program. It uses the same expressions, types, module graph, exact values, and interpreter. The host owns session lifetime and rendering. There is no authored DOM, CSS, React component, JavaScript callback, or executable code in a rendered tree.

```anana
let { command } = @import("core.triggers")
let ui = @import("core.ui")
scene Budget on command("Budget") {
  state budget: Money = 5000 with persist
  state spent: Money = 0 with persist
  action reset() { spent = 0 }
  view {
    <ui.Panel title="Budget">
      <ui.Metric label="Remaining" value="{budget - spent}" />
      <ui.MoneyField title="Spent" bind:value={spent} commit="blur" />
      <ui.Actions><ui.Action title="Reset" on:press={reset} /></ui.Actions>
    </ui.Panel>
  }
}
```

Syntax is `scene Name[(typed parameters)] [on trigger] { items }`. Items, kept in source order, are state declarations, loads, actions, local types, hooks, and exactly one `view { ... }`. Scene-level `let` is not a state declaration; put recalculated local values inside the view or an action. Parameters may have defaults. Calling a scene declaration in a scene context makes a SceneRef with name and parameters for navigation; it does not run the scene body as a normal action.

The view must produce one root: List, Grid, Detail, Form, or Panel. A host can place a scene in supported palettes, panels, docks, or other installation surfaces. Placement, session reuse, navigation stack lifetime, worker execution, and UI appearance are host policies. Catalogue validity does not imply a particular placement or pixel layout.

Within the session runtime, `push(SceneRef, on_pop: handler?)` hides the current frame and mounts a new one. `replace(SceneRef)` also unmounts/removes the prior frame. `pop(result?)` unmounts the top frame, invokes its saved return handler with the result, and shows the previous frame. `pop_to_root(result?)` repeats removal to the root. Popping the sole frame and `close()` request host closure. A pushed frame retains independent parameters/state; navigation does not turn the source into a new language program. Stack depth defaults to 16.

## 2. State and derived loads

`state name: Type [= initial] [with persist]` creates a writable typed slot. Its type must be serializable. Required state needs an initializer; omitted optional state starts empty. Initializers must be pure and may read inputs and earlier state. A state change is validated before entering the slot. `with persist` requests a host-managed per-user/workspace/extension slot; persistence is not an implicit property of all mutable values.

Initialization evaluates the pure initializer, then uses a typed persisted value when present, then a typed session-snapshot state value when restoring that slot. A stored value incompatible with the declared type fails validation; it does not silently reset to the initializer. Persistence keys include the scene's lexical identity and state name. Ordinary module bindings remain separate session-local values.

`load name[: Type] = expression [with debounce(duration), cache(duration)]` declares derived read-only data. Its type annotation is the loaded value type, not `Load<T>`. It may perform reads but not writes, irreversible operations, navigation, or durable suspension. Analysis tracks dependencies, including dependencies through helper actions. State changes can cancel/revalidate affected loads. Debounce controls request initiation and cache controls host reuse; the Scene runtime owns cancellation and freshness. A modifier may appear once. Persist takes no argument; debounce/cache each take one Duration. There are at most eight loads and four periodic hooks per scene.

| Load member | Meaning |
| --- | --- |
| `.value` | Optional loaded value |
| `.loading` | Load is in progress |
| `.failed` | Load failed |
| `.error` | Optional problem with `code` and `message` |
| `.status` | `"loading"`, `"reloading"`, `"ready"`, or `"failed"` |
| `.reload()` | Cancel/reload request from a handler |

Use the status and optional value explicitly. Do not treat a load handle as its result. Host draft text and a load's last result are separate from typed mutable state.

`core.context.preferences` is a read-only record supplied from installation configuration. Manifest metadata can declare its fields and optionality for analysis; without metadata its fields are unknown. It is available in defaults, initializers, pure helpers, composites, loads, views, and handlers. Copy a preference to state before binding an editor to it. `core.context.env` contains theme, locale, time_zone, reduced_motion, placement, and viewport dimensions. Import both explicitly.

## 3. Purity and handlers

View bodies and stateless components are pure. Local `let` values in them recalculate. Mutations, navigation, notification, clipboard, and other UI effects belong in handlers. Analysis follows transitive helper calls and defaults rather than judging only the visible call spelling.

Scene hooks are:

```anana
on mount { /* initial handler */ }
on show { /* became visible */ }
on hide { /* became hidden */ }
on every(1.minutes) { /* periodic handler */ }
on unmount { /* constrained cleanup */ }
```

Mount writes are allowed only as declared host effects and are reported for installation review. Unmount permits pure work, state persistence, and logging, not new arbitrary host mutations. The host controls whether/when lifecycle events occur and serializes/cancels session work according to its runtime contract.

`async { ... }` creates a `Job<T>` in a Scene handler/load. `wait for job`, `wait for all jobs`, and `wait for any jobs` wait within the interactive session. A single wait returns its job result; all returns an input-ordered result list; any settles with the first completed job, including failure (it is a race, not “first successful”). All on an empty list returns `[]`; any on an empty list reaches its timeout. Jobs belong to their frame. A supplied `up to duration` caps the wait at the handler timeout; timeout cancels the waited jobs and raises Timeout. Parent cancellation also aborts them. They are hot waits, not durable checkpoints. Durable duration/until waits and retry gaps are rejected in scene execution. Start durable work with imported `core.automation.start`.

Timer/debounce/cache/job-timeout intervals convert milliseconds, seconds, minutes, hours, days, or weeks to fixed milliseconds. They must be a nonnegative safe integer after conversion, at most 2,147,483,647 ms. Months/years/business days are not timer units. A periodic hook must be at least 1,000 ms. These fixed interactive intervals do not acquire the durable scheduler's calendar/DST behavior.

Module-level helpers may serve scenes. A helper that uses jobs, UI effects, scene env, or preferences is scene-only and cannot be reached from a durable automation or top-level run. Ordinary local variables with the same spelling retain lexical meaning.

## 4. Markup

Markup is an expression: `<ui.Panel title="Title">...</ui.Panel>`, `<ui.Separator />`, or `<>...</>`. Qualified names resolve imported catalogue tags or user components. Tags must close with the same authored name. A component name cannot shadow a catalogue root.

Attributes have four forms:

| Form | Meaning |
| --- | --- |
| `title="Hello {name}"` | Normal interpolated script Text |
| `loading={isLoading}` | Expression property |
| `disabled` | Boolean true property |
| `bind:value={statePlace}` / `on:press={handler}` | Writable binding / callable event |

Only `bind:` and `on:` prefixes are supported. There is no property spread. Attribute names and values must match the closed catalogue; unknown properties are rejected. `key={stableId}` is structural identity, separate from ordinary component properties. Mapped elements need stable keys. List/Grid item keys retain authored Text or exact Number identity, distinct from the host's internal tree key.

Text children are allowed only in text slots. `<ui.Text>Hello</ui.Text>` fills Text's `text` property; Markdown fills `source`. Multiline text strips indentation, joins nonempty lines with spaces, and treats doubled braces as literal braces. **`{{name}}` in markup text is literal `{name}`, not interpolation.** For dynamic text use a quoted property such as `<ui.Text text="Hello {name}" />`. A single-brace embedded child is a normal expression, and must produce View, List<View>, or empty. It is not arbitrary scalar text insertion. Nested markup produces child views.

Fragments group siblings without visible output. They do not bypass the parent's allowed-child rules. After composites expand, the host validates a single reachable tree with no duplicate/cyclic/missing children. Root fragments cannot replace a required root surface.

## 5. Writable bindings and events

`bind:value={name}`, `bind:value={record.field}`, or `bind:value={items[index].field}` forwards a writable place rather than its current scalar value. The place must lead to mutable typed state or a forwarded bind parameter. Type compatibility is invariant for the actual writable value; catalogue optional bindings can accept the corresponding nonoptional state. Union and option checks still constrain allowed values. Computed index places are resolved against the render the user saw, so an event is not redirected to a different item by a later list reorder.

Fields retain invalid/incomplete text as host drafts. They do not place a half-parsed Number, Money, date, or URL into typed state. `commit="change"` and `commit="blur"` select the commit behavior. `required`, `error`, `disabled`, and `autofocus` are catalogue properties. Secret text fields mark drafts as sensitive host UI state, not as permission to expose credentials to code.

Events accept action references or lambdas:

```anana
<ui.Action title="Save" on:press={save} />
<ui.Action title="Save row" on:press={() => save(item)} />
<ui.Action title="Clear" on:press={() => { title = "" }} />
```

`on:press={save(item)}` invokes work during view evaluation and is not an event handler. Event arguments are typed by the catalogue (for example a field change supplies the new optional value). Built-in gestures on Action.Open, Action.Push, Action.Copy, Link, PageLink, and Detail.Meta.Link are host-owned. They are not author-overridable `on:press` slots.

Action `concurrency` choices are `drop`, `queue`, and `allow`; the runtime implements concurrent event admission. Press defaults to drop while busy; change/blur defaults to queue. A target queue holds at most 100 events. `confirm` supplies confirmation text. These are explicit per-component contracts, not implicit confirmation for every action. Action.Submit validates the enclosing form before invoking its press handler.

## 6. Stateless composite components

```anana
component Amount(bind value: Money, on saved: () => Unit) {
  <ui.MoneyField title="Amount" bind:value={value} />
  <ui.Actions><ui.Action title="Save" on:press={saved} /></ui.Actions>
}
```

Component names start with an uppercase ASCII letter and contain only identifier characters, not dots. Parameters are ordinary `name: Type`, `bind name: Type`, or `on name: (...) => Unit`. Binding/event parameters cannot have defaults. The implicit children name cannot be redeclared as a parameter. Composite code is stateless and pure. A binding forwards write access; an event forwards a callable. Composite invocation uses ordinary, bind:, and on: markup attributes accordingly. Bindings do not become serializable records.

Caller children are caller-scoped `List<View>` values. The optional `accepts children: List<View<Tag>>` clause narrows the allowed slot at call sites. Named View props are supported. Adjacent trailing element statements in a composite become one fragment. Composite calls cannot form a cycle. They expand before tree validation; they cannot introduce unknown catalogue tags or escape a slot constraint.

View values cannot enter records, persisted state, broker payloads, or automation results. Jobs and callable handles are also not serializable state/broker values. A Scene's inert tree carries callback identities for its session, never live JavaScript callbacks.

## 7. Closed catalogue and limits

The [generated catalogue](reference/scenes.md) lists all roots, nested tags, required and optional props, exact literal choices, allowed children, text slots, events, bindings, and introduction versions. The following validation rules supplement the type table:

- Labels are trimmed, nonempty Text of at most 240 code units. General Text props permit at most 100,000, unless a narrower bound applies.
- Action shortcut: 80; confirmation text: 2,000; Form draft: 240.
- Grid columns: integer 2–8. Progress value: finite 0–1.
- Table columns: 1–12 nonempty labels; rows: at most 200; each row: 1–12 Text cells of at most 2,000 characters, with exactly the column count.
- TextField/TextArea max_length: 1–100,000. NumberField bounds/step must be finite Numbers; the catalogue does not impose an extra positive-step constraint.
- General catalogue lists: at most 10,000 items. Choice enums are closed. Tones and icon names come from the generated table.
- URL, Email, Time, Date, and other semantic props use the shared typed-value validators in addition to their structural shape. URL props must also satisfy the catalogue URL schema.
- Tree: at most 2,000 elements, depth 16, 512 KiB serialized UTF-8. Patch payload: 256 KiB. Structural keys: nonempty strings of at most 2,048 characters.
- Unknown props, events, bindings, child types, unreachable nodes, cycles, and invalid option values are errors.

`core.navigation.replace(SceneRef)` is navigation. `std.regex.replace(text, pattern, replacement)` is pure text replacement. Their shared short spelling does not make them interchangeable. Scene catalogue version and Scene transport protocol version are distinct; protocol remains 1 at this baseline.

The generated reference also includes the complete default `sceneLimits` table from the session protocol. These are embedding/runtime defaults, separately enforced from source syntax: view/slice work, timeouts, per-minute work/calls, concurrency, transfers, jobs/loads/timers, tree/patch/snapshot sizes, persisted slot/total bytes, cache bytes, navigation depth, and lifecycle timing. In particular persistent state has a 64 KiB slot limit and 256 KiB combined payload limit; this is not the 8 MiB private-file quota. Persist requests require host acknowledgement. An unacknowledged or failed write must not be reported as durable storage success.
