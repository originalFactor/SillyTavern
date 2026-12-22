# JS-Slash-Runner integration specification

## 1. Purpose and completion rule

This specification defines the work required to complete the integration of the pinned JS-Slash-Runner (Tavern Helper) package into SillyTavern Headless while keeping authoritative application state and provider work on the server. Browser-dependent source behavior may be executed through an authenticated client WebSocket IPC or represented through a virtual DOM where the source contract is DOM-independent. The absence of a server DOM is not, by itself, grounds to omit behavior.

Authority: JS-Slash-Runner 4.12.2, package pin `39b13a5e797303cb0fc352553988b60be1208653` recorded in `docs/js-slash-runner-native-compatibility.md`. That compatibility inventory remains the source of current implementation facts and historical decisions; this document defines the completion target, not a claim that it is already met.

Completion requires all 196 source Helper export spellings and every relevant source Slash command/export to be classified and implemented or explicitly proven inapplicable to the supported Headless product. A spelling being callable, a broad test passing, or a feature flag being present is not proof. Each source contract must have an evidence link to source, implementation and a consumer-visible test. No incomplete family may be advertised as fully supported. `toolCalling` and other broad capability flags remain false until their complete lifecycle is proven.

## 2. Runtime and ownership model

### 2.1 Server authority

The backend remains the authority for:

- account/session identity, selected character/group/chat and owner lifecycle;
- persistent settings, presets, macros, variables, lorebooks, cards, chats and attachments;
- source compatibility evaluation that can run without browser state;
- provider connections, credentials, dispatch, generation journals, tool authorization and transcript commits;
- consent, exact-code grants, revisions, cancellation, idempotency receipts and recovery.

Browser IPC is an executor for user-visible browser facts and actions, not an alternate state authority. The server must never accept an unreviewed browser snapshot as durable state. Browser operations return observations/receipts; the server validates owner, selection, revision and expected operation before publishing state.

### 2.2 Browser IPC

Use the existing authenticated extension WebSocket path as the transport baseline (`src/headless/extension-websocket.ts`); extend it with a versioned, typed operation catalog rather than arbitrary path, script or DOM RPC. Existing framing, capability authentication, message bounds, sequencing, deadlines, cancellation and connection teardown remain mandatory. The client must authenticate without putting capabilities in URLs or logs. Browser-origin protections are preserved; the browser extension's authenticated first-frame handshake is distinct from the native `/compat/ws` endpoint.

Every request carries an operation ID, monotonically increasing sequence, owner/execution identity, grant revision, selected conversation identity where relevant, deadline and bounded payload. Mutations additionally carry expected revisions and a single-use receipt key. The server rejects replay, stale owner/selection, wrong capability, oversized payload, unknown operation and late result. Disconnect, navigation, tab replacement, script retirement or grant revocation aborts pending operations. Timeout/connection loss after a mutation yields an explicit unknown outcome; it is never silently retried. Reads may be repeated only when their semantics are demonstrably observation-only.

The browser client exposes only narrow primitives: inspect a mounted source surface; locate/validate canonical row and composer identities; perform explicitly granted input/focus/selection actions; mount or update approved message presentation; show source dialogs/toasts/menus; emit or await source lifecycle events; and report immutable observations/receipts. No arbitrary `eval`, unrestricted selector query, raw socket, account cookie, provider secret, or generic DOM mutation endpoint.

### 2.3 Virtual DOM and real DOM

Use a virtual DOM for deterministic source-compatible tree construction, parsing, serialization and tests when the contract only depends on structure. Use a real browser executor through IPC for behavior that depends on actual layout, focus, selection, iframe realm, event bubbling, jQuery identity, media playback, clipboard, file picker, source SPA lifecycle or mounted row identity. A virtual DOM cannot claim equivalence for these browser-observable contracts. Both paths must implement the same typed semantic operations where possible; tests must state which environment proves each behavior.

### 2.4 Script realm separation

