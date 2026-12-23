# JS-Slash-Runner native port implementation plan

## Objective

Implement and verify [`js-slash-runner-port-spec.md`](js-slash-runner-port-spec.md)
against the pinned package. Keep
[`js-slash-runner-native-compatibility.md`](js-slash-runner-native-compatibility.md)
as the evidence ledger. Existing verified behavior is retained; this plan does
not call all current exports missing or require a second implementation for
already-covered paths.

## Working method

For each source export/behavior:

1. Read the pinned source implementation and all transitive helpers it calls.
2. Add/update one row in the compatibility inventory: behavior, source location,
   current adapter, status, permission/owner/revision boundary, observable edge
   cases, and exact tests/evidence.
3. Select server-native implementation for policy, validation, provider,
   persistence, and deterministic source algorithms. Select approved browser
   WebSocket IPC only for actual page/DOM/widget/user-gesture work. Do not choose
   based on convenience.
4. Define request, receipt, failure/unknown semantics and limits before wiring
   IPC. Make the operation owner-bound, allowlisted, bounded, and non-replayable
   where it can cause side effects.
5. Implement end to end, including source callers, tests, docs, OpenAPI/client
   contract and capability flags affected by the change.
6. Build and run the narrowest behavior suites after the last edit. Run actual
   browser acceptance for page-bound work. Record observed results, not inferred
   compatibility.

Do not parallelize tasks sharing a public contract or state machine. Independent
source API families may be audited in parallel after the inventory schema and
ownership rules are agreed. Each implementation session owns its files and
returns exact changed paths, source references, verification commands/results,
and unresolved rows.

## Phases

### 0. Establish gap ledger and baseline

- Enumerate every public export/type/callback from the pinned source and map it
  to the current adapter/runtime, existing tests, and compatibility-guide entry.
- Reconcile existing implementation, `unsupported` guards, capability flags,
  browser grants, and earlier verified notes. Remove stale “unsupported” claims
  only with code and evidence; add every genuinely unsupported or unverified
  row. Mark each row `implemented`, `browser IPC required`, `unsupported by
  design`, or `unverified` with a reason.
- Identify observable dependencies and callers for each item; group work by
  independent source behavior, not file size.
- Baseline: `pnpm build`; run the existing focused suites for every touched
  family; run available actual-source Chrome scenarios before making a change.
  Preserve existing unrelated work and report pre-existing failures.

**Gate:** every public export is accounted for; all previous claims have source
and test references; every open gap is assigned to exactly one later phase.

### 1. IPC contract and lifecycle foundation

- Audit the existing authenticated extension WebSocket handshake, owner/session
  checks, request dispatch, reply validation, and retirement path. Reuse it.
- Specify typed allowlisted operations and receipts with exact owner, monotonic
  request sequence, operation-specific payload schema, size/deadline bounds,
  cancellation and terminal outcomes (`applied`, `rejected`, `stale`,
  `cancelled`, `unknown`). Reject arbitrary method/path/selector/script inputs.
- Server retains target resolution, authorization, validation, revisions, durable
  writes, journal and replay policy. Client inspects/operates the actual active
  page, renders source UI, obtains real user consent and returns bounded facts.
- Prove stale document, pagehide/freeze, disconnect, timeout, duplicate request,
  late reply, owner replacement, malformed reply and concurrent owner behavior.
- Establish which deterministic source renderer logic may use virtual DOM and
  explicitly separate those tests from real-page acceptance.

**Gate:** API/WebSocket tests prove auth, operation allowlist, exact owner/sequence
binding, bounds, retirement and no write/replay for stale, unknown, malformed or
duplicate receipts. A real browser smoke verifies one genuine UI IPC action.

### 2. Public API and context/runtime coverage

- Complete the export-to-runtime map; cover helper context, variables, macros,
  tokenizer/token-budget, character/group identity and callback lifecycle.
- Compare source coercion/defaults, output shape, sync/async contract, errors,
  event ordering and owner cleanup. Extend existing source-derived runtimes
  rather than adding a parallel compatibility convention.
- Implement safe server-native APIs directly. Route only actual page-dependent
  operations through Phase 1 IPC; leave browser implementation server-controlled
  and narrow.
- Audit script module lifecycle, import/reload, callback retirement and cleanup
  against the actual installed package.

