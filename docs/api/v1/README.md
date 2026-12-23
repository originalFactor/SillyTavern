# SillyTavern Headless API v1

Client manual for the versioned SillyTavern Headless API. Use [OpenAPI](openapi.yaml) as the machine-readable contract; this manual explains the behavior clients need to use it.

## Contents

- [Introduction](chapters/introduction.md)
- [Quick Setup](chapters/quick-setup.md)
- [Guide](chapters/guide.md)
- [Native client implementation guide](client-implementation.md)
- [What is missing from the V1 client/API port](what-is-missing.md)
- [JS-Slash-Runner native compatibility inventory](../../js-slash-runner-native-compatibility.md)
- [Tutorial: preview and send a generation](chapters/tutorial.md)
- [Global Concepts](chapters/global-concepts.md)
- [Endpoint Reference](reference/README.md)
- [OpenAPI schema](openapi.yaml)
- [JSON Schemas](schema/README.md)

## Quick orientation

The companion listens on loopback and authenticates every request with a fresh bearer capability. Start with the [Quick Setup](chapters/quick-setup.md), then check [capabilities](reference/discovery.md) before offering optional features. Use the [generation guide](chapters/guide.md#submit-generations-safely) to handle accepted, interrupted, and uncertain requests safely. Source-format character chat history is available through the bounded [history-brief endpoint](reference/characters-and-personas.md#ep-get-api-v1-characters-characterid-chats-history-brief).

Managed text generation supports `openai`, `custom`, `openrouter`, `deepseek`,
`xai`, `azure_openai` and `perplexity` Chat Completions, `claude` Anthropic Messages, and
`makersuite`/`vertexai` Google GenerateContent. All use durable admission,
cancellation and no-replay journals. Configure source-specific model and
connection fields and write-only credentials separately; see
[provider credentials](reference/provider-credentials.md). Vertex supports Express
keys and service-account JWT/OAuth. Source `Generate` separately supports saved
Text Completion connections described in the [Helper reference](reference/tavern-helper.md#source-text-completion-generation).
Selected account-local media and exact-model Gemini image output have bounded
source-generation adapters; neither grants remote media fetching, TTS or automatic tool execution. Anthropic and Google hosted web-search citations are retained as bounded, credential-redacted generation observation metadata; they do not change transcript text or authorize tools.

Tool proposals remain observational until an executor acts. A batch claim binds
one executor to the inspected batch but does not authorize dispatch. For every
call, the executor must first submit a durable per-call attempt using the exact
`callId` and a unique `attemptId`; only a fresh attempt response returns
`dispatchAuthorized: true`. Each call then needs a durable result receipt. Exact
retries are idempotent; changed attempts or results conflict. The provider
conversation resumes only after every call has a persisted result. A restarted
worker cannot resume tool execution.

**Contract**: the `/api/v1/generations` client-supplied catalog and `TavernHelper.generate(config)`/`generateRaw(config)` opt-in `client_tool_execution: true` use the same durable `catalogRevision`-bound claim/results lifecycle with supported OpenAI-compatible Chat Completion providers (not Anthropic Messages, Google GenerateContent or Perplexity). Batch claims authorize ownership only; individual call attempts authorize dispatch. The external caller executes tools. Approved browser context `registerFunctionTool`/`unregisterFunctionTool` participate in Helper calls when explicitly selected with `client_tool_execution:true` and no manual `tools` catalog. Default approved-browser Helper calls never evaluate or execute registered callbacks. Eligible ordinary/source `Generate` rounds instead use saved `function_calling` and fresh per-round registry snapshots, independent send consent for every provider call, and one durable admission. Source browser scripts also expose `/tools-list`, `/tools-register`, `/tools-invoke`, and `/tools-unregister`, plus singular `/tool-*` aliases, against that same registry; these commands require an active approved managed browser invocation and direct invocation does not grant provider or batch execution permission. Intermediary replies and visible tool rows are retained before rebuilding prompts; ordinary stealth stops without a followup or transcript invocation row. These bounded paths do not establish full `toolCalling` compatibility.

Native VM scripts separately expose `SillyTavern.getContext().registerFunctionTool` and
`unregisterFunctionTool`. Eligible Helper calls with saved `function_calling` enabled
and no nonempty explicit catalog capture these registrations automatically, but do
not execute their actions. An authenticated caller must inspect the journaled batch
and explicitly POST each call to
`/api/v1/tavern-helper/runtime/generations/{requestId}/tool-batches/{batchId}/execute`,
binding the current native runtime UUID, batch revision, catalog digest, execution
ID and attempt ID. That endpoint durably claims before dispatch and persists each
receipt before provider continuation. It never resumes a stopped/restarted executor
or replays an attempted action. See the [native tool executor contract](reference/tavern-helper.md#native-function-tool-execution).
Native `/tools-*` and `/tool-*` commands use the same registry. Direct invocations
skip eligibility/formatting and do not grant provider execution permission; retained
STScript callbacks use isolated, cancellable, bounded invocation frames.

Ordinary HTTP clients can separately opt in with `nativeToolRuntimeExecutionId`
(UUID) on `POST /api/v1/generations` or
`POST /api/v1/groups/{groupId}/chats/{chatId}/generations`. The live native
runtime must belong to the same account and select exactly this character or
group and chat. Sharing a chat file does not transfer authority. Only
`normal` (including the default) and `regenerate` are accepted; `quiet`, `continue`,
`rawPrompt`, `promptOverrides` and nonempty manual `tools` reject. The field remains
part of durable caller-key identity; omitting it preserves existing behavior.
Both character and group previews reject the field with `422` before invoking
runtime callbacks or registration predicates. Groups use one admission and
consume input once. Each member has an independent tool depth; stealth ends
that member, not the group. Regeneration retains the old batch until a replacement
reply commits. A tool-only proposal is not a replacement.
Member callbacks see their drafted speaker, not a changed chat selection.
Member prompts and tool followups use that speaker's primary and additional World Info books.
External changes to the group, character catalog or transcript bytes (including
the header) invalidate approval. Approved local-variable writes survive followups.

This explicit HTTP opt-in admits source-style partial transcript publications and
bounded provider followups, **not tool actions**. User and nonempty intermediary
assistant rows can publish before per-call execution approval. Saved
`function_calling` is not sufficient on its own: OpenAI/Azure o1, OpenRouter
`openai/o1` and `gpt-5-chat-latest` across those three sources omit automatic
catalogs after registration. Explicit Helper catalogs remain separate. Saved
`function_calling`, single-reply and source provider/model/tool-history
post-processing gates apply to fresh registry and `shouldRegister` snapshots each
round, with the saved `tool_call_recurse_limit` (an integer from 1 through 50, default 5) limiting executed tool rounds per speaker. Inspect each batch and use the
existing native execution endpoint above separately for every call, supplying
`runtimeExecutionId`, `expectedRevision`, `catalogRevision`, `executionId`, `callId`
and `attemptId`. Results persist before visible invocation rows and a fresh normal
prompt rebuild that reruns macros and World Info. Any stealth call stops with
`sourceOrdinaryUndefined`, retaining receipts but publishing no batch invocation
rows or followup. Cancellation and failure retain already committed rows and
outcomes without replay. This HTTP path does not export native JS `Generate` or
complete the remaining source `ToolManager` methods/lifecycle; approved-browser
notifications are separate, and full `toolCalling` remains false.

Native `ToolManager.saveFunctionToolInvocations` separately saves explicit records
to the selected idle character/group chat after awaited `TOOL_CALLS_PERFORMED`
hooks, with atomic transcript/owner fencing. Details are escaped; hook edits are
kept in metadata. Headerless groups remain headerless. No DOM-rendered event,
tool execution, provider call or execution receipt is fabricated.
Native `ToolManager.showToolCallError` separately requires a connected native
display and awaits actual error-notification mounting. Its **Show details**
control shows literal cause/message text and retires on owner/view loss; it
grants no tool execution, provider call or transcript write authority.

Ordinary invocation rows save source-style collapsed `<details>` with a
`Tool calls: ` summary grouping `displayName || name` values in first-seen order
(repeats shown as `name (count)`), followed by
`<pre><code class="language-json">` with two-space pretty JSON.
Parameters and results are parsed as JSON where valid and otherwise remain strings
in this display copy; original invocation metadata and parameter/result strings
stay unchanged. All dynamic values are escaped as literal text. Native fixed-policy
rendering and the approved browser independently sanitize `renderedHTML`. Visible
tool rows use the canonical `SillyTavern System` identity and stock system avatar
so participant quote formatting does not alter their literal JSON.
Transient Helper execution uses the same display for visible tool rows; stealth
rows keep blank `mes`. Formatter receipts are execution observations, not saved-row
progress text. This changes no API field, permission or compatibility flag.

Within a freshly approved native `formatMessage` or `action`, chat-scoped variable
APIs such as `replaceVariables` and `insertOrAssignVariables`, and variable effects
from `substitudeMacros`, may update only that generation's selected chat. This
applies to both the HTTP opt-in and native Helper `generate`/`generateRaw` for the
same chat. Writes preserve transcript rows and update active chat metadata used
by ordinary followup prompt rebuilds and later commits. Transient Helper followups
retain their admitted prompt without rerunning macros; later generations read the
saved variables. Awaited nested tool invocations inherit
this permission; `shouldRegister` and direct calls outside approval do not.
Detached work after callback return, cancellation, changed registrations or lost
ownership cannot write, even after generation completion. Message/history edits
and unrelated generation writes remain fenced; no additional request field is needed.

The browser registry accepts at most 32 tools, with 256 KiB UTF-8 bounds on each
parameter schema and the serialized catalog. Every tool's `formatMessage(args)`
runs before `action(args)` and must return at most 4096 UTF-8 bytes. A thrown,
invalid or oversized formatter result uses `Invoking tool: <name>` instead;
the freshly authorized action still runs after cancellation/ownership rechecks.
Formatter and action receive independently parsed parameters; formatter mutations
do not change the admitted action arguments, protocol rows or journal.
Actions may return text or JSON-serializable values, synchronously or promised.
Non-string values use source `JSON.stringify`; the serialized result is bounded
to 1,000,000 UTF-8 bytes. Undefined, unserializable or oversized results become
error receipts without rerunning the action.
Progress text remains an execution observation, not invocation-row `mes`. Stealth still
formats and retains display receipts; it omits visible invocation rows, not
protocol history or journal receipts. Registered snapshots cannot
combine with explicit `tool_metadata`; a manual `tools` catalog instead bypasses
the registry and uses the external executor lifecycle.
Helper `tool_metadata` requires `client_tool_execution: true` and every and only
the exact catalog names, each mapped to `{displayName,stealth}` with a 1–200
character string and a boolean. Cancellation, lost responses and restarted
workers never authorize callback or provider replay. See the
[managed browser generation contract](reference/tavern-helper.md#managed-browser-generation)
for named claim/result operations and bounds.

Approved-browser registered tools, including stealth tools, show nonempty, valid formatter text
as literal **Tool Calling** progress only after a fresh durable per-call claim,
before the action. Each call's progress clears on return, failure, cancellation or
realm retirement without clearing other calls; an empty formatter omits progress.
Fresh persisted error receipts are aggregated per batch into a five-second error
toast, suppressed after cancellation. Clicking opens literal **Tool Calling Errors**
details, including after completion, only while the same approved realm survives.
Presentation grants no replay, provider approval or writes. Native HTTP/headless
journal receipts are unchanged and imply no notification UI; no API field or flag
is added, and full `ToolManager` / `toolCalling` support remains unclaimed.
Browser direct ToolManager calls and captured ToolDefinition methods retain the
same realm ownership fence before execution and after awaited callbacks. Retired
realms cannot register/unregister tools, project tool deltas, run later catalog
predicates or publish late catalog fields. These checks do not authorize batches.
Tool registration predicates use source JavaScript truthiness after awaiting:
falsy values exclude the tool; truthy values include it without executing its action.
Thrown/rejected predicates still fail preparation and retirement prevents later
predicates or publication. `browser-v105` requires fresh exact-code approval.

Perplexity uses its fixed official endpoint, a separate write-only credential and
`perplexity_model`; it does not inherit reverse-proxy settings. Native source
generation supports it, while Helper's nine `custom_api.source` IDs stay unchanged.
Its provider-status catalog check returns `422` without a network request.

Saved custom-provider model discovery and Helper `getModelList` return the complete
valid unique catalog within a 2 MiB provider response, without a row-count cutoff.
Oversized responses fail rather than returning partial model lists. This does not
change the separate provider-status check's bounded observation contract.

The separate client in `client/` provides a **Presets** page for editing and
importing Chat Completion, context, Instruct, system-prompt and reasoning-template JSON. It uses the
existing [named preset endpoints](reference/prompts-and-presets.md): imports
become editable drafts, saving checks the inspected file revision, and activation
is a separate action with active-configuration checks and explicit connection
change consent. The companion continues to serve only the API.

Source-shaped Helper preset edits also round-trip image/video flags as
revision-checked metadata. This does not enable provider media or expand the
raw `/preset-settings` patch whitelist.

Approved source-browser preset creation and replacement use absence CAS or
single-use read bindings with native active/file revisions. Selection, deletion
and rename use the durable callback lifecycle, including source-ordered active
fallback. BEFORE callbacks may edit public non-connection current settings;
activation applies those edits and then the incoming preset in one revision-checked
write. Browser `loadPreset` is asynchronous; await its `Promise<boolean>`.
Source `getPresetApplicationPromise()` observes the latest actual OpenAI application
with stable promise identity, including its failure or teardown; it never grants
continued execution after old-realm retirement.
Source-browser message block redraws preserve row identity without saving or
emitting rendered events. Hidden-message and read-only checkpoint indicators do
not grant chat navigation or checkpoint/branch writes.
Explicit setting deletions survive default merging and later unrelated saves.
BEFORE name reads expose the incoming selection without publishing its settings or
granting its script scope. Ordinary listener exceptions still finalize valid preset
edits before reporting failure; cancellation, invalid edits, failed checkpoints and
authorization failures do not grant this finalization. Browser publication retains
the mandatory old-realm destruction and fresh review boundary.
Successful selection or mutation destroys the old realm and requires a new code
review; provider connections and credentials are not editable through this bridge. See the
[browser resource contract](reference/tavern-helper.md).

Approved source-browser Persona creation, replacement and asynchronous updaters
use single-use `personas.inspect`/`personas.commit` bindings. Image preparation
accepts bounded Blob/File bytes or owned PNG filenames, not fetched URLs, and
rechecks the plan and owner before native publication. Actual writes require
realm destruction and fresh review; duplicate creation remains a `false` no-op.
Inspection/updater inputs preserve stored descriptor types and explicit nulls,
applying source defaults only to absent fields; connections remain detached and
credential-redacted. These reads do not relax native validation of returned writes.
Explicit replacement or update of `current` (also the empty selector) can bind
an unregistered selected PNG. It retains that avatar's descriptor, unlike new
creation. Omit the name to use the ID or supply a nonblank name. Upsert rejects
an unregistered current image; use explicit replacement to register it.
The browser source snapshot keeps raw Persona name mappings separately from its
string directory: source current-name reads return the raw value or null.
The read-only source `power_user` also exposes `persona_allow_multi_connections`,
preserving stored true/false and defaulting to false when absent. This query does
not enable automatic Persona selection or grant settings-write authority.
The approved source `personas.js` module exposes `autoSelectPersona` using source
current/avatar/name precedence, without new write authority: explicit selection uses
`personas.select.start {id,expectedRevision}`, with the revision taken directly
from `personas.read.revision`, then `personas.select.poll`, `personas.select.ack`
and `personas.select.cancel`. This requires `data`, not `persona-auto`, and permits
selection without a conversation. Awaited hooks, durable pending/terminal receipts
and no-replay rules match the automatic lifecycle; see the
[Persona lifecycle contract](reference/tavern-helper.md#explicit-source-persona-lifecycle).
During Persona publication, `generation.prompts.poll` remains observation-only
and available to the approved realm; prompt registration changes, callback ACKs
and new provider admissions remain fenced.
Both explicit and automatic `character_edited` hooks may acknowledge `{character}`
from `args[0].detail.character`; greeting preparation uses the edited public name,
first greeting and nested alternates without saving the card. `browser-v87`
requires fresh review. Group member lookup observes prior local avatar/name edits;
with `live-chat`, fresh group greetings await selection, receive and render for
each member before selecting the next. The transcript is saved after all hooks.
Single untainted user/system rows also await the edited hook, preserving checked hook
variable writes without replacing history or emitting greeting receive/render events.
Native Author's Note Slash commands (`/note`, `/note-depth`, `/note-frequency`,
`/note-position`, `/note-role` and their source aliases) now read effective defaults
or update the selected character/group metadata with revision/admission fences.
Empty arguments never persist defaults or expand stored macros. See the
[native Slash contract](reference/tavern-helper.md) for aliases and invalid-input rules.

Native `/regex name=... text`, `/regex-state name` and `/regex-toggle name` use
saved global → preset → selected-character rule order. Named execution runs in
the bounded macro/regex Worker, not the server event loop; it does not apply
placement/depth filters or an additional whole-output macro pass. Existing scope
approval is required for character/preset execution or toggling; unlike upstream,
these commands never implicitly grant a scope. Browser writes retire the reviewed
realm; duplicate admission IDs are observation only.

Native `/regex-preset` reads the current saved preset ID. Use `/regex-preset Name`
to select by name or ID. The command needs existing grants for affected scopes
and reloads the conversation. Inspect saved settings and the command receipt
after any error; do not replay a selection.
Source `deletePersona` uses `personas.delete` for native avatar/default cleanup,
source-ordered successor selection and the explicitly selected chat's auto-lock
and pristine greeting. Missing/ambiguous deletion remains a non-retiring `false`.
The current selector also deletes a selected owned image without a registered
name. Browser deletion rechecks the image digest after the plan check. Ordinary
HTTP deletion still requires a registered Persona.
After the old realm stops, the trusted client refreshes the saved Persona list
against the returned revision. Immediate refresh includes deletion, debounced
refresh waits one second, and `none` skips it. Old scripts do not resume.

Approved source-browser modern `setChatMessages`, `createChatMessages`,
`deleteChatMessages` and `rotateChatMessages` use four named native operations
with durable admission, effect-free preparation and final plan/transcript/owner
checks. They require explicit account-data consent and a selected conversation;
earlier approvals need review of the `browser-v18` plan. Actual publication always
destroys the old realm for fresh review, even with `refresh:none` or live-chat
enabled. Duplicate or uncertain receipts never replay. This is not arbitrary
mutable ST chat/saveChat persistence; see the [chat-write contract](reference/tavern-helper.md#source-browser-modern-chat-writes).
Batch message updates apply `extra` only alongside `message` or `data`; `extra`
alone neither changes metadata nor overrides `swipe_id`. Numeric-keyed legacy
swipe variables remain readable and retain their other slots during edits.

Native message-variable editing is available when `resources.messageVariables`
or `resources.groupMessageVariables` is true. Read and replace the selected
swipe's JSON object with `GET`/`PUT` at
`/chats/{chatId}/messages/{index}/variables?characterId=…` or
`/groups/{groupId}/chats/{chatId}/messages/{index}/variables`. The index is the
existing paged/stored-row index: a metadata header occupies index 0 and cannot
be edited; a headerless group starts at 0. Saves require the inspected revision
and reject any transcript, selected-swipe or selected group-descriptor drift,
as well as active or unresolved generations. Other rows, metadata and swipes
are preserved; legacy numeric-key swipe maps normalize to arrays on save.
Absent/null variables read as `{}`; malformed containers are not repaired.
The 7 MiB variable and 8 MiB complete-transcript limits apply without truncation.
Generic saves neither evaluate macros nor enforce a script schema. Native
schema validation is a separate explicit live-runtime action using type
`message` and the exact selected conversation/message; see the
[message-variable contract](reference/chats.md#message-variable-editing).

Native raw-character lookups expose the V1 text mirrors for nested V2/V3 cards
without changing their stored representation.

Deprecated source-browser `setChatMessage` uses its own `chat.set-legacy`
operation, preserving string shorthand, single-swipe edits, source refresh modes
and native macro evaluation rather than batch-edit normalization. Local macro
effects share the edited row's publication; global effects may precede an
uncertain transcript write. Missing rows are no-ops; existing-target saves retire
the realm before caller continuation, even under live-chat. The separate explicit
snapshot save below does not enable mutable chat state. See the [legacy write contract](reference/tavern-helper.md#source-browser-legacy-single-message-writes).

Data-approved source `script.js.saveChat({chatData,withMetadata,mesId})` saves an
explicit complete raw snapshot of the selected character conversation through
`chat.save` with `{messages,metadata}`. It preserves opaque header/row fields,
does not evaluate macros or regex on submitted text, and merges `withMetadata`
over the current metadata only in the browser adapter. Native persistence replaces
the full ordered message list and metadata against the reviewed transcript.
`chatData` takes precedence over the inclusive `mesId` prefix; omitted data uses
the complete immutable snapshot. A deep-equal save preserves original bytes and
may continue; publication retires the realm, including under live-chat. Cross-chat
names and force-overwrite attempts reject. Earlier grants require `browser-v28`
review. `saveChatConditional`, `saveMetadata` and `getContext().saveChat` save the
complete selected character or attached group snapshot through the same operation,
after variable flushing. Concurrent conditional saves wait at most one second;
timeout or failure never submits a replacement or replays an uncertain save.
See the [snapshot contract](reference/tavern-helper.md#source-browser-explicit-snapshot-saves).
Source `saveChatDebounced()` coalesces trailing calls for one second and saves the
latest complete snapshot. `cancelDebouncedChatSave()`, an explicit conditional
save, pagehide or freeze cancels the pending timer without cancelling admitted
writes. Delayed failures are diagnosed once without retry.
Source `extensions.js.saveMetadataDebounced()` and its context alias have an
independent one-second trailing timer that calls the current context's full
`saveMetadata` binding. `cancelDebouncedMetadataSave()` cancels that timer;
`clearChat`, pagehide and freeze cancel both timers. Automatic variable CAS
flushing remains independent; a pending timer never authorizes generation.

The source message-row **Embed file** control requires `data`, `files` and
`live-chat` approval under `browser-v44`. It uploads up to 100 selected files:
bounded UTF-8 text files keep their account-file descriptors, while sniffed
image/audio/video files append source `extra.media` descriptors. Text and media
each have separate 4 MiB per-invocation totals; each media file is at most 4 MiB.
Only raster BMP/PNG/JPEG/JFIF/GIF/TIFF/WebP, WAV/MP3/OGG/FLAC and MP4/WebM are
accepted as media; unsupported binary/document formats reject. The awaited
`MESSAGE_FILE_EMBEDDED` hook sees only the target mutable, then source displays
attachments and saves the complete selected snapshot. Publication retires the
realm; cancellation/conflicts never replay, and already uploaded files remain
for inspection. `chats.js.populateFileAttachment(message,inputId?)` appends
descriptors to caller-owned mutable messages under `data` + `files` without
emitting or saving. Ordinary Generate composer attachments remain text-only.

Source message-row **Hide message** / **Unhide message** controls require only
`data` approval under `browser-v30`; files, generation and live-chat grants are
not needed. They change the selected row's prompt visibility through the existing
atomic `messages.visibility` operation. A verified live-chat receipt updates the
row in place. Otherwise a write retires the realm for fresh review. Double
clicks submit once; stale rows and failed/unknown writes never automatically retry.

Source `/messages` (`/message`) filters the approved conversation by range, role
and visibility. `/message-name` and `/message-role` read the last row by default.
Writes use `messages.sender` and require fresh review unless `live-chat` was
granted. A live script sees the saved sender before the row redraws.
Source `/cut`, numeric `/del` and `/delname` remove messages without prompting.
Plain `/del` opens selection mode; **Delete** truncates the selected tail once
through `messages.truncate`. **Cancel** leaves the transcript unchanged.
Without live chat, a saved deletion stops the pipeline for review.
With account data, scripts can create, edit, copy and delete Personas, including
avatars. Set `avatar=prompt` with files approval to choose a Persona image.
Cancel skips only the image. Deletion prompts unless silent=true. Read registered Persona pixels via
personas.image with the avatar id and current catalog revision. Do not replay
a write if a callback or a receipt is lost.

With account data, /persona-set (/persona, /name) selects by name or avatar.
Use mode=lookup to avoid a temporary name on a miss, or mode=temp for an
alias without changing the Persona. A changed greeting without live-chat
approval stops the realm; review the saved result instead of retrying.

With account data, /persona-lock, /lock and /bind update the selected
Persona's chat, character (group in a group chat) or default lock. Locking an
unbound current avatar registers its owned image under the current user name
and awaits PERSONA_CREATED before changing the lock. Queries and unlocking
never register. Inspect both settings and lock after an interrupted save. Changing a
lock does not authorize automatic selection or greeting refresh. Query the
default lock after an explicit on or off: either toggles the marker.
With notifications on, replacing a character or group connection lists the
unlinked Personas even if the Persona panel is open.

Source `/persona-sync` (`/sync`) writes the selected Persona name and thumbnail
on matching user messages. Use `quiet=false` for a local confirmation. With live
chat, a nonempty conversation reloads even when no messages matched. A save
without live chat stops the script until fresh review.

Source **Edit message**, **Save message** and **Cancel edit** controls and
`script.messageEdit(id)` require `data` approval under `browser-v31`. The editor
uses raw text, source edit regex, trimming, macros, bias and selected-swipe
updates, then awaits `MESSAGE_EDITED` and `MESSAGE_UPDATED` before the fenced
`chat.save`. Only the edited row is mutable during `MESSAGE_EDITED`; siblings
remain frozen. Successful writes require fresh review. Cancelling discards the
manual draft without saving. Configured source automatic edit saving processes
input through the same pipeline and coalesces through the existing debounce;
cancel does not undo those already-applied automatic edits. Failed manual saves
retain a copyable draft and never retry. This does not grant arbitrary mutable
chat globals; the separately bound reasoning editor is described below.

Under `browser-v32`, `.mes_edit_up` and `.mes_edit_down` add adjacent-row moves
with `data` approval only. The target and adjacent rows must be mounted; moves
swap the complete canonical stored rows and existing DOM rows, including `mesid`,
`#id` and `last_mes`. The raw unsaved textarea draft remains untouched; the move
saves the unchanged stored messages, preserving opaque/swipe fields and metadata
without running edit regexes, macros, hooks or input transforms. Moves are
single-flight. A failed or uncertain move restores the stored snapshot and DOM,
retains a copyable draft, disables further mutation and diagnoses once; it is
never replayed. An actual saved move retires the realm for fresh review; an
unchanged save may continue the editor. This is not full editor parity and adds
no native API endpoint.

Under `browser-v33`, `.mes_edit_copy` confirms duplication of the complete stored
message immediately after the edited row, replacing only `mes` with the raw
textarea draft (respecting `trim_spaces`) and `send_date` with the current time.
Swipes, swipe metadata, opaque fields and chat metadata are retained. It does not
apply the edit regex/macro pipeline or synchronize the copied selected swipe.
`.mes_edit_delete` honors `confirm_message_delete` (default true), including the
last assistant's choice between deleting its selected swipe or the whole message.
Data-approved scripts can read `power_user.confirm_message_delete` and
`power_user.trim_spaces` from the same refreshed settings as the editor. Both
default to true. Reading them does not allow scripts to change either setting.
Whole-message deletion also removes contiguous preceding system tool-call rows
and emits awaited `MESSAGE_DELETED` with the new chat length. Swipe deletion
selects the next surviving alternative (or the previous one at the end), restores
its timing/extra fields and awaits `MESSAGE_SWIPE_DELETED` then `MESSAGE_SWIPED`.
Deletion taints chat metadata. Both actions use existing fenced `chat.save`;
successful writes retire the realm for fresh review, while failed/unknown writes
retain the draft without replay. Source slash-command clicks bypass confirmation
and delete the whole row; listener exceptions are diagnosed by the source emitter
without aborting deletion. Unlike the source whole-message debounce, this
bridge awaits the save receipt after its deletion hook. Full editor parity
remains incomplete.

The source `/script.js` exports `deleteMessage(id, swipeDeletionIndex?,
askConfirmation?, deleteToolCalls?)` and `deleteSwipe(swipeId?, messageId?)` share
that fenced lifecycle without opening an editor. Explicit swipe deletion also
supports non-current and unmounted swipes; deleting a non-current alternative
preserves visible text/extra and emits no `MESSAGE_SWIPED`. Whole-message deletion
requires a mounted row, as in source. Another active editor must first be finished
or cancelled. Unknown writes fence subsequent calls until fresh inspection.

`browser-v34` adds data-approved source reasoning edit, save, cancel, add and
confirmed delete controls. Reasoning uses raw text; manual Save expands macros
before the reasoning edit regex, preserves spaces, and sets `reasoning_type` to
`edited` for an existing truthy type or `manual` otherwise. Equality is checked
before regex; an unchanged value closes without saving. Reasoning-only writes
retain visible text, swipes, opaque fields and chat metadata without tainting it.
Delete clears `reasoning`, `reasoning_type` and `reasoning_duration`, retaining
display overrides and other extra fields. Automatic input saving uses raw edit
regex without macros and the shared one-second debounce; Cancel does not undo
already-applied automatic edits. Add opens absent/hidden reasoning and awaits
the source unchanged conditional save.

Main and reasoning drafts on the same row share one owner: either Save serializes
both once; main Cancel closes both, reasoning Cancel leaves the main draft.
Another row and structural copy/move/delete require finishing or cancelling
reasoning first. Unlike source fire-and-forget cross-editor clicks, joint Save
is ordered: main edit/update hooks, one fenced save, then reasoning redraw/event
only after a verified unchanged receipt. An actual publication retires the realm
even with live-chat approval, so no stale post-save `MESSAGE_REASONING_EDITED` or
`MESSAGE_REASONING_DELETED` runs. Fresh review renders the saved reasoning.
Failed/unknown saves retain copyable drafts and never replay; old approvals
cannot acquire this behavior. No new native endpoint or full compatibility flag.

`browser-v35` adds source `closeMessageEditor('message'|'reasoning'|'all')`
(default `all`) and editor Escape handling. Message/all cancellation closes
both same-row drafts; reasoning cancellation leaves the main draft. With
automatic saving disabled, Escape cancels both. With it enabled, Escape finishes
a main edit through the shared save, or closes standalone reasoning while
retaining already-applied automatic values and their debounce. Accepted Escape
returns focus to the script composer. Composition, prevented events and open
source popups are ignored; pending, failed or stale edits cannot be discarded or
replayed. Teardown removes the keyboard handler. Earlier approvals remain invalid.

Under `browser-v184` source QuickReplies expand templates against the captured
browser draft (including `{{input}}`), not the native composer. Changing that
draft while the callback runs stops the write. Sending still requires a separate
permission and confirmation of the expanded text.
With fresh `browser-v185` approval, indexed QuickReply scripts and commands
produced by template expansion share the source chat input's busy state and
pause/stop controls. A busy input ignores those scripts and send clicks. Named
scripts still run independently. Stopping cancels the enclosing Slash invocation.

`browser-v200` routes plain QuickReply sends through the same source `Generate`
hooks and command processing as direct sends. Trusted-parent consent reviews the
post-hook input. Pending attachments remain selected through review; denial,
cancelled preparation or upload failure does not consume them. Successful input
commit consumes only the exact approved draft and selection once; a lost receipt
does not dispatch or replay. The retired `/browser/send/*` endpoints are removed.
Exact-empty character drafts may continue the assistant tail only without files;
empty drafts with attachments use normal generation.

`browser-v36` adds the source composer's multiple-file text picker, textarea
paste, composer drop and remove/reset controls under separate `data` and `files`
approval. Selection checks text locally without uploading (100 files/4 MiB
combined). The picker also accepts media for manual `/send` and approved source
ordinary generation; names and byte sizes reflect the pending selection. Reset, chat
changes, clear and teardown discard queued late reads, and generation locks the
picker. Reset releases the picker even if a read or converter is still pending.
Check account files before retrying an interrupted upload. `browser-v143`
requires fresh review; selection grants no provider dispatch.

`browser-v37` adds the caller-owned QuickReply `ButtonUi` bar and popout when
the reviewed source imports its virtual module. The adapter uses settings and
visible links supplied by the caller; it does not read QuickReply account
configuration or grant send authority. It mounts only into the caller's own
`#send_form`, and popout drag state persists as the single `qr--popout` geometry
entry under `data` approval. Earlier browser approvals need fresh review.
`browser-v38` adds bottom-right popout resizing when desktop moving UI is enabled.
The same geometry entry stores width/height, source `resizeUI` listeners receive
the popout ID, and hide/refresh cancels active gestures. Earlier plans require
fresh review; this does not enable automatic QuickReply execution or sending.
`browser-v69` binds the bar/popout to its original document and live approved
owner. Page retirement removes both views and cancels gestures; revoked owners
cannot render again. Retained controls from a hidden or replaced view cannot
switch modes or save settings. This does not authorize caller reply execution.
`browser-v70` applies that owner fence to QuickReply context menus and submenus.
Detached menu nodes cannot invoke callbacks or expand; page retirement also
prevents retained menu objects from reopening. Normal hide/reopen remains allowed.
`browser-v71` adds data-approved source `getOneCharacter(avatar)` refreshes of an
existing catalog slot. Retained read-only array references observe the new card;
old card objects remain immutable. Macro card fields and selected scoped regex
follow that refresh without granting execution, card writes or navigation.
Changed approved code or rendered conversation still requires fresh review.
Full `getCharacters` catalog/group/UI reload remains unsupported.
`browser-v72` adds `personas.avatars {}` for the actual source image-filename
inventory behind `getUserAvatars(false)`. It includes unregistered files, excludes
missing named Personas and sorts with the source locale collator. Reads decode no
pixels and change no settings, identity or avatar files. The inventory is bounded
to 512 images and 10000 directory entries; overflow and unsafe directory paths
fail without truncation. Listing does not authorize rendering or avatar writes.
In an approved data browser, `getUserAvatars(true, avatarId)` instead uses
`personas.render {expectedRevision}`. This can register missing image files as
unnamed Personas without selecting them. The isolated Personas drawer supports
search, sorting, paging and selection. It does not grant avatar upload access.
With fresh `browser-v190` data approval the drawer remembers name sort order,
page size and grid view for the account. Search relevance stays temporary.

With fresh `browser-v191` automatic Persona approval, missing current avatars are
repaired in locale filename order. A missing default image clears the default
marker but does not cancel this chat's selection or configured lock.

With fresh `browser-v192` data approval, `favsToHotswap()` renders up to 25
favorite characters and groups using the account's inspected sort preferences.
Shortcut clicks use managed chat selection; switching targets destroys the old
realm and requires fresh review. Rendering does not authorize new avatar pixels.

With fresh `browser-v193` data and managed-generation approval, source `setFloatingPrompt()` updates the
shared Author's Note injection and live `shouldWIAddPrompt` export. It uses user
message intervals, account defaults and character before/after/replace rules;
calling it does not save chat metadata or dispatch generation. The complete
upstream Author's Note editor is not installed.

With `browser-v186` approval, an existing drawer follows confirmed Slash edits
and marks the current Persona, default and chat or character/group locks.
With fresh `browser-v187` approval, use the drawer to toggle the current
Persona’s default, chat and character or group locks.
With fresh `browser-v189` data approval, **Connected personas** lists the
Personas linked to the selected character or group. Click to switch, Shift-click
to unlink one, or choose **Remove All Connections** to unlink them all from
that character or group. Unlinking leaves the active Persona and chat lock alone.
`browser-v73` supplies isolated source theme tokens and base control/button
primitives before the already-inspected extension CSS. They are a lower-priority
layer, so package/caller styles still win. No upstream stylesheet or SPA route is
restored, and the changed document requires fresh browser review. The real Vue
script-button strip supports source order/visibility, literal labels, per-script
events and preserved composer focus. `browser-v75` also protects the inspected
4.12.2 destination function against selecting a script strip as its own combined
target. Ordinary/combined transitions and caller-owned bar/combined-target
replacement relocate the actual Vue nodes without restarting scripts. Other
compiled destination bodies fail inspection; installed files are not modified.
This does not supply the account QuickReply settings UI or full theme management.
The source editor's modal surface uses the same lower-priority theme primitives;
packaged offline icons load before source controls mount, without opening a picker.
The source toolbar also uses the upstream icon-button sizing primitive. The real
global workflow covers empty-folder creation/cancellation, offline icon choice,
renaming and cancelled/confirmed deletion without changing executable identities.
Source script-editor cancellation leaves storage unchanged. Confirmed global
script name/content/info or membership changes return a durable `requiresReview`
receipt and retire the realm for fresh code inspection. Exact duplicate saves
observe that receipt, never repeat publication. Button/data-only edits retain
code approval; malformed script replacements reject before publication.
The actual source file chooser imports global script, legacy `buttons` and folder
JSON with fresh IDs and a disabled top-level item. Executable additions require
fresh review; empty folders retain the owner. Real completed downloads verify
script/per-child folder variable and button exclusions without changing storage.
Device downloads require separate approval and do not write account files.
`browser-v76` also connects the real selected-character script editor to a
Helper-only, revision-fenced card transaction. Cancel leaves the card unchanged;
confirmation and character script enable changes retire the realm for fresh review.
Only `characters.source-settings` with exact `{avatar,settings}` is admitted:
the selected avatar must match the inspected plan, raw card/PNG metadata and all
other extensions remain intact, and duplicate request IDs only observe receipts.
The exact inspected 4.12.2 writer is adapted in the served bundle, not the installed
package. No broad legacy character HTTP route or arbitrary extension-field writer
is provided. This is source script management, not general character-field access.
`browser-v77` routes the inspected source preset-script writer through the existing
revision-checked `presets.extensions.write` operation, scoped to `tavern_helper`.
Both the active preset namespace and named file are updated, without copying
named sampling/provider fields into active settings. Cancel writes nothing;
confirmation and enabling retire the realm and require fresh review. Private and
unrelated fields remain on their original active/file identities.
The source's synchronous `oai_settings.extensions` edits stage only in an isolated
realm-local draft; ordinary `saveSettingsDebounced` cannot persist that draft.
Provider/sampling/prompt snapshots remain read-only.
Helper `getPreset` and `updatePresetWith` expose reasoning effort and enabled
image quality through source `String(...)`, including literal `undefined`, `null`,
Boolean and numeric spellings from legacy data. Disabled image input returns
`disabled`. Reads never repair storage; saving still requires supported enum values.
Approved-browser message headers preserve the source participant flex/baseline
containers and direct message-button sibling. The avatar column orders message
ID, generation timer and token count after the avatar; redraws preserve that layout.
Partial publication remains unknown and is never replayed. The real source target
selector also routes script/legacy-buttons/folder JSON imports and folder creation,
renaming, icon selection and confirmed/cancelled deletion to the selected character
or preset library. Scoped saves conservatively retire the realm even for empty
folders; cancelled edits and exports do not save. Real device-download receipts
verify script/folder JSON and per-child variable/button exclusions. Imports retain
unrelated fields, assign fresh IDs, disable the top-level item and never populate
the global library. `browser-v78` reads an entire selected file batch before one
ordered library append, preventing character saves from dropping later files.
Bad JSON/schema files show source error toasts and are skipped; an entirely invalid
batch leaves storage and its owner unchanged. Changed/missing/duplicate compiled
importers fail inspection. Real pointer gestures also verify same-library root and
folder-child ordering and script moves into/out of folders in all three scopes,
without losing rows, IDs or unrelated settings. Flattened script reordering requires
fresh review; regrouping disabled global scripts with unchanged flattened order
retains its owner. Every scoped save still retires the realm. These gestures execute
no disabled scripts and create no account files or generations. Cross-library
moves/copies, general character/preset import/export and complete script-editor
parity remain outside this verified workflow.

With data approval, the source settings object also receives only a realm-local
`quickReplyV2.isCombined` display snapshot. It does not receive account QuickReply
definitions, automation flags or execution authority.
`browser-v39` additionally exposes explicit caller-owned
`AutoExecuteHandler.bindLifecycle()` returning `{ ready, dispose }`. It binds
source automatic triggers only after a reviewed script calls it, requires data
approval and an initialized source chat context, and retires subscriptions on
disposal/pagehide/freeze. Startup precedes a bounded event queue. It does not load
account QuickReply settings, grant sends or cancel already-running caller code.
`browser-v40` adds caller-owned QuickReply context menu/tree modules, including
source chaining, parent-label replacement, cycle filtering and caller executor
callbacks. The bounded DOM menus use literal labels and retire on outside click,
Escape or page retirement. They do not import account settings or grant sends;
earlier browser plans require fresh review.

`browser-v41` observes source `online_status` after `GENERATION_AFTER_COMMANDS`
and before input handoff/admission. Offline source `Generate` returns `undefined`
without consuming draft/files or contacting a provider; dry-runs still assemble.
Nested group members recheck that observation after their own awaited hooks.
Connection observation never replaces provider consent or credential capture.

`browser-v55` binds all five source managers' file-only
`PresetManager.savePreset(name,preset,{skipUpdate:true})` calls. The approved data
owner sends `presets.source.save` with
`{kind,name,expectedRevision,expectedActiveRevision,preset}`. Revisions come from
the inspected snapshot; null file revision asserts creation. Source public JSON
is saved without import-schema coercion; nullish input uses the source active
serializer. Existing private leaves remain native; new files inherit none.
Active settings are never changed or selected, even for the selected name.
Success returns `{kind,name,revision,requiresReview:true,fresh}` and retires the
realm. Duplicate/uncertain receipts never authorize replay.

`browser-v56` adds default save-and-select for context, instruct, sysprompt and
reasoning managers. The same request adds `select:true` and
`revisions:[{kind,revision,activeRevision}]`: both context/instruct rows for
either of those managers, otherwise the target row alone. The target row must
match the top-level revisions. All are checked before publication; saving and
selection share one durable request. Native binding/mode rules still apply;
reasoning changes only its name and delimiters. If selection fails after saving,
the file remains and the outcome is unknown, never replayable. Staged callbacks
and generic server VM writes remain unbound; no source UI/list/events are
fabricated. Earlier browser approvals require fresh review.

`browser-v57` binds the OpenAI manager's default save to `presets.mutate` with
`{invocationId,action:'save-source',name,expectedRevision,expectedActiveRevision,preset}`.
It saves source public JSON once, then runs the existing filtered BEFORE and
native activation lifecycle. The saved file and original active revision remain
bound across awaited preparation. Callback edits affect activation, not the
saved public file. A failure after publication retains that file and reports
unknown without replay. Connection consent, source-plan checks and cancellation
remain enforced; the old realm retires before source continuation.

`browser-v58` binds the Instruct manager's embedded `system_prompt` confirmation.
Yes saves and selects `[Migrated] <name>` before saving the instruct template;
No discards the embedded field without changing the current system prompt.
The single `presets.source.save` request adds `systemPromptMigration:{save:false}`
or `{save:true,revision,activeRevision}` with the inspected migrated sysprompt
file/active revisions. It is valid only for a truthy embedded Instruct prompt.
All affected revisions and supplied JSON are checked before writing. Even with
`skipUpdate:true`, Yes migrates and selects the system prompt; only instruct
selection is skipped. A later failure retains partial state, reports unknown
and consumes the realm without replay. No decision is inferred for raw requests.

`browser-v59` binds source `PresetManager.updatePreset(options)` and
`savePresetAs()` to the same controlled source save. Update serializes current
settings under the selected name and preserves `skipUpdate`. Save As uses the
source name-input popup, initially filled with the selected name; cancel/empty
input writes nothing. A confirmed name uses inspected target/active revisions
and the existing default save-and-select lifecycle. Revoked/retired realms and
staged BEFORE callbacks cannot publish. No additional endpoint or replay path is
introduced; successful publication still retires the old realm before continuation.

Browser inspection, grants and owner identities use the same bounded preset-name
rules as native preset storage. Names containing `#`, `%`, spaces and Unicode are
literal names, not resource IDs; separators, control characters, unsafe suffixes
and names exceeding 200 UTF-8 bytes remain invalid. Character, group and chat IDs
retain their separate identifier rules.

`browser-v60` binds source `PresetManager.deletePreset(name?)`. This differs from
the Helper deletion API: an explicit name removes its selector option and file
without loading fallback settings, even when that option was selected. An omitted
or falsey name deletes the selected option and loads the first remaining option;
an empty catalog leaves active settings unchanged. OpenAI uses JavaScript object
key enumeration for this fallback, including integer-like names; other managers
use their inspected array order. Missing names reject rather than removing an
unrelated entry. Built-in deletion hides that account's template; it never deletes
shared packaged bytes or reveals a built-in beneath a removed override.

Advanced managers send `presets.source.delete` with
`{kind,name,expectedRevision,expectedActiveRevision,catalog:[{name,revision}],selectFallback,revisions}`.
The complete inspected catalog and active revision fence deletion. `selectFallback`
records implicit deletion even when no entry remains. When fallback exists,
`revisions` binds its template and any same-name context/instruct counterpart;
otherwise it is empty. OpenAI uses `presets.mutate` with the same fields plus
`{invocationId,action:'delete-source'}`, and empty `revisions`; its fallback runs
the existing filtered BEFORE callback before settings/file publication. No provider
connection consent is inferred. Success retires the old realm; partial or uncertain
publication is retained, reported unknown and never replayed. After-change UI and
replacement scripts are not fabricated.

`browser-v61` binds source `PresetManager.renamePreset(newName)`: save current
settings under the replacement name, select it, then remove the old selected
file/option. It does not copy the old named file and differs from Helper rename.
An occupied replacement is overwritten against its inspected revision; the
replacement's private fields remain native. Names equal after source case/accent
normalization reject without writing. Advanced managers use
`presets.source.rename` with
`{kind,name,newName,expectedRevision,expectedNewRevision,expectedActiveRevision,catalog:[{name,revision}],preset,revisions}`;
`expectedNewRevision:null` asserts creation and `revisions` binds the replacement
and its context/instruct counterpart. OpenAI uses the same fields with
`presets.mutate {invocationId,action:'rename-source',...}` and `revisions:[]`.
Its BEFORE callback sees the saved replacement before the old file is removed.
Implicit Instruct rename retains embedded `system_prompt` without the explicit
save migration popup. Complete catalog/file/active observations precede writes.
Success retires the old realm; failure after saving retains partial state as
unknown and never authorizes replay.

`browser-v62` binds source `PresetManager.updateList(name,preset):void` for OpenAI,
context, instruct, system-prompt and reasoning managers. It synchronously stages
the realm-local option and selection, then applies the incoming public preset to
active settings. It never creates or overwrites a named preset file. Advanced
managers use `presets.source.update-list` with
`{kind,name,expectedRevision,expectedActiveRevision,catalog:[{name,revision}],preset,revisions}`;
OpenAI uses managed `presets.mutate` action `update-list-source` with the same
fields, `invocationId` and `revisions:[]`. The complete native catalog (at most
128 entries), nullable target revision, active revision and advanced paired
revisions fence publication. A new in-memory option may be the 129th local entry.
OpenAI BEFORE sees the incoming option; explicit callback saves remain separate
file operations. Success retires the realm for fresh review. Unknown outcomes
retain possible settings/callback effects and never authorize automatic replay.

`browser-v43` adds the optional source Helper audio bridge. The `audio` capability
is off by default and is usable only with explicit `data` approval; it does not
grant provider audio input/output, TTS or transcription. Realm initialization
observes `audio.snapshot` only and never starts playback. Settings and playlist
saves carry the inspected `expectedRevision`; playlist writes are fenced to the
owner's selected character/group chat and transcript, return `requiresReview:true`
and retire the realm. `audio.command` controls only an explicitly connected,
matching native client player and waits for its real acknowledgement. Durable
request IDs and player receipts observe exact duplicates without replay.
`browser-v84` hash-pins the source Controller and binds its playback, track and
progress controls to this native transport; its hidden audio element no longer
dispatches media. Without approval or a connected matching player, gestures fail
visibly and return to confirmed state instead of falling back to iframe playback.
Source master/channel settings still save through their existing watcher;
approved saves publish the matching native configuration without starting audio.
Browser `audio.command` distinguishes `play` (replace the first title-or-URL
playlist match) from source `audioSelect`'s `select` (URL-only match; preserve
existing entries and append missing URLs even when titles collide).
`seek` requires a finite `progress` percentage in 0..100 and forbids tracks/imports;
other actions forbid progress. It waits for actual media positioning without
starting playback. Unloaded/non-finite media, positioning failure and timeout
produce failure, not simulated progress. Ownership and duplicate-receipt fences
are unchanged; seek never writes playlists or transcripts.
`load` requires a track, selects it paused and waits for finite loaded metadata;
it never starts playback or writes playlist metadata.
The synchronous source `getCurrentAudio` getter starts a read-only, single-flight
`audio.snapshot` observation at most once per second while recently read (five
seconds of inactivity stops it). These observations update playback telemetry
only; they cannot refresh inspected write revisions or overwrite a newer command
receipt. Observation failures are visible to subsequent getters, and realm exit
discards pending observations without replaying playback.

`browser-v45` adds a data-approved swipe history picker through message counters.
It shows literal alternatives, expands/copies text, deletes existing alternatives
and selects an existing swipe on the last eligible assistant message without
generation. Historical messages are inspectable but cannot jump or delete their
current alternative. Selection preserves raw text, timing and per-swipe extras,
awaits `MESSAGE_SWIPED`, and uses the managed revision-fenced chat save. A saved
selection retires the realm and requires fresh review even with live-chat approval;
unknown saves cannot be replayed. Branch creation remains unavailable pending its
separate managed creation, navigation and itemized-prompt lifecycle.

`browser-v46` also exposes `/scripts/swipe-picker.js` with
`canOpenSwipePickerForMessage`, `canJumpToSwipeForMessage` and idempotent
`initSwipePicker`. A package import requires native startup `data` approval.
Eligibility queries never normalize or write the inspected transcript; historical
inspection remains distinct from jumping, and retired realms cannot reinitialize.

`browser-v47` uses the source mobile counter gesture: a 500 ms touch hold, cancelled
by movement, touch end/cancel, reinitialization or realm retirement. Its following
synthetic click is suppressed. Desktop click, explicit picker buttons and keyboard
activation remain available; gestures never authorize generation or bypass review.

`browser-v49` binds source OpenAI `PresetManager.selectPreset` to managed preset
loading under `data` approval. Use the exact string option from `findPreset(name)`;
invalid options reject locally. Existing revision/connection fences and filtered
BEFORE callbacks remain, including same-name application. Publication retires the
old realm before continuation; fresh review is required. The separate scoped
`skipUpdate:true` Helper settings save never changes active settings.

Chat Completion activation shares source-ordered legacy migration across HTTP
and Helper loading, before Helper BEFORE callbacks. It converts legacy provider
and model names, post-processing, media/system-prompt flags and catalog preferences
on a detached copy. Named files remain unchanged and migrated connection changes
still require consent. See [activation rules](reference/prompts-and-presets.md#ep-post-api-v1-presets-kind-name-activate).

`browser-v50` adds source `PresetManager.getDefaultPreset(name)` as a read-only
packaged-template lookup. It returns `{isDefault,preset}`, ignores user overrides
and hidden catalog entries, and never restores or activates anything. Browser
access requires `data` approval; malformed/unsafe defaults fail visibly. See the
[default preset endpoint](reference/prompts-and-presets.md#ep-get-api-v1-presets-kind-name-default).

`browser-v51` binds `PresetManager.writePresetExtensionField` for OpenAI, context,
instruct and system-prompt managers. Independent patches retain the differences
between active settings and the named file; both revisions are checked before
writing. Partial publication is unknown and never automatically retried. Data
approval is required and a dispatched write retires the old realm.

`browser-v52` binds exact-name `PresetManager.selectPreset` for context, instruct
and system-prompt templates. Target and companion revisions are inspected before
one settings publication; same-name selections reload the file. Instruct selector
changes preserve its enabled switch; system-prompt selection enables that prompt,
as in source. Bindings that would implicitly enable unsupported Instruct mode
reject before writing. Data approval is required; selection retires the realm,
never dispatches a provider request and never rewrites named templates. Other
live preset-manager mutation/UI entry points remain unbound.

`browser-v53` adds read-only `PresetManager.getPresetSettings(name?)`. Context
exports only the source control fields plus its three global switches;
Instruct/system-prompt exports filter transient/source-excluded fields. Reads
use inspected active values, not named files, and return detached public data.
The generic OpenAI manager retains the upstream empty serializer result; use its
existing dedicated settings APIs instead. Context globals are fenced across
snapshot loading. This adds no save/activation authority or upstream UI.

`browser-v54` extends the inspected snapshot and source manager to `reasoning`,
including detached list/active/extension reads, filtered settings exports,
packaged-default reads, revision-bound extension writes and exact-name selection.
Reasoning selection checks its own file and active revision, reloads same-name
templates and updates only `name`, `prefix`, `suffix` and `separator`. It preserves
automatic parsing, display and prompt-inclusion switches, opaque active fields,
provider settings and named bytes. Blank templates are valid; malformed fields
reject before writing. Data approval and fresh review are required; publication
retires the old realm and cannot replay. This does not bind source selector UI or
claim complete reasoning/preset compatibility.

## Native QuickReply buttons

`GET /api/v1/tavern-helper/runtime/quick-reply-buttons?characterId=...&chatId=...`
returns the reviewed, visible QuickReply projection for the active native runtime.
The response is an immutable SHA-256 revision over the selected account/chat links,
set metadata and visible replies. `POST /api/v1/tavern-helper/runtime/quick-reply-buttons/execute`
requires that revision, the active runtime `executionId`, and a fresh caller UUID.
The server rechecks the runtime owner, selection, library revision and button mapping
before executing the selected source Slash body. It never automatically retries a
lost response; callers must inspect the runtime and saved effects before clicking
again. This route is native-runtime-only and does not authorize browser or provider
network access.

### Account QuickReply settings

`GET /api/v1/tavern-helper/quick-reply-settings` returns only
`{revision,settings,warnings}`. `settings` contains boolean `isEnabled`,
`isCombined`, `isPopout`, `showPopoutButton`, a global `config:{setList}` and
`characterConfigs` keyed by exact avatar filename. Each ordered link is
`{set,isVisible}`; duplicates and visibility are retained. The first three flags
default to false and `showPopoutButton` to true. Without V2 settings, the source
legacy `selectedPreset`/`name`/`Default` and `quickReplyEnabled` fallback applies.
Missing settings return defaults without creating a file. Unknown linked sets
remain visible in reads with explicit warnings; corrupt storage rejects.

`PUT` on the same URL accepts exactly `{revision,settings}` and returns the same
document shape. Send every typed field, not a patch. The lowercase 64-hex revision
covers stored QuickReply V2 and legacy fallback state, independently of provider
and unrelated account settings; a stale revision returns `409`. Saves rebase onto
the latest unrelated settings, preserving private credentials and opaque stored
V2/config/character/link fields where their identities survive. Empty character
configs may be removed. Every referenced set must exist (`422` otherwise).

At most 4096 links total and 1024 character configs are accepted. Set names are
nonempty, contain no NUL and are at most 256 UTF-16 code units; avatar keys are
nonempty basenames other than `.`/`..`, at most 512 code units, with no NUL, slash
or backslash. Unknown request fields and
nonboolean flags/visibility reject. Settings storage is bounded to 16 MiB; the
existing catalog bounds remain 512 files, 1 MiB per set and 8 MiB total. Responses
are `no-store`; nothing is truncated to fit.

This API edits account flags and global/character links only. It never writes chat
metadata or set files, executes replies, starts generation, edits Helper scripts,
or grants runtime automation/send approval. It does not initialize source-browser
QuickReply UI or change browser bridge behavior. Explicit native automation review
and approval remain separate.



Ordinary source `Generate` accepts pending UTF-8 text attachments under separate
account-file approval: at most 100 files and 4 MiB total per send. MIME-selected
Markdown cleanup and sanitized Readability HTML extraction retain original
filename/size metadata and independently bound converted bytes to 4 MiB. Conversion
failure does not upload raw HTML. Uploads are not replayed, and user/file metadata
is committed only with successful generation;
cancelled or declined work leaves uploaded files available for inspection. Bias-only
normal input and empty continue leave files pending; file-only input does not use
`send_if_empty`. Awaited upload or publication preserves a newer textarea draft.
See the [source generation contract](reference/tavern-helper.md).

Source-browser `importRawChat` and `importRawWorldbook` use managed create-only
`chat.import` and revision-bound `worldbooks.mutate` with `method:'import-raw'`.
Chats retain strict raw JSONL rows without evaluating macros; Worldbooks retain
raw entry fields and drop unrelated top-level metadata. `importRawPreset` uses
`presets.mutate` with `action:'import-raw'`: save raw native preset JSON, then
select it through the guarded before-change lifecycle. Saving followed by a
failed or uncertain selection is inspectable and never automatically replayed.
Explicit `browser-v18` data consent is required; earlier grants need review.
Publication retires before successful source continuation, without stale callbacks.
See the [raw import contract](reference/tavern-helper.md#source-browser-raw-resource-imports).

`importRawCharacter(name,Blob)` uses `characters.import-raw` with bounded raw PNG
bytes. It preserves raw schema/opaque fields, extracts source Risu sprites,
creates or replaces the card, refreshes only a pristine explicitly selected
nongroup greeting, and saves a source-gated embedded Worldbook. These effects
are ordered, not transactional: partial publication is unknown and never replayed.
Browser-private credentials remain write-only. Publication requires fresh review
before continuation; imported scripts receive no execution authority.

`importRawTavernRegex(name,content)` synchronously accepts a local raw global rule,
then coalesces same-turn imports through revision-bound `regex.import-raw`.
Its `true` return is not a persisted receipt. Native limits, write-only credentials
and existing scope grants remain intact. Successful or uncertain publication
retires the realm and requires fresh approval; imports never authorize character
or preset Regex scopes or replay after a lost reply.

Source-browser `getTavernRegexes` remains synchronous. Modern global, character
and preset replacements and legacy scope-partitioned writes use `regex.inspect`
and `regex.replace` under newly reviewed `browser-v18` account-data approval.
Inspection returns only detached source fields and a revision bound to the
resolved targets. Async updaters execute once and cannot overwrite intervening
changes. Publication requires fresh review, does not grant Regex execution
scopes and never replays uncertain multi-resource effects. See the
[scoped Regex contract](reference/tavern-helper.md#source-browser-scoped-regex-edits).

`browser-v63` adds source `saveScriptsByType(scripts,type)` for global, selected
character and selected preset rules. Global/character saves use
`regex.source.inspect` and `regex.source.save`; preset saves reuse the source
PresetManager extension-field lifecycle for both active settings and the named
file. Unlike Helper rule conversion, these writes preserve raw names, IDs,
placements, find-macro substitution and bounded public opaque fields. Empty
arrays clear the target. Revision/owner checks, 512-rule/1 MiB limits and private
input rejection apply. Saving does not enable Regex or authorize a new scope;
publication requires fresh review and uncertain outcomes never replay.

`browser-v64` adds synchronous source `disallowScopedScripts(character)` and
`disallowPresetScripts(apiId,presetName)`. These remove existing authority only:
local permission reads change immediately, then `regex.source.revoke` persists
the first matching membership against the reviewed Regex revision. Missing
identities/memberships are no-ops. Actual changes require fresh review; uncertain
effects never replay. Rules, enabled state, other grants and private settings
remain unchanged. Adding authority with either source `allow*` function remains
unavailable and is not granted by ordinary data approval.

`browser-v65` additionally enables source `setExtensionPrompt` and the shared
`extension_prompts` registry only with independent data plus generation approval.
Before managed prompt assembly, the existing collection barrier resolves each
source predicate once in sorted-key order, drains registrations queued by those
predicates, and returns a bounded data-only snapshot. Raw keys, position, depth,
role and WI scan flags are retained; replacements/deletions take effect on the
next collection without saving account settings. Cancelled or retired owners
cannot publish late predicate results. This uses the managed filter semantics,
not unrestricted source DOM or provider access.

`browser-v66` adds source `getExtensionPromptByName(name)` and
`getExtensionPromptMaxDepth()` (10000). Named queries await the entry's predicate
before expanding its current value, preserve whitespace and return an empty
string for missing/excluded entries. Rejections remain visible. Both named
queries and managed collection preserve the original prompt entry as predicate
`this`; collection still captures data before awaiting. Ownership loss prevents
late query macro evaluation. These queries never dispatch providers or save the
registry.

`browser-v67` also provides `getExtensionPrompt(position?,depth?,separator?,role?,wrap?)`.
It sorts registry keys, selects position/depth/role, awaits each selected predicate,
trims included current values, joins/wraps them and expands macros once. Empty
results skip macros. Separators are strings up to 65536 UTF-16 units and the
joined input is bounded to 1 MiB UTF-8. Unlike upstream's asynchronous
`Array.filter` bug, false predicates exclude text and rejected predicates fail
the query. Ownership is rechecked after every predicate and before macros.

Approved source-browser modern Worldbook CRUD and entry updaters use
`worldbooks.inspect` and `worldbooks.mutate` with explicit account-data consent,
not an inferred file/provider grant or selected-chat requirement. Reads retain
source ordering and RegExp keywords; writes compare the inspected revision,
prepare without effects and atomically publish a complete bounded native book.
Creation never leaves an intermediate empty book. Deletion retains native
reference protection and never silently unlinks a book. Real writes require
fresh review even with live-chat; no-op creation/deletion may continue. Earlier
approvals, including v10, must review `browser-v18`. See the
[Worldbook contract](reference/tavern-helper.md#source-browser-modern-worldbook-writes).
Legacy `createLorebook` and `deleteLorebook` use the same managed creation/deletion
operations, no-op booleans, reference protection and fresh-review lifecycle.
Legacy Lorebook entry reads and partial replacements use the same Worldbook
bridge with native legacy projection, UID order and filtering. Entry updates,
patches, creation and deletion preserve the inspected revision and retire on
publication before returning to old source callbacks.

Modern `rebindGlobalWorldbooks`, current-character `rebindCharWorldbooks`,
current-chat `rebindChatWorldbook` and `getOrCreateChatWorldbook` use
`worldbooks.bindings.inspect`/`worldbooks.bindings.mutate`. Revisions fence all
affected native documents, not only the displayed binding. Global writes need
no selected target; character writes need the explicitly selected card but no
chat, while chat writes require an explicit matching conversation. Binding getters
remain synchronous. Chat reads return null for absent or dangling bindings
without changing immutable metadata or silently saving a cleanup.
Legacy `setCurrentCharLorebooks`, `setChatLorebook`, `getOrCreateChatLorebook`
and synchronous `getChatLorebook` share these owner-bound operations and reads.
Actual writes retire the realm; unchanged bindings and an existing chat book may
continue. Card/settings and book/chat publication are ordered, not a multi-file
transaction: partial outcomes remain inspectable and must never be replayed.
See the [binding contract](reference/tavern-helper.md#source-browser-worldbook-bindings).

Source-browser `getLorebookSettings` reads a detached synchronous approved
snapshot; awaited `setLorebookSettings` uses revision-bound
`worldbooks.settings.inspect`/`worldbooks.settings.mutate`. Native scan/matching
controls and global selections are editable, preserving unrelated settings and
duplicate character bindings. Token-budget percentage/cap and overflow UI remain
read-only; changed values reject the complete patch. Actual publication retires
the realm; empty, unknown-only or unchanged-scalar patches may continue. See the
[settings contract](reference/tavern-helper.md#source-browser-lorebook-settings).

Source-browser Character creation/upsert and deletion use durable
`characters.create`/`characters.delete` operations, including native PNG CAS,
bounded Blob images, exact source no-op return values and explicit chat-deletion
choices. `delete_chats:false` retains chat files; the general HTTP deletion
default is unchanged. Actual writes retire the old realm for fresh approval.
Browser `/char-duplicate` (`/dupe`) requires data approval and uses
`characters.duplicate` with the exact PNG avatar key. The copy preserves the
original bytes without opening a chat. A fresh receipt permits a final local
`character_duplicated` notification, not another command. With `select=true`,
the client selects the exact copy for fresh review after confirmed teardown.
Native Helper deletion also retains chats with explicit `delete_chats:false`.
Its permission is captured before lookup; omitted permission still cannot delete
chats. Filesystem deletion failures report unknown outcomes, not retry authority.

The explicitly connected [native display transport](reference/tavern-helper.md#native-displayed-node-capabilities)
also supports literal clipboard writes through `copyText` and native
`builtin.copyText(text)` and native `/clipboard-set`. The command returns an
empty pipe only after the copy receipt; it never borrows a native display grant
for isolated source-browser Slash execution. The selected account/chat/epoch and transcript checks
still apply; text is bounded to 65536 UTF-16 code units. Completion requires the
real client's successful receipt. Permission denials do not fall back, and lost
delivered receipts are unknown without replay.

Native `/clipboard-get` and `nativeDisplay.readClipboard(surface)` request a
fresh sensitive-data confirmation before every clipboard read. Only the client's
actual confirmation button invokes the Clipboard API. Explicit Cancel/Escape
performs no read and returns an empty Slash pipe or `null` from the native method.
Success preserves literal text up to 65536 UTF-16 code units; permission failures
and oversized output fail without truncation, fallback or retry. Late results
from cancelled or stale owners are discarded; repeating a command ID never reads
again. Connecting native display alone does not authorize unattended reads.

Native `/chat-render [count]` loads earlier rows on the connected display
without dropping its current page. Omit the count for all earlier messages.
Use `scroll=true` to scroll to the first row. The resulting view must fit
500 rows; larger requests fail rather than silently truncating the history.

Native `/chat-jump`, `/chat-scrollto` and `/floor-teleport` navigate by zero-based
message ID through that same explicit display connection. `revealMessage` loads
one bounded page only when the target is absent, waits for its committed view,
then scrolls and highlights the actual row. The receipt must contain the target
and preserve the transcript revision/header. Invalid indices return an empty
pipe with a diagnostic; connection, stale-view and ownership failures reject
without replay. Navigation leaves transcript rows and composer drafts unchanged.
`nativeDisplay.revealMessage(surface,messageId)` returns the confirmed handle;
page replacement invalidates prior handles. Source-browser navigation remains
separately authorized.

Native `builtin.reloadChatWithoutEvents()` flushes queued script settings and
refreshes the selected character chat through that same display connection,
returning `true` only after the real client's committed-view receipt. Without a
selected character chat it returns `false`; missing/stale connections and owner
changes reject without replay. It neither writes transcript rows nor synthesizes
rendered events. `builtin.reloadAndRenderChatWithoutEvents()` additionally awaits
rendered events for only the confirmed mounted nodes, in view order. Bus message
IDs are strings; Helper `eventOn` retains source integer coercion. The source
`is_user` attribute-truthiness quirk is preserved: both
`"true"` and `"false"` produce `USER_MESSAGE_RENDERED` for normalized rows. View or
owner changes and listener failures stop the remaining callbacks without replay.

`nativeDisplay.sendInput(surface,text)` requests a confirmed send from the
connected native client. The literal text may be empty and is capped at 65536
UTF-16 code units; `text.trim().startsWith('/')` rejects before delivery because
leading slash input belongs to command execution, not provider submission.
The HTTP `sendInput` action accepts only the standard request fields and `text`;
its delivered command is exactly `{id,action,epoch,revision,text,generationType}`.
The read-only `generationType` is issued by the server, never accepted from a
caller. No formatting, focus, dialog captions, node identifiers or generation
options are accepted. At admission, the server captures `continue` only for
exactly empty text, truthy `power_user.continue_on_send`, a character chat and a
nonempty canonical transcript whose last message is neither user nor system.
Metadata headers are not messages. Every other case, including whitespace-only
text and groups, captures `normal`. This intent stays fixed through confirmation,
settings changes and duplicate requests; the manual generation dropdown is ignored.
Every send requires a fresh, fixed-caption confirmation in trusted client UI;
connecting a surface or writing a draft never grants send/generation permission.
For `continue`, the fixed title is `Continue script response?`, the confirmation
button is `Continue response`, and the warning is: “This continues the last
character response in the selected chat using the configured provider and may
incur charges. Confirm only if you want to continue this response.” Cancel remains
first and focused by default; scripts cannot supply any confirmation wording.
Source-browser scripts have no inherited authority to use this native send path.
The result is exactly `{sent:false}` for user cancellation, or
`{sent:true,requestId}` after the client confirms managed generation admission.
The request ID is a lowercase UUID allocated by the generation store (currently
UUID v4), not a terminal generation result or a promise that a reply will
complete. This display endpoint only validates the client's receipt; it never
dispatches a provider. It retains account/selection/epoch and pre-delivery
transcript checks. The receipt must use the issued view. Confirmed admission may
already have completed generation and changed the transcript on disk, so only
`sent:true` skips receipt-time transcript validation; cancellation does not.
A new mounted view published before acknowledgement makes the outcome unknown,
without replay.
Like other modals, sending uses an eight-second pending deadline, five-minute
delivered deadline and independent 500ms `dialogCommandId` heartbeats. Cancellation
or disconnect before the client's generation POST prevents dispatch; after POST
it must neither retry nor implicitly cancel the admitted generation. Lost
delivered outcomes are non-retryable unknowns, never `{sent:false}`. Original text
identifies immutable request IDs; duplicate receipts/outcomes are idempotent,
conflicting receipts reject, and no delivered send is replayed. API generation
authority flags remain false.

Use `/reasoning-expand 0-3`, `/reasoning-collapse` or `/reasoning-toggle 5`
with the native display connected. Only projected reasoning on the mounted
page changes. Omitting the range targets the last message in the chat.
Expansion uses the projected text before HTML formatting and skips blank blocks.
Stored reasoning stays private to its separate control.

Native `/pm-render` refreshes a read-only Prompt Manager in the connected
conversation. It displays the saved global order, enabled states and expandable
prompt text. By default it also runs the existing normal preview for the saved
chat (selected preview member for groups), excluding the draft. The panel
reports the resulting message count, not token estimates. `refresh=false` skips
preview and removes the previous count. Neither mode edits prompts, submits a
generation or replaces the standalone editor. Success returns an empty string.

The fieldless display actions `renderPromptManager` (order only) and
`previewPromptManager` (with preview) require exactly `{applied:true}` on the
issued view. No prompt, preview, or provider data is returned to the caller.
The native script bindings `builtin.renderPromptManager()` and
`builtin.renderPromptManagerDebounced()` schedule the same preview without
waiting for the receipt. Pass `false` for order only. The debounced binding
uses the last call after one second of inactivity.

`builtin.addOneMessage(mes, options)` projects a temporary message on the connected
display. It does not save, send or generate. Use `nativeDisplay.addOneMessage(handle,
message)` to await a boolean match. The `addOneMessage` action accepts a message
projection, not HTML. See the [Helper reference](reference/tavern-helper.md).

`SillyTavern.getContext().addOneMessage` is the same function. The context’s
`updateMessageBlock(id, message)` redraws matching mounted bodies only, without
initializing swipe data in the caller’s draft.

`builtin.reloadEditor(file)` refreshes an already open World Info book in
the connected conversation. Pass `true` as the second argument to open a
different existing book. `builtin.reloadEditorDebounced` uses the last call
after one second. Both leave drafts and chat bindings alone. The corresponding
`reloadWorldInfoEditor` display action returns only `{matched}`.
`SillyTavern.reloadWorldInfoEditor(file, loadIfNotSelected)` and its context
counterpart use the immediate `builtin.reloadEditor` operation.

In an approved browser, a saved `/setpromptentry` or `/setpromptentries`
updates the read-only order before the next command. Captured rows stay frozen;
local extension drafts survive. The panel redraws asynchronously, with a dry run
only when generation is approved and a character is selected. Missing selectors
do not trigger a redraw. An unacknowledged save requires review, not replay.

Native scripts and approved data browsers can inspect the current conversation's
`builtin.promptManager.messages` before prompt-ready listeners run, including
managed dry runs. This is a grouped Chat Completion collection, initially
`null`, not the edited provider payload or a usage report. Raw calls do not
replace it.

In an approved browser data realm, `/pm-render` redraws the Chat Completion
Prompt Manager beneath extension settings. It returns an empty pipe immediately.
`refresh=false` displays the read-only current order (including disabled entries)
without evaluating prompts. By default a selected character requires managed
generation approval for the source normal dry run, including prompt callbacks.
It does not send the draft or dispatch a provider request. Without a selected
character, only the order is displayed. The source `promptManager.render` and
`renderDebounced` and Helper's `builtin.renderPromptManager` and
`builtin.renderPromptManagerDebounced` schedule the same work; only omitted,
undefined or literal true requests a dry run. The trailing delay is one second.
This panel does not edit presets or estimate per-entry token counts.

In the approved source browser, `/panels` and `/togglepanels` hide or restore the
extension settings and tools, returning an empty pipe. **Show extension panels**
also restores them. This is local to the running frame; the chat, composer and
parent approval controls remain available. Nothing is saved.

Native `/panels` (`/togglepanels`) toggles the workspace toolbar. The local
Show toolbar control and disconnect both restore it. `/chat-manager`
(`/chat-history`, `/manage-chats`) refreshes the current character or group
chat list and focuses the selected entry without opening another chat or
discarding a draft. Both require an explicitly connected native display and
return an empty string after acknowledgement.
The display actions `togglePanels` and `showChatManager` take no extra fields
and require exactly `{applied:true}` on the issued view. Neither accepts a
selector, target chat or callback. A repeated request ID never toggles twice.

Native `/pick-icon` uses `nativeDisplay.showIconPicker(surface)`. The HTTP
`showIconPicker` action takes no additional fields. The delivered `icons` are
packaged Font Awesome alias groups; search matches any alias but selection
returns the first class. Acknowledgement is `{closed:true,value:string|null}`.
**No Icon** returns an empty string. Cancellation returns `null` to the API
and the string `false` to Slash. This uses the same modal heartbeat and
no-replay rules as `showDialog`.

The native display API also exposes `showInput(surface,text,input)` for a modal
text prompt, separate from composer `readInput`/`writeInput`. Its HTTP action is
`showInput`: supply raw HTML `text` (not Markdown) and exactly
`{defaultValue,rows,wide,large,okButton,placeholder,tooltip,submitOnEnter}`.
All input fields are required own data properties; unknown fields, proxies,
accessors and caller-generated `html` reject. The server sanitizes the prompt
to inert HTML; literal textarea values and captions are not HTML. Rows must be
an integer from 1 to 100, the three switches are booleans, and all other fields
are strings (empty allowed). UTF-16 caps are 65536 for prompt/default/result,
256 for the OK caption and 4096 each for placeholder and tooltip; normalized
input JSON is at most 131072 code units and sanitized HTML at most 262144.
Only actual dismissal can acknowledge `{closed:true,value:string|null}`:
confirmed empty text is `''`, while cancellation/Escape is `null`.
The facade returns that string or null without sending a message or changing
the composer. It uses the same eight-second pending/five-minute delivered
deadlines, independent 500ms modal heartbeats and owner/abort checks as
`showDialog`/`showButtons`; delivered uncertainty is unknown and never replayed.
Original text and normalized input identify request IDs; exact duplicate
receipts are idempotent, and conflicting receipts reject.
When `submitOnEnter` is true, Enter confirms a one-row prompt and Ctrl+Enter
confirms any row count; Shift, Alt and composition never confirm, and plain
Enter in a multiline prompt inserts a newline. False disables Enter shortcuts,
not confirmation buttons. Native `/input` (alias `/prompt`) derives this switch
at call time from `power_user.send_on_enter`: enabled (`1`), disabled (`-1`),
or desktop-only automatic (`0`), using the admitted native mobile-context fact
(missing means desktop), never server user-agent guesses. This bounded native
contract is not a claim of full upstream popup/DOMPurify or SPA compatibility.

Native runtimes also expose independently reviewed
[QuickReply startup execution](reference/tavern-helper.md#native-quickreply-startup-automation),
including runtimes with no JavaScript scripts. Source enablement, exact-plan consent
and per-message send confirmation are separate requirements. Inspection, imports
and generic events never arm a batch; duplicate activation IDs never replay it.
The connected conversation offers **QuickReply startup controls**, with seven optional
native automatic event families disabled by default. Review each selected bucket;
approval lasts until stop or runtime context change and never removes send consent.
Approved automatic handlers run before ordinary script listeners; later
`eventMakeFirst` registrations can precede them, matching source listener ordering.

The backend exposes a separate [Tavern Helper data and runtime resource](reference/tavern-helper.md)
for revision-checked global, Chat Completion preset and character settings plus
explicit legacy migration. Native mode has an explicit lifecycle, source-ordered
ES module scripts (static/dynamic imports, exports and top-level await),
variables/events/macros, chat/resource adapters, saved-provider generation and
prompt injection. Native and legacy ownership are mutually
exclusive; preset-independent raw generation uses a bounded `rawPrompt` plan without token fitting or media input. Helper `generateRaw` retains its normal/transient invocation; `resources.rawPromptLifecycle` additionally advertises the HTTP plan for normal, quiet, regenerate and continue character generation and preview. `generate` can also read a managed named Chat Completion preset: it snapshots enabled prompt order, supported in-chat injections and mapped sampling values without activating the preset or adopting its provider connection. Both generation helpers accept a per-call Chat Completions `apiurl` and optional `key`; an alternate URL never receives a saved vault credential, and the connection snapshot remains private to the admitted generation. Both helpers map `max_chat_history` (`"all" or a bounded number) to stored-history clipping without counting the current input. Helper `getModelList` supports an isolated explicit URL/key pair or the saved connection; the HTTP `/provider-models` endpoint remains saved-connection-only. Custom-body overrides of messages, tools, response schemas or media are rejected before admission. Script tools, provider media dispatch, browser-only APIs and full slash dispatch remain unsupported.
Raw `ordered_prompts` resolves the positional `chat_history`, `user_input` and
`dialogue_examples` slots case-insensitively. Other field keys remain exact.
Custom role rows with empty content are skipped; whitespace-only content stays
literal. These rules also apply to Helper `generateRaw`.

`resources.groupChatRawPrompt` separately adds raw normal/regenerate/continue
group turns and read-only member previews. Plans use each member's group
context, consume submitted input once and retain ordinary group admission,
cancellation, partial-commit and restart-observation semantics. Group quiet,
client tool execution and ordinary field overrides remain unsupported; this is
not a complete `features.groupChats` or Helper group-selection claim.

Native variable editors can validate a draft with
`POST /tavern-helper/runtime/variables/validate`, sending
`{type,variables,selection?,executionId?}`. The five scopes are `global`, `preset`,
`character`, `chat` and `message`; variables must be a JSON object of at most 7 MiB.
Read `/tavern-helper/runtime` first and send its exact `executionId` when native
execution is active. Missing or stale owner identity returns 409 without running
the schema. Without an active native owner and without an execution ID, validation
returns `{valid:true,applied:false,issues:[]}`. An active response also includes
`executionId`. Validation uses the original, most recently registered Zod schema
for that scope, including custom refinements omitted by the status JSON Schema.
Global validation is selection-independent; other scopes apply only to the current
preset, character, or exact character/group conversation, respectively. A mismatched
target or missing registration returns `applied:false`, never another target's
schema. Stopping its owner removes the registration without restoring an older one.
Results contain only `{valid,applied,issues:[{path:string[],message}],executionId?}`;
they never publish Zod's coerced or transformed output or save variables. Schema
exceptions remain errors, and ownership changes during validation return 409.
Editors must await validation before saving the original draft and preserve it on
issues or errors. Ordinary runtime variable writes are not schema-enforced.

Approved source-browser `formatCreatorNotes` uses real Markdown, macro and HTML
sanitization, with notes-specific CSS scope. Its `display.snapshot` preference
projection includes only enabled account-storage global-style avatar IDs, not
the account-storage document. Corrupt or oversized projections reject; this
does not grant settings writes or external-media access. See the
[source browser contract](reference/tavern-helper.md).

The native script manager uses `POST /api/v1/tavern-helper/scripts/transfer` for
saved-tree transfers between different scopes. Supply `mode` (`copy` or `move`),
`id`, and `source`/`target` objects, each containing `scope` and the inspected
`expectedRevision`. Preset objects also require `presetName`; character objects
require `characterId`. Global objects have no selector. Unknown fields reject.
Both revisions from `GET /tavern-helper` must still match immediately before
publication, including unrelated card/preset changes. Copy accepts scripts only,
creates a fresh disabled ID and keeps the source. Move also accepts whole folders,
retaining child IDs, enabled states and opaque fields. Missing/duplicate folder
IDs and destination collisions reject before writing. Response fields are
`mode`, `source`, `target`, `id`, `scriptId`, `revision` and `requiresReview:true`.
Destination publication precedes source removal. A failed multi-document write
may return `409`/`unknown`; inspect both libraries and active/named preset settings,
never automatically replay. The native UI requires a clean saved source and a
separate destination inspection/confirmation; cancellation before confirmation
writes nothing. Any attempted transfer pauses further saving/transfers until an
explicit reload. Executable changes require fresh review before browser execution.

`browser-v79` routes source script-library Move and Copy actions through the
data-approved `scripts.transfer` operation. It addresses only the global,
active-preset and selected-character libraries, preserves unrelated fields and
requires fresh review after success. Move retains the ID and also accepts whole
folders, preserving child IDs, enabled states and opaque data. Destination ID
collisions reject before publication. Copy accepts scripts only, retains the source
and appends a fresh disabled ID, including copies within the same library. Same-library
moves reject. Incomplete multi-document publication
is reported for inspection without replay. See the
[source browser contract](reference/tavern-helper.md#source-browser-runtime).

`browser-v80` also connects the actual source VariableManager's message-variable
editor to `chat.set` with only the selected row's `data`. The current swipe is
updated without changing its text, other swipes, metadata or provider settings.
The transcript snapshot remains read-only. A saved edit retires the realm and
requires fresh review before reopening; duplicate/uncertain writes never replay.


Approved source-browser `getGroupBlock` returns a detached list block using the
reviewed member catalog, admitted avatars and bounded inline tag display fields.
Names stay literal; hidden tags and source collapse/expand behavior are preserved.
Rendering and expansion reject retired owners. This adds no group navigation,
tag editing, private image routes or upstream SPA assets.

Approved source-browser history uses the account-data grant through named
`history.brief` and `history.read` operations. The installed Helper consumes
source-format summaries and performs its own character first-row removal;
source `getGroupPastChats` returns summaries in descriptor order, including
`{match:false}` for a referenced file that no longer exists. Group history retains
all raw rows and must be attached to a managed group. Strict bounded snapshots
reject missing detail reads and corrupt or unsafe storage, never create
directories or write transcripts, and do not switch the selected conversation.

With browser data approval, `/chat-manager` (`/chat-history`, `/manage-chats`)
opens a searchable list for the selected character or group and returns an
empty pipe. Closing it leaves the conversation unchanged. Choosing another
chat requires fresh review. The optional `history.brief` string `query` (256
UTF-16 units, 16 whitespace-separated terms) returns only existing matches,
with `mes` shortened to the last 400 characters prefixed by `...` if longer.
All terms must occur in the file ID or all in message bodies after the first
physical line, ignoring case. Empty search includes every existing file.

No legacy chat endpoint is exposed. See [source history](reference/tavern-helper.md#source-character-and-group-history).

`browser-v68` adds source `getCurrentChatDetails()` in approved account-data
browser realms. It returns `{sessionName,group,characterName,avatarImgURL}` from
the admitted snapshots without refresh, selection changes, writes or image reads.
The explicitly selected native chat ID outranks a descriptor's last-opened chat;
the returned frozen group retains its stored fields and catalog identity. Group
selection outranks a temporary generation speaker. Retired owners reject.

Tavern file helpers use their source signatures: `getTavernFile(path)` returns a
real `Response`, `uploadTavernFile(filename, base64)` returns the filename, and
`deleteTavernFile(filename)` returns a boolean. They operate on flat, no-follow
account files, interoperable with attachment text reads. Reads and uploads retain
their 4 MiB limit; deletion checks metadata only, without a payload-size limit.
Browser reads require `data`; uploading, replacing and deleting additionally require the independent,
default-off `files` approval. Repeated mutation request IDs observe durable
receipts and never repeat filesystem changes. No upstream static routes are
served. See [Tavern files](reference/tavern-helper.md#source-tavern-files) for
limits and the breaking replacement of the old envelope signatures.

Source browser `utils.download` requires a separate, default-off `downloads`
approval. It permits downloads to the client device, not uploads or changes to
account files; neither `files` nor `generation` implies this grant. The browser
may still refuse delivery. Retired/frozen realms reject further utility calls,
and there is no native fallback or automatic replay. See the
[source browser contract](reference/tavern-helper.md#source-tavern-files).

Source-browser gallery arrows emit `IMAGE_SWIPED` before selecting the next media
item and persist through the data-approved, durable `media.navigate` bridge.
Callback-owned raw metadata is retained; transcript CAS and generation/owner
fences apply. A changed row destroys the old realm and requires fresh source
review before rendering the saved selection. Single-item galleries emit the
event without a write unless the callback adds media. Receipts never replay a
lost or uncertain write. This does not authorize media generation or captioning.

Source list/gallery controls persist only `extra.media_display` through the
data-approved `media.display` bridge; they do not emit `IMAGE_SWIPED` or change
the selected media index. Changed rows require fresh review under the same
durable receipt and transcript fences. Gallery arrows ignore media carrying
the source `fa-fade` animation marker.

Image caption editing persists only the selected raw media entry's `title`
through the data-approved `media.caption` bridge
(`{invocationId,messageId,mediaIndex,caption}`); caption text is stored verbatim
with no HTML or macro evaluation and no provider call. Real changes return
`requiresReview:true` and destroy the old realm. The pinned package defines no
callable image-generation API, so no media generation operation exists.

Source `chats.deleteMediaFromServer(url, silent=false)` deletes only owned
`user/images` files through `media.delete({url})`. It requires both `data` and
independent `files` approval; that default-off grant now explicitly includes
account media deletion. The `browser-v5` plan requires fresh review of older
file-only approvals. Successful deletion awaits `MEDIA_ATTACHMENT_DELETED` with
the original URL; missing files return false, silently when requested. Deletion
uses durable request receipts, no-follow path/identity and ownership fences,
without reading media bytes or imposing display-read size limits. It never
unlinks transcript attachments or replays an uncertain deletion, and does not
expose the upstream `/api/images/delete` route.

Source message **Remove the file** uses confirmed `messages.file.delete` with
exactly `{invocationId,messageId,fileIndex}` and independent `data` plus `files`
approval. The native publisher derives the owned URL, removes only that reviewed
file entry, saves its message, then deletes the account file. It preserves raw
sibling/header bytes, opaque fields, swipes and headerless group message zero
behind transcript/shared-generation/owner fences and the full 8 MiB JSONL limit.
The durable result is `{remaining,deleted,url}`; duplicate invocations never
remove the next attachment or a recreated file. Cancel performs no operation.
The two resources are ordered, not one transaction: partial or uncertain effects
remain inspectable and are never rolled back or automatically replayed.
Default policy requires fresh review before source events or DOM continuation.
Optional, newly reviewed `browser-v18` live-chat consent allows this exact
removal to retain the approved context, await `FILE_ATTACHMENT_DELETED` after a
verified deletion and redraw the remaining file indices. It requires no provider
permission; `files` never implies `generation`. Earlier plans, including v7,
are not silently extended. General attachment linking remains separate.

Source message media **Delete one** / **Delete all** uses the source confirmation
and its default-checked **Also delete files from server** option. Cancel performs
no operation; unchecking it retains the account files. The private
`messages.media.unlink` primitive takes exactly
`{invocationId,messageId,mediaIndex,all}` and returns `{remaining}`. It requires
`data`, derives the selected canonical row, and never deletes a physical file or
accepts replacement rows or caller URLs. Single removal preserves the remaining
array and source selected-index behavior (including `-1` for an emptied selected
gallery). All removal drops `media`, `inline_image`, `title` and `append_title`,
not unrelated fields or `media_index`. Raw JSONL and ownership fences match file
removal. Unlike file attachments, source media removal stages its local unlinked
snapshot, then optionally deletes account media and awaits
`MEDIA_ATTACHMENT_DELETED` **before** saving metadata. These are separately
retained outcomes, not a transaction; interrupted sequences never resume or replay
automatically. Source deletion/listener failures returning false still permit the
metadata save. Continuing controls require explicit v9 `data` + `files` +
`live-chat` approval and verified native publication; otherwise publication
requires fresh review. No generation authority is inferred.

Source `chats.hideChatMessageRange(start,end,unhide,nameFilter)` and deprecated
single-message `hideChatMessage` / `unhideChatMessage` use data-approved
`messages.visibility` publication. Ranges are inclusive, a falsey end defaults
to start, missing rows are skipped and truthy name filters match exactly without
trimming. Only selected rows' `is_system` changes; unrelated rows and transcript
formatting remain intact. Source `/hide` and `/unhide` trim the optional name and
default to the last message. With `live-chat` enabled they update the approved
view after verification. Other changes require fresh review. Exact no-ops retain
approval; duplicate or lost receipts never replay. This grants no mutable chat
snapshot or arbitrary `saveChatConditional` persistence.

Native `/char-create name="New Character" select=false` creates a source V2 PNG,
returns its avatar key and skips occupied source-style numeric filenames without
overwriting. Native creation selects by default from detached, idle global or
preset scripts. Explicit `select=false` skips navigation. Owned PNGs, inline images
and lorebook embedding share the same publication checks; native file pickers
and cropping are unavailable. Duplicate command IDs only observe the original.
Native `/char-update` uses the same revision-fenced character PNG service as the
resource API. It maps source metadata fields and optional owned character/Persona
PNG inputs, then emits `character_edited` after persistence. UI-dependent avatar
inputs reject before writes; repeated Slash command IDs never repeat edits.
Native `/char-duplicate` (`/dupe`) preserves exact PNG bytes, source suffix naming
and post-publication events without copying chats. `select=true` opens the exact
copy after listeners finish, subject to the same detached navigation checks. See the
[native Slash contract](reference/tavern-helper.md#native-slash-execution).
Native `/char-delete` uses an explicitly connected native display for confirmation
unless `silent=true`. Decline or Escape returns `false` without writes; only an
affirmative receipt permits revision/owner/generation-fenced deletion. Chats survive
unless `deleteChats=true` is explicit. Avatar account tags and committed deletion
events follow removal. Partial failures report uncertainty; repeated command IDs
cannot delete a recreated card or reopen confirmation. Source selection/UI refresh
and isolated-browser fallback remain unbound.
Browser `/char-delete` runs with account-data approval, not native fallback.
`characters.read` pins the exact `{avatar,expectedName}` before the source
confirmation. Cancel releases the inspection. `silent=true` bypasses the
dialog; only explicit `deleteChats=true` removes chats. `characters.source-delete`
consumes the inspected revision, clears avatar tags, and permits final local
deletion events before fresh review. No later pipe command can run.
Browser `/char-create` and `/char-update` accept source fields and
owned or inline avatars. Browser cropping is interactive; `avatar=prompt` also
requires files approval. Cancelling skips just the image. Publication ends the approval;
only a fresh edit receipt updates the local catalog and emits `character_edited`.
Unless `select=false`, creation selects the new runtime target after the old
realm stops and the catalog matches the published PNG. This clears the old
chat selection without opening a conversation or approving new scripts.
In the approved browser runtime, `ctx.selectCharacterById(index)` requests the
same review handoff for an existing card. A changed catalog slot or PNG
requires inspection again. Repeated and invalid indices do not switch.
Browser `/go` (`/char`) and `/random [tag]` request a saved chat target. Use
`ctx.openCharacterChat(chatId)` for another existing chat of the selected
character or `ctx.openGroupChat(groupId, chatId)` for an attached group chat.
A switch stops the old owner and requires inspection; it never starts scripts
or creates a new transcript.
Browser `ctx.renameChat(oldFileName, newName)` uses a durable `chats.rename`
invocation, not a parsed Slash command. It can rename another owned/attached
chat without selecting it. Only matching saved pointers change. A successful
move destroys the old realm and requires fresh exact-code approval even when
the reviewed current chat ID is unchanged. Equivalent names return `undefined`
without retirement; uncertain writes are observation-only and never replayed.

Native group `/member-enable`, `/member-disable`, `/member-up`, `/member-down`,
`/member-add` and `/member-remove` use source lookup and aliases with
revision/owner/shared-chat admission fences. Add appends an exact catalog character
and returns its name; remove retains disabled-member entries and returns an empty
pipe. Lookup retains the matched character id/revision through publication, so a
catalog reorder cannot redirect the card fence. Neither rewrites transcripts.
Other actions persist disabled state or adjacent order before `group_updated`; add
does not fabricate that event.
Approved source-browser member actions use the data-approved `groups.member`
bridge. Real edits destroy the old realm before events or pipeline continuation
and require fresh review. Valid unchanged actions retain approval; duplicate adds
are diagnostic no-ops without an event. Repeated observations never replay edits.
Approved-browser `/member-peek` and its source aliases show literal, read-only
character definitions without switching the group/chat or editing storage.
Group replies block viewing; native-only Slash does not fabricate that UI.
Approved-browser `/setinput` changes only that realm's script message input,
dispatches its bubbling `input` event synchronously and returns the original text
through the pipe. It neither sends a message nor saves the draft or chat.
Approved-browser `/pick-icon` opens the packaged Font Awesome picker without
outbound networking. Search includes icon aliases; selecting an icon returns its
source canonical class, **No Icon** returns an empty string and cancellation
returns `false`. Picking never edits a chat, preset or saved script.
Source `commonEnumProviders` reads authorized full-chat and variable snapshots for
variable/number, message/name/media-index and saved-injection suggestions. Source
ordering, scope precedence and message-name filtering are retained; enumeration
never evaluates macros or writes data. Media indexes do not authorize playback.
Persona suggestions preserve names and optionally disambiguate exact duplicates
by avatar key; World Info suggestions list approved book names without loading
content. Both reuse the corresponding loaded source snapshots.
Character/group suggestions retain complete directory order and source types;
group-member suggestions retain indexes, duplicates and source failure for missing
cards. Importing the common-enum module requires account-data approval and loads
a bounded, read-only group catalog; it does not switch or mutate a conversation.
Tag suggestions preserve definition order and assigned/all filtering. Entity-tag
suggestions expand the query name with authorized source macros and use source
character/group lookup; stored tag names remain literal. Connection suggestions
expose names only, optionally prefixed by `<None>`, without selecting a connection.
Startup projects only bounded tag definitions/assignments and profile names from
settings; provider fields, URLs and credentials are excluded.
Reasoning-template command suggestions expose the bounded managed bundled/user
catalog in source filename order, without evaluating names or selecting a preset.
Source `SlashCommand.renderHelpItem` and `renderHelpDetails` return independent
DOM clones with source argument/default/type/enum markers, aliases, extension
provenance and STscript example highlighting. Summary help strips markup; detailed
help retains the approved extension's HTML. Rendering never calls a command or
dynamic enum provider, reads account data or writes saved state.
Source-browser Slash callback controllers support synchronous `pause()` and
`continue()` signals/events, backed by ordered native `slash.control` receipts.
Following commands wait while paused; cancellation and the original deadline still
apply. A lost control reply cancels instead of retrying.

Source-browser `SlashCommandDebugController` additionally supports awaited native
breakpoints and nested step/stepInto/stepOut through revision-bound debugger
snapshots and permanent boolean continuation receipts. Scope edits use the same
graph CAS; inspection does not replace the command catalog or reset the deadline.
Duplicate observations never rerun callbacks. No standalone debugger editor UI or
cross-process executor prototype parity is claimed. See the
[browser Slash contract](reference/tavern-helper.md).

Slash results use Source `SlashCommandClosureResult` defaults. Unassigned `pipe`,
`errorMessage` and `abortReason` remain undefined rather than fabricated empty text;
HTTP JSON omits them. Approved-browser root and nested results retain the local
original-module prototype. Successful runs assign the actual pipe; handled parser
presentation returns untouched Source defaults, while the no-UI native path keeps
its explicit parser-error marker. Cancellation and uncertain outcomes never gain
success or replay authority from result reconstruction.

Approved-browser `SlashCommandBreakController` retains shared object identity
across closure copies and scope values. Native `/break` sets its mutable flag;
bound closures skip commands until the caller explicitly resets it. Unbinding
one closure leaves its siblings unchanged. These references share existing
graph budgets, ownership and revision fencing; they do not stop a provider
generation or authorize replay.

Approved-browser `/gen` and `/genraw` use the separately authorized, journaled
source quiet/raw generation paths. They clear the real script input before
generation, honor source variables and temporary stops, and return generated
text without committing an assistant row. `lock=on` uses real source stop/swipe
controls. A definite provider failure can return an empty pipe; cancellation,
unknown outcomes and missing authority stop the pipeline without replay.
Approved-browser `/trigger` separately schedules ordinary generation after source
controls unlock and input clears. `await=true` waits; the default returns an empty
pipe first. Each generation still requires provider consent. Busy timeout leaves
the draft intact; cancellation or realm retirement prevents delayed dispatch.
Native `/trigger` follows the same owned scheduling with the actual connected
composer and durable ordinary-generation journal. Awaited completion is not a
`sendInput` admission receipt. Every provider call needs fresh native display
confirmation; tools retain separate explicit execution authorization. Group
member selection and empty-group hints stay scoped to that selected chat.
The source-input display handoff captures/clears text without provider dispatch;
the current text-only composer rejects unexpected selected files instead of
dropping them. Native output uses bounded generation and final refresh, not full
source DOM streaming compatibility.
Native `/ask name=Character [prompt]` borrows a card by name or avatar key for
an ordinary reply. The current character chat owns the saved prompt and reply.
The prompt is saved before provider confirmation and survives a refusal. The
pipe returns reply text; `return=object` returns the saved reply as JSON.
Native `/?` or `/help` appends a system help page. Topics: `slash`, `format`,
`hotkeys`, `macros`. These are native text pages, not interactive SPA panels.
Native `/loader-show` and `/loader-wrap` wait for a connected display to mount
progress before returning the handle ID or running the closure. `/loader-hide`
and `/loader-stop` operate only on handles belonging to the invoking script.
In the approved data browser those four commands instead share `ctx.loader`
and the local popup/toast stack. Stop and hide callbacks run in the owning
realm only. They cannot control loaders on a connected native display.
Approved-browser `/sysgen` clears that input, runs source quiet generation and
Slash-placement regex, then admits a distinct narrator write with source name,
compact layout and insertion position. It is not a generic system message.
Without `live-chat`, saving retires the old browser plan. Its saved-row
`MESSAGE_SENT` callback runs once with macros and variable writes fenced.
With `live-chat`, `/sysgen`, `/sys`, `/nar` and `/comment` publish the saved
row to the source array before `MESSAGE_SENT`, render after acknowledgement,
then await `USER_MESSAGE_RENDERED` before continuing the pipe.
`/sys` (`/nar`) uses the same narrator write without generation or Slash regex.
It preserves literal quotes and accepts the same placement options. `/comment`
inserts a source comment row with its native compact/position options and saved
`MESSAGE_SENT` callback. Message commands require `live-chat` for `chat-text` or
`chat-html` returns. After rendering, the saved text is formatted and appended
as a separate generic system row. A failed return never rolls back the message.
`/sysname` sets the selected chat's future narrator name, or resets it to
`System` without an argument. It requires data approval, not generation. Saving
emits no message and retires the plan unless `live-chat` is approved. With that
approval, the next command sees the saved name in the same chat context.
`/reroll-pick` changes only the selected chat's pick seed. Pass a decimal
seed or omit it to increment. The command needs data approval. With live chat
enabled, the next experimental `{{pick}}` uses the saved seed; otherwise saving
requires a new review. The command returns the seed as text.
Approved browser scripts can also import `sendMessageAsUser` from `/script.js`.
It saves and returns a user row without generating, using an explicit bias,
absolute insertion index and independent name and Persona avatar. The same
file, chat and live publication approvals apply as for `/send`.

`/send` stores a user message without requesting a reply. `/sendas` stores a
character message with an optional independent avatar and initial swipe. Both
require data approval. With files approval, browser `/send` attaches pending uploads to the user row without generating. By default, saving retires the plan. With explicit
`live-chat` approval, a verified insertion updates the source chat, delivers
the saved and rendered events in order and lets the pipeline continue. Neither
command grants permission to generate. `browser-v129` requires fresh exact-code approval.

With data approval, `/chat-reload` reads the current reviewed character or group
conversation again. It redraws saved messages before chat-change listeners run.
An external transcript edit requires a fresh review, not another reload attempt.

With `data` approval, `/single` (`/story`), `/bubble` (`/bubbles`) and `/flat`
(`/default`) switch the account's chat layout. `display.mode.set` checks the
revision from `display.snapshot` before saving. The source browser applies the
layout only after receiving the save receipt. Switching layouts preserves the
current click-to-edit preference, including for older accounts without an explicit setting.

With data approval, `/addswipe`, `/delswipe` and `/swipe` modify the last message.
A saved change stops the old pipeline for review unless live chat was approved.
Live callers acknowledge the saved row before receiving swipe events. Use
`/swipe await=true` to wait for navigation. Overswipe cannot start generation.

With `persona-auto` approval, a connected Persona remains selectable in source
order even without a usable avatar. Its `personas.auto.inspect` entry in
`avatarImages` is `null`. No replacement picture is loaded. The name, description
and configured auto-lock still apply for registered identities. Explicit selection
and native Persona management retain their own avatar checks.
A temporary automatic selection follows the same chat and default lock warnings
as an explicit switch. The warning precedes `PERSONA_CHANGED`. An unchanged
identity leaves open character zooms and existing user avatars alone.
With notifications enabled, automatic registration is announced before
`PERSONA_CREATED`; a newly saved same-avatar chat lock is announced after
confirmation when the Persona panel is closed.

Native and approved browser Persona patches keep previous descriptor fields on
`null` or `undefined`. Use `connections: []` to clear editable connections.
The browser adapter requires fresh `browser-v130` approval.

Approved source-browser Persona selection updates the live read-only chat metadata
before `PERSONA_CHANGED`, retaining old metadata references, message DOM and the
owner-bound variables facade. Changed greetings require `live-chat` or fresh review.
Cancelled source listeners no longer block later callback scheduling. While their
JavaScript remains pending, browser macro evaluation and variable writes stay
fenced; a never-returning listener requires destroying and reapproving the realm.

Native generation awaits `WORLDINFO_ENTRIES_LOADED` before lore sorting and
`WORLDINFO_SCAN_DONE` after each scan loop. In-place arrays, entry objects and
activated-entry Maps retain shared references. Source-supported state, recursion
and budget changes affect subsequent scans; synchronous `timedEffects` methods
operate on this preparation's isolated metadata. Saved WI percentage/cap limits
use real offline source tokenizers, not byte estimates. A nonempty final scan
awaits `WORLD_INFO_ACTIVATED` before settings-ready and native QuickReply world-info
automation. Entry edits do not rebuild frozen prompt strings; event-array edits
do not change activated Set membership. Books are never saved by these callbacks.
Preview and source-browser calls do not invoke native listeners. Cancelled/replaced
executions cannot resume preparation; recursive shared-worker evaluation rejects.
All three events share callback limits. Full prompt token fitting remains incomplete. See the
[Helper contract](reference/tavern-helper.md).
Ordinary group turns also run native macro-like substitution and await mutable
prompt-ready and final settings callbacks for each speaker, as character turns do.
Native `WORLDINFO_FORCE_ACTIVATE` accepts full source entries with own `world` and
`uid` fields, deduplicated by their source key. Loaded/scan listeners update the
current scan; emissions outside those callbacks target the next scan snapshot.
Force replaces the selected entry, not scanner disable/filter/timing/recursion
gates, and cannot introduce an unselected book or UID. The execution-local queue
is bounded to 20000 entries/32 MiB and removed with its script owner. Only the
scanner's actual external-effects reset consumes the claimed snapshot: preview,
empty early returns and failures/cancellation before reset retain pending work.
Emissions after final activation target the next scan; late closed callbacks reject.

With independent `data` and `generation` approval, source-browser Helper calls
and source quiet generation await the same three scanner events in their actual
browser event bus, never the native listeners. Bounded reference graphs preserve
arrays, Maps, Sets, cycles and aliases within each callback; synchronous source
`timedEffects` methods operate on the transferred preparation metadata. Browser
force activation owns a realm-local queue with the same selected-entry gates,
20000-entry/32 MiB bounds and actual-reset consumption. A pending cancelled
listener fences later force emissions until it settles; realm destruction clears
the queue. Read-only previews never execute browser listeners or consume it.
These are generation callbacks, not events for unrelated ordinary HTTP turns.

Approval checks and callback-scoped variable saves still validate the reviewed
transcript while a scanner callback is suspended. Saving variables does not
approve changed executable message HTML: such a change requires a fresh review
and fences provider dispatch. Accepted macro-only saves retain their normal
revision and owner checks without waiting for the suspended scan to finish.
Integrity rendering has a separate read-only worker lane, so it can validate a
suspended scanner without bypassing HTML review. Both lanes share the 32-job
queue and 64 MiB aggregate input budget; each active worker retains its 10-second
job deadline and 256 MiB old-generation limit. Other nested native evaluations
still reject.

Named Helper generation uses the first order row for each prompt ID, even
when that ID occurs multiple times. Enabled repetitions stay in order. Unknown
markers contribute no text and cannot run macros from their stored content.

Saved active `custom_prompt_post_processing` also applies to ordinary generation,
Helper `generate` (including named presets) and `generateRaw`. Source `merge`,
`semi`, `strict`, `single`, their tool-preserving variants and legacy `claude`
format only the private provider message copy after settings-ready listeners.
The admitted mode cannot change with later settings writes; transcripts and
read-only prompt previews retain their pre-wire messages. See the
[generation contract](reference/generations.md#post-api-v1generations).

Saved active temperature and top-p project explicit `null`, zero, an empty string
and `false` to zero, matching source numeric coercion; only an absent setting uses
the default of one. Explicit request overrides retain their precedence.

When a character transcript does not yet exist, preview and ordinary generation
start with the character greeting. Live Helper prompts still apply; there are no
saved script injections. Preview does not create the chat. Existing transcripts
and their saved injections are still validated before prompt assembly.

Ordinary generation and prompt previews honor the captured active `stream_openai`
preference, defaulting to enabled when absent. Helper `should_stream` explicitly
overrides that preference without saving it, including named-preset calls;
source raw/quiet helpers and existing model-forced non-streaming rules retain
their separate behavior. Final settings callbacks cannot switch result lifecycle.

OpenRouter's saved fallback, provider order, quantizations and middle-out preferences
are exposed under source request names to final settings callbacks. Validated edits
and deletion affect only that request; no private copy restores deleted fields.
The endpoint and credential remain fixed. OpenRouter may apply downstream fallback
routing, but this backend still dispatches once without replay. See the
[Helper generation contract](reference/tavern-helper.md) for bounds and defaults.

Active bias presets now become real offline-tokenizer `logit_bias` maps for
OpenAI, custom, Azure and OpenRouter before final settings callbacks. Validated
callback replacement/deletion is final, except for explicitly later custom YAML;
no settings or transcript are saved. Conversion is bounded and fails visibly,
never substituting byte estimates or downloading tokenizers during a request.
OpenRouter can use fresh explicitly checked architecture metadata; otherwise it
uses source's model-name fallback. This does not enable full token fitting or
prompt trimming. See the [Helper generation contract](reference/tavern-helper.md)
for source model gates, map limits and catalog observation boundaries.

The active `enable_web_search` switch also reaches public settings-ready callbacks.
Validated boolean edits or deletion control the admitted request without saving
settings or restoring a deleted value. Eligible Claude models receive the hosted
`web_search_20250305` tool; eligible AI Studio/Vertex AI models receive
`google_search` unless function declarations are present; OpenRouter receives its
`web` plugin. Source model exclusions still apply. This is provider-hosted search,
not authorization to execute client tools, and can incur provider search charges.
Other implemented sources do not gain a new wire parameter. Search text uses the
existing bounded response and terminal checks; interruptions remain unknown and
are never resumed or replayed automatically. Native citation UI is not added.

Public settings-ready edits precede private custom YAML body inclusion and final
root exclusions. Helper `custom_api.model` follows active-model sampling, token-limit
and reasoning/verbosity conversion; final public-model backend gates still apply.
Per-call `max_tokens` affects only that literal field, not an already converted
`max_completion_tokens` limit.
Saved custom body/exclude/header YAML expand native macros before that callback,
with fenced variable publication and private parent-thread connection text.
Tool follow-ups reuse prepared values; previews and restored observations do not
evaluate these macros.

Approved source-browser `/script.js` and context `generateRawData`/`generateRaw`
are distinct from Helper generation: they prepare source messages, await mutable
prompt/settings callbacks and issue one journaled, non-streaming Chat Completion.
Data returns the actual redacted provider envelope; raw awaits source cleanup;
schema requests return source JSON extraction. Quiet results persist without
transcript rows for observation-only recovery. Source main-stop cancellation
does not acquire Helper controllers or automatically clear ephemeral stops.
Both raw methods accept the selected character or attached group conversation.
Group raw retains the idle empty character identity and source member-name order;
it does not activate members, acquire source send controls or synthesize group
events. Prepared messages never implicitly include history or World Info. Local
macro effects use the shared group-chat file and admission fence; exact results
remain observation-only, without transcript message publication.
Pending macro effects finish publishing before native generation admission for
all five browser generation methods. A failed flush, cancellation or destroyed
realm prevents dispatch, including when flushing completes after cancellation;
already published effects remain visible and are never rolled back or replayed.
Source and Helper callback macro effects flush before acknowledgement with the
exact live invocation/callback identity. Native generation publications advance
a callback watermark so subsequent browser listeners refresh variables without
re-reading full documents for every event in a stream frame. Late or cancelled
writes cannot bypass chat fences.
Source `generateQuietPrompt` additionally assembles the selected character,
Persona, history and World Info without publishing provider output as transcript rows. It awaits
source quiet lifecycle and mutable prompt/final-data/settings callbacks, preserves both
output-cleanup passes and reasoning-regex effects, and retains the final string
for observation-only recovery. Wrapper and direct `Generate('quiet')` calls await
`generate_after_data({prompt},false)` after prompt-ready and before stops/settings.
Listeners may replace the bounded prompt, not change the dry-run flag or inject
tool inputs/remote resources; cancellation fences dispatch without rolling back
prior callback effects. Its source unblock clears ephemeral stops after
handled generation, unlike source raw; Helper stop ownership stays separate.
Character-chat quiet awaits a private `sourceControls` callback after admission
and before prompt preparation. It shows the same actual source Stop control,
then quiet cleanup hides it and emits non-awaited `generation_ended(chat.length)`.
Its success acknowledgement has no value; duplicate observation never toggles it again.
Provider-backed attached-group quiet owns the approved script realm's actual
source send controls: Stop is visible before the drafted-member callback. Quiet
unblock hides it and emits non-awaited `generation_ended(chat.length)` while the
temporary speaker and busy group are still selected, before wrapper completion.
This does not acquire Helper stop bindings or lock the separate native composer.
Zero-member and missing-card-only branches do not manufacture this notification.
Source quiet image inputs and selected history images accept bounded raster data
URLs or authenticated account-local `/user/files/<filename>` and `user/images/<path>`
reads, with source compression and provider image conversion. Image path segments
decode once and reads never follow links. Remote URLs, unsafe paths, oversized
or invalid images reject before prompt effects or dispatch. Selected audio/video
uses container-validated account-local data: 16 MiB/item, 128 items and 24 MiB
encoded aggregate. Google accepts inline AV; OpenAI/custom accept WAV/MP3 audio;
OpenRouter audio/video additionally requires the explicitly observed model's
modalities. Admission captures that settings/credential-bound observation, valid
for five minutes; generation never discovers models implicitly. General media
capability flags remain false; this is not a general media generation/player API.

For an attached group with only missing cards, quiet instead publishes the actual
host textarea as one user row, even if empty, without provider dispatch. That
content change requires fresh approval and destroys the old realm by default.
The separate `live-chat` capability is off by default and requires `data`.
Manual message rendering needs no other optional grant. This quiet append still requires
`generation`. Explicit approval permits this exact committed append to remain
live: awaited message events and rendering precede clearing the captured draft
and dispatching `input`. A newer draft is preserved. Variable writes during
rendering require the active callback. Group-wrapper events follow. Newly appended HTML code
may execute under that approval. Confirmed file/media attachment removal needs
`files` as well. Other unapproved transcript changes invalidate the
plan. Durable receipts retain committed rows and uncertain UI outcomes without
replaying callbacks or provider requests.
See the [extension source contract](reference/extensions.md).

The saved token-probability request switch now reaches managed Chat Completions
with source/model restrictions and custom body ordering. Returned probabilities
remain available in the source raw-data envelope; no probability UI is implied.

`resources.tavernHelperBrowserRuntime` separately advertises client-owned source
browser execution with explicit package/script approval and durable realm
ownership. Managed `generate`/`generateRaw`, source callbacks and per-request
filters additionally require independent `generation` plus `data` approval;
generation is off by default and may incur provider charges. Named operations
preserve journaled at-most-once dispatch, pre-start cancellation, complete
chunked results and owner-disposal fencing without exposing saved credentials.
Generic browser network permission does not authorize this managed connection.
Browser prompt registrations share the native injection registry with Helper
calls and ordinary HTTP previews/turns, behind both `data` and `generation`
approval. Attached-group Helper calls are transient and do not infer a speaker
or publish transcript rows; full group compatibility remains incomplete. See the
[managed browser protocol](reference/tavern-helper.md#managed-browser-generation).

Source resource inspections are explicitly releasable with `characters.release`,
`presets.release` and `personas.release`. Completed reads, no-ops and local failed
updaters release unused bindings without saving data or granting a commit;
genuinely pending edits keep their bounded count and byte budgets. See the
[source resource contract](reference/tavern-helper.md).

With separate `data` approval, the installed source Helper's `triggerSlash` uses
owner-bound native STScript execution and callbacks that remain in that exact
browser realm. Durable invocation IDs, scope/closure graphs and callback receipts
never authorize replay or bypass managed-generation approval. Transcript or other
approval-changing writes stop the pipeline for fresh inspection; earlier effects
are not rolled back. See the [source-browser Slash protocol](reference/tavern-helper.md#source-browser-slash).

Approved browser `/echo` uses actual local toast controls, including sanitized
HTML, dismissal and owner-bound click closures. A retained closure may execute
after its original Slash pipeline returns only through a fresh durable member
call with a new budget and the same live approval; this never replays the root
receipt or restores a cancelled, uncertain or disposed owner.
Callback acknowledgements wait for member calls they started, even when a UI
dismissal resolves before its asynchronous click handler finishes.
Native `/echo` uses the separately connected native display, supports literal
`title`, `severity` and `raw`. `timeout` and `extendedTimeout` control initial and
post-hover expiry. `preventDuplicates=true` shares a visible matching echo.
`awaitDismissal=true` waits for closing rather than mounting, subject to the
five-minute interaction deadline. `onClick={: ... :}` makes the message a
one-shot action, separate from Dismiss. It runs in the script's captured scope,
not on the client. No connection means explicit failure. `escapeHtml=false`
applies the native tag-only policy to the message and title, returning the
sanitized message. `color` sets the background. `cssClass` applies reviewed toast styles only; arbitrary classes require the source browser.

In a script, `getCurrentMessageId()` rejects the script's own iframe name just
like `getMessageId(getIframeName())`. It never infers a message from the active
chat. A source message iframe returns its zero-based row instead.

Native `errorCatched(fn)` rethrows the original exception or rejection and
records it in the script's iframe log. `TavernHelper.errorCatched(fn)` omits
that log entry. Both notify a connected display without waiting for dismissal.

Use `/api` and `/model` as separate commands to read the saved connection in
native scripts or a data-approved browser. For example, Google AI Studio returns
`google` and the selected `google_model`. A nonempty pipe is a selection request,
not a query. Neither command connects to a provider. To save a Chat Completion
selector, inspect `GET /api/v1/preset-settings/chat-completion`, then send the
native Slash POST with a new command ID and an explicit one-change approval:

```json
{
  "instanceId": "<inspected script instance>",
  "commandId": "choose-model-1",
  "command": "/model gpt-4o",
  "connectionApproval": {
    "selector": "model", "target": "gpt-4o", "confirm": true,
    "expectedActiveRevision": "<inspected revision>"
  }
}
```

Approval is not a Slash argument. Browser and script calls cannot grant it.
Inspect the command receipt before continuing; never replay an uncertain write.

In file-enabled native scripts, `/lg` lists the current gallery's images and
videos in the configured order. Use `/list-gallery char=Aria` for a folder or
`/lg group=Readers` for a named group. The pipe is a JSON array of relative paths.
With `live-chat`, an in-range `at` on a manual message reloads the saved view
and awaits `chat_id_changed` before notifying message-rendered listeners.
Append-only messages skip reload. Review browser code again for `browser-v145`.

In the approved browser, enable account data and files after reviewing
`browser-v144`. Use `/show-gallery` or `/sg` for a read-only view of the current
gallery. The viewer closes on chat change. It never edits message attachments.

Use `/extension-exists JS-Slash-Runner` to check installation and
`/extension-state JS-Slash-Runner` to check whether it is enabled. A missing
extension returns `false` for installation and an empty string for state.
With fresh `browser-v188` approval, the source extension catalog supplies
command suggestions and warns when a state query names a missing extension.
Helper scripts can also query `getExtensionType('third-party/JS-Slash-Runner')`.
Unlike Slash queries, Helper discovery matches case-sensitive source name suffixes.

Use `/count` for the current chat, or `/tokens text` for a literal input.
Chat counting ignores names, drafts, reasoning and system messages.

Native `/wi-set-timed-effect file=Book uid=1 effect=sticky on` starts a
configured chat timer. `/wi-get-timed-effect file=Book effect=sticky format=number 1`
reads its remaining message count without running a scan.

Use native `/stop-strings ["END"]` and `/start-reply-with Prefix` to save
generation preferences. Omit the value to read, or add `force=true` without
a value to clear. These commands do not generate a reply.

Native `/api-url api=minimax` (alias `/server`) reads a saved public option,
not a URL. To save `/api-url api=minimax connect=false cn`, use the approval
above with `"selector": "endpoint", "target": "minimax:cn"`. This saves a
preference only. It does not activate the provider or enable dispatch.

In native scripts, `SillyTavern.getContext().mainApi` reads the saved backend
family. `getChatCompletionModel()` on the same context reads the Chat Completion
model even when another family is active. Neither field opens a connection.
Use `ctx.extractMessageFromData(reply, 'openai')` to read text from a reply
your script already has. Omit the API to use the current saved family.
Read `ctx.characters[ctx.characterId]` for the current card or look up
`ctx.groups.find(g => g.id === ctx.groupId)` for the selected group. These
are detached, redacted copies, not writable storage.
Chat IDs accept the timestamp format used by SillyTavern cards, for example
`2026-01-02@03h04m05s006ms`. Other uses of `@` are not accepted.
Use `await ctx.selectCharacterById(index)` from a detached, idle global or
preset script to open another card's saved chat. A missing transcript receives
the first greeting. Selecting the same character does not reopen its chat.
Use `/go name` or `/char name` to open a character or group by name. A
matching character takes priority. The pipe contains the selected name.
Native `/random` optionally takes a tag name and returns the drawn character's
name. Drawing the open character reloads its chat.
With only the character selected, these commands open its saved chat or
create a greeting if the transcript is missing.
From a global or preset script, `/rename-char New name` moves the selected
idle, detached character and its chats. Add `chats=true` to update previous
assistant names. Matching group avatar rows are updated either way.
Use `/renamechat New name` to rename the current detached chat. The saved
conversation reloads before `CHAT_RENAMED`. Shared group chats cannot move.
Native and data-approved browser Slash support `/bg` to read the global filename. `/bg name` selects a local
image. Use `/lockbg` to keep changes in a saved chat and `/unlockbg` to follow
the global setting again. These commands save state without drawing a background.
With browser data approval, `/forcesave` saves Helper settings and any selected
chat. Only a confirmed save on the active runtime shows the success notice.
A changed browser selection or lock requires fresh approval.
`/autobg` (alias `/bgauto`) sends account background titles and chat context
through quiet generation. Native needs an approved connected display; browser
scripts need account data and managed generation approval. If the catalog or
lock changes during generation, inspect the result before trying again.
Use `/closechat` from a global or preset script to leave the conversation
without deleting it. The runtime must be idle with no display attached.
Use `/tempchat` under the same conditions for an in-memory Assistant chat.
Its messages, local variables, author's note and chat Worldbook link disappear
when you leave or stop the runtime.
`getCurrentCharacterName()` returns `Assistant` there, `SillyTavern System`
after closing and `null` for an idle group. None has a current card ID.
Use `/delchat` to delete the selected chat without a confirmation prompt.
The runtime opens a replacement first. Inspect both chats after an error.

From an idle detached native script use `await triggerSlash('/newchat')`
to open a fresh character or group chat. It returns an empty pipe. Only
`/newchat delete=true` requests removal of the previous chat after reload.
On failure inspect both chats; a new chat may already have been saved.
Character chats save the card's alternate greetings as swipes in card order.
If the processed main greeting is empty, the first alternate takes its place.
A nonempty `firstMessage` on `POST /characters/{characterId}/chats` supplies
a single replacement instead. Switching saved swipes does not rerun greeting macros.

Native `replaceCharacter` and the replacement branch of `createOrReplaceCharacter`
accept `{ render: 'immediate' | 'debounced' | 'none' }`. The default, also used
by `updateCharacterWith`, waits one second. Only an empty, untainted current
character chat or its single untainted assistant greeting can be refreshed.
The last successful debounced edit wins across cards in the same script.
Editing another card with `immediate` or `none` keeps the pending greeting.
The card is saved first. A failed refresh does not roll it back or replay it.
With no display attached, `await ctx.openCharacterChat('Main')` opens an existing
chat for the selected character. `await ctx.openGroupChat(ctx.groupId, 'Main')`
opens an attached group chat. Both save the chat pointer and await reload.
Use `ctx.eventSource.on(ctx.eventTypes.CHAT_CHANGED, ...)` with a retained
`const ctx = SillyTavern.getContext()` to follow `ctx.getCurrentChatId()` through
checkpoint and branch navigation.
`ctx.event_types` aliases `ctx.eventTypes`. Direct listeners receive raw message
IDs. Keep the callback for `removeListener`; `eventOn` subscriptions are separate.
Finish generation and model queries before navigating. Retained Helper functions
follow the new chat. Register its prompts again after the switch.
Use `ctx.getCharacterSource()` for the selected card's recorded import source,
or pass its catalog index. Owned native group callbacks default to their drafted
member; idle group code has no default card. Truthy non-string `source_url`
values retain their detached, credential-redacted shape. Approved data browsers
expose this reader through the same context under `browser-v206`; no URL is fetched.
Under `browser-v208`, data-approved `ctx.getTokenizerModel()` shares the tokenizer
module's synchronous reader of the latest initialized/refreshed macro snapshot.
It uses the native selector, including matching observed OpenRouter architecture,
without network requests or generation authority. Explicitly checked Text Completion
OpenRouter catalogs also participate, preserving source selector priority and the
saved Chat Completion OpenRouter name fallback. Uninitialized, failed and retired
snapshots reject; existing grants require fresh exact-code approval.
`browser-v209` also supplies source script-module context/response/prompt budget
queries for Kobold, Horde, Text Generation WebUI and NovelAI through the approved
macro snapshot. Explicit refresh updates both limits and Novel model inputs;
failed or retired snapshots reject. Novel uses its model caps and Erato reservation,
with Kayra tier 1 limited to 4096 only after an explicit current connection check.
No query contacts providers. Response overrides, negative budgets and unknown
backend 1487/0 fallbacks retain source semantics; tokenization is separate.
Native and approved-browser `ctx.maxContext` instead read the raw context slider,
not a model/subscription-capped budget or a Chat Completion preset limit.
Browser values follow the approved/refreshed snapshot and retire with its owner.
The browser context also shares its source modules' `timestampToMoment`,
`humanizedDateTime`, `isMobile` and `shouldSendOnEnter` functions, using browser-local
time, user-agent classification and the approved Enter preference snapshot.
`ctx.getThumbnailUrl(type, file, refresh?)` builds
the source message avatar identifier, not an image download endpoint.
`ctx.uuidv4()` and `ctx.humanizedDateTime(timestamp?)` generate source IDs and local timestamps.
Use `ctx.timestampToMoment(value)` for saved message dates. Each native script has its own `window.moment`.
Pass `ctx.constants.unset` to either native extension field writer to delete a key.
`ctx.writeExtensionFieldBulk(avatars, key, value, { filterPath }?)` edits native
character cards and returns updated, skipped and failed filenames. Pass `null` or
`[]` as the target list for all managed cards. A null value stores null;
`__@@UNSET@@__` removes the field.
Use `ctx.setExtensionPrompt(key, text, position, depth, scan?, role?, filter?)`
for a conversation-local prompt. It shares keys with `injectPrompts`. Remove
either kind with `delete ctx.extensionPrompts[key]` or `uninjectPrompts([key])`.
Use `ctx.getWorldInfoNames()` and `await ctx.loadWorldInfo(name)` to edit a raw
native book. Save that same draft with `await ctx.saveWorldInfo(name, draft, true)`
for a revision-checked immediate write. Omitting `true` schedules a one-second save.
Convert embedded card books with `ctx.convertCharacterBook(book)`. To scan without
calling a provider, pass newest-first strings to `await ctx.getWorldInfoPrompt(lines, budget, true)`.
In a temporary chat this includes its linked Worldbook. Use a live scan only
when you want to apply variable and timed effects.
Native `ctx.characters` already contains complete cards. Scripts can await
`ctx.unshallowCharacter(index)` or `ctx.unshallowGroupMembers(groupId)` before reading it.
Pass a string for an exact group ID. A number picks the first numerically equal ID.
Use `ctx.getCharacterCardFields()` for expanded card and Persona fields, including
chat overrides. Pass `{ chid: index }` to read another card without changing the speaker.
Script registrations also expand inside card fields, not just in the outer text.
Await `ctx.getOneCharacter(avatar)` to check one saved card or `ctx.getCharacters()`
to refresh both catalogs. Read `ctx.characters` again for the new snapshot.
Use `ctx.getPresetManager(api)` with `context`, `instruct`, `sysprompt` or
`reasoning` for templates. Select by exact name. Bound Context and Instruct
changes check both versions and never enable Instruct implicitly. Importing
an embedded system prompt requires a connected confirmation dialog.
Use `ctx.getPresetManager('openai')` for raw Chat Completion presets, not Helper
prompt objects. Await selection and saves. Pass `{ skipUpdate: true }` to save a
file without switching the active settings.
Use `writePresetExtensionField({ path, value })` for a single extension. Unlike
Helper's rename, this manager's `renamePreset(newName)` uses the empty OpenAI
serializer rather than copying the old file.
`await manager.savePresetAs()` asks the connected chat display for a name.
It also uses the empty serializer, including when overwriting a file. Cancel
or submit an empty name to leave presets unchanged.
`manager.updateList(name, data)` selects a temporary option immediately and
activates settings asynchronously. It does not save a named file. Wait for
`preset_changed` before using the new active settings.
Save an unsaved option by exact name before implicit file edits or deletion.
`ctx.tags` lists account tag definitions; `ctx.tagMap` maps character avatars and group IDs
to assigned tag IDs. Use `/tag-add` or `/tag-remove` to change assignments, not edits to copies.
Scripts can add local translations with `ctx.addLocaleData(ctx.getCurrentLocale(), entries)`
and read them with `ctx.translate(text, key?)` or the `ctx.t` template tag.
Pass `nativeContext.isMobile` for `ctx.isMobile()` and automatic `ctx.shouldSendOnEnter()`.
`ctx.getCurrentLocale()` returns the lower-case admitted locale, defaulting to `en`.
`ctx.onlineStatus` reports `Valid` only after a matching, unexpired provider check.
`ctx.getTokenizerModel()` reads the Chat Completion tokenizer selector. Neither sends a request.
Read `ctx.chatCompletionSettings` and `ctx.powerUserSettings` for detached
snapshots of supported public preferences. Assigning to a copy does not save it.
`ctx.extensionSettings` exposes public global variables, regexes and grants,
disabled extension IDs, Author's Note scanning and Quick Reply combination.
Global scripts can read their own data but not peer script records through this view.
`ctx.getExtensionManifest(name)` returns public manifest fields, including for
disabled extensions. Use the short name or `third-party/name`. Missing names
return `null`. This does not load code or reveal package settings.
`ctx.maxContext` reads the general context slider. For the active backend's
window, reply reservation and remaining prompt budget, use `ctx.substituteParams`
with `{{maxContext}}`, `{{maxResponse}}` and `{{maxPrompt}}` respectively.
`await ctx.saveReply({ type: 'normal', getMessage: text })` saves an assistant
reply your script already has. It does not send a request to a provider.
With automatic parsing enabled, a leading reasoning block is split from
non-streaming replies without supplied reasoning and from additional `swipes`.
`ctx.sendSystemMessage('generic', text)` appends a literal system note to
the current idle chat. It does not call a model or render a template.
The note returns immediately. A connected display refreshes in the background.
Use `await ctx.deleteLastMessage()` to drop only the tail, or
`await ctx.deleteMessage(id, swipeIndex, askConfirmation, deleteToolCalls)`
for an indexed deletion. IDs and swipe indices start at zero. Confirmation
requires a connected display. The same methods exist on `SillyTavern`.
Cancelling the invoking Slash command revokes a pending deletion confirmation.
It does not undo a deletion already saved before a display refresh.

Native scripts can register commands in their own managed Slash registry with
`ctx.SlashCommandParser.addCommandObject(command)` or the legacy positional
`ctx.SlashCommandParser.addCommand(name, callback, aliases, helpString)` and
`ctx.registerSlashCommand(name, callback, aliases, helpString)` forms. Context
exports the source `SlashCommand`, `SlashCommandArgument`,
`SlashCommandNamedArgument`, and `SlashCommandEnumValue` metadata classes.
Scalar choices become enum objects. Boolean-only arguments without explicit
choices offer `true` and `false`. The catalog lists the scalar values without
calling providers; these choices are advisory, not execution constraints.
Execute with `ctx.executeSlashCommandsWithOptions()` or the legacy positional
`ctx.executeSlashCommands()`. Definitions, scopes, parser flags, progress and
abort controllers stay within the active script owner; HTTP connection approvals
and browser parser/debug UI are not exposed.
Both forms accept `null` parser flags. A caller's controller can pause, continue
or abort the pipeline. A quiet abort keeps its reason and quiet result without
a second abort event, including when a background swipe was queued.

Native scripts can inspect `new ctx.SlashCommandParser().parse(text)` and
execute the returned closure under the same owner. Pass `false` as the second
argument for incomplete, inspection-only text. A script-local
`ctx.SlashCommandDebugController` with an `onBreakPoint` handler supports
programmatic stepping. The command table exposes metadata, not host callbacks.

`/world state=toggle BookA,BookB` changes the global World Info selection;
empty input clears it. `/flushinjects` aliases `/flushinject`. Browser Slash
requires fresh `browser-v142` approval with data access. As in native scripts,
`/vn` switches Visual Novel Mode and `/resetpanels` (`/resetui`) resets stored
panel positions. `/movingui name` loads a saved panel layout by fuzzy name.
Reset and selection notify scripts before the browser requires fresh review.
`/theme` reads the active name. `/theme name` selects a saved or packaged theme
by fuzzy name. A change requires fresh review. Custom CSS cannot be installed.
`/bgcol` saves and applies a palette from a local background. Use `bg=` for a
specific image, `name=` for a theme name and `force=true` to replace it.
It also supports
`/persona-get`, `/stop-strings`, `/start-reply-with` and the selected chat's
`/wi-get-timed-effect` and `/wi-set-timed-effect`. Changing the selection or
generation preferences, or publishing a timer, retires that approval. Inspect
the saved result instead of replaying the pipeline.

With data approval, browser `/char-find` (alias `/findchar`) returns an avatar key
or an empty string. Repeat `tag=` to require all assigned tag names exactly.

For browser `/char-get` (`/char-data`) and `/persona-get` (`/persona-data`),
use `return=popup-html` or `return=toast-text` for display without a save.
Both queries also support the opposite
format. `chat-text` or `chat-html` writes a system message; review it before
continuing unless live chat is approved.

Browser `/ask name=Character [question]` needs a selected character chat, data,
generation, send and live-chat approvals. Check the temporary speaker as well
as the original chat in the confirmation. Declining leaves a saved question intact.

Native scripts can use context fields directly on `window.SillyTavern` or
through `SillyTavern.getContext()`. Both share the script's `chat` and
`chatMetadata` draft. Edit it and await `ctx.saveChat()` or `ctx.saveMetadata()`
to save both messages and metadata. `ctx.saveMetadataDebounced()` schedules
the same save after one second. Reloading or switching chats drops pending
edits. Read the new draft after a competing write; never retry a stale save.
Pending group greetings and redacted data cannot be saved this way.

`ctx.ensureMessageMediaIsArray(message)` converts legacy file, image, swipe
and video fields in place. Edit `extra.files` and `extra.media`, then save
the draft explicitly. `ctx.getMediaDisplay` and `ctx.getMediaIndex` inspect
the display mode and selected index without opening attachments.

`ctx.updateChatMetadata(values, reset)` shallowly merges into the draft or
replaces its metadata when `reset` is true. It never schedules a save.
On a connected display, `ctx.deactivateSendButtons()` and
`ctx.activateSendButtons()` disable and release sending and swipe controls for
this script only. Neither starts nor stops generation.
`ctx.swipe.hide({ hideCounters: true })`, `show()` and `refresh()` control
only reply alternative selectors on the connected display. The separate
`setSwipeButtonsEnabled` command never changes sending or Stop targets.

`ctx.parseReasoningFromString(text, { strict }, template)` separates the first
literal reasoning block without applying storage regex. Pass a template from
`ctx.getReasoningTemplateByName(name)` for an exact, case-sensitive lookup
that does not change the active template.

Use `await ctx.reloadCurrentChat()` or `/chat-reload` to reload the selected
idle conversation. Native Helper message edits with `refresh: 'all'` await
the same reload. A connected display confirms its redraw before `CHAT_CHANGED`.
For a character with exactly one message, even an existing one, listeners
receive `MESSAGE_RECEIVED` and `CHARACTER_MESSAGE_RENDERED` with `0, 'first_message'`.

For native Helper message edits, `refresh: 'none'` only saves. The default
refresh waits for the selected display when connected. Only affected rows in
the confirmed view receive rendered callbacks. A failed redraw does not undo
the saved edit.
Tavern Regex updates coalesce for one second. An attached view redraws and
notifies mounted rows before `CHAT_CHANGED`.
Native `/hide`, `/unhide` and `/reasoning-set` await a connected display without
message events. Each `/cut` or numeric `/del` deletion waits for the redraw and
`MESSAGE_DELETED` before continuing. `/persona-sync` awaits a native chat reload
after saving, even when the filter matches no user rows.
Native `/message-name` and `/message-role` await a connected display between
`MESSAGE_EDITED` and `MESSAGE_UPDATED`. Matching `/delname` (`/cancel`) deletions
await the same reload and greeting lifecycle as `/chat-reload`.
Native `/addswipe`, `/delswipe` and `/swipe` refresh a connected display after
any deletion event and before `MESSAGE_SWIPED`. Counter-only changes refresh
without a selection event.
`await formatAsDisplayedMessage(text, { message_id: 'last_char' })` returns
native safe HTML without a display connection. It uses the selected saved
row's display rules and never saves regex variable effects.
The first assistant greeting expands macros. System HTML is sanitized without
Markdown. Last selectors skip an unfinished swipe; negative offsets count it.
For explicit names and roles, use `await ctx.messageFormatting(text, name,
isSystem, isUser, id, {}, isReasoning)`. Native formatting is asynchronous;
use `-1` for a preview without a saved row's depth.
With a connected display, `await refreshOneMessage(id)` redraws without saving
and only notifies listeners if the requested zero-based row is mounted.
Cancelling the invoking Slash command stops pending redraws and delayed
formatting or edits. It does not undo messages already saved.
Use `printMessages()` on `SillyTavern` or its context to redraw the saved page
without emitting chat events. Await `scrollChatToBottom({ waitForFrame: true })`
to scroll the last mounted row without changing pages. Both honor auto-scroll.
Native `/send`, `/sys` (`/nar`), `/comment` and `/sysgen` emit `MESSAGE_SENT`
after saving, then `USER_MESSAGE_RENDERED` if the connected display confirms
the new row is mounted. `/sendas` uses `MESSAGE_RECEIVED` and
`CHARACTER_MESSAGE_RENDERED` with the `command` argument instead. Popup and
toast output reuse this refresh. Failure after saving never retries the write.

`ctx.substituteParams(text, options)` and `ctx.substituteParamsExtended(text,
dynamicMacros, postProcessFn)` use the selected macro engine. Overrides and
dynamic replacements last for one call; variable macros can save changes.
`ctx.registerMacro('badge', () => 'reader')` makes `{{badge}}` available
to native script substitutions until `ctx.unregisterMacro('badge')` or
script disposal. This does not register a generation-worker callback.
With the new engine, use `ctx.macros.registry.getMacro('badge')` to inspect
the registration. Either interface can remove your script's own names.
For typed arguments, use `ctx.macros.register(name, options)` with the
experimental macro engine. Register aliases with `ctx.macros.registerAlias`.
Use `delayArgResolution: true` and call `resolve(args[i])` inside the handler
to avoid running macros in unselected branches.
Registrations changed by a handler apply to later macros in the same text.
List primary definitions with `ctx.macros.registry.getAllMacros({ excludeAliases: true })`.
Native `ctx.variables.local` and `ctx.variables.global` expose synchronous
`get`, `set`, `add`, `inc`, `dec`, `has` and `del`. These are the same chat and
account variables used by macros and Slash. Temporary locals are not saved.

Use `ctx.accountStorage.setItem('theme', 'dark')` for a preference shared
across native Helper scripts and chats on this account. `getItem` returns a
string or `null`; `removeItem` deletes it. `getState()` excludes host settings.

Native `ctx.getTokenCountAsync(text, padding?)` uses the same offline Chat
Completion counter as `/tokens`. Padding equal to the saved `token_padding`
selects the source estimate instead. `ctx.tokenizers` exposes source IDs.
The synchronous `ctx.getTokenCount` uses the same rules but blocks the server.
`ctx.getTextTokens(type, text)` returns offline token IDs with a non-enumerable
`chunks` array, not a Chat Completion count. Remote tokenizers are not called.

Native `/flat` (`/default`), `/bubble` (`/bubbles`) and `/single` (`/story`)
save the account chat layout and return an empty pipe. They do not require a
selected chat or switch the layout of an already open browser view.

Native `/persona-get field=avatar` returns the current avatar key. Use it as
`persona=` for `/persona-update`, `/persona-duplicate` or `/persona-delete`.
`/persona-create name=Reader select=false` saves without switching. Deletion
prompts on the connected native display unless `silent=true` is explicit.

When `/persona-set` reloads an empty group chat, native greeting listeners can
read the greetings produced so far with `getChatMessages`, `getLastMessageId`
and `/messages`. Macro ranges, `{{lastMessage}}` and `{{lastMessageId}}` see
the same pending rows. Variable macros in those hooks share the greetings'
pending local and global variables. The view ends with each awaited hook;
the Helper converts the same pending `{{lastMessageId}}` macro to a number.
Its `getLastMessageId()` export ignores arguments; ST macro filters are separate.
Publication starts only after the hooks complete.

Native and data-approved browser scripts can use `/checkpoint-parent` to read
the selected chat's parent without opening it. `/checkpoint-get` reads a message
link; `/checkpoint-list` lists linked message indexes or, with `links=true`, the
links themselves. When sending a chat ID such as `Story Checkpoint #2` in a URL,
encode `#` as `%23` so it isn't treated as a fragment.

`/checkpoint-create mesId=0 Opening` copies the conversation through message zero
to a new chat named `Opening`, links that message and returns `Opening` without
switching chats. Omit the name for automatic numbering and `mesId` for the last
completed message. Existing chats are never overwritten. In an approved browser
run this as the last command: a successful write requires fresh review. If the
link is unconfirmed, inspect both chats instead of retrying.

With browser data approval, use `/checkpoint-go 0`, `/checkpoint-exit` or
`/branch-create 1` as the last command. A switch stops the old runtime and
selects the destination for fresh review, without changing the saved chat
pointer. If the reply is lost, inspect the chat list before creating another
branch.
Use `/closechat` to clear the review target and keep the preset. It does not delete chats.
Use `/tempchat` or select **Temporary Assistant chat** to review a new session without a saved target.
Allow data and live chat to edit messages. Stopping discards temporary messages and local variables,
not account changes, uploads or network requests.
Browser `/newchat` starts a new conversation with the selected character or group.
`/newchat delete=true` and `/delchat` delete without prompting after the new or
remaining chat loads. Review the resulting conversation before restarting scripts.

Browser `/rename-char NewName` moves the selected character and updates group
references. Use `chats=true` to change personal assistant names in saved chats.
Review the renamed character and chat before running scripts again.

Browser `/renamechat New name` changes the selected idle chat's filename and saved
owner reference. Review the new name after shutdown. A conflict never overwrites an existing chat.

In a detached native script, `/checkpoint-go 0` opens the linked conversation
and `/checkpoint-exit` returns to its parent. Read the resulting selection from
`GET /tavern-helper/runtime`. These commands change the native runtime only,
not the client's draft or visible chat. Disconnect display before navigating.
`/branch-create 1` copies through message 1 and opens the new branch. Unlike a
checkpoint, a branch appends to `extra.branches` and keeps any checkpoint link.
Encode `#` as `%23` when using either generated chat name in a URL.

Native `/listvar`/`listchatvar` and `/listinjects` support read-only `object`,
`pipe`, `console` and `none` returns. Approved browser variable and saved-injection
lists additionally use actual HTML/text popups and toasts, with source Markdown
conversion and HTML sanitization. Variable scope filters text, not the object
list. Saved injections come from the selected character or attached group chat;
headerless groups remain headerless. Filters and values are not executed. Chat-output modes
still reject: presenting a list does not authorize mutable chat publication.

Native Slash `/inject` persists the selected character or group chat's injection
metadata and feeds it into normal prompt collection. It supports `id`, `position`
(`before`, `after`, `chat`, `none`), `depth`, `role`, `scan` and `ephemeral`; a
known completed or cancelled generation removes ephemeral entries, while an
uncertain outcome retains them. `/flushinject [id]` removes the exact saved ID,
including leading, trailing or whitespace-only characters; only an omitted or
empty ID clears all entries. Native filters retain a live owning Slash closure;
imported or retired filter text is not revived. Saving into a headerless group chat
adds the required metadata header without changing message order. Saved injection
metadata is bounded to 128 entries and 4 MiB per chat.


`resources.promptFieldOverrides` advertises seven temporary text fields on ordinary
character generation and preview. Active-preset helper `generate` maps its text
`overrides` to this same pipeline without changing saved cards, Persona settings
or presets, or replacing active Prompt Manager order and enablement. Empty text
suppresses the field. `resources.promptHistoryOverrides` additionally exposes normal-turn
replacement history, World Info depth control and temporary author-note text through
`promptOverrides.chat_history`. Replacement rows are bounded, participate in World Info
scanning and never replace the saved transcript. Group overrides and combining this
contract with `rawPrompt` remain unsupported; see the [generation contract](reference/generations.md).

Native Helper scripts expose bounded `triggerSlash`/`triggerSlashWithResult`, an
inspected per-instance command catalog, and optional step debugging for direct
Slash admissions. The `/tavern-helper/runtime/scripts/:scriptKey/slash` API
admits caller IDs, observes without replay, resumes or steps a paused invocation,
and cancels later commands without undoing earlier effects. Lost admissions and
debug controls are inspected, not resubmitted; owner replacement invalidates old
instance IDs. `resources.tavernHelperSlash` does not advertise every browser,
provider or guest-extension command. See the [Slash contract](reference/tavern-helper.md#native-slash-execution).

Native runtime mode/start/reload also accept the generation API's `nativeContext`
device/UI whitelist. Facts stay private to that admission and reach native macros,
Helper generation and `/is-mobile`; the command rejects without an admitted
boolean. A script reload retains facts, while a new admission without them clears
the old snapshot. The backend never derives a client device from its own host.

Native Helper preset-scoped Tavern Regex writes support `in_use` and named
presets through revision-checked saves. Unrelated private fields stay server-side,
missing named targets remain absent, and no regex execution grant or source DOM
redraw is inferred; see the [native runtime contract](reference/tavern-helper.md#native-runtime).

Preset replacement can remove a whole non-credential extension namespace by
omitting it from the supplied `extensions` object. Its private leaves are deleted,
not transferred to a new namespace. Kept namespaces retain their private fields;
credential-named fields, private URL changes and unidentified private-array edits
remain protected. This applies to active preset HTTP edits and Helper active/named
replacement; omitting the entire active `extensions` patch leaves it unchanged.

Native script identities and console logs use `TH-script--<script name>--<script id>`.
Ephemeral logs share a 2048-entry / 1 MiB character budget including iframe names;
read and clear operations are bound to the inspected active script instance.

`resources.proxyPresets` exposes a [managed native proxy catalog](reference/provider-credentials.md#managed-proxy-presets)
with revision-checked metadata and separate write-only key endpoints.
Helper `getProxyPresetNames` and generation `custom_api.proxy_preset` share this
catalog; named selection captures its URL/key privately without exposing keys
to script events or journals. Browser proxy arrays are not automatically imported.

`resources.tavernHelperAudioTransport` adds an explicitly connected client audio
player, not provider audio. The [native audio contract](reference/tavern-helper.md#native-client-audio)
defines revision-checked settings/playlists, account/selection-bound leases,
at-most-once commands, real media receipts and fresh playback telemetry. The
optional browser-v43 `audio` bridge additionally requires `data`, starts with a
snapshot-only observation, and uses owner-bound, revision-checked settings plus
selected-chat playlist/command fences; it never auto-connects the player. Playlist mutations
require fresh review and retire the source realm, while commands await the real
player acknowledgement and duplicate request IDs/receipts do not replay. The
workspace keeps Music/Ambient controls and a separate fixed message-sound player
mounted across navigation. Native and data-approved browser `/beep` (`/ding`)
require this independently connected device and a real play receipt; the forced
notification does not edit background settings or playlists. Disconnects and
uncertain results stop playback rather than replaying or auto-reconnecting.

`resources.personaChatLockCleanup` adds strict, revision-checked reads and clears
of one explicit character chat's legacy Persona lock. Helper `deletePersona`
cleans a matching lock in its selected character or attached group chat and applies
source successor auto-lock when configured. HTTP deletion still requires explicit
character-chat context and the inspected lock revision. No other chats are scanned.
`resources.personaContext` separately adds read-only character/group context
resolution and explicit, revision-bound activation with configured new chat
auto-locks. Chat locks, connections, defaults and multi-choice follow source
priority; the client resolves on chat entry but requires an explicit apply.
A real character identity switch can rebuild its pristine single greeting using
the new Persona and native macro/regex worker, returning an optional revision
and diagnostics receipt. Group activation does not rewrite greetings.
Reads never select or repair data. See the
[Persona context contract](reference/characters-and-personas.md#ep-post-api-v1-personas-context-resolve).

The client now also provides capability-driven character/Persona/group libraries,
active Prompt Manager editing, World Info, macro-variable and regex documents,
chat paging/mutations/sampling, revision-checked per-chat Author's Note editing,
generation previews and recovery, and extension inventory/scoped settings. The Author's Note editor preserves unrelated chat metadata, supports character and
group conversations, and rejects edits during active or unresolved generation. The
extension runtime's `initAuthorsNote` request is deduplicated per owner and crosses
only the authenticated WebSocket to mount that client editor; replacement or
retirement removes it. Account-default and character-specific note controls remain
outside this contract. Its [isolated extension host](reference/extensions.md)
loads manifest-declared modules, CSS and HTML templates on explicit activation
(up to 4 MiB per UI asset and 4 MiB total source; manifests remain limited to
512 KiB). Module rewriting preserves string-literal boundaries for static
imports, reexports and literal dynamic imports. The host provides distinct
upstream module adapters, ordered frame-local events,
templates, custom dialog controls, i18n, utilities, Prompt/slash command data
models, SSE decoding, scoped settings persistence, named read-only World Info
access and revision-checked native Persona selection with a live avatar ID.
The Persona catalog also returns the revision-bound current `username` (a display
name, not the authenticated handle). The script/context `name1` follows successful
Persona reads/selections before events; `name2` follows the fixed character
snapshot, with source idle-group / initial no-selection names. These exports do
not establish native generation-speaker compatibility.
`resources.providerStatus` adds a no-store, read-only `/provider-status`
observation and an explicit empty-body `/provider-status/check` action. Only a
successful bounded check of the saved provider's model catalog establishes
`Valid`; unverified, failed, pending and invalidated states use `no_connection`.
Observations expire after five minutes, are scoped to the user/current connection,
and never establish generation/model support. The client exposes the check in API
settings; extension startup only reads local status. `/script.js`'s live
`online_status` and context `onlineStatus` receive sequential parent polling at
five-second intervals and publish `ONLINE_STATUS_CHANGED` after binding updates.
Persona catalog access is limited to registered descriptors; unrestricted avatar
access and greeting side effects remain unsupported. `reasoning.js`
parses response reasoning using explicit overrides or a scalar settings snapshot.
It also exposes source `ReasoningType`/`ReasoningState`, hidden-model prefix
detection against the safe model snapshot, reasoning-signature extraction and
in-place reasoning parsing of caller-owned swipe arrays. OpenRouter signatures
skip tool entries; direct Gemini extraction retains the source's null return.
Swipe parsing applies REASONING regex to remaining content, including unmatched
text, and does not write the frozen transcript or grant a new provider format.
The source `ReasoningHandler` class and `updateReasoningUI` supply continuation
state, delimiter parsing, awaited reasoning-completion events and real reasoning-row
DOM updates, including source word segmentation/morphing when stream fade-in is
enabled. Canonical chat snapshots remain deeply frozen; ordinary calls that try
to persist into them fail instead of appearing saved. With independently approved
`live-chat`, ordinary character streams use a private mutable generation tail,
drive the source handler per packet, and atomically publish only the final result.
Approved browser reasoning setters and template selection use the durable
`reasoning.mutate` bridge. Missing targets remain no-ops. With separate
`live-chat` approval, verified `/reasoning-set` edits redraw the saved message and
continue the pipeline. Template writes and reasoning writes without live chat destroy
the old realm and require inspecting and approving the changed plan before it
renders or executes again. They do not implement uninterrupted source editor
or streaming behavior. See the [Tavern Helper contract](reference/tavern-helper.md#source-browser-slash).
Browser `/listvar`, `/listchatvar` and `/listinjects` also support `chat-html` and
`chat-text` through the data-approved durable `messages.system` bridge. The source
formatter supplies sanitized HTML or escaped text. Publication appends one generic
system row without expanding stored macros or evaluating filters. With `live-chat`
it renders before the pipeline continues, without a send or render event. Otherwise
the realm stops and the saved row requires fresh review before rendering.
Browser `/?` and `/help` publish a typed help page through the same boundary.
`/css-var` sets a temporary custom property only on matching source elements
in the approved frame, never in the parent client or saved settings.
Unlike upstream's unsaved local-only append, this headless adaptation is durable;
duplicate observations and uncertain outcomes never replay the append.
The frame also provides source-derived Chat Completion `cleanUpMessage`, card
preprocessing, example-block parsing and pure Markdown/newline/sentence helpers.
Legacy/no-data settings frames require explicit stops and reject native names or
macros. Approved data-enabled browser realms bind canonical names, configured bias,
custom stops and source macro effects through the existing owner-bound CAS queue.
Cleanup preserves source bias/stop/regex/name/formatting order, including partial
stop suffixes and impersonation; groups and non-OpenAI cleanup still reject.
The parent projects bounded cleanup settings only, never provider credentials.
These helpers do not change native generation output or grant transcript writes.
`characters` now exposes a deeply frozen native catalog snapshot, bounded to
512 cards, 4 MiB per card response and 16 MiB aggregate, with identity/revision
checks before publication. A character host maps `this_chid` and context
`characterId` to the explicitly selected catalog index, even without a chat.
`getCurrentChatId()` is bound only when a conversation is selected; group hosts
bind context `groupId`/`chatId` without selecting a character. Settings hosts
select none. The frame cannot choose its target or mutate this snapshot;
refresh/edit/navigation and full mutable-chat saves remain guarded.
`chat` and `chat_metadata` (also context `chat` / `chatMetadata`) now share a
deeply frozen, complete raw transcript/metadata snapshot from the new read-only
`GET /chats/:chatId/snapshot?characterId=...` or group `.../snapshot` route.
These routes strictly validate one no-follow JSONL file, bounded to 8 MiB and
10000 messages; corruption and overflow fail rather than silently losing rows.
Legacy headerless groups supply empty metadata in memory only. The source
metadata header is excluded from the upstream message array, which uses
zero-based positions; raw text, reasoning, swipes and opaque fields survive.
Settings-only frames retain the source's initial empty no-selection state.
`getLastMessageId` reads this complete snapshot with source swipe/filter rules.
Snapshots stay fixed until extension reload. Their revision is observation only,
and `resources.chatSnapshot` / `groupChatSnapshot` do not enable writes,
generation or full group compatibility.

Character/group `POST .../render` and character `GET ...?render=true` return a
matching whole-transcript byte `revision`, captured from the same buffer parsed
for the raw rows and text projections. This observation-only token can correlate
a page with a complete snapshot; it does not cover settings, cards or client
facts, grant save authority, or implement HTML/live displayed-message APIs. See
the [display read contract](reference/chats.md#ep-post-api-v1-chats-chatid-render).

The separate [native displayed-node protocol](reference/tavern-helper.md#native-displayed-node-capabilities)
uses an explicit client grant, account/chat-bound leases and per-publication node
epochs for real plain-text reads/writes and receipt-confirmed native page refresh.
It exposes no selectors, HTML or save authority and does not impersonate source
jQuery or the three displayed-message helpers. Rendered pages now also expose
the actual `headerPresent` offset needed to map raw row indexes safely.

`printMessages` can redraw the latest native transcript page when an extension
is opened inside a selected conversation. Its parent-only operation waits for
React's DOM commit and scrolling, returns no chat contents and performs no
transcript writes; settings-only hosts reject the call. `reloadCurrentChat`
uses the same selected-conversation client redraw operation, then refreshes the
complete extension chat snapshot and emits source chat-change events.
Approved source-browser `addOneMessage` separately draws text/participant DOM
and synchronously returns actual jQuery. It does not append to the frozen native
chat, save rows or emit rendered events. Fixed source stock avatars are packaged
offline; arbitrary account avatars and unbound media remain unavailable.
Approved source-browser attachment rendering supports real image, audio and video
nodes, source list/gallery display, file labels, load/error state, read-only
image/video enlargement and bounded scroll/playback restoration. The data-approved
`media.read` operation resolves
only `/user/images/...` and `/user/files/...` to bounded, signature-checked media
snapshots; it never serves static account paths, fetches remote URLs or writes
files. A missing account file marks only the affected media as unavailable.
Unsupported media paths fail before display publication. A separate
data-approved `files.readText` reads bounded flat `/user/files/` attachments as
inert UTF-8 text for the source View contents popup and copy control. File deletion
and persistent gallery selection are not granted by rendering. See the
[source-browser media contract](reference/tavern-helper.md).
Data-approved source `getDataBankAttachments` and `getDataBankAttachmentsForSource`
query a bounded, read-only account metadata catalog plus the current-chat view.
They retain source ordering, duplicates, disabled-URL filtering and temporary
group-speaker scope without reading any file or granting attachment mutation.
In an approved source browser, run `/db` (also `/databank` or `/data-bank`)
to search, sort and read global, character and chat files. Downloads need
the separate downloads grant. With files approval you can also upload, take
notes, edit, move, enable, disable or delete. Opening the manager never
removes missing links. Reapprove the new browser code (`browser-v110`).

Use `/db-list field=name` to include disabled entries and `/db-get` to read a
listed name or URL. `/db-add name=Notes text` writes to the selected chat by
default. Use `/db-disable Notes` or `/db-enable Notes` to change visibility.
`/db-delete Notes` and `/db-update name=Notes text` also default to chat.
Updating deletes the old file before adding its replacement. Inspect the
catalog and files after interruption. Browser writes require data and files approval.
With separate `files` approval, `chats.registerFileConverter(mimeType, converter)`
registers a browser-local text converter for composer, message and Data Bank
uploads. Custom converters also handle non-built-in document MIME types; the
reserved built-ins cannot be overridden. EPUB 2/3 uploads extract local chapters
in spine order, without fetching or running embedded content. PDF uploads use
the bundled PDF.js parser. OOXML/OpenDocument (DOCX, XLSX, PPTX, ODT, ODS, ODP)
uploads require the loaded server office plugin: the browser probes
`/api/plugins/office/probe`, posts the bounded source base64 data URL
`{data}` payload (`getBase64Async` format) to `/api/plugins/office/parse`,
and applies the source `postProcessText(false)` normalization. Decoded input
and UTF-8 output are bounded to 4 MiB. Reapprove the updated source browser
(`browser-v212`).
`chats.uploadFileAttachmentToServer(file, target)` uploads text and links it to
the global, character or selected chat Data Bank. Upload and link
are separate: if a link fails, inspect the stored file before taking further
action. [Data Bank contract](reference/tavern-helper.md#source-data-bank-attachment-catalogs).

Async `saveChatConditional`, `saveMetadata` and their context aliases require an
approved data-enabled browser realm and a complete selected conversation.
`getContext().saveChat` uses the conditional character/group dispatcher, as
upstream; the raw `script.js.saveChat` export remains character-only. Unbound
settings frames reject without backend requests. These bindings do not expose
arbitrarily mutable source chat state or implement IndexedDB token/prompt caches
or display-only last-chat timestamps. Both source save debounces use the complete
snapshot path, not a variables-only substitute.
Native-only function imports, including `saveCharacterDebounced`, link as
guards that fail before timers or requests; no mutable native globals are
manufactured. Literal-only `substituteParams`/`substituteParamsExtended` and
isolated Handlebars `extractMessageBias` operate locally; macro evaluation and
history/configured-bias lookup remain unbound. `getBiasStrings` supports the
continue/impersonate suppression branch. `stopGeneration` emits only a local
notification and returns `false` without native cancellation or outcome writes.

Approved-browser `/stop` (`/generate-stop`) invokes the realm's source main-stop
controller and unscoped stopped event, not the native selected-chat cancellation
command. Source raw/quiet listeners cancel their owned requests without replay;
independent Helper controllers retain their separate binding rules. The source
return is true even for an idle/already-aborted existing controller; an explicitly
null controller returns false while still emitting the event.
Conversation-bound `deactivateSendButtons` / `activateSendButtons` asynchronously
acquire/release a session-scoped native send/swipe UI lock. Session abort releases
it; native generation and unresolved-outcome restrictions remain independent.
Settings-only hosts reject, and no provider or persistence request is issued.
The extension `user.js` adapter reads account mode and admin status from the
authenticated session, preserving upstream single-user helper semantics without
granting additional API permissions.
Its `macros.js` legacy custom registry remains local to the settings frame;
registration never installs callbacks in native generation workers.
The `openai.js` adapter supplies local text message/budget classes, safe model
selection and stream response parsing; it never dispatches provider requests.
`preset-manager.js` reads bounded, revision-checked snapshots of the four native
preset kinds, with detached content and connection/credential fields excluded;
selection and preset mutations remain unavailable to the frame.
`extensions/regex/engine.js` supplies local capture/trim replacement and upstream
rule filtering against detached, revision-checked global/active-preset snapshots.
Captured grants gate preset execution; macro-dependent processing, script writes,
scope changes and character/chat binding remain unavailable.
The World Info adapter now reads bounded, revision-checked catalog/settings and
global/extra-character bindings, supplies detached selection/scalar exports, and
converts caller-owned embedded character books with upstream entry defaults.
Read snapshots include the World Info budget percentage, optional token cap and
overflow-alert switch. Real model-token-counted scanning and revisioned budget
writes belong to the native World Info/Helper APIs, not this frame-local module;
scanning and native book/settings writes remain unavailable through these imports.
Installed extension name/type snapshots preserve upstream local precedence;
they do not load other extensions or grant cross-extension settings access.
Author-note metadata/no-chat behavior, shared runtime constants and Bowser-based
device/time helpers are available; chat-bound author-note injection and upstream
navigation remain unsupported.
The UI snapshot includes the installed Highlight.js core and all its language
definitions as an offline guest script. The server VM loads it before extension
modules, exposing the same VM-local instance as global `hljs`, the `/lib.js`
named export `hljs`, and the default library object's `hljs` property. Highlighting
and language registration are local; no CDN or browser network access is needed.
`tokenizers.js` supplies local UTF-8 byte estimates for synchronous counts and
legacy/no-data asynchronous calls (`Math.ceil(UTF8 byte length / 3.35)`). In a
data-approved browser realm, `getTokenCountAsync` instead uses the owner-bound
`tokens.count` bridge and packaged offline model tokenizer. It follows source
OpenAI counting: one content-only message, including model-specific overhead;
padding is ignored unless it equals configured `token_padding` (default 64),
which selects the source shadow-prompt byte estimate plus padding. Text is
bounded to 1 MiB UTF-8. Failures reject without an estimate fallback. Counting
does not dispatch a provider request or report provider usage.
The native Slash `/tokens text` and the data-approved source-browser command
return this full model count as a pipeline string, with no padding argument.
Native calls capture the current saved model, work without a selected chat and
fence cancellation/owner changes before returning. Browser calls require data
approval and never substitute the legacy estimate when the bridge fails.
Both reject closures/lists without executing them. The read-only
`/trimtokens limit=NUMBER direction=start|end text` command is also available in
native Slash, actual Helper exports and a data-approved browser. It counts with
the same saved OpenAI model first, leaves text within the limit unchanged, then
keeps the first tokens for `start` or the last tokens for `end` (the callback's
default). Limits resolve chat variables before globals, then use numeric literal
conversion. Empty text and nonpositive limits return empty; NaN returns the
original; Infinity leaves it unchanged. Fractional limits retain JavaScript
slice truncation, including a default-direction limit of 0.5 keeping all tokens.
When source encoding yields no IDs, the source proportional UTF-16 substring
fallback applies; count/load failures still reject. Both commands retain the
1 MiB UTF-8 bound, owner/selection/cancellation fences, and never dispatch a
provider or write settings. Browser trimming uses owner-bound `tokens.trim`
with `{text,limit,direction?}`; the wire limit is a finite positive number or
the string `'Infinity'`. The current `browser-v28` plan requires fresh approval.
Neither command enables token metadata for `/send`.
`/tokenizer` reads the saved selector key; `/tokenizer NAME` selects the first
source Fuse match by key or display name from the 18 source dropdown options.
An unknown name returns empty with a warning; selecting the current option is a
no-op. Actual edits change only `power_user.tokenizer`, retain concurrent unrelated
settings and require the same tokenizer field to remain unchanged across queued
settings saves. No selected chat or provider connection is needed. This selector
does not override Chat Completion's model-selected tokenizer or enable remote
tokenization. The approved browser uses `tokenizer.select` with
`{invocationId,name}` (empty name reads), sharing `slash.poll`/`slash.cancel` and
durable ID-bound observations. A saved change retires the old realm before more
source commands; inspect and approve the changed plan again. Reads, unknown names
and already-selected options do not retire approval. Native fallback writes are
not allowed in an isolated realm.
Source `/script.js` exports `Generate(type, options, dryRun)`; the public
`SillyTavern.getContext()` exposes the same function as lowercase `generate`.
In the authenticated native VM, `ctx.stopGeneration()` synchronously stops
direct `ctx.generate()` calls across the current runtime. It returns true and
emits `generation_stopped()` even when idle. Helper IDs use their own stop API.
The non-source `context.Generate` alias is not provided. `browser-v98` requires
fresh exact-code approval for this entry-point correction.
Browser and native script contexts also expose the source `isToolCallingSupported`
and `canPerformToolCalls` queries directly, sharing their owner-fenced `ToolManager`
implementations without granting execution. `browser-v99` requires fresh code approval.
`ToolManager.parseToolCalls` keeps nested array arguments and structured signatures
independent across projections. The browser change requires fresh `browser-v132` approval.
The browser context's `groups` reads the same immutable, filtered catalog as
`/scripts/group-chats.js`; unapproved, unloaded or retired owners fail rather than
receiving an empty or stale catalog. `browser-v100` requires fresh exact-code approval.
Handled source chat-input Slash commands clear ephemeral stopping strings before
acknowledgement, including before the next drafted group member starts, and return
an explicit unblock receipt. Cancellation or lost ownership prevents late cleanup.
`browser-v101` requires fresh exact-code approval.
Approved browser context state fields are enumerable, so the installed JSR iframe's
source object spreads retain chat, character, group and selected-conversation state
with the same values and references as the parent context. Existing getter approval,
load and owner checks still apply; opaque/unapproved contexts do not enumerate these
fields. `browser-v102` requires fresh exact-code approval.
The public source context also exposes `chatCompletionSettings`, `powerUserSettings`,
`getPresetManager` and `getChatCompletionModel` through the existing shared safe
module interfaces. Preset publication refreshes the same settings proxy before
saved AFTER/CHANGED listeners. Private connection fields remain inaccessible;
these aliases grant no extra mutation or connection authority. Context-module
startup includes the preset catalog. `browser-v103` requires fresh code approval.
Source unblocking also clears temporary `customDepthWI*` and `customWIOutlet_*`
prompt entries without evaluating filters, replacing the prompt registry or removing
unrelated prompts. Cancellation/retirement prevents late cleanup and retained
results never replay it. `browser-v104` requires fresh exact-code approval.
The installed source Prompt Viewer calls ordinary `Generate('normal')` and cancels
inside its final settings listener. That path now reaches native prompt assembly
and token counting without provider dispatch or transcript commit. Uncancelled
character normal/regenerate/continue/swipe calls require fresh trusted-parent consent
for each provider request, independently of code-plan approval, through
`browser/generation/consent/{prepare,decide}`. Approval tokens remain parent-only;
recovery caller IDs are saved before approval. New transcript publication requires
a fresh browser review. Swipe keeps its source prompt trigger and complete macro
context but removes the last eligible prompt row after system/tool filtering,
before regex, attachment reads, titles and World Info. Direct source calls keep
`swipe_id`: a non-user target with an index reserves one slot and writes the current
index (an unused trailing slot persists as JSON null). A preselected pending index
receives the new alternative. User targets or targets without an index append an
assistant row; system swipe targets retain their name/role. Nonstream fallback
emits `message_received` as normal; streams retain swipe. Native HTTP alternative
creation is unchanged. Failed or cancelled requests retain saved rows/alternatives.
Manual source continue consumes post-hook textarea text and prepares a user row
with input regex/macros. The completion appends to that row while preserving its
user name/role; it does not create an assistant row or duplicate the draft as a
quiet instruction. Its streaming return prefixes the prepared user text, and
the observation's message retains the target name/role with the generated delta.
Empty source continue can also retain an existing user/system target. Native
HTTP continue remains assistant-only. Decline, cancellation and failure leave
no staged row; consumed textarea text is not restored. Dry-runs never consume it.
Nonrecursive source regenerate preserves a last user row and appends an assistant;
a last system row is removed before preparation and replaced only on success.
Dry-run retains either tail, and failed/cancelled requests leave both intact.
Native HTTP regenerate retains its assistant-only target requirement.
Regenerate/swipe ignore the textarea. Ordinary `jsonSchema` retains preparation
and fresh parent consent. With effective streaming disabled it returns a JSON
string without output cleanup or user/assistant transcript publication; the
journal is done with `committed:false` and retains `sourceRawResult`. Prior macro
effects are not rolled back. Streaming schema instead follows the ordinary atomic
reply path. Successful ordinary replies retain `sourceOrdinaryResult` with `text`
and a separately source-cleaned delta `messageChunk`. Streams set `fromStream:true`
and preserve raw provider text plus prompt-prepared history for continue, excluding
its added reasoning prefix. Nonstream replies clean the delta first, then run source
reasoning processing before independently cleaning the complete prefixed text.
The final cleanup callback carries source-extracted `reasoning` using admitted
provider/show-thoughts settings; both callbacks precede atomic publication.
The first ACK is a string; the final ACK is `{text,reasoning}`, returning the
source-processed reasoning for storage without a second regex/macro evaluation.
The nonstream boxed return has `messageChunk` but no `fromStream` property.
Without `live-chat`, streams independently clean the complete prefixed text in a final
`sourceOutput.streamFinal:true` callback with explicit source stopping strings
and a string ACK. Canonical text uses this full final result in both modes,
without another native AI-output regex pass; managed output hooks still apply.
Continue replaces the selected text with that cleaned full result.
An unexpected SSE response on an effective nonstream call is unknown: retain the
raw journal observation, run no source cleanup and never publish or replay it.
Actual ordinary streams emit source `stream_token_received` with cumulative
credential-redacted primary text for every decoded packet, including empty or
repeated text. Owned listeners run serially and drain before cleanup/commit;
nonstream calls and recovery never emit these events. Cancellation drops queued
later events. Listener failure or more than 1024 pending events / 32 Mi UTF-16
code units aborts provider work and preserves uncertainty without transcript
publication or replay. With `live-chat`, each packet also carries the captured
cumulative reasoning and alternatives into the source streaming lifecycle below.
Independently approved `live-chat` enables progressive ordinary character streams.
Only the generation's changed chat tail is temporarily mutable; the canonical
prefix stays frozen. Source token events precede FPS-throttled formatting, inline
reasoning parsing and DOM updates; final rendering is unthrottled. Source reasoning
duration/type, first-token timing, signatures and parsed swipe metadata survive the
atomic final write without repeating storage regex. `STREAM_REASONING_DONE`,
`MESSAGE_RECEIVED` and `CHARACTER_MESSAGE_RENDERED` observe the staged row before
publication; cancellation during an awaited callback still prevents commit.
Failure, cancellation and terminal retirement restore the original DOM nodes.
Neither staging nor events grant a general chat mutation API. The ordinary commit
still retires the realm for fresh review; post-commit guest continuation and full
generation lifecycle parity are not implied.
Noncancelled dispatched failures mark `sourceQuietUnblocked:true`, restoring source
controls and flushing ephemeral stops once without publishing a successful result.
The prefix includes initial lifecycle and prompt-regex changes, not later prompt
event edits or a copy of the original stored reply. Managed terminal metadata restores
the source boxed `String` and its nonenumerable, immutable properties in the
browser adapter without replaying cleanup or provider work. Cleanup cancellation
or failure cannot commit a reply. The trusted client still destroys retired
post-commit realms before forwarding terminal results; this return contract does
not permit unreviewed HTML or resumed guest execution. Source ordinary group
`Generate` runs its nested wrapper under one durable group admission: members are
drafted in order, every provider call needs fresh trusted-parent consent, and each
successful member commits before the next starts. Registered tools are sampled
per eligible member and round. Stealth ends that turn without an invocation row;
a declined follow-up retains the member reply index, not the tool row index;
later failures retain prior commits without replay. `live-chat` is required for the same reviewed browser to
continue after a write; otherwise publication retires that realm. Complete group
and rendering compatibility are still not advertised.
Ordinary character normal/regenerate/swipe captures active reply count for OpenAI,
Azure OpenAI, custom and xAI (except OpenAI o1). It retains up to 128 indexed
choices within the shared 8 MiB provider-output bound; continue remains single-choice.
Without `live-chat`, alternatives receive owned source cleanup before the final main-text cleanup and are published
atomically as swipes, with parsed-reasoning metadata but without copied primary
token/reasoning fields. `sourceOutput.swipeStream` distinguishes alternate cleanup
(`true` stream, `false` nonstream); it requires a string ACK. Interrupted, malformed
or unsupported-tool alternatives remain unknown with redacted partial observations
in `snapshot.sourceOrdinaryChoices`, never a transcript commit or automatic replay.
Successful multi-choice observations retain complete `snapshot.sourceSwipes` state.
Recovery never repeats cleanup or recreates progressive DOM.

Ordinary preparation reads attached `extra.files[]` text before titles and World
Info. Inline text or account-owned `/user/files/*.txt` is bounded to 4 MiB per
file and 8 MiB total including separators; unsafe paths, nonregular files,
invalid text and failed reads abort before consent or provider dispatch. Legacy
`extra.file` follows modern files, matching source load-time migration order.
Preparation never rewrites stored attachment metadata, and ordinary dry-runs use
the same read-only rules.
Source ordinary and quiet prompt preparation append legacy and modern attachment
titles after prompt regex and before World Info scanning/reasoning. Truthy
`append_title`/`title` values retain source order and duplicates, including all
gallery titles even when media inlining is disabled. Titles remain prompt-only;
they neither rewrite stored message text nor authorize media fetches. Source
dry-runs apply the same preparation without publishing effects.
Slash registration in static/native-safe extension frames records metadata only. Approved source-browser callbacks run in their owning realm through the owner-bound Slash protocol; they are never installed as backend JavaScript. Native Helper scripts retain their separate per-instance STScript registry and inspected execution API, described above.
The native catalog's `/prompt-post-processing` (`/ppp`) queries or selects the
source formatting options through one owner/revision-fenced setting operation.
It does not authorize arbitrary connection edits; already-admitted provider calls
retain their captured format. `/char-get field=fav` reads the standard extension-
backed card favorite, and case/slice commands discard non-string closures without
executing them or aborting the pipe.
`/stop` and `/generate-stop` cancel actual live work in the selected character
or group conversation, including admissions made outside Helper generation.
Groups sharing a transcript block each other's writes, but cannot stop one
another's generations. The commands return
`true` only when a new cancellation was requested; idle or already-stopping work
returns `false`. They do not cancel another account, data root or conversation,
and terminal uncertain outcomes remain unchanged. Repeated HTTP command IDs
observe the original result without stopping a later generation.
In approved source-browser realms, actual `#mes_stop` clicks also reach configured
stop-bound Helper calls. Silent and requested-suspended calls survive that click;
explicit Helper stops retain their separate behavior. Programmatic source main
stop does not acquire Helper controllers or a fictitious global provider request.
The native catalog also includes source context, Instruct and system-prompt
template commands with revision-checked selection and explicit mode switches.
`/instruct` selection enables its mode; `/sysprompt` requires `forceGet=true`
while disabled, and only a named selection enables and reloads the template.
Queries remain read-only; cancelled and repeated HTTP command IDs cannot apply
these changes again. The detailed source differences and binding boundaries are
in the [Helper reference](reference/tavern-helper.md). These settings commands
do not establish full Instruct or text-completion provider compatibility.
Local utility compatibility includes upstream filename sanitization, explicit
avatar-key filename extraction and custom-list icon selection. Default icon
discovery and downloads remain unavailable. The `/script.js` adapter exports
prompt/system-message constants, role lookup, occurrence/parity helpers and lazy
fields without fabricating native chat state or serving upstream avatar paths.
It also re-exports the live Persona avatar ID and captured API kind, initializes
their module dependencies before extension startup, and provides upstream's
`undefined` chat ID when no chat is selected. Parent Persona/settings/identity
operations discard replies after session replacement or abort.
Chat Completion context/response/prompt-limit helpers read the configured numeric
limits from the safe OpenAI settings snapshot; the deprecated `getMaxContextSize`
alias returns the remaining prompt budget. Missing limits and other API kinds
reject. These queries do not tokenize, trim prompts or dispatch generations.
Unused conditional host imports no longer block startup; invoked unsupported
APIs produce compatibility diagnostics. It does not
claim full legacy browser-extension parity. See the [frontend coverage and verification notes](../../../client/README.md)
for supported operations and deliberate limits. Its only local host bootstrap is
`/api/v1/client-connection`; this is not an additional companion API resource.

Explicit privileged [package management](reference/extensions.md#privileged-package-management)
can install, upgrade, reinstall and remove managed extension/server-plugin files from HTTPS
Git repositories. It is **off by default** (`enablePluginManagement: false`),
with fallback to legacy `enablePackageManagement` when the new key is absent. It
requires operator enablement, administrator access where user flags exist, an
inspected inventory revision and explicit trust confirmation. This is separate
from the isolated extension bridge: it does not grant the iframe management
access, run package scripts/dependency installers, hot-reload code or establish
full plugin compatibility. File changes require a server restart; extensions are
installed/upgraded disabled. Never automatically replay uncertain mutations.

Request-bound native Tavern Helper lifecycle helpers use these same inventory,
install and bulk-mutation routes only while their runtime has an authenticated API
request; they do not expose package-management authority to isolated extension
frames. The [Tavern Helper contract](reference/tavern-helper.md#native-script-surface)
maps the source helper names to these versioned endpoints.

Temporary client extension prompts are advertised separately by
`resources.clientExtensionPrompts`. Character/group preview and generation
inputs accept optional `extensionPrompts`, a data-only map (128 entries, 1 MiB
JSON; values up to 65536 characters) with `value`, `position`, `depth`, `scan`
and `role`. It participates in caller-key identity and existing native macro,
World Info and source prompt assembly; predicates do not execute in native prompt workers.
The isolated server extension VM resolves local filters before a user submission and
aborts on failure/session replacement. These inputs are transient; see
[extension host details](reference/extensions.md) and the OpenAPI
`ExtensionPromptSnapshot` schema. Full extension lifecycle support remains false.
# Server extension execution

The companion and standalone server now own extension JavaScript execution.
`resources.serverExtensionRuntime` advertises `/api/v1/extensions/runtime/ws`:
the client authenticates in its first WebSocket frame, then projects inert DOM
snapshots and returns UI events and browser layout results. Scripts, jQuery,
virtual modules and temporary extension storage live in a connection-owned
QuickJS WASM VM inside a bounded worker. Synchronous layout reads block only that
worker while the server processes the asynchronous client reply. The browser
frame contains a trusted renderer only; it does not load extension JavaScript.
Settings and managed resource operations retain their existing authorization,
redaction and revision checks. Disconnect destroys the VM without replaying work.

The existing `/extensions/:extensionId/ui` JSON snapshot remains available for
inspection and packaging. It does not authorize executing code in the backend's
Node realm. See the WebSocket entry in `openapi.yaml` for message fields and
limits. This migrates the existing compatibility adapter coverage; it does not
establish full upstream browser, generation, tool, network or extension API parity.