Preserve the three distinct modes: native server script VM, approved source-browser realm, and legacy client-owned execution. They remain mutually exclusive where the current runtime requires it. The server is the authority for source data and generation; browser code is a least-privilege adapter. Calls from retired realms, detached callbacks and stale approvals must reject. Never make a server script appear to own a browser jQuery/window object when it does not.

## 3. Functional requirements

### 3.1 Exhaustive API and command coverage

1. Reconcile the 196 source Helper export spellings in the pinned reference's `src/function/index.ts` and family modules with `docs/js-slash-runner-native-compatibility.md` and implementation exports.
2. Record, for each spelling/alias, source file and signature, supported execution mode(s), exact return/error behavior, permissions, state effects, owner/cancellation behavior, implementation symbol and focused test. Include aliases and nested members, not just top-level names.
3. Inventory source Slash commands, aliases, parameters, macro/argument expansion, pipe behavior, callbacks, cancellation, source events and persistence effects. Test exact commands at the source-pinned version.
4. For every deliberate exclusion, give a product-level reason and an explicit API result (unsupported/permission/error) rather than silently returning a substitute. Remove stale exclusions once implemented.

### 3.2 Data/resource and lifecycle contracts

Complete the source-compatible behavior for chat/message, characters, groups, personas, presets, prompt settings, World Info, Regex, macros, extension/settings, files/attachments/Data Bank, gallery, audio, token/model/context and utility families. Preserve current revision checks, no-follow file access, payload bounds, opaque fields, grants, cancellation fencing, durable owner identity and no-replay behavior. The spec does not authorize weakening those invariants for parity.

All awaited operations recheck owner, selection and relevant revision after each asynchronous boundary and before publication. A listener failure after a durable write reports the committed/unknown state accurately; it never pretends rollback. Read-only projections cannot mutate state. Repeated mutation receipts are idempotent only when exact operation identity and bytes match.

### 3.3 Prompt Manager and preset lifecycle

Implement source-compatible named preset list/read/default/select/save/save-as/update/rename/delete/template behavior for supported source managers, including source callbacks, IDs, ordering, migrations, per-field control effects and UI lifecycle. Server writes remain revision-checked and credential-redacted. Incoming selection callbacks run in source order; source browser controls update only after confirmed application. Preserve explicit connection-change consent. Complete prompt editor interaction via browser IPC or a structurally faithful virtualized model plus real-browser verification for actual controls. Do not claim full preset compatibility while any supported format, callback order, editor operation or save/load edge is missing.

### 3.4 Slash command library

Implement the complete pinned catalog and exact parameter/alias/pipe semantics in native and approved-browser contexts wherever the product exposes that context. UI commands must use narrow IPC primitives and clear capability requirements. Generation commands route through existing durable generation admissions and fresh user consent; never dispatch provider work directly from an untrusted browser callback. Tool calls remain a separate authorization/execution lifecycle. Every command must preserve source cancellation and async/detached behavior or reject explicitly before side effects.

### 3.5 DOM, message rendering and browser interactions

Provide real browser IPC for source iframe and parent-page contracts that require browser identity: message iframe context, jQuery-backed displayed-message lookup, initial display and redraw hooks, formatting/highlighting/DOMPurify, row/media updates, stream publication, swipe/checkpoint controls, composer and keyboard behavior, dialogs, loaders, clipboard, audio/player and gallery interactions. Use virtual DOM for sanitizable HTML construction and deterministic projection only. Keep safe server-rendered display as a distinct surface and do not represent it as source DOM parity.

Each mutation to mounted UI is bound to inspected canonical node/row and a surface epoch. Before applying and after awaiting source events, verify tab/document/row identity and operation owner. On replacement, preserve existing DOM when preparation fails; no stale operation may target a replacement conversation. Saved transcript mutation and browser rendering remain separate phases with explicit commit and presentation receipts.