**Gate:** source-derived unit cases plus caller suites pass; delayed hooks and
owner retirement prove no post-retirement effects; matrix has no unexplained
export gaps in this family.

### 3. Slash registration, execution and presentation

- Inventory command registration and metadata, enum/value parsing, aliases,
  nested invocation, argument coercion, result variants and error propagation.
- Trace source execution through command lifecycle events, cancellation,
  command returns and presentation helpers. Preserve source order and at-most-once
  side effects.
- Keep parser/execution policy on the server where it is deterministic and
  authority-bearing. Use IPC for source UI presentation, DOM/widget interaction,
  actual browser command callback, and gesture-only behavior.
- Test malformed/missing/empty arguments, nested commands, duplicate and stale
  calls, thrown/rejected callbacks, cancellation at each await, and disconnect
  between execution and rendering.

**Gate:** source parity unit tests pass; authenticated WebSocket and actual source
Chrome tests prove displayed outcomes and cancellation; no command can escalate
browser or server capabilities through arguments.

### 4. Provider, generation and tool execution lifecycle

- Audit every source generation entry point and provider/model branch. Reuse
  managed provider wire adapters only where source formats truly match.
- Verify lifecycle and event ordering from preparation through consent, dispatch,
  stream, cleanup, alternate outputs, cancellation, journal, and transcript
  commit. Provider dispatch remains single-shot; unknown outcomes remain
  observable and uncommitted.
- Independently specify tool catalog eligibility and order, then implement
  revision-bound durable claims, explicit execution authorization, ordered
  results/errors, recursion limits, usage collection, recovery rules and
  unsupported proposal redaction. Catalog presence is never execution permission.
- Keep `toolCalling` and source/provider capability flags conservative until all
  exposed flows are complete.
- Cover normal, regenerate, continue, alternate/swipe, quiet, raw, streaming,
  non-streaming and failure/unknown paths where present in the source.

**Gate:** provider contract tests, generation lifecycle/journal suites, tool
claim/receipt tests, and real-client generation smoke pass. Verify no second
billable dispatch after lost response, interruption, cancellation or restart.

### 5. Presets and prompt editing

- Inventory active and named source preset managers, source conversion, prompt
  editor, selection/deletion/import/export, context/Instruct/system variants,
  and revision semantics. Identify separately what current native preset and
  Prompt Manager code already proves.
- Implement source merge/replacement semantics and field preservation, including
  unknown/provider-private values, aliases and migration order. Require explicit
  consent for connection changes and revisions for writes.
- Route actual browser editor controls through Phase 1 IPC; persist only through
  server revision-checked APIs. Reject stale or ambiguous acknowledgements.
- Make preview and dispatch share ordering and context, without preview writes or
  repeated macro side effects.

**Gate:** source-behavior tests plus preset/prompt API suites pass; real Chrome
workflow covers the actual source editor paths claimed; docs and flags state
precisely which preset modes remain unsupported.

### 6. Group, Persona and conversation context

- Trace source wrapper execution and all callbacks for member selection,
  activation, prompts, sampling, macros, World Info, regex, Persona, continuation,
  regeneration, swipe, empty groups and no activation.
- Verify group/chat/member identity is stable across awaits and each nested call
  has its own admission, cancellation, output and usage state.
- Preserve ordered partial commits. Do not roll back completed members or replay
  an unknown member call. Match source failure/cancellation cleanup events.
- Implement browser-only group controls through explicit IPC; keep selection
  validation, source context construction, generation, journals and persistence
  on the server.

**Gate:** group lifecycle tests cover ordering, all-empty/no-activation,
selection drift, cancellation at every awaited hook/provider, partial completion,
tool rounds and unknown outcomes; actual Chrome verifies any claimed source UI.

### 7. Persistence and remaining export families

- Audit character/Persona/chat/history/lorebook/regex/variables/scripts,
  attachments/media, audio, extension management and other exported API families
  against existing bounded routes and tests.
- For each mutation verify authorization, owner/selection identity, revision,
  generation fence, opaque-field retention, bounds, no-follow paths and uncertain
  publication semantics. For each read verify source shape without accidentally
  granting write or execution authority.
- Connect actual UI only where needed, through scoped IPC; keep all durable data
  mutation behind current native APIs.
