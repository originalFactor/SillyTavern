# JS-Slash-Runner integration implementation plan

This plan executes `docs/js-slash-runner-integration-spec.md`. It is staged so that server authority stays intact while browser-dependent work is delivered through narrow authenticated WebSocket IPC and proven against a real client. Phases are gates, not optional milestones. Implementation begins only after this plan is accepted by the implementing session; completion still requires every gate here and in the spec.

## Phase 0 — Establish the pinned baseline and worktree boundary

1. Read `AGENTS.md`, the compatibility inventory and the JS-Slash-Runner 4.12.2 source at commit `39b13a5e797303cb0fc352553988b60be1208653`.
2. Capture current worktree ownership before editing; never overwrite unrelated user changes. Build a baseline from current source, not archived chat summaries.
3. Generate/reconcile a machine-readable list of the 196 Helper exports and all Slash command definitions/aliases. For each entry link source declaration and current backend/client implementation; classify as verified, partial, unsupported-by-product or unimplemented.
4. Record current backend/client/package checks, browser test harness and companion packaging path. Reproduce only failures not already known from authoritative current output.

**Gate:** no implementation starts until the inventory has no unclassified symbol/command and the scope can be assigned without overlapping edits.

## Phase 1 — Contract matrix and test harness

1. Add the parity matrix required by the spec. Keep symbol/command rows stable across revisions and store the source pin with the artifact.
2. Add reusable contract fixtures for source calls, native Helper runtime, approved browser owner, WebSocket peer and real client session. Avoid source-text/echo tests; assert consumer-visible results and side effects.
3. Map each contract to a focused test file and identify tests that require actual installed-source browser execution. Keep virtual DOM-only coverage explicitly labeled as structural.
4. Derive a prioritized dependency graph: transport/authentication → browser operations and grants → family behavior → cross-layer lifecycle → capability publication.

**Gate:** every contract row has a test owner and a measurable acceptance case; security-sensitive writes have negative/replay cases before their implementation begins.

## Phase 2 — Browser IPC contract and client executor

1. Extend `src/headless/extension-websocket.ts` with a versioned typed operation catalog and correlated request/result schema; do not overload arbitrary API route forwarding. Reuse authentication, origin policy, limits, sequence, deadlines and connection cleanup already present.
2. Add owner/surface epoch, execution ID, grant revision, selection identity, operation ID and expected revision to the relevant requests. Add server-side schemas and narrow operation-to-capability mapping.
3. Implement client dispatch against real source surfaces: inspect before acting; bind to canonical document/row/composer; return bounded immutable observations and receipts; reject replacement or stale targets.
4. Implement abort, timeout, connection loss, late ACK rejection and unknown-outcome persistence. Never retry non-idempotent operations; exact duplicate receipts are idempotent only by matching identity and bytes.
5. Build virtual DOM utilities only for structural operations (safe construction, projection, parsing, deterministic serialization). Keep real DOM interaction routed through the client.
6. Test the transport adversarially: invalid auth/origin, replay, out-of-order sequences, unknown operation, oversized frame/result, queue exhaustion, timeout, disconnect, stale epoch, cancellation and retirement.

**Gate:** IPC cannot invoke arbitrary code or access ungranted capabilities; all protocol edge tests pass before feature operations are migrated.

## Phase 3 — Finish backend-first Helper families

1. For each current partial family, compare implementation against pinned source signatures and behavior tests; prioritize pure/stateful server-owned contracts before UI work.
2. Complete exact argument coercion, defaults, return values, aliases and error boundaries for chat/messages, characters/groups, personas, presets/prompts, World Info, Regex/macros, extension/settings, files/attachments/Data Bank/gallery, audio, token/model/context and utilities.
3. Preserve revision, owner, selection, grant, bounded-resource and no-replay invariants. Do not merge legacy/native/browser lifecycles.
4. Use one family per patch with its contract rows, direct callers, docs and focused tests updated together.

**Gate:** all backend-only rows are complete or have explicit tested product boundaries; typecheck/build and family suites pass after the final family patch.

## Phase 4 — Slash command catalog

1. Generate the source-pinned command/alias/parameter matrix and group by independent runtime requirement: pure text/formatting; resources; display/UI; user-input; generation; file/media; tool commands.
2. Implement pure and server-owned commands first. Match source argument parsing, macro expansion, pipeline values, cancellation and awaited/detached completion.
3. Implement browser-facing commands using the typed IPC primitives. Commands that send, alter a saved row, open a dialog or invoke device APIs require an explicit grant and source-compatible receipt.
4. Route generation through existing durable admissions and per-call consent. Reuse the source lifecycle and output processing; never make a direct provider call from a client callback.
5. Add one command-family end-to-end test per family and source-pinned alias/parameter tests for each command.