Author's Note initialization is an explicit browser/UI contract, not equivalent to prompt assembly. The pinned upstream `initAuthorsNote()` binds input/change handlers for the chat note, character/default notes, depth/frequency/role/position controls and popup controls; registers `/note`, `/note-depth` (`/depth`), `/note-frequency` (`/freq`, `/note-freq`), `/note-position` (`/pos`, `/note-pos`) and `/note-role`; attaches `CHAT_CHANGED`; and registers three note macros. The existing Headless command/macro runtimes already own their server-side commands and macros. Browser completion must therefore initialize only the missing client editor/event behavior through owner-bound IPC (or a client-owned equivalent), must not register duplicate global commands/macros, and must be idempotent per actual surface epoch. Tests must cover UI event order, chat/owner replacement, repeated initialization, macro/command registration count and note save revisions. `initAuthorsNote()` must not be implemented as a no-op or by replaying the upstream global initializer into an unrelated iframe.

### 3.6 Attachments and media

Complete supported source conversion and lifecycle coverage for composer, message, Data Bank and gallery flows: MIME selection and first-match converter order, file approval, bounded conversion, filename/hash semantics, upload/link receipts, cancellation, rendering, audio/video/player controls and cleanup. Never fall back to uploading raw bytes after failed conversion. Do not claim full support for a format without a converter and end-to-end tests. Maintain no-auto-retry behavior when file upload and chat linking cannot be atomic.

### 3.7 ToolManager and provider calls

Complete source registration, filters, schema/catalog ordering, optional callback behavior, invocation/round recursion, UI notifications, provider proposal parsing, user approval, durable claim, execution, ordered result receipt, follow-up prompts, cancellation/recovery and all supported provider formats. A catalog is not authorization. A browser callback cannot execute a tool merely by returning a definition. Keep `features.toolCalling` false until all source execution paths and client authorization flows pass the contract suite.

### 3.8 Error and security behavior

- Redact provider credentials, account capabilities, cookies and custom secret headers from IPC, logs, settings snapshots and errors.
- No open redirect, request replay or unbounded browser/server queues.
- Use strict allowlists and structured messages; validate every operation and every result.
- Bind write authority to current owner, source code approval, capability grant, target identity, catalog/revision and single-use operation ID.
- Disconnect/retirement aborts pending effects. Late ACKs cannot mutate a replacement owner.
- Unknown outcomes remain observable and require exact inspection/acknowledgement; do not retry billable or non-atomic writes.
- Native API and capability documentation, OpenAPI, browser bridge contract, tests and client implementation change together.

## 4. Coverage and evidence artifacts

Maintain a machine-readable or tabular parity matrix (may be generated) with one row per exported spelling and one row per Slash command. Required columns: source pin/path/signature; contract; mode (native/browser/virtual DOM); status; permission; side effects; failure/replay semantics; implementation path; focused test; end-to-end proof; remaining limitation. No blank status or evidence is allowed at completion.

Required test layers:

1. Source-contract tests for return values, argument coercion, ordering, aliases and errors.
2. Native unit/behavior tests for state/revision/owner/cancellation/no-replay invariants.
3. WebSocket protocol tests for auth, sequence, replay, bounds, timeout, disconnect and stale ACKs.
4. Browser integration tests using the installed pinned package in an actual browser, including real iframe, jQuery, mounted DOM and source event ordering.
5. End-to-end tests that exercise server admission → browser operation → receipt → server persistence/observation, and server generation → approved browser presentation, without bypassing the real client.
6. API docs/capabilities assertions and companion bundle tests for packaged runtime assets.

## 5. Acceptance gates

- A generated comparison reports all 196 Helper spellings and all source Slash commands accounted for, with no accidental missing/duplicate aliases.
- Every supported contract has passing focused native/browser tests and at least one actual-client end-to-end proof when browser-visible; virtual DOM tests alone do not satisfy this gate.
- No source behavior is silently stubbed, faked or downgraded; unsupported cases have explicit tests and documented product boundaries.
- Security and lifecycle edge cases in §3.8 pass in both standalone and companion-supported deployment shapes.
- `pnpm build`, focused backend suites, relevant client checks, actual-browser acceptance, and companion bundle verification pass after the final edit.
- `docs/js-slash-runner-native-compatibility.md`, API guide/OpenAPI, feature flags and client capability handling exactly match verified behavior.
- Only after all gates pass may the integration be reported fully implemented and the goal marked complete.