- Remove dead guards/duplicate adapters only when all callers are migrated and
  tests show the replacement contract. Do not add a compatibility shim.

**Gate:** every export has evidence or a documented, explicit unsupported reason;
security and API tests cover each newly exposed mutation/read family.

### 8. End-to-end acceptance and release

- Re-run build/typecheck and the focused backend/client suites covering every
  changed export and its callers.
- Run the real pinned JS-Slash-Runner package in actual Chrome for each browser
  IPC, source UI, generation and page lifecycle behavior. Use actual user-facing
  controls; do not inject app state to make the result pass.
- Verify public docs, OpenAPI, capability flags, client callers, companion
  packaging inputs and Android limitations match delivered code.
- Publish the complete export matrix with source, implementation path, tests,
  observed browser evidence, limits and explicit exceptions.
- Close only when all required rows are implemented and verified, every
  intentional exception is approved and accurately exposed, and no capability
  advertises unimplemented behavior. Host verification is not an Android binary
  execution claim.

**Gate:** all required focused checks pass after the last edit; actual-browser
proof exists for browser-only claims; no unresolved required inventory row,
stale documentation claim or overstated feature flag remains.

## Work packets for implementation sessions

A packet is complete only when it returns:

- source symbols and source revision/locations;
- mapped current behavior and precise gap;
- exact files changed and public contract/caller updates;
- tests added or changed and commands/results after the final edit;
- browser evidence where page-bound, including browser/package identity and
  observed action/result;
- remaining limitations and ledger rows deliberately left open.

Recommended independent packets after Phase 1: API/context inventory families;
Slash parser/executor/presentation; provider/tool execution lifecycle; preset
and Prompt Manager behavior; group/persona generation context; remaining
persistence/export surfaces. Integrate shared API changes serially through one
owner; do not assign two packets the same contract files.

## Current handoff status

This document and the companion specification define scope and gates; they do
not claim the full port is implemented. The latest compatibility inventory
contains substantial verified behavior and explicit remaining boundaries. The
implementation sessions must re-check current code and evidence rather than
blindly implementing every broad category above. The latest continuation wired
Office conversion to the loaded in-process server plugin bridge (source
probe/parse with a bounded base64 data URL and `postProcessText(false)`
normalization),
added selected-conversation `reloadCurrentChat` to the typed extension
WebSocket IPC with client redraw and fresh server snapshot/event handling,
updated its docs/schema, and passed `pnpm build`, client lint/build, and focused
backend/client extension suites; broader browser/Android acceptance still needs
the package-specific Chrome evidence and remaining explicit inventory
boundaries.

The following continuation closed three executable contracts with tests
(recorded in the inventory's Remaining closure checklist):

- Media captioning: `.mes_img_caption` is enabled only with an admitted host
  callback and persists the selected raw media entry's title through the
  data-approved `media.caption` operation (`browser-v213`, durable receipt,
  owner/generation/CAS/shared-chat fences, no-op receipts, retire-on-change).
  The pinned package defines no callable caption provider or Stable Diffusion
  image-generation API, so no `media.generate` operation exists; provider
  captioning/SD generation is explicit-unsupported.
- ToolManager lifecycle: both facades accept validated process-local
  `RECURSE_LIMIT` assignment (reset with the owner) and normalize plain
  error records; the source capability matrix (25 provider IDs) is pinned by
  tests. Source raw/quiet tool registration remains explicit-unsupported, so
  `features.toolCalling` stays false.
- Prompt Manager/editor: revision-checked `edit`/`add`/`remove`/`reorder`/`toggle`
  operations are exposed at `POST /api/v1/prompt-manager/operations` and
  `POST /api/v1/presets/chat-completion/{name}/prompts` (active `in_use` or
  named preset) on the existing write paths with private-leaf, opaque-field,
  alias, order and connection-consent preservation. Browser DOM editable
  Prompt Manager UI and source extension settings/QuickReply DOM init have no
  callable pinned source module and remain recorded as such.

Known pre-existing failures observed while verifying (not introduced by this
continuation; reproduce identically with the changes stashed):
`tests/headless-tavern-helper-browser-presets.test.js` "applies OpenAI callback
public overrides, settings patches and explicit controls once" (expects
`image_inlining: true`, receives `false`).