**Gate:** every source command is implemented and end-to-end tested in every product-supported mode, or explicitly rejected before side effects with a documented, tested product boundary. No blanket “complete Slash library” claim while rows remain partial.

## Phase 5 — Prompt Manager, presets and UI lifecycle

1. Complete source preset managers/templates and list/order/default/read/select/save/save-as/update/rename/delete semantics; verify source callbacks, ID changes, migrations, control operations, cancellation and revisions.
2. Implement editable Prompt Manager operations in the server model while keeping the browser UI as an IPC client. Preserve write-only secrets, unrelated settings, permission gates and atomic revisions.
3. Use virtual DOM for model/projection and deterministic HTML; use actual browser tests for controls, jQuery change identity, focus, editor state, popup/modal, event order and mounted UI replacement.
4. Prove concurrent catalog changes, reentrant selection, callback failure, cancellation during confirmation, built-in override and connection-change consent.

**Gate:** every source Prompt Manager/preset operation in supported modes has passing contract and actual-client tests; only then may the related capability flag be considered for promotion.

## Phase 6 — Message DOM, iframe and streaming presentation

1. Add client operations for source iframe context, parent document, jQuery displayed-message resolution, initial render, redraw, highlighting/sanitizing, media controls, swipes/checkpoints, composer and keyboard paths.
2. Keep server-generated safe display HTML distinct from source-rendered browser DOM. Share semantic inputs where possible, not false DOM identities.
3. Implement source stream draft → saved suffix reconciliation → rendered event ACK lifecycle. Retain existing rows/iframe documents when unchanged; preserve old display on preparation failure; cancellation/navigation fences all later ACKs.
4. Implement loaders/dialogs/clipboard and custom page UI only when each is a narrow approved operation with owner-bound handles and explicit close/retire cleanup.
5. Verify in the installed source browser with real iframe/jQuery, actual message list, focus, bubbling events and streaming; test tab navigation and renderer replacement during awaited work.

**Gate:** every source contract requiring the actual browser has real-client evidence. JSDOM/virtual DOM or backend integration tests alone do not satisfy this phase.

## Phase 7 — Attachments, media and ToolManager

1. Complete source MIME converter order, upload/convert/link lifecycle and receipts for composer, message, Data Bank and gallery. Add built-in and registered-converter tests, bounds, failure, cancellation, duplicate receipt and orphaned-upload inspection cases.
2. Complete audio/video display/player operations through browser IPC while retaining account-local server file authority and grant checks.
3. Complete ToolManager registration and provider stream/proposal families; define catalog revision binding, source callback semantics, approval UI, durable claims, ordered result receipt, recursion and interruption handling.
4. Verify every supported provider wire format and unknown/malformed/interrupted proposal outcome. Verify restart cannot resume execution and stale catalog/code cannot authorize dispatch.
5. Keep `toolCalling` false until all source execution flows and native client authorization flows are proven.

**Gate:** all media/tool rows are either fully implemented and tested or explicitly unsupported with no misleading capability flag; no uncertain outcome is automatically replayed.

## Phase 8 — Integrated acceptance and documentation cutover

1. Run the complete generated parity matrix and fail CI on missing/duplicate export names, aliases, command rows, evidence links or stale status.
2. Run focused tests for all touched families and callers; build backend; run relevant client build/lint/tests; run actual browser acceptance; build and inspect companion bundle.
3. Verify standalone and companion-compatible paths, authenticated IPC lifecycle, approved source package version, capability responses and OpenAPI/client schemas.
4. Update `docs/js-slash-runner-native-compatibility.md`, API docs/OpenAPI, client docs and capabilities to exact observed behavior. Remove obsolete unsupported statements only after proof; never describe a planned phase as implemented.
5. Perform a fresh-state audit from the pinned source inventory through matrix, implementation, end-to-end tests and flags.

**Final gate:** only zero open parity rows, green scoped checks for all changed families, and actual browser proof for all browser-dependent rows justify reporting full integration and marking the goal complete.

## Parallel implementation guidance

The implementing session may split independent families after Phase 1. Assign exclusive file/test/doc ownership to each worker; keep one integration owner for shared IPC schema, compatibility matrix, public capability flags and final documentation. Do not parallelize shared protocol/type changes without an agreed interface. Each worker returns source evidence, changed paths, exact test commands/results, known gaps and whether a test used real browser or virtual DOM. Integration owner verifies every change in the current shared worktree and runs final checks after the last edit.

## Handoff checkpoint

This plan and the companion specification are planning artifacts only. They do not implement the remaining contracts and do not establish full parity. The full integration goal remains open until the final gate above passes.
