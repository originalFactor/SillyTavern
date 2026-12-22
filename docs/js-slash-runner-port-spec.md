# JS-Slash-Runner native port specification

## Purpose and authority

This specification defines completion criteria for the JS-Slash-Runner 4.12.2
native Headless integration. The installed package pinned in
[`js-slash-runner-native-compatibility.md`](js-slash-runner-native-compatibility.md#authority)
is the API and behavior authority. Existing verified contracts in that inventory
remain in force; this document scopes gaps and completion evidence rather than
replacing the compatibility inventory.

The goal is behaviorally complete supported integration, not a claim that the
backend can reproduce a browser UI without a browser. Server-side orchestration,
validation, persistence, policy, and generation remain authoritative. Browser
operations that inherently require the actual SillyTavern page (DOM, browser
widgets, source UI callbacks, user gestures, mounted transcript rendering) may
be performed by an explicitly approved connected client over the existing
authenticated extension WebSocket IPC. The server must retain the business
operation and lifecycle; the client performs only the page-bound operation
requested by a named, owner-bound IPC message and returns a bounded receipt.

A virtual DOM is allowed for deterministic source-formatting and rendering
algorithms that do not require actual page state. It is not evidence of actual
browser behavior and cannot substitute for user gestures, active page identity,
real source widgets, layout, media, or browser lifecycle events. Verify those on
the actual page/client. Never restore or serve the upstream SPA.

## Invariants

1. **Source fidelity:** compare observable values, ordering, coercion, error
   paths, event order, and lifecycle behavior against the pinned package. A
   symbol-export list alone is not proof of implementation.
2. **Server authority:** filesystem access, API authorization, validation,
   revisions, generation admission, tool authorization, provider credentials,
   durable receipts, and persistence stay server-owned. Browser IPC is not an
   alternate direct-write API.
3. **Explicit browser authority:** an operation requiring a browser must have a
   fresh, scoped approval bound to session, connection, document/runtime owner,
   and operation. No approval is inferred from a previous grant or a frame's
   arguments. Browser replies are validated before publication.
4. **Lifecycle fencing:** recheck owner, selection, revisions, cancellation,
   and retirement after every awaited client/provider/hook operation and before
   side effects. Late replies are discarded. Unknown writes or billable calls
   are observed and never silently replayed.
5. **Atomic publication:** validate a complete result before replacing a
   snapshot, transcript, settings document, or UI projection. Preserve unknown
   fields and unrelated state unless the source contract explicitly replaces
   them.
6. **Truthful support:** capability flags and docs describe completed paths;
   unsupported behavior fails visibly before side effects. Never emulate a
   missing capability with a no-op or narrowed test.
7. **Bounded IPC:** every request and response has an operation-specific schema,
   byte/item/deadline bounds, exact owner/sequence identity, and redaction rules.
   No arbitrary URL, path, method, script, or DOM selector is accepted as an
   IPC command.

## Completion scope

### A. API and export parity

- Build a source-derived inventory of every public export, type, callback,
  module, and documented side effect in the pinned package.
- Classify each export as implemented, intentionally unsupported, or requiring
  browser IPC. For implemented entries record source authority, adapter/runtime,
  guards, side effects, and tests. An exported function that throws a permanent
  `unsupported` guard is not implemented.
- Preserve source signatures and important edge cases: sync versus async,
  argument/default coercion, undefined/null/empty distinctions, output shapes,
  ordering, throws/rejections, and callback timing.
- Keep the compatibility inventory and public API docs synchronized with every
  behavior or support-flag change.

### B. Script runtime, context, and Slash lifecycle

- Cover native script module execution and the source-required helper/context
  surface, including context snapshots, character/group identity, variables,
  prompt/token functions, event registration/removal, script ownership, cleanup,
  and callbacks. Each item must use existing native source-derived runtimes or
  the approved browser bridge according to its actual dependency.
- Complete Slash command registration, metadata/enum/argument parsing,
  invocation, return-helper presentation, event and cancellation lifecycle, and
  command-to-source callback semantics. Preserve ordering, aliases, nested
  execution and error propagation from the pinned source.
- Browser-only Slash presentation must use the actual connected page and source
  UI controls through named IPC. A server-side virtual DOM may test pure
  formatting only; it cannot claim UI parity.
- Prevent script or command work after owner retirement, replacement, abort, or
  completion. Repeated calls/receipts must not duplicate writes or generation.

### C. Browser IPC and page-bound behavior

- Reuse the authenticated extension WebSocket/session and operation routing;
  do not add a parallel unauthenticated socket or HTTP escape hatch.
- Define an allowlisted request/receipt schema for each page-bound operation,
  with owner and sequence IDs, strict bounds, deadline/abort behavior, and
  versioned capability requirements. The server chooses the operation and data;
  the client cannot widen target, scope, or authority.
- Client responsibilities are restricted to actual browser facts/actions:
  inspecting the current document and mounted source elements, dispatching
  approved source controls/events, rendering/updating DOM, collecting explicit
  user consent, and reporting bounded acknowledgements. Server validates and
  commits all durable effects.
- A receipt must distinguish applied, rejected, stale, cancelled, and unknown.
  Unknown outcomes are inspection-only and must not trigger automatic retries.
- Browser reconnect, navigation, pagehide/freeze, frame/document replacement,
  lost replies, duplicate messages, malformed receipts, and concurrent owners
  must be specified and tested.
- Use virtual DOM only for deterministic source renderer behavior where its
  limits are explicit; actual integration acceptance must also exercise the real
  installed source extension in a browser.

### D. Generation and providers

- Align each supported JS-Slash-Runner generation entry point with source
  lifecycle: normal, regenerate, swipe/alternate, continue, quiet, raw, group,
  and any other exported path identified by inventory. Preserve preparation,
  hooks, status, streaming, stopping, output processing, error, and persistence
  order.
- Provider/model/settings selection must be source-correct and use existing
  managed Headless provider adapters. Credentials and private connection data
  stay server-side. Do not route an unsupported source format through a
  superficially similar provider.
- A dispatched provider request is never automatically replayed. Interrupted,
  malformed, partially streamed, or unverified output stays unknown with
  bounded/redacted observations and no transcript commit. Cancellation fences
  late output and side effects.
- Keep usage and tool proposal metadata source-compatible without inventing
  absent usage values or treating proposals as permission to execute.

### E. Tool catalog, authorization, and execution

- Separate catalog discovery/formatting from execution authority. Reproduce
  source eligibility and ordering for providers, tools, schemas, callbacks, and
  progress/status hooks.
- For each source tool flow specify admission, durable ownership/claim, browser
  or native consent, dispatch authorization, execution, complete ordered result
  submission, error representation, recursion/round limits, persistence, and
  recovery. Only a fresh explicit authorization may execute a tool.
- Duplicate claims and receipts are observation only. Interrupted workers cannot
  resume provider/tool execution. Validate catalogs and results against the
  admitted revision; redact proposals before journal/observation publication.
- Keep broad `toolCalling`/provider capability flags false until all exposed
  execution paths satisfy this lifecycle and have end-to-end evidence.

### F. Presets and Prompt Manager

- Inventory source preset managers and prompt editing surfaces separately:
  active provider preset, named Chat Completion/context/Instruct/system
  templates, source preset conversion, selection/deletion/import/export,
  revision/conflict behavior, prompt ordering and injection.
- Preserve source merge/replacement semantics, unknown fields, private provider
  state, aliases, selection changes, migration and confirmation requirements.
  Do not infer full preset or Instruct compatibility from a settings editor or
  read-only projection.
- Support real browser preset/editor UI only through approved WebSocket IPC;
  durable changes go through revision-checked server routes. A UI receipt cannot
  authorize a provider connection or overwrite a newer revision.
- Preview and dispatch must use the same admitted ordering and context. Preview
  is read-only and does not execute macros twice, persist effects, or dispatch.

### G. Group and persona generation context

- Compare group member selection, activation rules, talkativeness, wrapper
  callbacks, per-member prompt/context, continue/regenerate/swipe, empty/no
  activation behavior, group history, and partial commit behavior against the
  source. Preserve exact group/chat identity and member ordering.
- Carry Persona, character, group, World Info, macros, regex, sampling, and
  prompt context through the exact relevant generation path; no path may silently
  use the last/selected unrelated character or a stale group member.
- Each member/provider call has independent cancellation and admission evidence.
  Ordered nested work, completed partial commits, usage, tool rounds, and
  failure/unknown state must match the source contract without replay.
- Browser-only controls and source group UI actions use explicit IPC, while
  member selection, generation, policy, journal, and transcript persistence
  remain server-authoritative.

### H. Persistence, security, and support surfaces

- Verify source-facing character/persona/chat/preset/lorebook/variable/script
  reads and mutations against bounded native API operations, revisions, owner
  checks, opaque-field retention, and active-generation fences.
- Ensure secrets never enter script-visible contexts, IPC payloads, logs,
  journals, URLs, or responses. Enforce no-follow and byte/item limits on
  filesystem-derived resources.
- Audit UI/capability flags, OpenAPI, guides, Android companion inputs, and
  browser/client consumers for stale or overstated support. Do not serve upstream
  frontend assets or private source routes.

### I. Verification and release acceptance

- Unit tests cover source-derived pure behavior, coercion, ordering, bounds,
  error paths, and lifecycle races.
- API/WebSocket tests cover authentication, allowlists, schemas, owner fencing,
  malformed/late/duplicate receipts, and durable state.
- Real-browser tests with the pinned installed package cover each operation
  requiring page/UI/gesture semantics; fixtures and virtual DOM alone are
  insufficient. Browser tests must use actual UI interactions, not injected
  application state.
- Focused suites run after each implementation phase; final acceptance runs the
  focused backend/client/browser suites for every affected path plus build/type
  checks. Host-side success must not be reported as Android-binary execution.
- Publish an export-by-export matrix with evidence and explicit exceptions.
  Mark the overall integration complete only when no required item remains
  unimplemented or unverified and all capability flags match that evidence.
