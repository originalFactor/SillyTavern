# Tavern Helper data and runtime

The Tavern Helper resource separates revision-checked opaque storage from explicit native or browser execution. Storage preserves unknown script/configuration fields; native, legacy and source-browser owners are mutually exclusive.

## GET /api/v1/tavern-helper

Inspect one scope and its opaque JSON data. The response is `Cache-Control: no-store` and includes `scope`, `name`, `revision`, `data`, and `migrationAvailable`. When legacy data exists, it also includes `legacyRevision`.

Query parameters:

- `scope`: `global`, `preset`, or `character`.
- `presetName`: required for `preset`; Chat Completion presets only.
- `characterId`: required for `character`.

The global document is stored under native extension settings. Preset and character documents live under their native-owned `extensions.tavern_helper` subtrees. Unrelated fields are not rewritten.

## PUT /api/v1/tavern-helper

Replace one inspected subtree:

```json
{
  "scope": "character",
  "characterId": "example",
  "expectedRevision": "revision-from-get",
  "data": { "scripts": [], "variables": {} }
}
```

`data` is bounded to 7 MiB and preserves unknown JSON fields. Character writes retain character revision and active-generation fences. Preset writes update the user's file; editing a built-in preset creates a user override without modifying the shared template. A `409` keeps the newer stored document authoritative: preserve the local draft, inspect the latest revision, and reconcile before retrying.

## POST /api/v1/tavern-helper/migrate

Migration is explicit and uses both revisions from GET. The old source is retained for rollback. Migration rejects stale inputs and conflicting native data; it never resolves a conflict by overwriting either document.

## Native script modules

A script owns a `TH-script--<name>--<id>` frame identity. `getCurrentMessageId()`
uses the same parser and throws the same error as `getMessageId(getIframeName())`
in script frames, even with an active chat. Only a rendered message iframe has
a message index; it cannot use `getScriptId()`. The parser accepts both
`TH-message--<index>--<frame>` and its numeric `_<suffix>` form.

Native execution uses real ECMAScript modules, including static imports,
exports, live bindings/cycles, dynamic imports and top-level await. A whole
Markdown code fence is removed before parsing, matching the source script iframe.
Imported JavaScript runs in the same owning script context and can use its
native helper APIs. Module bindings remain private; top-level `this` is undefined
and top-level `return` or undeclared assignment is a script failure.

The source's `YAML` and `showdown` globals expose the installed libraries, alongside
Lodash and Zod. YAML document/AST editing, aliases and parser diagnostics are
available without loading a browser. Showdown converters support caller options
and extensions; their output is ordinary script data, not the separately sanitized
native transcript view or an authorization to execute HTML.

Each script/reload has an independent module graph. Dependencies may use HTTP(S),
JavaScript data URLs or live native Blob URLs; remote relative paths resolve
against the parent's final URL, also reported by `import.meta.url`. Downloads never receive the host's
capability, provider keys or cookies. Missing exports, invalid syntax, HTTP/load
errors and unsupported schemes fail visibly without retry. Bare packages,
filesystem/Node imports and inline-script relative SPA paths are not browser
module adapters. Scripts needing those browser APIs use the approved source
browser runtime instead.

Native scripts have `URL` and `URLSearchParams`. `URL.createObjectURL(new Blob(...))`
creates a real object URL, shared only with scripts in the same account runtime;
`URL.revokeObjectURL` removes it. Retirement revokes every URL created by that
owner. A previously evaluated module remains cached after revocation, but a new
import cannot read revoked, foreign-runtime or previous-execution URLs. Fragments
give modules distinct identities while addressing the same Blob. Each owner may
retain at most 128 live URLs and 16 MiB of Blob data. This does not add a DOM,
browser fetch, or authenticated network access to native scripts.

Only JavaScript module MIME types are accepted; JSON/CSS import attributes reject.
Limits per script instance: 128 modules including the inline root, 2 MiB UTF-8 per
module and 16 MiB aggregate source; each network load has a 10-second deadline
including redirects and streamed response bodies, with at most five redirects.
Exceeding a bound fails the owner instead of dropping dependencies or replaying.

Status is `starting` during dependency linking and `running` after evaluation
begins; `running` does not mean arbitrary top-level await has finished. Start and
reload responses drain linking and immediately queued host work, not a script's
whole lifetime. Stop/navigation remain available while imports are pending,
abort the old owner's loads and remove its callbacks. A retired owner cannot
publish later helper effects or receive ready events for a replacement execution.
The companion/standalone entries enable Node module support automatically; callers
do not need a new API body or a launcher flag.


## Transient source history flags

`SillyTavern.getContext().symbols.ignore` is the source `Symbol.for('ignore')`,
including the browser constants module's `IGNORE_SYMBOL`. A truthy
`chat[id].extra[ignore]` omits that message from provider history; `false` or
`delete` restores it. It does not hide rendered rows, renumber the source chat,
remove macro history, or write a transcript flag. Ordinary source generation
retains the original World Info scan history. Helper raw/named generation instead
uses its converted visible history for World Info, matching the source Helper;
ignored rows are omitted before its `max_chat_history` limit. Ordinary Chat/Text
Completion uses the same provider-history flag. Explicit replacement prompts and
source raw caller-supplied messages are unchanged.

Native scripts share these transient flags even though their JSON chat drafts
remain separate. Native saves omit the recognized symbol without evaluating
symbol accessors; other non-JSON symbols still reject. Flags follow only matching
stored message identities and are cleared by chat reload, navigation and runtime
replacement. A stale draft cannot hide a replacement row. Browser source chat
snapshots likewise expose only the transient symbol as writable; this grants no
arbitrary JSON mutation or persistent hide permission. Browser callbacks carry
bounded private source message indexes, never executable callbacks or credentials,
and refresh them before final history conversion. Retired owners cannot update
later prompt jobs. No public generation request field authorizes these flags.

## Native-script Prompt Manager collections

`builtin.promptManager.getPromptCollection(generationType?)` synchronously
prepares a detached source `PromptCollection` from the current effective active
Chat Completion configuration. It uses source generation-type normalization,
order, enables and injection triggers; disabled or non-triggering `main` remains
as an empty source `Prompt`. `get`, `index`, `has`, `add`, `set` and `override`
retain the source collection semantics. Local collection edits never save prompts
or alter later reads. Active-config editing remains revision-checked through the
existing Prompt Manager API.

Content expansion uses the owning native script's macro runtime, including its
ordinary variable effects and active-generation persistence fences. Attached
groups retain the source member-avatar basename override without selecting a
speaker. Each call reads current saved configuration; it is not a cached
generation audit. The owner and selection are checked around preparation.
`getSnapshot()` remains the detached native configuration read.

`builtin.promptManager.messages` starts at `null`. Before prompt-ready listeners
run, Chat Completion preparation publishes its current `MessageCollection` root,
including during source dry runs. Use `getItemByIdentifier('chatHistory')` for
history or `flatten()` for all leaves. System-message squashing can replace
groups with direct messages on non-dry runs. The collection is shared within
the current conversation but detached from listener edits and provider data.
Raw assembly and manually emitted events do not replace it. A plugin that
replaces or removes packed rows invalidates the collection rather than exposing
removed content. Packing does not count text tokens; `getTokens()` reflects
packing costs only, not usage.

`preparePrompt(prompt, original?)` synchronously prepares a caller-owned partial
prompt as a source `Prompt`, independent of saved order, enables or triggers.
Only a string `original` enables the source one-shot `{{original}}` replacement,
including an empty string. It uses the same group override, macro effects and
owner fences as collection preparation. Empty content returns empty without
macro evaluation. It does not change input content; nested caller fields retain
the source constructor's reference semantics, unlike detached saved collections.

The data-approved browser `tokenizers.js.getTokenCountAsync(text, padding?)`
uses `tokens.count` with `{text,padding?}` and returns a finite numeric count.
The bridge selects the current model privately and uses packaged offline
tokenizers; callers cannot supply a model, URL or headers. OpenAI source counting
uses one content-only message with full message overhead; optional padding is
ignored unless it equals configured `power_user.token_padding` (default 64),
which selects UTF-8 byte estimation plus padding. Empty/non-string guest inputs
return zero locally. Text is limited to 1 MiB UTF-8; errors reject, never silently
fall back. The request checks approved plan and owner both before and after
counting, never writes settings or dispatches providers, and requires data but
not generation approval. An independent bounded worker lane permits awaited
counts inside World Info callbacks without queuing behind their scanner.
The guest queues parallel callers in submission order with at most four active
count requests; active and waiting inputs together are bounded to 4096 calls and
64 MiB UTF-8. This supports the source Prompt Viewer's `Promise.all` over message
content without exhausting the host's 16 pending-request slots. Overflow rejects
locally; failed requests release capacity and are never retried automatically.

`triggerSlash('/tokens text')` returns the source full-count number as a string
in both native execution and a data-approved browser. It accepts one text
argument, rejects unevaluated closures/lists and supplies no shadow-prompt
padding. Native calls use the current saved provider/model settings, do not
require a selected conversation, and recheck the owner/selection after counting;
Slash cancellation aborts the count worker job and prevents later commands.
Browser callbacks use the same approved bridge above, reject cancellation after
the awaited count, and never fall back to the no-data byte estimate. Failed
counts propagate. HTTP command-ID duplicates observe the original result,
including after model changes; a new ID uses the new model. This command neither
dispatches generation nor adds `/send` token metadata.
`triggerSlash('/trimtokens limit=1 direction=start Hello world')` uses the same
offline saved-model worker and returns trimmed text. After the full source count,
text at or below the limit is unchanged. `start` keeps the first token IDs;
`end` (the callback's default) keeps the last. Limits resolve live chat variables,
then globals, then numeric literals, not closure-scope variables. Empty text
returns empty, NaN returns the original, and nonpositive limits return empty
before tokenizer admission; Infinity leaves text unchanged. Fractional limits use
JavaScript slicing, so `start` at 0.5 returns empty whereas `end` at 0.5 retains
all token IDs. SentencePiece decoding joins separately decoded IDs; other model
families use their source decoder. If encoding yields no IDs (for example a
rejected special token), the source proportional UTF-16 substring fallback
removes the estimated prefix for `start` or suffix otherwise. Load/count failures
reject rather than selecting an estimate or returning a successful original.
The read-only browser `tokens.trim` request accepts `{text,limit,direction?}`,
where `limit` is a finite positive number or the string `'Infinity'`; command
callbacks handle NaN/nonpositive limits locally. Arbitrary model, connection and
header parameters are forbidden. It requires approved data and a current owner,
not generation consent, with the same before/after fences and 1 MiB UTF-8 bound
as counting. Native cancellation aborts the worker operation and fences later
pipeline effects; duplicate HTTP IDs observe the original trim result. The
`browser-v28` plan requires fresh approval of the updated browser bridge.
Browser synchronous `getTokenCount`, `guesstimate`, and legacy/no-data async calls
remain byte estimates. Native VM `getTokenCount` uses real offline counts for
Chat Completion and the saved offline Text Completion tokenizer. Text Completion
adds explicit padding (including fractional/negative values) without message
overhead or the Chat Completion shadow-padding shortcut. It observes the live
selector/model on every call; empty/non-string input returns zero. Remote API
tokenizer selections require `getTokenCountAsync` and reject synchronously without
network dispatch. The existing 1 MiB UTF-8 bound and bounded synchronous worker
wait apply. None reports provider usage or establishes full tokenizer API compatibility.

`triggerSlash('/tokenizer')` returns the saved source selector key, or an empty
string for an unrecognized stored ID. `triggerSlash('/tokenizer Mistral Nemo')`
uses source Fuse matching over the 18 dropdown options' keys and displayed names
and saves its numeric ID in `power_user.tokenizer`. The legacy OpenAI and internal
remote-tokenizer IDs are not dropdown options. Missing names warn and return
empty; selecting the current option returns its key without saving. The command
requires no selected conversation. It checks ownership and the selector field
again after queued settings saves, preserving newer unrelated settings, credentials,
provider configuration and transcript bytes. Chat Completion counting/trimming
still selects its tokenizer from the model, independently of this manual setting.
In an approved data-enabled browser, `tokenizer.select` accepts only
`{invocationId,name}` and uses the existing durable Slash observation/cancellation
protocol. Duplicate IDs observe without replay; conflicting reuse rejects.
Actual writes return `requiresReview:true` and destroy the old realm before
pipeline continuation. An empty-name query, failed match and current-option
selection retain approval. This does not restore upstream settings routes or
authorize remote tokenizer requests.

The approved browser runtime also binds the source `openai.js` singleton's
`promptManager.getPromptCollection(generationType?)`, including the actual
Helper `builtin` reference. It prepares source `Prompt`/`PromptCollection`
instances from the realm's safe active-preset startup snapshot, using global
order `100001`, source triggers, empty-main replacement and the realm's existing
macro/effect persistence lifecycle. Group expansion uses every stored member
avatar basename. Results are detached and mutable; configuration remains
read-only. Retired realms and conversation changes reject. This browser query
does not refresh remote settings or add native effective markers to the stored
order. The same singleton exposes `messages` for managed generation, using the
browser module's own `MessageCollection` and `Message` classes.

The same singleton also exposes `preparePrompt(prompt, original?)` with those
direct-input semantics; it uses the owning browser macro context and does not
require reading or refreshing the active-preset snapshot.

Browser `promptManager` also exposes `getPromptById`, `getPromptIndexById`,
`getPromptOrderForCharacter`, `getPromptOrderEntry`, `getPromptsForCharacter`,
`isPromptDisabledForActiveCharacter` and `getActiveGroupCharacters`. These query
the same safe startup snapshot without macros or network refresh. Character IDs
compare by string; prompt identifiers compare exactly. Missing prompts/entries
return `null`, missing indexes `-1`, absent orders `[]` and absent active entries
are not disabled. Only literal `true` requests enabled-only filtering, which
retains only literal-true entries. Stored order and duplicate occurrences remain
intact. Returned prompt/order objects retain read-only snapshot identity;
filtered arrays and group-basename arrays are local results. Unlike upstream
mutable service settings, these references never grant unmanaged edits. Query
calls reject retired owners and ownership changes during caller-field access.

Native `builtin.promptManager` exposes the same seven synchronous queries. Each
settings query reads a fresh detached effective prompt document: global order
`100001` includes native dynamic markers/legacy migration, while other character
orders retain their stored values. Queries never expand macros or save local
edits. Duplicate results within one filtered array share their prompt object;
separate calls intentionally have independent snapshot identity. Group-name
queries use the selected group descriptor without parsing transcripts. Modern
avatar-based descriptors do not load member cards and retain missing/disabled
members; legacy name-based descriptors retain normal catalog resolution without
rewriting storage. Owner/selection fences apply to every call, including caller
getters; an unresolved generation does not block pure reads.

Native `builtin.renderPromptManager(afterTryGenerate?)` and
`builtin.promptManager.render` schedule an update of the connected chat's
Prompt Manager. Only `true` or an omitted/undefined value requests the normal
read-only preview with empty input. Other values refresh the saved order only.
`builtin.renderPromptManagerDebounced` and `builtin.promptManager.renderDebounced`
share a trailing one-second timer per script. An immediate call does not
cancel it. All four return `void`, not a receipt or preview data.

Outside Chat Completion mode rendering is skipped. The native client must
be connected to the selected chat when scheduling. The script can have up
to 16 pending timers while waiting for debounce or live chat generation to
finish. A change of script owner, chat, preset or display lease invalidates
pending work. Delivery failures go to script diagnostics, never automatic
replay. An implicit refresh triggered by a committed preset write is instead
skipped when no native display is connected; the write itself still commits.
Use `/pm-render` to wait for a confirmed render instead.

`builtin.addOneMessage(mes, options)` returns `void` and queues a display-only
row with a literal name and native safe Markdown body. It uses `forceId`, then
`insertBefore - 1`, `insertAfter + 1`, current draft object identity, or the last
stored message ID, in that order. For placement, `insertAfter` wins over
`insertBefore`. With `type: 'swipe'` it initializes missing `swipe_id` and
`swipes` on the supplied object and changes matching mounted bodies in place.
`scroll` defaults to true and scrolls to the bottom only when both anchors are
falsy. Temporary rows have no edit or swipe buttons (`showSwipes` does not add
controls), media, jQuery return value or committed display handles.

`nativeDisplay.addOneMessage(handle, {name, mes, isUser, isSystem, swipe, scroll,
forceId?, insertAfter?, insertBefore?})` awaits the `matched` boolean; missing
anchors and swipe targets do not append. The HTTP result is `{matched}`. Names
and bodies accept up to 256 and 65,536 UTF-16 units respectively. IDs are
zero-based, 0–10000; metadata does not count. A derived ID can be -1. The
server supplies the HTML. Disconnect, owner retirement or a new display view
removes temporary output without undoing newer writes. Neither call saves or
generates. This is separate from the source-browser DOM API.

`SillyTavern.addOneMessage` and `SillyTavern.getContext().addOneMessage` share
the builtin binding. A nonempty `extra.display_text` overrides `mes` on display;
new swipe defaults still use the raw body. Both context surfaces also expose
`updateMessageBlock(id, message, {rerenderMessage = true} = {})`. This redraws
mounted bodies without scrolling, adding rows or changing the message object.
Unlike addition, an empty display override clears the body. A false flag leaves
the body alone. This native text projection does not redraw reasoning, code
controls or media, and does not emit rendered events or persist the draft.

`SillyTavern.reloadWorldInfoEditor` and `ctx.reloadWorldInfoEditor` are the
immediate `builtin.reloadEditor` function, not the awaited display action.

`builtin.reloadEditor(file, loadIfNotSelected = false)` refreshes the
connected conversation's World Info editor. By default only the selected
book can refresh. Pass `true` to open an existing catalog name. Missing books
and busy or dirty editors are skipped. `builtin.reloadEditorDebounced` uses
the last arguments after one second of inactivity per script, independently
of prompt refreshes and immediate calls. Both return `void` and target the
original display lease. `nativeDisplay.reloadWorldInfoEditor(handle, {file,
loadIfNotSelected})` awaits the boolean match instead. No book data returns
through this channel. Only the user can save from this editor, against the
inspected book revision. This never changes the chat binding.

## Native-script character history

`getChatHistoryDetail(data, false)` and `RawCharacter.getChatsFromFiles(data, false)`
resolve each supplied character independently of the selected group. As in the
source Helper, they unconditionally remove the first character-file row: this
omits the metadata header when present, but also omits the first message of a
headerless legacy chat. An empty or single-row headerless file returns `[]`.
This is a read-only projection; files and ordinary message indexes are unchanged.
Group history retains every raw row, including its header when present, and reads
only attached group chats. Bounded strict snapshots reject corrupt JSONL and
unsafe files rather than silently returning partial history. Owner and selection
checks remain in force after awaited character lookup.

`getChatHistoryBrief(name)` returns source summaries in descending filename order:
`match`, `file_id`, `file_name`, formatted `file_size`, `chat_items`, `mes`,
`last_mes`, `ch_name` and `avatar_url`. A valid last row uses its truthy `send_date`,
otherwise the rounded file modification time as an ISO string. Empty files and
source degraded/blank-last-line summaries retain numeric modification time.
Source line-count and empty-message placeholders are preserved, including for
headerless files and blank lines. Falsey names select the current character.
Unlike upstream degraded reads of corrupt JSON, native summaries reject invalid
UTF-8/JSONL; one failure never returns a partial catalog. Reads are bounded to
512 files, 8 MiB per file, 10001 file lines and 32 MiB total.

## Native-script raw imports

Native-script `importRawWorldbook(name, content)` returns `Promise<boolean>` and
imports only the JSON document's `entries`, as in the source Helper. Replacement
does not merge previous book metadata; opaque fields inside entries remain intact.
Invalid or corrupt books are not overwritten. This differs from ordinary World
Info CRUD, which preserves the supplied top-level metadata. Approved source-browser
raw imports use the separate managed boundary below.

## Native QuickReply startup automation

An active `native` runtime can own startup replies even with no JavaScript scripts.
Starting the runtime, importing a set, connecting a display or emitting `APP_READY`
does not authorize or execute these replies. Source QuickReply enablement and an
independent, explicit approval are both required. Startup runs once; optional
`events` authorize repeated native event execution until stop or context change.
This does not install the upstream QuickReply UI or arm a source-browser realm.

All endpoints below return `Cache-Control: no-store`:

| Endpoint under `/api/v1/tavern-helper/runtime/quick-reply-automation` | Contract |
| --- | --- |
| `GET /` | Inspect `{available,executionId?,selection,plan?,controller}`. An available native runtime includes `{enabled,revision,replies,events}`. `replies` is startup; `events` maps each supported trigger to its exact ordered occurrences. Review messages before authorizing. |
| `GET /?includePlan=false` | Observe the controller without reading the QuickReply library or character card. Never authorizes execution; useful after an uncertain arm response or later library corruption. |
| `POST /arm` | Send `{executionId,activationId,previousActivationId,expectedRevision,confirmExecution:true,events?}`. Optional distinct `events` values: `user`, `ai`, `chatChanged`, `groupMemberDraft`, `newChat`, `beforeGeneration`, `worldInfo`. Omission authorizes startup only. IDs are UUIDs; `previousActivationId` is the current controller ID or explicit `null`; `expectedRevision` is the reviewed plan's SHA-256. A fresh successful response includes the plan and admitted controller. |
| `POST /stop` | Send only `{executionId,activationId}`. Cancels that current controller, not a successor, and returns lightweight status without the plan. It does not undo completed writes or cancel a separately admitted generation. |

An occurrence contains `scope` (`global`, `chat`, `character`), `linkIndex`,
`replyIndex`, `setName`, `label`, exact `message`, `disableSend` and
`preventAutoExecute`. Global → chat → character order, repeated links/labels and
hidden replies are preserved. World Info occurrences also retain `automationId`;
activation matches exact truthy IDs and repeated activated IDs do not duplicate a
configured occurrence. The frozen inspected snapshot is executed directly, not
looked up again by label. Startup plus all event buckets share limits of 4096
occurrences and 8 MiB expanded serialized data. The revision binds the account,
selection, source enablement and every ordered startup/event occurrence. Changes
to a plan, runtime or controller conflict before fresh admission.
Disabled source settings cannot be overridden by this authorization.

The controller contains `activationId`, `status` (`running`, `listening`, `done`,
`cancelled`, `error`), optional approved `events`, millisecond `startedAt`/optional
`finishedAt`, cumulative `completed`, `total` and bounded `diagnostics`. After
startup, selected event controllers remain `listening`; startup-only controllers
finish as `done`. Counts include attempted failures. Reply errors diagnose and
continue. Stop, replacement, shutdown and selection changes revoke owned work;
published effects remain. `preventAutoExecute` suppresses descendant automatic
events while that occurrence executes, and is unwound even after failure.
User/AI rendered triggers run before script listeners; other triggers follow them.
AI `...` swipe placeholders, dry-run before-generation events and idle-group
before-generation events without a selected character are skipped. Group member
catalogs, stored speakers and event option fields do not create a current member;
ordinary script listeners still receive those events.
The new-chat trigger covers both character and group chat-created events.
Per-flow work is bounded to 4096 occurrences and 32 nested frames, with at most
128 pending independent events. A bound violation ends the affected controller
visibly rather than silently dropping admitted work or replaying it.

Activation IDs are recorded before execution and never evicted during that runtime
lifetime (maximum 128). An exact repeated arm only observes current status, omitting
the plan even if files later become unreadable; a changed payload with a reused ID
conflicts. Lost replies never justify automatic retries or a new activation. Review
the live controller explicitly before authorizing another batch. Records are not
persisted across a runtime/server restart; old execution IDs cannot arm a new lifetime.

Automatic execution does not inject the existing composer draft. Slash replies
share native cancellation/resource limits. Plain text uses source macro substitution
and the significant trailing space, then the real connected native display. Every
ordinary send still needs its own exact-text confirmation and durable client caller
key; startup approval alone cannot dispatch a provider request. In the client, open
the selected conversation, connect its native display, then use **QuickReply startup
controls**. Runtime-panel review alone does not create a display connection.

## Source browser runtime

`resources.tavernHelperBrowserRuntime` advertises a client-owned browser realm,
not complete JS-Slash-Runner compatibility. Selecting `browser` mode does not
execute code. Inspect and explicitly approve the exact installed package/host
bytes and global → active-preset → selected-character scripts first.

| Endpoint under `/api/v1/tavern-helper/browser` | Contract |
| --- | --- |
| `GET /plan?presetName=…&characterId=…&groupId=…&chatId=…` | Review the plan/digest, package version, full script source, current grant/owner, available capabilities and `requiredCapabilities`. Select at most one of `characterId` or `groupId`; a character may omit `chatId`, while a group requires its attached `chatId`. An explicit preset must already be active. |
| `PUT /grant` | Send `{selection, expectedRevision, expectedPlanDigest, confirmExecution:true, capabilities}`. Both `dom` and `network` are required. Also explicitly approve `data` when inspection lists it in `requiredCapabilities`. Managed generation requires `generation` and `data`. Optional `audio` is off by default and requires explicit `data`; it exposes only the browser-v43 Helper audio bridge, not provider audio. Ordinary source sending additionally requires independent `send` approval, off by default, and fresh trusted-parent consent for each exact message. Optional automatic source Persona selection requires `persona-auto` and `data`, independently of generation or files. Optional `live-chat` requires `data` and does not authorize ordinary sending, generation, file changes or automatic Persona selection. Approval alone never executes code. |
| `POST /start` | Persist a fresh `admissionId` locally before sending it with `selection`, `expectedGrantRevision` and `expectedPlanDigest`. Only `{executionAuthorized:true,owner,grant,document}` authorizes creating the realm; duplicates return observation only, without a document. |
| `GET /owner?admissionId=…` | Observe the current or caller-key owner. A missing caller is not proof that an outstanding start cannot arrive later. |
| `POST /abandon` | Send `{admissionId}` to permanently tombstone an unseen caller. `{abandoned:true,owner:null}` closes late admission; `{abandoned:false,owner}` does not clear an existing realm's barrier. |
| `POST /ready`, `POST /renew` | Send `{ownerId,executionId,grantRevision}`. Ready marks an admitted realm running; renew extends an unexpired 60-second lease. Neither resumes expired or restarted work. |
| `POST /stop` | Destroy the entire owned realm synchronously, then send its identity and `realmDestroyed:true`. Only this acknowledgement releases the browser-owner barrier. |
| `POST /requests` | Send owner identity and `requestId` with `type:resource`, a named `operation` and `args`, or `type:save` and a settings `patch`. Requires `data`; every `generation.*` operation also requires `generation`, and every `audio.*` operation also requires independently approved `audio`. Audio snapshot/settings access can operate without a conversation; playlist/command operations bind the owner's approved selected character/group chat. No caller-controlled API path or bearer enters the document. |
| `POST /generation/consent/prepare` | Trusted parent only: owner identity plus `{invocationId,callbackId}` for the actual pending ordinary source provider callback. Requires `data`, `generation` and `send`. Returns `{invocationId,callbackId,approvalToken,clientRequestId,requestId,type,text,target,expiresAt,transcriptRevision,speaker?}`; the token never enters the realm, logs, URLs or browser storage. |
| `POST /generation/consent/decide` | Trusted parent only: owner identity plus `{invocationId,callbackId,approvalToken,approve}`. Persist the account-scoped recovery caller before explicit approval. Returns `{state:"authorized"\|"cancelled",invocationId,callbackId,requestId,clientRequestId}`. The durable decision precedes callback release; identical decisions observe only, conflicting decisions reject. Lost responses never justify retry or provider replay. |

`browser-v79` routes the source script-library Move and Copy actions through
`scripts.transfer`, requiring `data` and an unchanged reviewed plan. Arguments
are `{mode,source,target,id}`: `mode` is `move` or `copy`, `source` is `auto` or
an explicit `global`, `preset` or `character` scope, and `target` is one of those
three scopes. Only the active preset and selected character are addressable.
`auto` rejects missing or ambiguous IDs. Root scripts, folder children and whole
folders append to the target root; same-scope moves reject. Copy can append a
script to its original library without removing its root or folder-child source. Move preserves
IDs, content, child enabled states and opaque folder data. Missing/duplicate moved
IDs and destination collisions (including nested children) reject before writes.
Copy accepts scripts only, leaves the source unchanged and creates a fresh disabled ID.

The serialized native operation rechecks the complete reviewed plan after source
reads, then revision-checks and publishes without an intervening await. The target
is saved before removing the source. Only preset scripts are patched; independent
active/named variables and opaque metadata are preserved. It returns
`{mode,source,target,id,scriptId,revision,requiresReview:true}` on success and
retires the old realm. Documents are not a crash-atomic multi-file transaction:
failed publication attempts restore only unchanged proposed non-preset data.
An uncertain source restoration keeps the earlier destination copy intact.
Active/named preset publication cannot be safely rolled back as one document;
it returns `unknown` for inspection. Durable duplicate request IDs observe their
receipt without replay. No account attachments or generations are created.
Earlier bridge approvals require fresh review.

`browser-v80` hash-pins the installed Helper message-variable writer and maps
its message branch to the existing `chat.set` transaction with
`{messages:[{message_id,data}],options:{refresh:"none"}}`. Omitted/`latest` writes
target the final row; negative indices normalize against the reviewed complete
snapshot. Only the current swipe's variables change. Other swipes, row fields,
metadata and provider settings survive. Native plan, transcript-revision,
generation and owner fences apply; actual publication requires fresh review.
The source function still returns `undefined`; asynchronous failures reach the
host diagnostic channel without retries. This does not make source `chat`
mutable or enable uninterrupted post-save callbacks.

The browser-v43 audio bridge starts only after both `audio` and `data` are
approved. Its startup `initialize()` is a read-only `audio.snapshot`; it never
autoplays and never connects a player. Settings saves use the global settings
revision. Playlist saves use the selected chat/transcript (and group target)
revision and return `requiresReview:true`, retiring the old realm. A `play`
command may persist a new track and then has the same review boundary; every
play/pause/resume command is delivered to the separately connected matching
native player and resolves only after its real player acknowledgement. Exact
duplicate request IDs and player receipts return their prior observation without
re-dispatch. The iframe's own network-gated media elements are a separate local
rendering path, and none of these APIs provide provider audio input/output, TTS
or transcription.

| Browser audio operation | `args` and result |
| --- | --- |
| `audio.snapshot` | `{}`; returns `{settings,playlist,current}`. Settings are `{revision,enabled,bgm,ambient}`; playlist is the revisioned native document or `null` without a selected conversation. `current` is logical source state, not proof of playback. |
| `audio.settings.save` | `{expectedRevision,enabled?,bgm?,ambient?}`, with at least one setting; uses the global settings revision and preserves unrelated settings. Returns the saved `{revision,enabled,bgm,ambient}` settings document without a review boundary. |
| `audio.playlist.save` | `{expectedRevision,channel,playlist,operation?}`; channel is `bgm` or `ambient`, entries are `{title,url}`, and operation is `replace` (default) or `append`. Uses the full selected transcript revision (including the group descriptor/target kind for groups), preserves unrelated metadata and message rows, and returns the saved document with `requiresReview:true`. |
| `audio.command` | `{action,channel,track?,importTracks?}`; action is `play`, `select`, `pause` or `resume`, and channel is `bgm` or `ambient`. Play/select require `{title,url}` track; pause/resume forbid track. Play matches the first playlist entry by title or URL and replaces it; select matches only by URL, preserves existing entries and their titles, and appends a missing URL even when another track has the same title. Optional `importTracks` is play-only, contains 1–256 ordered `{title,url}` entries, and its first entry must equal `track`. The bridge filters duplicate URLs and tracks already in the current playlist, appends all remaining entries in one revision-checked write, then plays the first remaining entry; if none remain, it returns the snapshot without dispatch. Returns a refreshed snapshot after the matching player's real acknowledgement, with `requiresReview:true` when play/select changed playlist metadata. |

Every audio operation rechecks the owner, approved plan and `data`/`audio` grants.
Playlist writes require an idle selected chat; command dispatch and acknowledgement
recheck its selection. A missing player rejects before play-related metadata
changes. If a play first saves track metadata and then playback fails or becomes
unknown, that metadata write is not rolled back and the old realm is still retired.
Do not retry an uncertain command or reuse its request ID to request new playback.
The source Helper's synchronous audio reads use the initialized local snapshot;
they do not register a player, trigger playback or manufacture a playback receipt.
The browser Helper serializes settings setters across both channels, master
settings and `audioMode`, taking the next revision from the preceding receipt.
`setAudioSettings` selects only enabled/mode/muted/volume, skips undefined fields
and makes no request for an empty patch; the server clamps finite volume to
0–100. Failed or uncertain settings writes fence later queued settings writes
until fresh realm initialization; the bridge never refreshes and replays a
conflicting write. Other owners still require their own current revision.
Late player/snapshot replies preserve settings acknowledged since that read
started, while still updating observed playback state. Realm retirement rejects
late replies before local publication.

All responses are `no-store`. Owner records, permanent caller keys/tombstones
and mutation receipts survive process restarts. Lost replies, expiry, restart,
grant replacement or failed persistence never justify another execution.
An uncertain owner remains fenced until its owning interface confirms actual
realm destruction; observing or aborting HTTP is not that confirmation.

QuickReply ordinary sending requires independent `send`, `data` and `generation`
approval, then uses the same source `Generate` pipeline as direct ordinary calls.
Awaited started hooks may change the actual textarea; `processCommands` may handle
it without a provider request, and after-commands hooks run before input capture.
The trusted parent confirms the resulting literal input and canonical target via
`/generation/consent/prepare` and `/generation/consent/decide`. Its approval token
never enters the realm. Code-plan approval is never per-call consent. Cancel,
expiry, selection changes and owner loss cannot authorize dispatch or replay.
Exactly empty character input may continue only when `continue_on_send` applies
and no attachment is selected; whitespace and groups remain normal. Named empty
QuickReplies remain no-ops. Approved files reuse the ordinary attachment picker;
uploads alone do not consume it, and rejected consent preserves the selection.

The browser context and native script context expose `isToolCallingSupported(settings?, model?)`
and `canPerformToolCalls(type, settings?, model?)` as the same owner-fenced queries
as `ToolManager`. These queries do not admit tools or authorize execution.
The browser context's `groups` shares the group module's immutable filtered catalog,
including its data-approval, loaded-snapshot and owning-realm fences. It does not
expose opaque group fields or turn an unavailable catalog into an empty list.
Handled source ordinary Slash input clears ephemeral stopping strings before its
acknowledgement and the next drafted group member, even before controls were locked.
Its terminal unblock receipt does not repeat cleanup. Cancellation or ownership
loss, including during control release, prevents late cleanup and resumed sends.
Approved browser context state fields are enumerable: the source JSR iframe's
context spreads retain parent chat, character, group and conversation references.
Getter approval, load and owning-realm checks remain unchanged; opaque/unapproved
contexts do not enumerate state. `browser-v102` requires fresh exact-code approval.
Source context `chatCompletionSettings`, `powerUserSettings`, `getPresetManager`
and `getChatCompletionModel` reuse the safe shared module objects/functions,
including preset-publication refresh before saved listeners. Context-module startup
loads the preset catalog. Private settings remain inaccessible; these exports
add no authority. `browser-v103` requires fresh exact-code approval.
The read-only `chatCompletionSettings.preset_settings_openai` retains the saved
literal preset name and refreshes on the same captured settings proxy before
saved AFTER/CHANGED listeners. An empty saved name remains empty. Non-string,
NUL-containing or over-512-character identities reject projection. No selector
DOM, connection read or activation authority is added.
Source unblocking clears temporary `customDepthWI*` and `customWIOutlet_*` entries
without evaluating filters or replacing the registry. Unrelated prompts remain.
Cancellation/retirement fences cleanup; retained results do not replay it.
`browser-v104` requires fresh exact-code approval.

Native VM scripts also expose `SillyTavern.getContext().generate(type, options,
dryRun)` for normal/default, regenerate, continue, swipe, quiet and impersonate.
It uses the shared source generation runtimes directly, not Slash preclear,
delay, argument trimming or provider-error empty-pipe behavior. Dry runs assemble
without dispatch or composer consumption and resolve to `undefined`. Ordinary
results retain boxed-string `messageChunk` and optional `fromStream` metadata;
direct quiet does not inherit `/gen` wrapper defaults or sentence trimming.
An authenticated runtime, approved connected display and fresh per-provider-call
dispatch consent are required. Tool proposals still require separately claimed
native HTTP execution; registration never authorizes execution. VM
`AbortController`/`AbortSignal`, unscoped `generation_stopped`, retired owners and
changed selections fence awaited work. Uncertain outcomes never replay.
In an authenticated native VM, `SillyTavern.stopGeneration()` and
`SillyTavern.getContext().stopGeneration()` synchronously abort direct Generate
calls in this runtime before notifying script listeners. Each call returns true
and emits one unscoped `generation_stopped()`, even when idle. Removing listeners
does not detach cancellation. A tagged `generation_stopped(id)` is not a main stop.
This does not cancel independent Helper, Slash or HTTP generation owners.

Source `/script.js` `Generate(type, options, dryRun)` and
`SillyTavern.getContext().generate(type, options, dryRun)` separately bind
ordinary **character** normal/regenerate/continue/swipe/impersonate generation and direct
`quiet` generation for character or attached-group chats. Direct quiet uses the
quiet lifecycle described below, not ordinary transcript publication. Non-dry
normal/default/continue/impersonate first await started listeners, then the private
`sourceOrdinaryCommands` callback reads the actual textarea without consuming
plain text. Source `processCommands` executes slash-leading text through the
approved chat-input STScript runtime with `clearChatInput:true`, discards its
pipe/result, unblocks source controls and returns `true`. The callback requires
a boolean acknowledgement: `true` completes this Generate without after-commands,
prompt assembly, parent provider consent, admission or transcript publication;
explicit Slash effects retain their own authorization and persistence boundary.
`false` proceeds through awaited after-commands listeners, then the separate
`sourceOrdinaryInput` callback prepares the final input and selected attachments
without consuming them. Hook edits reach parent consent and the durable prompt.
After consent, `sourceOrdinaryInputCommit` consumes that exact draft and selection
once with a bubbling input event. A lost commitment receipt prevents dispatch and
never authorizes replay. Concurrent draft edits are retained, including edits back
to equal text. Slash-looking text introduced only by after-commands remains literal
input rather than executing a second time.
Manual nonempty continue input is prepared as a user row with source input
regex/macros. Continue appends its completion to that row, preserving its user
name/role instead of creating an assistant row. Its streaming return uses the
prepared user text as the prefix; the snapshot `message` retains the target
name/role and the generated delta. The input is not also a quiet instruction.
Dry-runs, regenerate, swipe and quiet never take it. Impersonation also leaves
pending input and files untouched; only its explicit Slash command clears the
composer before Generate. With `automatic_trigger:true`, normal/default and
continue still consume post-hook input, but do not save a
user row (including `send_if_empty`); parent consent still shows the consumed
literal. The Chat Completion Prompt Manager retains its independent prompt-only
`send_if_empty` replacement when the selected history ends in an assistant row.
Decline, upload failure or cancelled preparation leaves pending input/files intact;
after successful input commitment, later failure does not restore them. Saved
transcript rows remain unchanged until publication. Helper quiet generation is separate.
Nonrecursive source regenerate keeps a last user row and appends the new assistant
reply; a last non-user row is removed in memory before preparation. A system tail
is therefore replaced, not rejected as an invalid assistant. Dry-run retains all
rows. Decline, cancellation and failure preserve the original transcript in either
case. Native HTTP regenerate/continue remain assistant-target-only.
Ordinary prompt bias is selected before staging input: explicit `{{bias "…"}}`
macros, otherwise the most recent relevant saved bias for empty input, otherwise
`power_user.user_prompt_bias`. Swipe skips the final saved row during lookup;
continue resolves no bias or bias macro effects. The message and prompt bias
expand separately, after `quiet_prompt` and before input regex/macros and card
fields. Successful user rows retain the first expansion in `extra.bias` and
remove remaining macros from their displayed text. Bias-only input instead
stages a hidden generic system row containing one space. The prompt receives
the second expansion as its assistant prefix. Automatic turns still resolve
bias but stage neither row; dry-runs use saved bias, not textarea bias, and
discard assembly effects. Decline/cancellation/provider failure never publish
either staged row; preparation variable effects keep the existing boundary.
The source non-greedy macro-removal expression is retained: a bias template
containing nested macros can leave text after its first `}}`, so it follows the
user-row path and evaluates input macros again rather than the bias-only path.
Source prompt/settings hooks remain awaited. Cancelling during final settings prevents provider consent,
dispatch and transcript commit; the installed Prompt Viewer uses this path.
Omitting `type` selects normal generation while retaining `undefined` in the two
source lifecycle event arguments; durable records and parent consent use `normal`.
For Chat Completion, `force_name2`, `quietName` and ordinary `quietToLoud` do not
change prompt/output formatting; they are text-completion options in source.
`force_chid` is ignored for character chats and group dry-runs, whose selection
remains the first enabled existing member. Started/after-commands retain the
supplied flags except source-excluded `quietName`, `jsonSchema` and `depth`.
Dry-runs also ignore `jsonSchema` and recursive `depth`: they return before schema
validation/provider dispatch and do not expand schema macros. None of these
options grants provider consent or expands macros in the ignored name.
Positive `depth` skips command processing and textarea consumption for non-dry
ordinary calls, stages no user or `send_if_empty` row, and keeps the existing reply
for regenerate prompt/macro history before appending a new reply on success.
Continue still updates the selected reply and swipe retains its direct-call
index/save rules below. Parent consent remains required with empty consumed
input; caller depth never authorizes tools or resumes interrupted tool execution. The
Prompt Manager's independent prompt-only `send_if_empty` rule still applies.
Ordinary `Generate` also uses the source image path, including stored-history
images and `quietImage` on the final quiet control instruction. The latter is
consumed only for a nonempty expanded `quiet_prompt`, enabled media inlining and
a source-supported image model; otherwise even malformed values are ignored.
Consumed images require validated raster data URLs or account-local no-follow
`user/files` or `user/images` paths, never remote URLs. The shared limits are
4 MiB/16 million pixels per image, 128 image reads and 6 MiB aggregate local
image data per preparation; the ordinary invocation JSON is also at most 6 MiB.
Source quality/compression applies. Dry-runs prepare media parts without provider
consent, admission or publication; non-dry requests require the trusted-parent
decision. Consumed audio/video uses the bounded account-local media path below.

Ordinary `jsonSchema` uses the same bounded schema document as source quiet
generation: a named object schema within 1 MiB, optional description, `strict`
and `returnInvalid`. Dry-runs still ignore it. Non-dry schema requests retain
ordinary input/history preparation, awaited prompt/final-data/settings callbacks
and independent trusted-parent provider consent. Schema definitions do not
expand macros and settings callbacks cannot replace the admitted schema.
With effective streaming disabled, `Generate` returns the source-extracted JSON
string before output cleanup or assistant publication. The durable observation is
`done`, `committed:false`, with `messageIndex:null` and `sourceRawResult`; neither
the staged user row nor a replacement/continued/swiped assistant row is saved.
Preparation/listener variable effects retain their existing persistence boundary.
Invalid JSON returns `{}` unless `returnInvalid:true` retains the provider text;
this is source extraction, not local validation against the schema. Actual source
controls unblock and ephemeral stops clear once, without an output-cleanup callback.
Recovered results are observation only, never a replay of those effects.
For saved Perplexity connections, JSON parsing first removes the first complete
leading reasoning block when captured `power_user.reasoning.auto_parse` enables
it, using literal configured prefix/suffix and `trim_spaces`. Nonleading or
incomplete blocks remain unchanged. A falsy parsed value with `returnInvalid:true`
returns the original text including reasoning, not the stripped candidate. This
saved source does not add `perplexity` to Helper's nine `custom_api.source` IDs.
Source ordinary and quiet history append truthy legacy `extra.append_title/title`
and modern `extra.media[].append_title/title` captions after prompt regex, before
World Info scanning and reasoning. Legacy precedes array order; duplicate and
unselected gallery titles remain, even without media inlining. These prompt-only
titles are not written into saved `mes` and do not authorize media reads. Dry-runs
use the same title/regex order while discarding effects. Continue includes the
prepared titles in its returned prefix, never in the independently cleaned delta.
Ordinary `extra.files[]` text is prepended after prompt regex and before titles
and World Info. Each inline/account-owned text file is bounded to 4 MiB, with
8 MiB aggregate including separators. Unsafe paths, invalid text, nonregular
files and failed reads stop before consent/provider dispatch. Legacy `extra.file`
follows modern files, matching source load-time migration order. Dry-run applies
the same reads without publishing attachment metadata or transcript changes.

Ordinary staged user rows retain the source `isSmallSys:false` metadata. If
`power_user.message_token_count_enabled` is enabled, the isolated source token
lane counts storage-regex/macro-expanded text with padding `0`, before bias
removes remaining macros and before attachment content or titles are added.
Empty text retains a zero count. `extra.token_count` is not provider usage.
A registered current Persona locks the row's canonical thumbnail identity;
unregistered avatars and bias-only generic system rows do not acquire that lock.
Character and active-member group generation share this preparation. Cancellation,
owner loss or a changed selected conversation during counting cannot publish the
staged row or its pending preparation effects; a late result never resumes it.

With effective streaming enabled, schema still reaches the provider but ordinary
durable reply/atomic transcript publication applies, not JSON extraction. A
successful ordinary reply retains `sourceOrdinaryResult:{text,messageChunk,fromStream?}`
in its canonical snapshot. Streams set `fromStream:true`; `text` preserves the raw complete provider delta,
including whitespace and reasoning tags; continue prepends its prompt-prepared
history text after initial lifecycle callbacks and prompt regex, excluding the
added reasoning prefix. It is not a snapshot of the original stored reply, nor
text rewritten by later prompt events. `messageChunk` is the delta cleaned once
by approved source `cleanUpMessage` with `isContinue` and incomplete-sentence display disabled.
This owned callback is cancellable and
can publish only its existing scoped macro effects. Cleanup failure or cancellation
never publishes a transcript row or successful result. Without streaming or schema,
source cleanup runs first on the delta for `messageChunk`, then source reasoning
processing runs before the independent cleanup of the complete prefixed text.
The second callback includes string `reasoning`, extracted using admitted provider
and show-thoughts settings. Reasoning-processing failure fails the callback.
The first ACK is a string and the second is `{text,reasoning}`. The latter returns
processed reasoning for canonical storage without repeating its regex/macro effects.
Both callbacks precede commit, without replaying source reasoning during recovery.
Without `live-chat`, streams also clean their complete prefixed text independently after computing
`messageChunk`, using `sourceOutput.streamFinal:true`, explicit source stopping
strings, incomplete-sentence display disabled and a string ACK. Canonical text
uses the final cleaned full text in both modes, without another native AI-output
regex/macro pass; managed output hooks remain active. Continue replaces the
selected row with the cleaned full result rather than appending its prefix again.
Unexpected SSE on an effective nonstream call stays unknown with its raw journal
observation; it never runs source cleanup, commits a transcript or replays dispatch.
Actual ordinary streams forward the source `stream_token_received` event with
the cumulative credential-redacted primary text for every decoded packet,
including empty/repeated text. These are source events, not Helper token events.
Listeners run serially in the owning callback/macro frame and drain before final
cleanup and transcript publication. Nonstreams and recovery never emit them.
Cancellation drops queued later events; listener failure or a backlog beyond
1024 pending events or 32 Mi UTF-16 code units aborts provider work and leaves an
uncertain journal without a transcript commit or automatic replay. With `live-chat`,
the same bounded owned queue captures cumulative reasoning and alternatives too.

Independently approved `live-chat` enables the source progressive lifecycle for
ordinary character streams. A private generation-owned tail supplies mutable
staged messages to the actual source `ReasoningHandler`; the canonical prefix
remains frozen. Each packet updates reasoning and awaits `STREAM_TOKEN_RECEIVED`
before FPS-throttled cleanup, Markdown balancing, delimiter parsing and real DOM
formatting. The final render bypasses throttling, awaits reasoning completion,
parses alternate swipe reasoning and retains duration/type, first-token timing
and the trusted provider signature. Final text/reasoning are not run through
storage regex again by the native writer.

`STREAM_REASONING_DONE`, `MESSAGE_RECEIVED` and `CHARACTER_MESSAGE_RENDERED` observe
the staged final row before atomic publication. Cancellation after an awaited hook
still prevents the write. Failure, cancellation and disposal restore the original
DOM nodes and handlers without saving the draft. On success a verified native
receipt replaces the draft with the exact saved suffix and frozen metadata.
It is not a general-purpose mutation export. Without `live-chat`, the final
ordinary write still requires fresh approval.

The owned generation transport uses `sourceStream` callbacks only for this
approved path: `start` carries the changed tail boundary, detached staged rows,
generation/processor timestamps, continuation text and the exact admitted
PromptReasoning prefix state; `packet` carries cumulative redacted primary text,
reasoning, alternatives and receipt time; `finish` carries complete raw text,
alternatives and the trusted reasoning signature. Start/packet ACKs have no value.
The finish ACK returns `{text,reasoning,reasoningDuration,timeToFirstToken,swipes}`
plus optional `reasoningType` and `tokenCount`. Alternate rows carry processed text
and allowed reasoning metadata, not arbitrary provider settings. These callbacks
are invocation/owner-bound, validated and cancelled with the generation; duplicate
or stale ACKs cannot create another tail, dispatch or commit.

The `browser-v19` plan requires new approval of this ordinary publication behavior.
Its private `sourceTranscript` callback carries the verified native
`{from,messages,metadata,messageIndex,type,fromStream}` receipt; indices omit the
JSONL header. The unchanged prefix, saved suffix, metadata, settings and other
approved plan inputs are checked before advancing approval. Source code cannot
submit this receipt as a transcript write. The browser publishes frozen source
bindings and redraws only the affected suffix before post-commit lifecycle events.
Its ACK has no value. The same realm may request another generation, but each
provider dispatch still needs independent trusted-parent consent. A consistency
lease spans the native commit through the ordinary worker's final callbacks:
unexplained settings, character-catalog or approved-plan drift fences pending
acknowledgements before their listeners can continue. Precisely verified,
owner-bound effects advance only their authorized changes. Duplicate observations
never rerun rendering or callbacks. Post-save failure retains the committed result,
fences continuation and never replays the provider or write.

Noncancelled dispatched failures carry `sourceQuietUnblocked:true` so the owning
browser restores controls and flushes ephemeral stops once, without a successful result.
The managed terminal carries primitive `result:text` and
`sourceOrdinary:{messageChunk,fromStream?}`. Its browser adapter reconstructs the source
`String` object with nonenumerable, nonwritable, nonconfigurable `messageChunk`;
only streams also have `fromStream:true`. Recovered observation uses the retained values;
it never reruns cleanup, callbacks or provider work. Without `live-chat`, the
trusted parent destroys the retired realm before forwarding its terminal result.
Live continuation applies only to verified ordinary character/group publication,
not arbitrary transcript edits or QuickReply sends.
Ordinary character normal/regenerate/swipe also captures active reply count using
the supported source rules below. Continue remains single-choice. At most 128
choices share the 8 MiB provider-output bound. Indexed alternatives are decoded
independently and committed atomically as swipes. Without `live-chat`, they are
source-cleaned before the final main-text cleanup. Alternate `sourceOutput` callbacks carry `swipeStream:true` for streams or
`false` for nonstreams and require a string ACK; stream cleanup uses the source's
explicit stopping strings and incomplete-sentence display setting. No alternate
tool proposal is executed. Malformed, interrupted or unsupported-tool alternatives
retain bounded redacted `snapshot.sourceOrdinaryChoices` observations and stay
unknown without transcript publication/replay. Success retains the complete saved
`snapshot.sourceSwipes:{swipes,swipe_info,swipe_id}`. Alternate metadata drops primary
token/reasoning fields and follows source auto-parse semantics, including reasoning
regex on remaining content rather than the captured thought. Recovery is observation
only and does not recreate source rendering.

Otherwise each provider request pauses at a parent-only `sourceConsent` callback.
The trusted parent suppresses it from the realm and shows exact input, target,
type, caller and charge warning. Confirmation expires after 20 seconds and
rechecks owner, plan, transcript and cancellation. Guest acknowledgements cannot
authorize it. Without live-chat approval, a committed transcript retires the realm
instead of executing new or replaced message HTML under an old approval. Verified
live ordinary publication follows the frozen-suffix boundary above. Swipe removes
the last eligible history row after filtering hidden system messages, before
regex, attachment reads, titles or World Info; tool-invocation rows remain eligible
when function calling is enabled. The complete raw chat remains in the macro frame.
Direct `Generate('swipe')` does not advance `swipe_id`: a non-user target with a
defined index reserves one array slot and writes the current index. An unused
trailing slot is stored as JSON `null`; a preselected pending slot instead receives
the new alternative. User targets or targets without `swipe_id` append an assistant
row without changing the target. A system target with swipe state retains its
name/role. Nonstream fallback emits `message_received` as `normal`, while streaming
retains `swipe`. Managed generation metadata always uses the completed canonical
output rather than retaining stale source reasoning on a direct nonstream swipe.
Native HTTP swipe/regenerate retain their assistant-only alternative-creation
behavior. Regenerate and swipe ignore the textarea, including
in parent confirmation. Decline, cancellation and provider failure leave saved
rows/alternatives unchanged. Character `Generate(type, options, true)` assembles
a read-only prompt, ignores the textarea (including slash text), preserves all
regenerate history and applies the same filtered swipe omission.
Started/after-commands, prompt-ready and after-data carry `true`;
loaded/scan-done World Info callbacks remain awaited, but activated,
settings-ready, controls, provider consent/dispatch and generation admission do
not run. Assembly macro/timed effects are discarded; explicit listener-initiated
native writes retain their ordinary authorization. Group dry-runs choose the first
enabled existing member in descriptor order without a wrapper or member-drafted
event. Its card fields remain available with a blank `name2`/`char`; browser
selection is retained as in source. Empty/all-disabled/missing-member groups finish
after started/after-commands without a prompt or journal. The private
`sourceGroupSelection` callback carries its catalog index or `null` for no member;
its acknowledgement cannot return a value. Ordinary `quiet_prompt` expands before
card fields, participates in World Info scanning and supplies the final quiet
instruction independently of user input. `skipWIAN` skips only WI depth/outlet
injections, retaining scans, before/after entries and other extension prompts.
These options also apply to character/group dry-runs.

Manual normal and nonempty manual continue also hand off pending UTF-8 text
attachments through the independently approved account-data/file bridge. Limits
are 100 files and 4 MiB total per send. Source metadata (`url`, byte `size`, original
`name`, `created`) and the user row commit only with successful generation;
uploaded files remain available for inspection after cancellation/decline/error,
without automatic replay or premature transcript publication. Every upload
attempt resets the file form; automatic turns and empty continue leave pending
files untouched. The composer stores only text, including output from approved
file converters; it does not send raw media.

The `browser-v36` plan requires fresh approval of these source composer controls;
earlier browser grants cannot acquire the expanded interaction surface.

With account-data and file approval, the source composer mounts a multiple-file
picker, file paste/drop targets, selected names/byte size and a remove action.
Selection checks 100-file/4 MiB combined bounds and UTF-8 for unconverted text.
Registered converters run only at upload. Manual `/send` accepts mixed text and
supported media; the server checks media bytes at upload. Ordinary generation
rejects a selection containing media before uploading any of its files.
Selection alone never writes account files. Concurrent selections are serialized.
Form reset, chat changes, clear-chat and realm teardown discard queued selections,
including file reads that finish after their owner was replaced. Generation locks
the picker; neither a late selection nor an expired realm may republish files.
Reset frees the picker without waiting for a pending read, converter or upload.
A cancelled converter cannot publish its result. An upload already sent may have
written an account file; inspect it before retrying. No upload is replayed.

Non-dry ordinary group `Generate` follows the nested source wrapper rather than
substituting the native group endpoint. `sourceGroupInput` peeks the actual
textarea for activation without consuming it. Direct delegation forces
`automatic_trigger:false`, forwarding only `quiet_prompt`, `force_chid`,
`quietImage` and the admitted schema. Wrapper/member events, numeric draft identity,
nested ordinary hooks, commands, input and each saved-message lifecycle are awaited.
Direct source `regenerate` nests normal turns, unlike the native remove-batch action;
continue/swipe follow historical speakers. Wrapper completion clears draft identity.
Nested output cleanup uses that turn's actual type, not the outer wrapper type;
an auto-continue after regenerate therefore keeps continuation cleanup semantics.
Swipes retain the historical speaker for both streamed draft rendering and the
canonical saved suffix; they do not consume the pending textarea.
Natural member activation reads each member card's saved talkativeness, including
zero and explicit null (numeric zero). V2/V3 cards use their extension value rather
than a stale legacy top-level field; an absent extension uses the source default.
The same projection applies to ordinary HTTP group generation. The wrapper
returns the final nested turn's result: a final offline or command-interrupted
member returns `undefined` even when earlier members committed replies. Those
commits and their text remain observable in the durable journal after restart;
observing the result never repeats a provider call.

Approved-browser `/regenerate` and `/regen` preserve the character composer and
use source unlock/deferred scheduling. Default returns an empty pipe; `await=true`
waits for completion. Attached groups and source `regenerateGroup()` use a separate
fixed normal wrapper (`sourceOrdinary` config additionally has `regenerateGroup:true`),
not direct `Generate('regenerate')`. The trailing generation batch is removed only
from prompt/activation projections until the first replacement commits atomically.
No selected speaker, denial, cancellation or an unknown first reply leaves old
rows intact; a later failed member retains completed replacements. Each dispatch
still needs new parent consent. The trusted first suffix receipt carries
`replacesGroupBatch:true`; the parent verifies its exact source batch boundary,
unchanged prefix and saved suffix before retaining live-chat approval. Source's
eager destructive pre-dispatch deletion is intentionally not reproduced.
`browser-v92` requires fresh approval of the expanded source generation surface.
Awaited source-generation command callbacks in both native and approved-browser
execution have a separate bounded ten-minute external-wait allowance; they do
not exhaust the thirty-second native Slash
execution budget while awaiting provider/parent interaction. Cancellation and
owner retirement still interrupt the wait, and subsequent commands retain only
their remaining execution budget.

Source `Generate('impersonate')` prepares the user-impersonation control prompt,
not a new user message, and requires an owned real-composer callback. Each provider
call still needs fresh parent consent. Streams clear the composer after approval,
then emit cumulative source token events and write cleaned, Markdown-balanced
partial text with bubbling input events. Completion writes cleaned text and awaits
`impersonate_ready`; streamed event/return text retains the raw bounded accumulation,
with cleaned `messageChunk`. Nonstream event/return text is cleaned. No assistant
reply or user row is committed; the terminal journal is `done`, `committed:false`.
Cleanup, composer receipt, owner, event or cancellation failure prevents a successful
terminal receipt and never replays the provider. Impersonation does not auto-continue.
Attached groups draft one random available member, including muted members, through
the same wrapper/member lifecycle. Tool proposals still need the separate execution
authorization: tool invocation rows and subsequent normal recursive replies retain
their own transcript/publication lifecycle, rather than saving an impersonated reply.


One permanent caller key owns the group fence and ordered journal, including skipped
command-interrupted members, partial commits and per-call usage. Every member and
auto-continue call needs a new parent `sourceConsent`. `sourceGroupContinue` returns
an owned boolean from actual UI/input, saved auto-continue settings and tokenization;
it grants no dispatch permission.
Group auto-continuation starts only when a member's initial cleaned message chunk
is nonempty. Once started, even empty continuation chunks reach the decision
callback. Skipping continuation still proceeds to the next drafted member.

Each member/continuation releases source sending controls before its ended hooks
and reclaims them for the next turn. Its World Info force snapshot is independent:
consumed entries do not repeat, while entries queued after a scan remain for the
next turn.

Attachment handoff acknowledgements accept either the literal input string or
`{input,files}` with bounded validated text-file receipts. File-only input bypasses
`send_if_empty`; a bias-only normal message and empty continue leave pending files
untouched. Asynchronous upload/publication cannot erase a newer textarea draft.
Ordinary source input is captured and cleared with a synchronous bubbling `input`
event before selecting or uploading attachments. That event can remove pending
files or cancel the turn; any replacement textarea draft is left untouched.
Missing-member quiet publication retains the same validated `extra.files` metadata
without dispatching a provider request.

Member rows atomically retain `original_avatar`
and the shared generation ID. Later cancellation, denial, provider failure or
descriptor/catalog/row drift preserve earlier commits without replay. `live-chat`
verifies each canonical suffix before continuation; without it the first write
retires the realm. Empty groups render an actual system row without provider work;
no activation saves only the source-processed user row through its reviewed append
boundary. Nonstream schema results stay read-only. Full group/source compatibility
is still not advertised.

QuickReply ordinary sends retain source prompt registrations, awaited lifecycle
hooks and the ordinary generation journal rather than transferring execution to
a detached native worker. Each provider dispatch requires the existing independent
trusted-parent consent. Canonical live transcript publication remains subject to
`live-chat`; without it, a committed change retires the reviewed realm. Revocation,
cancellation, failed callbacks and uncertain admissions never replay provider work.
Recovered permanent caller keys are observation only.

For a group-selected managed Helper call, choose `groupId` with an attached
`chatId`. `generate`, including a named preset, and `generateRaw` each perform
one transient invocation, with idle group macros and no inferred assistant
speaker or user/assistant transcript rows. Source preset conversion still reads
the first global catalog card's depth prompt and creator notes where the installed
source uses `characters.at(undefined)`; ordinary character fields remain empty.
An idle group selection alone grants neither group-scoped script storage nor tool execution.
Source `generateQuietPrompt` separately selects one temporary character as below;
none of these paths establishes full group generation/render compatibility.

Inspection derives `requiredCapabilities` from the same host-module startup list
used by execution. Entries importing account-backed host modules, including the
installed source package, require explicit `data` approval before their entry can
run. Missing approval returns `422` before grant persistence, or `409` before
admission for an older grant; neither path creates an execution owner. DOM-only
entries with no account-backed startup imports may still omit `data`, and their
native reads and writes remain denied. No capability is added automatically.

Named reads cover provider status, selected-chat/character snapshots, cleanup,
World Info, extension catalog, regex, presets, Personas, reasoning, authenticated
identity and public OpenAI settings. Ordinary read arguments are `{}`, except
`worldInfo.load` uses `{name}` and `presets.default` uses `{kind,name}`.
Explicit Persona selection and owner-bound macro operations have their own schemas.
Settings saves, Persona lifecycle operations and macro commits use a durable per-owner request ledger:
duplicates observe their receipt, conflicting payloads return `409`, and pending
or unknown outcomes never dispatch again. Each payload/receipt is at most 8 MiB;
the per-owner ledger is at most 32 MiB. Provider credentials remain private.
Successful Persona selection refreshes existing unforced source user-message
avatars and closes character zooms before `PERSONA_CHANGED`, without replacing
message bodies or their handlers. Failed/same-identity selections leave DOM alone;
review-required publication retires the realm before stale-DOM changed events.

`worldInfo.names` takes `{}` and returns a fresh `string[]` of World Info names
in backend catalog order on every call. Source `updateWorldInfoList` uses this
read-only refresh; it reads or changes no saved bindings or settings, so removed
saved selections do not block it. Invalid or duplicate catalog entries,
unreadable-book warnings, more than 512 books or a catalog larger than 128 KiB
reject without truncation. A failed request is not retried automatically; a later
explicit refresh reads again. `worldInfo.snapshot` remains cached and continues
to validate saved bindings against its inspected catalog.

In the approved data-enabled browser, source `setWorldInfoButtonClass(chid, forceValue?)`
updates only `world_set` on the existing `#set_character_world` and `#world_button`.
An explicit value uses source jQuery toggle semantics without requiring a loaded
World Info snapshot; otherwise the character's primary book must exist in the
current refreshed catalog. An omitted character and force value leave DOM alone.
The call saves nothing, dispatches no change event, and rejects after owner retirement.


`openai.settings` includes the active preset's sampling aliases, prompt content
and order, and recursively projected public extensions. The installed source
can therefore distinguish `getPreset('in_use')` from its named-file snapshot.
Provider/sampling/prompt fields in the source `oai_settings` view are deeply
read-only; its public `extensions` is an isolated realm-local draft. Editing it or
obtaining a detached Helper preset does not authorize a native save. Connection fields, nested credential
metadata and credential-bearing URLs are excluded or redacted. This snapshot
is bounded to 1 MiB, depth 64 and 200,000 projected nodes; oversized or corrupt
data rejects instead of being truncated.

With `data` approval, `presets.read` takes `{name}` (`in_use` or an existing named
Chat Completion preset) and returns `{readId,name,revision,scope,data,fresh}`.
Only a fresh durable read may run one browser updater. `presets.commit` takes
`{readId,name,expectedRevision,preset?,render?}` and consumes that binding once,
including after a failed or uncertain write. The 128 unused bindings retain only
identity/revision metadata; read results share the owner's 32 MiB durable ledger.
Active edits check the active revision; named edits check the file revision.
Connections and credentials remain private and unchanged. Raw resource requests
that omit `preset` use the packaged default. Source-browser calls instead resolve
omitted or `undefined` inputs against the original installed module's mutable
`default_preset` object and send its JSON snapshot. Nested edits to that default
affect subsequent saves; replacing the helper property does not rebind it.
Active saves write every supplied converted public setting even if its projected
value is unchanged. Stored numeric nulls/strings and truthy checkbox strings
therefore normalize before the next generation reads them; connection fields,
credentials and unrelated settings remain untouched.
An updater returning `undefined` saves that default but still returns `undefined`.
For an explicit source snapshot, successful save receipts also carry
`promptIds:{prompts:string[],prompts_unused:string[]}` from the native conversion.
The browser applies these collision-normalized IDs to the supplied object before
returning it, preserving updater identity and matching the saved prompt order.
The receipt contains no native-only prompt fields. Raw packaged-default saves
without a supplied snapshot omit `promptIds`.

`presets.release` accepts only `{readId}` and returns `{released,fresh}`. It drops
that scope's unused binding without saving a preset or authorizing another commit.
Local updater and serialization failures release before settling; genuinely pending
reads retain their cap. Cleanup is not sent after a write dispatch or owner disposal.
Unverified cleanup disables the adapter and is never replayed.

The approved browser binds source `replacePreset`, `updatePresetWith` and
`setPreset` to these operations. Callbacks stay in the realm, and `setPreset`
uses the installed lodash merge semantics. Successful saves return
`requiresReview:true` and `render:{requested,performed:false,reason:'approval-required'}`;
`render` accepts `debounced` (default), `immediate` or `none`. The trusted client
destroys the old realm and clears its approval before any further execution.
No Prompt Manager render is fabricated. Inspect the saved state and approve a
new plan; never rerun an uncertain updater. This does not establish complete
preset/generation compatibility; managed selection uses the lifecycle below.
Explicit null numeric settings survive Helper writes as null, including active
sampling aliases, and project to zero on the next `getPreset` read. This also
applies to named creation; native preset import/save validation remains strict.

`presets.create` takes `{name,preset?,render?}` for an absent named preset and
returns `{name,created:true,revision,requiresReview:true,render,fresh}`. It uses
absence CAS and never inherits private fields or overwrite authority from an
existing file. Creating does not select the new preset or modify active settings.
The source `createPreset` returns `false` without a request for a name already
in its synchronous catalog; `createOrReplacePreset` returns `false` after an
existing-target read/commit and `true` after creation. Concurrent catalog changes
conflict rather than silently turning creation into replacement. All actual
writes destroy the old realm and require new approval.

Source-browser `loadPreset`, `deletePreset`, `renamePreset` and `importRawPreset` use `presets.mutate` with
`{invocationId,action:'load'|'delete'|'rename'|'import-raw',name,newName?,content?}`. Only rename accepts
`newName`; only raw import accepts required `content`. Admission, observation, cancellation and callback acknowledgements use
the same owner-bound `slash.poll`, `slash.cancel`, `slash.ack` and `slash.call`
protocol as native Slash; no generated command text or arbitrary native RPC is
executed. Reusing an invocation ID with another operation or payload conflicts.
A missing source returns `false` without retiring the realm. Source-browser rename
checks its synchronous catalog first; a missing source does not inspect or validate
the unused destination name. Rename skips creation when the destination exists,
then deletes the original as in source behavior. A same-name request therefore
deletes that preset.

The browser `loadPreset` bridge returns `Promise<boolean>`: await it rather than
using the source's synchronous boolean signature. It selects a named preset
without modifying that file. Even same-name selection applies settings through
the filtered before-change callback and retires the old realm on success.

With `data` approval, source `getPresetManager('openai').selectPreset(value)`
uses this same lifecycle. Pass the exact string option returned by
`findPreset(name)`, not the name or a numeric index. Unknown options reject before
dispatch. In an owned browser selector, programmatic selection and Helper
`loadPreset(name)` share one synchronous jQuery `change` notification with the
incoming option, followed by one managed application. Missing names return
`false` without a notification or native admission. Pending, repeated or reentrant
selection cannot dispatch another application. A direct UI change uses the same
path without synthesizing a second change. Requested selector state is not proof
of persisted settings; failure restores the inspected selection. The source
`Promise<void>` manager shape is retained, but successful publication destroys the
old realm before caller continuation. Same-name selection still applies the
preset; failed or uncertain outcomes never authorize replay. Native OpenAI
rename/delete fallback, selecting save/list updates, raw imports and managed
`/preset` activation also notify the incoming owned selector once before BEFORE;
the notification cannot reapply the already admitted operation. Nested BEFORE
views and saved snapshots do not synthesize another change. `browser-v197`
requires fresh review for this source event lifecycle.

Source `/scripts/openai.js` `getPresetApplicationPromise()` observes the most
recent actual OpenAI BEFORE lifecycle, including active rename/delete fallback,
raw import, selecting save/list updates and managed Slash selection. It returns
the same `Promise<void>` until another application starts, already pending inside
BEFORE callbacks. Its managed invocation's validated terminal receipt settles it;
failure or realm teardown rejects. With no application it is resolved. Missing
names and file-only writes do not replace the observation. It grants no execution
or old-realm continuation. Successful managed OpenAI activation awaits the source
`OAI_PRESET_CHANGED_AFTER` and then `PRESET_CHANGED({apiId:'openai',name})` before
settling the receipt. Macro authority and other Slash work are already retired;
only these exact once-only event ACKs survive stale-plan lease checks.
Managed `/preset` uses that same saved-event path. Once activation retires its plan,
later commands, custom browser callbacks and argument macros in the same pipeline
cannot run; even a completed selection requires fresh approval before more work.
The source EventEmitter diagnoses ordinary listener exceptions and continues with subsequent
listeners and events. A rejected event transport retains saved settings, stops
later events and never authorizes replay.
Saved receipts additionally project their exact applied public control operations
through existing sampling inputs, with source `input` metadata `{source:'preset'}`.
Deleted control rows, empty selectors and absent incoming values do not emit input;
connection controls remain native. The selector catalog and an already mounted
read-only Prompt Manager refresh before AFTER, without macros or dry-run generation.
No incoming scripts or editable upstream Prompt Manager execute under the old approval.
`browser-v90` additionally exposes the source block redraw and read-only message indicators below; fresh review is required.

Source `PresetManager.getDefaultPreset(name)` reads `presets.default` and returns
the upstream `{isDefault,preset}` envelope, not just its preset field. All five
bound manager kinds read their packaged original independently of user overrides
or hidden catalog entries. Missing names return `{isDefault:false,preset:{}}`;
malformed or unsafe files reject. The response is bounded to 1 MiB, depth 64 and
200,000 projected nodes, with connection/credential fields excluded. Browser
reads require `data` and `browser-v50` review. This lookup never saves, selects,
restores a file, renders UI or retires the realm.

Source `PresetManager.writePresetExtensionField({name?,path?,value?})` is bound for
OpenAI, context, instruct, system-prompt and reasoning managers under `data`
approval and current bridge review. The default target is the selected name. An absent inactive
name returns without dispatch. Dotted/bracket paths and string-array paths retain
Lodash semantics; an empty path replaces `extensions`, and omitted values retain
source undefined/deletion semantics. Credential and prototype paths reject.

`presets.extensions.write` takes `{kind,name,expectedRevision,expectedActiveRevision,path,value?}`.
Both revisions come from the inspected snapshot; a null file revision is allowed
only for a selected name without a file. Each active/named extensions document is
patched independently, preserving its unrelated and write-only data. Settings
publish before the named file; a failure after publication is `unknown`, not safe
to retry. Shared templates become private user overrides. Each result is bounded
to 1 MiB, depth 64 and 200,000 nodes/array slots; path JSON is at most 4096 characters.
Success returns `{kind,name,revision,requiresReview:true,fresh}` and retires the old
realm before continuation. Duplicate receipts only observe. This does not select
a preset, enable a mode, or fabricate source save events/UI.
Writes inside staged preset-change callbacks reject before dispatch; inspect the
replacement realm before saving its extension fields.

Source context, instruct, system-prompt and reasoning `PresetManager.selectPreset(value)`
uses the exact inspected option name returned by `findPreset`, not an index or
fuzzy match. `presets.template.select` takes `{kind,name,revisions}`. Each revision
is `{kind,revision,activeRevision}`; system prompts and reasoning require their own entry, while
context/Instruct require both entries for the same target name. A null file
revision asserts an absent companion. Missing, stale or added companions reject
before writing. This requires `data` and fresh current bridge approval.

Selection reloads same-name templates and applies source field migrations and
defaults. Context/Instruct binding applies the matching companion within one
settings publication; unsupported implicit Instruct enabling rejects before
publication. Direct unbound Instruct selection preserves its enabled switch;
system-prompt selection enables the prompt and reloads content/post-history.
Provider configuration, transcripts and named files are not changed. Success is
`{kind,name,requiresReview:true,fresh}` and retires the old realm before caller
continuation. Uncertain outcomes never authorize replay. Staged preset-change
callbacks cannot invoke template selection. No selector UI or AFTER events are
fabricated, and this does not establish full Instruct/provider compatibility.

Source `PresetManager.getPresetSettings(name?)` is a synchronous read over the
inspected public active snapshot, not a named-file lookup. Context exports only
the source controls (with checkbox boolean coercion) plus `always_force_name2`,
`trim_sentences` and `single_line` from `presets.snapshot.contextGlobals`.
Instruct/system-prompt/reasoning exports retain opaque public fields but omit the source
exclusion list, including `preset`, `enabled`, `bind_to_context`, `seed` and
reasoning-display controls. Returned graphs are detached. The export name uses
`name || active.preset`, including the source undefined-name case for system
prompts and reasoning; it does not silently substitute the native selected name.

The generic source OpenAI manager has no serializer branch and returns `{}`;
this is upstream behavior, not a portable Chat Completion preset. Its existing
dedicated Helper/OpenAI interfaces remain separate. Context-global boolean
values must still match after catalog/document loading or the whole snapshot
rejects without retry. Browser access requires `data` and `browser-v53` review.
Reading never saves, selects, enables a mode, changes the realm or renders UI.

`browser-v54` adds `getPresetManager('reasoning')` to `presets.snapshot` and all
bound source reads, exports, default lookups, extension writes and exact-name
template selection. The five catalogs share the existing aggregate limits.
Reasoning selection requires its own file/active revisions and reloads same-name
templates. It sets only `name`, `prefix`, `suffix` and `separator`, preserving
automatic parsing, display/prompt switches and opaque active fields even if the
named file supplies different values. Empty strings are valid; missing/non-text
template fields reject before publication. Provider configuration and named
bytes remain untouched. Data approval, fresh review, realm retirement and
non-replay semantics apply; reasoning module UI/events are not fabricated.

`browser-v55` adds file-only source `savePreset(name,preset,{skipUpdate:true})`
for all five managers through `presets.source.save` with
`{kind,name,expectedRevision,expectedActiveRevision,preset}`. Both revisions come
from the inspected snapshot; null file revision asserts a new name. Nullish
input uses `getPresetSettings(name)` rather than reading a named file. Source
JSON is preserved without import-schema coercion, bounded to 1 MiB, depth 64 and
200,000 nodes/array slots. Existing private leaves remain at their original
identities; new files inherit no private fields. Active settings are never
modified or selected. The void source call retires its realm before continuation;
the native receipt is `{kind,name,revision,requiresReview:true,fresh}`. Data approval
and fresh review are required; duplicate/uncertain outcomes cannot replay. Staged
callbacks reject before publication. Embedded Instruct prompts require the
explicit migration decision described below. No source list/UI/events or full
preset compatibility are claimed.

`browser-v56` binds default `savePreset` (omitted options, `{}`, or
`{skipUpdate:false}`) for context, instruct, sysprompt and reasoning. It adds
`select:true` and `revisions:[{kind,revision,activeRevision}]` to the same
`presets.source.save` request. Context/instruct require both same-name rows;
sysprompt/reasoning require their own. The target row must match the top-level
revisions. Missing named files use null revisions. All inspected revisions are
checked before writing, then the saved revision is used for native selection in
the same durable operation. Same-name selection reloads the saved values;
Instruct cannot be implicitly enabled and reasoning only replaces name and
delimiters. Failure after file publication is unknown: the file is retained,
the realm retires and no receipt authorizes replay. Options accept only an
optional boolean `skipUpdate`; null or unknown keys reject.

`browser-v57` connects the OpenAI manager's default selecting save through
`presets.mutate {invocationId,action:'save-source',name,expectedRevision,expectedActiveRevision,preset}`,
not the advanced-template `presets.source.save` path. Its nullish serializer still
produces `{}`. The named source file is saved once using the inspected revisions;
the newly saved revision and original active revision are rechecked after
awaited preparation, before the existing filtered BEFORE callbacks and native
activation. Callback edits affect activation, not the saved source file. Private
leaves remain native, new files inherit none, and connection consent is unchanged.
The managed callback channel remains active until success or failure; a success
is `result:true` with `requiresReview:true`. Failure after file publication retains
the file and reports unknown, including cancellation, callback, source-plan or
connection-consent failure. No automatic replay, new script execution or source UI
refresh occurs in the retired realm. Successful activation awaits the two saved
OpenAI preset events described above before the old realm is destroyed.

`browser-v58` adds the source Instruct embedded `system_prompt` confirmation.
For an explicitly supplied template with a truthy embedded field, Yes saves and
selects `{name:'[Migrated] '+name,content:system_prompt}` as a sysprompt before
saving the instruct template; No discards the field and leaves the current
sysprompt unchanged. The source caller's field is deleted after the decision.
One `presets.source.save` carries `systemPromptMigration:{save:false}` or
`{save:true,revision,activeRevision}` in addition to the existing save arguments.
The migrated sysprompt file revision is null only for inspected absence. Its
active revision and all instruct/bound revisions are checked before the first
write. `skipUpdate:true` still saves/selects a confirmed system prompt, skipping
only instruct selection. Raw truthy embedded fields without a decision reject;
falsey embedded fields keep source behavior. Failed or revoked confirmation
cannot dispatch. Any failure after the first publication retains partial state,
reports unknown and retires the realm without replay or synthetic continuation.

`browser-v59` binds source `PresetManager.updatePreset(options)` and
`savePresetAs()`. Update passes the selected name and current-settings serializer
to the existing source save, including `skipUpdate`. Save As opens the source
input popup with the selected name and the preset/template-specific header;
empty/cancelled input is a no-op. Confirmation serializes current settings, not
the target's saved file, and uses that target's inspected revision (null only
for absence). The existing default save/BEFORE/activation and realm-retirement
rules apply. Late input after revocation and saves inside staged BEFORE callbacks
reject without publication. No new native mutation API is needed.

`browser-v60` binds source `PresetManager.deletePreset(name?)`, independently of
Helper deletion. Explicit names delete without activating fallback settings.
Omitted/falsey names delete the selected option, first selecting the first remaining
option through its native lifecycle; no remaining option leaves active settings
unchanged. OpenAI fallback uses `Object.keys` enumeration, including numeric keys;
advanced managers retain inspected array order. Missing names fail closed. Account
visibility hides built-ins without altering shared defaults or revealing a shadowed
built-in after deleting an override.

Advanced `presets.source.delete` arguments are exactly
`{kind,name,expectedRevision,expectedActiveRevision,catalog:[{name,revision}],selectFallback,revisions}`.
Both explicit file and active observations and the complete catalog are checked.
`selectFallback` is the implicit-delete intent, including empty catalogs. Fallback
template `revisions` use the existing selection row format and context/instruct
pair; absent activation uses `[]`. OpenAI uses the same fields with
`presets.mutate {invocationId,action:'delete-source',...}` and `revisions:[]`, keeping
filtered BEFORE alive until activation and deletion finish. Resource success is
`{kind,name,deleted:true,requiresReview:true,fresh:true}`; managed success is
`{state:'done',result:true,requiresReview:true}`. Stale, uncertain and duplicate
receipts never authorize replay.

`browser-v61` binds source `PresetManager.renamePreset(newName):Promise<void>`.
It saves current settings, selects the replacement and then deletes the old
selected file; it is not Helper rename or an old-file copy. The replacement may
already exist: its inspected revision authorizes overwriting public fields while
private leaves stay native. Source NFD/accent-stripping/lowercase equality rejects
case/accent-only renames before writing. Advanced `presets.source.rename` takes
exactly `{kind,name,newName,expectedRevision,expectedNewRevision,expectedActiveRevision,catalog:[{name,revision}],preset,revisions}`.
The full catalog is bounded to 128 entries; `expectedNewRevision:null` asserts a
new file. Replacement `revisions` use the existing selection format, including
both context/instruct rows when applicable. Public preset JSON is bounded to
1 MiB, depth 64 and 200000 nodes. Implicit Instruct serialization retains embedded
`system_prompt` without explicit-save migration. OpenAI uses the same fields with
`presets.mutate {invocationId,action:'rename-source',...}` and `revisions:[]`.
It saves before emitting BEFORE; admitted callback saves update revision guards
before final activation and old-file deletion. Advanced success is
`{kind,name,newName,revision,renamed:true,requiresReview:true,fresh:true}`; managed
success is `{state:'done',result:true,requiresReview:true}`. Failed/uncertain
publication retains partial state, retires the old realm and never replays.

`browser-v62` adds synchronous `PresetManager.updateList(name,preset):void`.
For all five managers it stages the detached option/selection immediately and
activates its public values asynchronously; it does **not** save a named file.
Existing OpenAI numeric option slots are preserved. Native catalog observations
remain bounded to 128 rows; a new transient option can become the 129th local row.
Advanced `presets.source.update-list` takes exactly
`{kind,name,expectedRevision,expectedActiveRevision,catalog:[{name,revision}],preset,revisions}`.
The target revision is nullable; advanced selection rows include both context
and instruct where applicable. OpenAI uses managed `presets.mutate` action
`update-list-source` plus `invocationId`, with `revisions:[]`, retaining the
filtered BEFORE lifecycle. Callback-owned saves may publish separate files but
do not replace the incoming in-memory object. Advanced success is
`{kind,name,updated:true,requiresReview:true,fresh:true}`; managed success is
`{state:'done',result:true,requiresReview:true}`. Pending mutations exclude further
writes while callback reads remain available. Async errors are observed and
sanitized, not unhandled rejections or retries. Credential/connection leaves
stay native; JSON bounds remain 1 MiB/depth 64/200000 nodes. Publication retires
the old realm, including partial/unknown outcomes, without replay.

Selection and active-removal fallback use the filtered
`OAI_PRESET_CHANGED_BEFORE` callback with native revision/connection-consent checks.
Listener edits apply only to public non-connection active fields. Private preset
bytes remain native. A successful mutation returns
`{state:'done',result:true,requiresReview:true}`; the owning client destroys the
old realm and requires a new plan review. A partial or uncertain mutation also
retires the realm without replay. Successful OpenAI selection awaits the saved
AFTER and generic events before its terminal receipt, with read-only source
settings and selected-name snapshots updated first. Fixed selector and applied
sampling-control projections, plus the already mounted read-only Prompt Manager,
refresh without acquiring new execution authority. Replacement scripts, macros and
Prompt Manager dry runs never execute under the old realm's approval.

### Explicit source Persona lifecycle

With `data` approval, `personas.read {}` returns the direct catalog, including
`revision`. Start selection with `personas.select.start {id,expectedRevision}`,
using that exact `personas.read.revision`, not a nested inspection or chat revision.
This explicit lifecycle does not require `persona-auto`, generation or files.
A selected conversation is optional: without one, selection changes identity only,
does not infer a chat, and omits `chat` from the result.

Start returns `{invocationId,state:"pending"|"done",callback?,result?,error?}`.
Observe with `personas.select.poll {invocationId}`, acknowledge an awaited hook
with `personas.select.ack {invocationId,callbackId,result?,error?}`, or interrupt
awaited work with `personas.select.cancel {invocationId}`. Cancellation cannot undo
already saved state. Callbacks use the same `{callbackId,event,args,context}` and
validation rules as automatic selection below. Pending and terminal receipts are
durable; repeated owner/request IDs observe, never select again, re-emit a hook or
rerun a greeting. Lost replies, expiration, restart and uncertain publication are
inspection boundaries, not permission to replay.

A done result is `{catalog,changed,identityChanged,autoLocked,reason,
requiresReview,chat?,groupReload?,greeting?}`. The catalog includes the selected
`avatarImage` as a metadata-stripped PNG data URL. PNG preflight precedes identity
publication; failure leaves saved Persona settings untouched. Receipt observation
does not reread images. Selected images and reviewed automatic candidates do not
grant an arbitrary avatar-file bridge.

An approved character conversation applies configured Persona auto-lock and may
rebuild only its pristine, untainted single-message greeting through the native
fenced lifecycle. An attached group applies auto-lock and reloads that exact
attachment, never descriptor `chat_id` or another conversation. The same awaited
hooks, historical/header-only preservation and greeting publication rules below
apply to explicit and automatic selection. Auto-lock disabled preserves the old lock.

For a retained realm, canonical identity/avatar, public metadata and any greeting
are published before the corresponding source callbacks. The stable read-only
`chat_metadata`/`getContext().chatMetadata` view updates without breaking retained
references; its `variables` keeps the separate controlled facade. A changed greeting
requires review unless independently authorized live publication applies. A
`requiresReview:true` receipt records the saved result and fences the bridge; the
trusted client destroys the realm and requires a new plan review. No metadata view,
success notice or `PERSONA_CHANGED` is emitted against retired DOM. Partial or
uncertain publication also destroys the realm without replay.


### Automatic source Persona lifecycle

`browser-v20` adds optional, default-off `persona-auto` alongside required `data`.
It does not authorize generation, files, ordinary sends, or native chat-entry
activation. After source startup the browser runs one lifecycle for its exact
approved character/group conversation. Nested `CHAT_CHANGED` from group reload
does not reopen a consumed decision.
An already rendered Persona drawer follows a switched identity to its page
before `PERSONA_CHANGED`. A same-identity lock updates the controls without
changing pages.

When automatic selection changes the active identity, the approved browser
refreshes unforced user avatars and closes character zooms. With notifications
on and the Persona panel closed, a conflicting chat lock (or, without a chat
lock, a different default) triggers the temporary identity warning before
`PERSONA_CHANGED`. The selection success follows that event except for repair.
Locking the same identity does not reset zooms or announce an identity change.
For that lock, an unregistered avatar shows `Persona Not Found` before
`PERSONA_CREATED`. After the lock is saved, `Persona Locked` appears with the
panel closed. Both notices require notifications. On a switch, the auto-lock
message compares the previous avatar with the previous chat lock, even if the
destination was already locked. Only a newly written lock sets `autoLocked`.

`personas.auto.inspect {}` returns `{bindingId, inspection, catalog, avatarImages}`.
The inspection pins settings, avatar inventory and attached transcript. Missing
current-avatar repair is a separate phase, followed by chat lock → connected
Persona → default → current resolution. Multiple connections use the actual
source Popup with None and Remove All Connections; no first candidate is silently
selected when multi-selection is enabled. `choiceIds` and `proposalId` preserve
connected descriptor order even when the file is missing. `inspection.avatarIds`
lists usable images only. In `avatarImages`, a candidate without usable pixels
maps to `null`, not a replacement image or a network URL. Selecting it can still
activate a registered name and description and save the configured chat lock.
With fresh `browser-v191` approval, repair takes the first usable filename in
locale order. After a missing chat lock is discarded, a default chosen directly
or via None still applies for this decision, even if its file is missing. The
default marker is cleared. Switching to an unregistered default changes the
avatar ID but not the name or description and does not create a lock.
Explicit selection still requires a registered identity and usable image. Owned
candidate pixels are bounded, metadata-stripped PNGs; supported non-PNG images
must decode before admission. Inventory is bounded to 512 entries/64 MiB;
candidate pixels to 24 MiB. Restoring a missing file invalidates the binding.

`personas.auto.start {bindingId, choiceId?, removeConnections?}` consumes that
binding once. `personas.auto.release {bindingId}` discards an unused binding.
Start returns `{invocationId,state:"pending"|"done",callback?,result?,error?}`.
Poll with `personas.auto.poll {invocationId}`. Callbacks carry
`{callbackId,event,args,context}`; acknowledge via
`personas.auto.ack {invocationId,callbackId,result?,error?}`.
`personas.auto.cancel {invocationId}` interrupts awaited work, not already saved
state. Owner/request-ID duplicates observe durable pending or terminal receipts;
they never reapply selection, re-emit hooks or rerun greetings.

Both explicit and automatic lifecycles await mutable `character_edited`; its ACK
may return exactly `{character}` from `args[0].detail.character`. Character greeting
preparation uses acknowledged `name`, `first_mes` and nested `data.alternate_greetings`
without saving the card. The group `character_first_message_selected` ACK may return
bounded `{input,output,character?}`. `character` is an invocation-local mutable character
object: validated `name` and `avatar` edits coexist with retained bounded opaque
fields, `first_mes` and `data`. Avatar must come from the pre-hook reviewed catalog
or be `none`; a hook cannot introduce an unreviewed avatar. The same member's later
occurrences see these local mutations; no card file is saved. Invalid results leave
the callback pending rather than consuming it. Native macro writes require trusted
CAS receipts, not caller-invented effects. Explicit and automatic selections share
the per-realm budget of eight Persona invocations; automatic inspection bindings
are also bounded to eight. Hooks are serial, limited to 96 per invocation, with
30-second expiration.
The `browser-v87` plan requires fresh approval of these mutable character hooks
and managed named-regex Slash commands.
Group member lookup uses each prior hook's live invocation-local avatar/name;
it does not pin members to their original catalog index. With `live-chat`, each
nonempty greeting produces two awaited callbacks with `[index,"first_message"]`:
`message_received` supplies the staged public row in `context.greeting`, then
`character_message_rendered` requests insertion and the rendered event. ACK each
without `result`, or send `error`. Only then can the next member be selected.
The rows are saved together after all members. Cancelling before save does not
undo earlier Persona or acknowledged variable writes. Fresh lookup uses the
full source catalog order, including nonmember name matches and prior hook-mutated
cards. No-follow snapshots fence catalog/card changes and generation activity
across awaits. Invalid catalogs fail; limits are 512 cards, 32 MiB owned PNG
inventory and 16 MiB aggregate public source input. Historical/nonfresh reload
does not inspect unrelated cards.
Same-ID default/character resolution with auto-lock now registers an unregistered
owned avatar using the retained alias and source-default descriptor. The awaited
`PERSONA_CREATED` callback receives the updated catalog, actual avatar pixels and
pre-lock chat metadata. Active Persona fields remain unchanged; the lock follows
only a valid acknowledgement and refreshed fences. Acknowledged macro CAS effects
are retained. Failure after registration leaves it published but prevents the
lock and reports nonretryable unknown. Current-avatar fallback, repair and explicit
registered-only selection do not implicitly register avatars.
Single untainted user/system rows still await `character_edited` and accept checked
hook variable effects, but never become greeting replacements or emit greeting render
notifications. Greeting preparation effects are not evaluated for those history rows.

A done result contains `{catalog,changed,identityChanged,autoLocked,reason,
requiresReview,chat?,groupReload?,greeting?}`. Repair and automatic locks preserve
unrelated settings and historical rows. A pristine character greeting awaits
`CHARACTER_EDITED` before macro preparation, then publishes the native canonical
row before post-publication callbacks. Group reload uses the approved attachment,
never descriptor `chat_id`; existing/headerless/header-only bytes are retained.
It does not turn a header-only or historical file into a fake fresh chat. Only a
genuinely fresh empty file gets source-ordered member greetings with awaited
first-message hooks and macro-only expansion, without storage regex or providers.

During group hooks, macro reads expose the invocation's staged map with durable
CAS revisions; macro writes persist only the hook's changed keys, not unrelated
staged values. Later hooks see the combined visible staged map.

Without separate `live-chat`, changed executable greeting text retires the realm
for review. Automatic selection additionally requires `persona-auto`.
The final receipt confirms staged group rows without redisplaying them.
Group chat-change/created and identity-change
events follow their source order. A same-identity lock or stale-setting repair
does not invent `PERSONA_CHANGED` or an identity-change toast. Tainted or historical
rows are not rebuilt. Interrupted, stale or uncertain publications require
inspection and are never replayed.

With `data` approval, `personas.inspect` takes `{name}` and returns a durable
`{readId,name,revision,persona,fresh}` binding. The target is `current` (also `""`),
an exact avatar ID, or a unique case-insensitive source name; an absent target returns
`persona:null` for creation. Only a fresh read may run an updater or authorize
one commit. `personas.commit` consumes
`{readId,name,expectedRevision,persona,mode,render?}`, where mode is `create`,
`replace` or `upsert`. The source `createPersona`, `createOrReplacePersona`,
`replacePersona` and `updatePersonaWith` use this bridge, including inherited
script-child exports. Updaters stay in the approved browser and may be asynchronous.
`browser-v130` requires fresh code approval. The source adapter omits nullish
name, title, description, position, depth, role, lorebook and connections before
commit. Native Helper patches follow the same fallback. Use an empty array to
clear editable connections. The commit payload itself remains strictly typed.
The synchronous source Persona readers retain their inspected startup snapshot.
The authorized `/scripts/personas.js` module also provides read-only
`getConnectedPersonas`, `getCurrentConnectionObj`, `isPersonaConnectionLocked`
and `isPersonaLocked`. Lists retain descriptor order and source ID-only matching;
lock queries additionally match the current character/group type. They observe
the approved context and subsequent acknowledged Persona/chat-lock changes.
These queries do not select, lock, save, notify or install chat-change automation.
The read-only source `power_user.persona_allow_multi_connections` reports its
stored boolean, or `false` when absent, from the same authorized Persona snapshot.
Acknowledged Persona reads/selections refresh it; direct writes remain rejected.
Source snapshots retain up to 128 descriptors independently of the registered
name map, including orphan descriptors, in their stored enumeration order.
They retain the descriptor field whitelist, credential redaction and 4 MiB
browser response bound. An orphan descriptor does not register a selectable
Persona or authorize avatar reads, selection or mutation.
The same module exposes `isPersonaPanelOpen` against the actual browser DOM.
Confirmed explicit `setUserAvatar` selections honor `persona_show_notifications`
and `toastPersonaNameChange`, show name-change or acknowledged chat auto-lock
success before `PERSONA_CHANGED`, and preserve source temporary-identity warning
precedence. Clicking that warning displays escaped Persona names and lock details.
An open management panel suppresses name/temporary notices, not auto-lock success.
Failed, uncertain or fresh-review selections never display successful selection.
`setUserAvatar` honors source element binding: a nonempty string takes precedence;
otherwise `this` supplies `data-avatar-id`, including click-event arguments.
Targets still require inspected registration and explicit mutation authority.
A same-identity call emits nothing and does not navigate. For an actual identity
change, `navigateToCurrent:true` remains explicitly unsupported before dispatch;
it is not treated as successful management-list navigation. An uncertain earlier
selection remains fenced rather than being acknowledged as a no-op.
The live owner retains at most 128 unused bindings and 32 MiB of public/private
read state; read receipts also share the existing bounded durable owner ledger.
For `createPersona`, inspection adds `intent:'create'`: this is an existence-only,
creation-bound guard over case-insensitive display names, not ID/current lookup.
Any matching name, including an ambiguous one, returns a non-null minimal Persona
and remains a `false` no-op without reading avatar bytes. A new display name may
equal another Persona's avatar ID. Creation-only bindings cannot authorize
replacement or upsert; ordinary inspection retains unique-target resolution.
`personas.release` takes only `{readId}` and returns `{released,fresh}`. It drops
only that browser scope's unused binding and retained bytes, without changing
account data or authorizing a commit. Source no-ops, missing-target failures and
local updater/serialization failures release before settling. Dispatched commits
and stopped owners are not followed by cleanup requests; unverified cleanup is
never replayed and disables the Persona adapter. Duplicate receipts remain
observation-only; the limit still applies to genuinely pending reads.


The server pins the resolved identity and Persona revision, prepares the image
without publication, rechecks the browser plan and owner after awaited work,
then publishes through the native Persona save. Replacement `avatar_id` never
redirects the write. Existing private descriptor fields remain native. Unchanged
public projections of private-bearing connection arrays preserve the original
arrays; edits that cannot retain those hidden fields reject explicitly. Other
account settings and transcripts remain untouched.
New Personas omit credential-key `"[redacted]"` placeholders copied from public
connection projections; they never inherit another Persona's private values.
Other credential inputs remain rejected, including credentials nested in URLs.

The avatar accepts an owned PNG filename or a real browser Blob/File of at most
4 MiB, transported only at `persona.avatar` as
`{$browserBlob:{encoding:'base64',data}}`. Native PNG/APNG validation and
file/owner checks apply. Avatar URLs are not fetched by this bridge.
A published mutation returns `{value,requiresReview:true,render,fresh}`; value is
the creation boolean, or `null` for replace/update. Duplicate creation is a
no-op with `value:false,requiresReview:false`. Render options accept `debounced`
(default), `immediate` or `none`, but the receipt truthfully reports
`{requested,performed:false,reason:'approval-required'}`: the trusted client
destroys the old realm and clears its approval before further execution. No
upstream Persona-list rendering or post-save events are fabricated. Failed or
uncertain writes must not replay.

For a successful write requesting display, the terminal result also includes
`review: {revision, avatarId}`. After confirmed shutdown the trusted client
reads `GET /personas` and shows the saved names and IDs with the target in view.
It waits one second for `debounced`. A new owner, selection change or revision
mismatch invalidates this display; `none` skips it. The retired realm neither
receives the refreshed list nor continues executing callbacks.

`personas.delete` takes `{name}` and implements source `deletePersona`, including
inherited script-child exports. It pins the resolved ID, image digest, catalog and selected
Persona before the awaited plan check, rechecks owner/scope/catalog, then uses
native deletion and the selected-chat lifecycle. Missing or ambiguous names are
a non-retiring `false` no-op; exact IDs take precedence over names. A successful
deletion first removes the avatar, then only that Persona/default and its explicit
chat lock, or applies source auto-lock to the source-ordered successor. A successor
also reconstructs a pristine single-message greeting with native macro/regex effects.
Without a successor, current avatar ID, display name and active description remain
unchanged; the deleted Persona is not re-locked and no changed event or greeting
refresh is fabricated. Historical or tainted messages and unrelated chats remain
untouched. Missing avatars or failed avatar removal publish no Persona/chat changes;
failed metadata publication after avatar removal and unconfirmed greeting work are
`unknown`, never an invitation to retry. The result is
`{value:boolean,requiresReview:boolean,render,fresh}`, with review required only
for a successful mutation and render intent fixed to `immediate`. Deletion returns
`review: {revision}` on success for the same trusted list refresh, without a
saved-row target. The old realm is destroyed before further source listeners run.

`characters.read` takes `{name}` (exact `current`, or a source name/avatar ID)
or `{avatar,expectedName}` (exact PNG filename and current display name)
and returns a durable `{readId,id,revision,scope,data,fresh}` result. Only a fresh
read may run an updater or authorize a subsequent write; duplicate reads are
observations, not permission to rerun user code. Unconsumed read bindings retain
at most 128 snapshots and 32 MiB of raw/source card data per live owner.

`characters.release` accepts only `{readId}` and returns `{released,fresh}`. It
releases that scope's unused binding and retained card bytes, with no new write
authority. Pure source `getCharacter` releases its fresh read before returning;
local updater and serialization failures do likewise. Observation-only duplicate
reads grant neither cleanup nor commit authority. Dispatched writes and disposed
owners are not followed by cleanup; unverified cleanup disables the adapter and
is never replayed. Genuinely pending reads retain both count and byte limits.

`characters.commit` takes `{readId,id,expectedRevision,character,render?}` and
consumes that exact read once. It uses native card CAS, scope/owner/cancellation
and active-generation fences, preserving opaque card/PNG data and unchanged
redacted fields. Avatar bytes use the same bounded Blob envelope as creation below.
The actual source `getCharacter`, `replaceCharacter` and `updateCharacterWith`
exports, including inherited script-child exports, use this bridge. Updaters run
in the approved browser realm against the read-bound detached source object.
A successful save returns `requiresReview:true` and
`render:{requested,performed:false,reason:"approval-required"}`: destroy the old
realm and inspect/approve the new plan. Source greeting/DOM rendering is not
fabricated. Failed or uncertain commits also fence the character adapter and
must not be replayed; receipt observation never repeats the save.

`characters.create` takes `{name,character,mode,render?}`, with `mode:'create'` or
`'upsert'`, for source `createCharacter` and `createOrReplaceCharacter`. It pins
the source-ordered first case-insensitive name/avatar match, or creation absence,
then rechecks the plan, owner, scope and native PNG digest before publication.
Its result is `{value,id,revision,requiresReview,render,fresh}`; `id` and `revision`
are null without a target. Creation returns true, existing create or reserved
`current` create returns false without mutation, and existing upsert replaces
then returns false. The source missing-current upsert quirk returns true without
mutation. Only actual publication requires review. New-card rendering intent is
`immediate`; existing upsert preserves the requested/default-debounced intent.
These are truthful intents, not upstream list rendering.

All managed Character writes accept real browser Blob/File bytes of at most
4 MiB at `character.avatar` as `{$browserBlob:{encoding:'base64',data}}`, subject
to native PNG/APNG and total-card bounds. Avatar URLs are not fetched. Native
card spec, opaque data, pixels and private leaves survive replacement when not
explicitly changed; a new card never rebinds hidden data from a copied public
projection. Credential-key `"[redacted]"` placeholders are omitted for creation;
actual credentials reject.

`characters.duplicate` takes `{avatar,select?}` (owned PNG and optional boolean) and returns
`{oldAvatar,newAvatar,requiresReview:true,fresh}`. A repeat request ID with
identical arguments only observes the receipt (`fresh:false`); never replay
with a different ID. No card bytes are sent to the script.

`characters.source-avatar` takes `{avatar}` and returns `{image,fresh}` under
account data approval. Only image pixels are returned for cropping, never
character metadata. No avatar preview selects or changes a card.

`characters.source-create` takes `{fields,select:boolean}`; `characters.source-update`
takes `{fields,readId,id,expectedRevision}` from an exact avatar inspection.
`fields` contains only string-valued Slash card fields (no target, selection,
raw card, or extension object). Creation returns `{avatar,warnings,requiresReview:true,fresh}`;
editing returns `{avatar,character,requiresReview:true,fresh}` with a public card
projection. Only the fresh edit receipt can replace the local row and notify
`character_edited`. Neither receipt authorizes further writes or pipeline steps.
Creation and duplication with `select:true` also return `selectRevision`, the digest
of the newly published PNG. Only a fresh receipt followed by a confirmed stop
and a matching catalog entry in the same interface can change the runtime
target. This clears the old conversation, preserves the preset, and neither
creates a chat nor authorizes scripts. Inspect the new target before execution.

With browser data approval, `await ctx.selectCharacterById(index)` requests a
new review target, not a menu change. Invalid or current indices are ignored,
as are switches during generation, saving or an active message edit.
`characters.select` takes `{index,avatar}`. The server compares that exact
slot and PNG against the loaded catalog and its private revision. A switch
returns `{avatar,selectRevision,requiresReview:true}` with the same fresh-only
stop and catalog checks as creation. It never opens the destination chat.

In the data-approved browser, `/go` (alias `/char`) looks up a character before
trying an accent-insensitive group name. `/random [tag]` draws from the catalog,
matching assigned tags case-insensitively by exact name, prefix, then substring.
A miss leaves the selection alone. A matching current character reloads its
bound conversation. A different target ends the old execution; do not depend
on a later pipeline step or on scripts starting in the destination.

`chats.select` takes either `{index,avatar}` or `{groupId}`, optionally with
`chatId`. Without it, the server resolves the saved character or active group
chat; a character without a saved pointer selects only the card. An explicit
`ctx.openCharacterChat(chatId)` requires the selected character. For
`ctx.openGroupChat(groupId, chatId)` the chat must be attached to the inspected
group. The destination must still match its catalog revision and any requested
transcript must exist. Only a fresh receipt with `requiresReview:true`,
`selectRevision`, the destination `avatar` or `groupId`, and the resolved `chatId`
when present may change the review target after shutdown. This does not write
chat pointers, create greetings, switch the main workspace or transfer approval.

`characters.source-delete` takes `{readId,id,expectedRevision,deleteChats}`.
It consumes one inspected character binding and returns
`{avatar,deletedChats,requiresReview:true,fresh}`. `deletedChats` lists up to
512 chat IDs in event order, empty when retained. A repeat observation has
`fresh:false` and cannot authorize another deletion or notification.

`characters.delete` takes `{name,deleteChats:boolean}` with the boolean required
on the wire. Source `deleteCharacter` defaults `delete_chats` to true and sends
that choice explicitly. False retains associated chat files while deleting only
the inspected card; true deletes its associated chats too. The general native
HTTP deletion defaults and confirmation boundary are unchanged. Missing returns
false without retiring the owner. Actual deletion returns
`{value:true,requiresReview:true,render,fresh}` with `immediate` intent and destroys
the old realm. Active/unresolved generations block mutation. Partial card/chat
deletion is `unknown`, never replayable. Other cards/chats remain untouched.

`display.snapshot` takes `{}` and returns only the whitelisted inputs used by
the source formatter, including its Markdown, prompt-bias, narrator, quote and
regex configuration. It requires `data`, uses only the owner's approved
selection, and is limited to 1 MiB. It is not a full settings export, a new
transcript endpoint or an alternate macro-variable store; provider credentials,
URLs and headers remain private. Invalid or oversized state fails explicitly.
For a selected group conversation it includes `groupId` rather than a fabricated
selected character. The browser formatter checks this identity against the
canonical context and uses the group ID for source external-media overrides.

`macro.snapshot` takes `{}` and returns `{global,chat,context}`. Each variable
document contains `revision` and `variables`; the global document also reports
`experimental`. `chat` is null without an approved selected character or group
conversation. `context` contains the bounded public source macro-frame settings,
without duplicating the canonical chat, character catalog or variable documents;
credentials and provider URLs/headers are excluded. These are native macro
variables, not the extension's separate script-variable store.
`macro.commit` takes `{scope:'global'|'chat',expectedRevision,variables,generation?}`
and returns the saved document with `requiresReview`. It replaces the selected
namespace using native revision/CAS checks and preserves the engine choice and
unrelated settings/messages. Optional `generation:{invocationId,callbackId}` binds
the save to the owner's exact pending user callback. Helper request/filter callbacks
before admission and successful completion callbacks use ordinary chat fences;
running callbacks can cross only their own canonical generation's chat fence.
Cancelled, failed, restored, acknowledged or forged bindings cannot save either
scope. Internal lifecycle callbacks grant no variable authority. Without a binding,
global writes retain their ordinary future-turn behavior. No caller-selected chat,
engine switch or arbitrary settings path is accepted. Both operations require
`data`; variables retain the native 7 MiB JSON limit.

During a pending Persona group first-message hook, `macro.snapshot` instead
exposes the invocation-staged global/chat variable maps while retaining their
durable CAS revisions. A hook's `macro.commit` computes its key-level delta from
that visible map and saves only changed/deleted keys against durable state;
unrelated staged assignments are not accidentally made durable. Its returned
`variables` is the visible staged map with that delta applied, not a replacement
with the durable-only map. Subsequent hooks keep earlier staged values and explicit
hook saves. These hook saves retain the same owner, cancellation and CAS fences.

Data reads, macro commits and plan validation are serialized for the owner.
Each read validates the approved plan before loading data and again before
returning it; a refresh cannot obtain unreviewed input during a lease-check gap.
Only that
commit's chat-header variable change may advance the live transcript revision,
and only while all other header/message data, approved code and exact rendered
HTML remain unchanged. The durable grant and admission still identify the
originally inspected plan; this is not authority to mount another realm.
If saving succeeds but the new HTML or source cannot retain that approval,
the receipt reports the saved state with `requiresReview:true` and the bridge
is fenced. Destroy the realm and inspect/approve again; do not replay effects
or treat a required review as a failed save. Conflicts and lost/unknown receipts
never authorize automatic retry or silent snapshot replacement.

Awaited World Info callbacks observe native macro variable effects computed before
that callback. Actual preparation publishes those effects through the same
ownership-checked CAS barrier before invoking the listener; preview never saves
them. An acknowledged listener save updates only its changed local/global keys
in the scanner's isolated frame, including deletions, so later prompt evaluation
cannot restore the pre-listener values or discard unrelated pending native edits.
The worker's global CAS baseline advances only after an acknowledged native save.
Cancellation can retain already published preparation effects, but grants no late
callback write or provider-dispatch authority. Callback synchronization is private
to the current worker job and request; it does not refresh arbitrary disk state.

With `data` approval, the browser binds `substituteParams` and
`substituteParamsExtended` to the shared source-derived legacy/experimental macro
engines; installed Helper `substitudeMacros` uses that same runtime. Evaluation
uses private copies of the canonical context, enforces operation/output limits,
and persists variable effects through the owner-bound CAS bridge. Settings saves
and managed generation flush pending effects first. A failed, conflicting or
unknown commit permanently fences that realm's macro adapter without retry.
The approved `/scripts/macros.js` module now uses that same source registry for
`MacrosParser` registration, iteration and removal, including its source
experimental-engine differences. Its synchronous `evaluateMacros(content, env,
postProcessFn)` always invokes the source legacy evaluator, even when ordinary
substitution uses the experimental engine: explicit environment, shared callback
nonce, pre/env/post ordering and caught individual replacement errors are retained.
Variable effects and output limits use the same fail-closed CAS path; callbacks
remain browser-local, not backend registrations. `initMacros` remains guarded;
initialization belongs to the runtime, not an extension-triggered duplicate listener.
Deferred built-in functions returned by `get` and `populateEnv` retain their owning
browser context and refresh device facts when invoked outside substitution. The
same builtin has stable callback identity across both access paths; caller-defined
callbacks remain the original functions. A fenced adapter also rejects retained
builtin callbacks rather than reading an unbound or another realm's frame.


The same browser-only binding provides source Showdown formatting, ordered
global/preset/approved-character display regex, the real `MessageFormatter`
singleton and DOMPurify message hooks with parsed/scoped CSS and the source
external-media policy. Missing dependencies or settings reject explicitly;
the formatter does not substitute native-safe Markdown or mutate canonical
transcript messages. Installed Helper 4.12.2 refresh precomputes formatting
before changing message DOM, so a formatter failure preserves the old DOM and
does not emit a rendered event. That surgical compiled-copy adjustment requires
the inspected refresh-function SHA-256; changed source/version requires explicit
support rather than a guessed patch. Installed package files remain untouched.

With `data` approval, initial source message bodies are formatted after extension
initialization and before `APP_READY` and the initial rendered events. The source
`extra.display_text` override takes precedence over `mes`; regex, source greeting
macro semantics, sanitizer and real code highlighting complete before replacing
any body. The read-only message structure includes source `.mesAvatarWrapper`,
`.avatar img`, `.mes_block`, `.ch_name .name_text`, `.mesIDDisplay` and
`.tokenCounterDisplay` targets. Names use text nodes; floor/token labels, forced
avatar flags, swipe counters and row flags precede the initial events. Initial,
redrawn and inspected source-refreshed avatars share the approved selected-character/
current-Persona pixels. `force_avatar` takes precedence; retained owned filenames
resolve locally, unavailable owned images reject, and external URLs remain subject
to network consent/CSP. Four fixed source stock avatars (`img/ai4.png`,
`img/five.png`, `img/quill.png`, `img/user-default.png`) resolve to their actual
packaged offline PNGs, including inherited iframe HTML/CSS. This does not expose
another character or Persona image. Non-user rows with no selected character
use the source system avatar; missing/none cards use the source default avatar.
Formatting/highlighting/avatar failure preserves the old page. Data-approved
initial/redrawn/paged/add/swipe rows apply source `data-char-tags` and normalized
`data-char-tag-*` attributes from the shared bounded enum snapshot. Assignments
follow the displayed avatar's file identity (query on ordinary URLs; `#file` on
native inline thumbnails), preserving tag order, duplicates and comma-safe list
values. Publication clears stale tag attributes, without changing the transcript
or granting tag writes. `/scripts/tags.js:applyCharacterTagsToMessageDivs({ mesIds })`
also projects tags synchronously on the source-selected direct rows (default,
empty IDs and scalar zero select all, matching the source); nested/unselected
rows are untouched. Invalid selectors are logged, while missing data approval or
a retired realm explicitly rejects. The import participates in source snapshot
startup. Interactive message controls remain incomplete; this is not the complete
upstream SPA lifecycle.

The same approved `/scripts/tags.js` module exposes `getTagsList(key, sort=true)`,
`sortTags(tags, counts=null)` and `compareTagsForSort(a, b, counts=null)`.
Lookup retains assignment order/duplicates, ignores missing IDs and uses the first
definition for duplicate IDs. Sorting follows the admitted manual, case-insensitive
alphabetical or descending usage-count mode (with alphabetical count ties).
`sortTags` returns a shallow copy. Returned settings tag objects are frozen and
contain only ID/name/optional finite `sort_order` and bounded source display fields
(`color`, `color2`, `folder_type`, `filter_state`, `class`, `icon`, `title`,
`is_hidden_on_character_card`); missing assignments return an
empty list without the source's mutable missing-map initialization. Retained calls
reject after realm retirement, including retirement during caller coercion.

Approved `/scripts/group-chats.js` `getGroupBlock(group)` returns a detached
source-shaped jQuery list item. Member counts retain source avatar-or-name lookup
and duplicates; labels use text/attribute assignment, and images reuse the
admitted avatar projection. Inline tags omit hidden definitions, preserve source
ordering and duplicate suppression, and retain the 50-slot collapse with
mandatory folder/active-filter tags and an owner-local pointer/keyboard expander.
The owning browser/account-data grant is required for rendering and expansion.
No group navigation, mutable tag filters or tag-editor authority is granted.


The module also exposes `getTagKeyForEntity(entityOrKey)` and
`getTagKeyForEntityElement(selectorOrJQuery)`. They resolve admitted character
objects/indexes/exact avatars or own mapped entity keys. A known character's
missing mapping is locally empty, never a settings write. Object `id` extraction
keeps the source original-argument numeric test (`{id: 0}` alone is not index 0).
Ancestor lookup prefers `data-grid` to `data-chid`, stops at the first entity even
when unmapped. Parentless nodes terminate; the attached HTML element is checked
before reaching the document. Inherited prototype keys are not account mappings.
Data approval and owning-realm checks apply to both.

`searchCharByName(name, {suppressLogging=false}={})` uses the same character-first,
then case/accent-insensitive group lookup as browser tag commands and enums.
An empty or omitted name uses the selected group/character; names are literal,
without macro expansion or whitespace trimming. Missing entities return `null`
and publish the source warning unless suppressed. Suppression does not hide
duplicate-character diagnostics from source `findChar`. The query is local,
requires loaded approved data and rejects retired realms without settings writes.

Browser `/script.js` also exposes `characterToEntity(character, id)`,
`groupToEntity(group)` and `tagToEntity(tag)`. Character and group entities retain
the supplied item by reference; tag entities use a structured clone and a new
empty `entities` array. IDs are not normalized. Cycles, Maps and Dates survive
the tag clone; functions and other uncloneable values fail. These are local
conversions, not account reads, pixel grants or persistence operations.

`/script.js:buildAvatarList(block, entities, options)` and
`/scripts/personas.js:buildPersonaAvatarList(block, personaIds, options)` render
local avatar lists. Options retain `empty`, `interactable` and `highlightFavs`;
the general builder also accepts `templateId`. Group collages keep the first
four known members and source identity attributes. Images must already be
admitted character/member/selected-Persona or stock pixels, or caller-supplied
data images; custom group disk images not in that projection fail. No private
thumbnail route is added. A failed projection or retired realm leaves the old
list intact. Interactable classes do not authorize navigation or persistence.
`/scripts/RossAscends-mods.js:favsToHotswap()` refreshes a source-compatible
`#right-nav-panel .hotswap` in the approved realm, creating the small local
navigation surface when absent. It sorts the unfiltered character/group catalog
by the inspected account's `sort_field`, `sort_order` and `sort_rule`, then shows
at most 25 truthy favorites (including source legacy string flags), without
favorite highlighting. Name/numeric/boolean/create-date ordering and random
ordering retain source behavior; no unrelated SPA filter or search state is
invented. An empty list sanitizes the container's `no_favs` text. Only generated
shortcuts are wired to the existing owned chat-selection bridge; they do not
grant pixels, dispatch generation or bypass fresh approval after a target handoff.
Concurrent clicks cannot enqueue duplicate navigation, and retirement blocks
selection or publication. Building a list alone never reads or writes account
state. Sorting preferences are read-only public settings, not connection data.
Fresh `browser-v192` approval is required for this expanded browser surface.

With fresh `browser-v193` data and managed-generation approval, `/scripts/authors-note.js:setFloatingPrompt()`
schedules `2_floating_prompt` in the shared source extension-prompt registry.
It counts user messages, retains the numeric interval-one special case and
disabled position/depth, and applies the selected character's enabled note in
replace/before/after order. Group idle contexts do not borrow a character note.
Chat metadata overrides account defaults; an existing source note textarea is
read as a local draft. `shouldWIAddPrompt` is a live module export, updated after
successful injection. Existing counter elements reflect disabled/remaining/due
state. The macro snapshot transports only known note fields, at most 512 character
entries within its existing 1 MiB aggregate bound; private leaves are excluded.
Retired realms cannot inject or update the scheduling flag. This call neither
persists metadata nor authorizes generation. `initAuthorsNote()` and the complete
upstream editor remain separate unsupported UI contracts.

The authorized `/scripts/group-chats.js` `getGroupAvatar(group)` uses the same
source renderer and image boundary. It returns one detached jQuery element;
falsy groups use the admitted stock character avatar, known members form the
first-four collage (duplicates retained), and absent members get the source
missing-avatar marker. It does not select a group or attach list navigation.
The module also exposes `groups`, `selected_group`, `getGroupChatNames(groupId)`,
`group_activation_strategy`, `group_generation_mode` and `DEFAULT_AUTO_MODE_DELAY`.
The directory is a frozen account-data snapshot in source order. Its whitelist
contains IDs, names, members, chats, disabled members, avatar/favorite fields,
current chat ID and source activation/generation/self-response/sprite/delay/join
settings when present; opaque descriptors and chat metadata remain private.
`selected_group` is the explicitly admitted native group or `null`; it is not
inferred from the catalog's `chat_id`. Chat-name lookup uses strict IDs and
returns a fresh ordered array, or `[]` for an unknown ID. Loaded data and an
active approved realm are required; these queries do not refresh, navigate,
generate or save. Previously returned snapshots remain readable after retirement.
`is_group_generating` is a live source-module binding to native group work and
the source quiet wrapper, independent of ordinary `is_send_press`. It clears
with wrapper completion/failure; an empty-member presentation never starts it.
Temporary member selection does not replace `selected_group`. The flag is
observation only, not a grant to dispatch or cancel work.

In that approved source browser, `/script.js:printMessages` and its context alias
rebuild the latest 500 rows of the admitted read-only snapshot using the same
source formatter and highlighter, then restore row/swipe state without swipe
fade and apply the configured bottom-scroll preference. A truncated display includes
the source Show More control. Formatting, highlighting and pending macro CAS
must finish before the old DOM is replaced. Failure preserves the old page;
overlapping redraws and replaced containers reject. As in source `printMessages`,
this does not emit message-rendered events. It returns `undefined`, does not read
a newer transcript or save messages. Source media-load scrolling is lifecycle-bound.

`/script.js:getFirstDisplayedMessageId()` returns the minimum numeric displayed
message ID, or `Infinity` when none is displayed. `showMoreMessages(count?)`
prepends earlier rows from that same admitted snapshot, using the displayed first
row and the source count/default rules; it does not fetch a newer transcript.
Formatting and pending macro CAS finish before insertion. Existing rows and their
listeners stay mounted. The source Show More control invokes this same function;
loading the first row removes it. A fully visible control preserves the source
height-delta scroll adjustment. `MORE_MESSAGES_LOADED` is awaited after insertion,
without emitting per-message rendered events. A failed later hook does not undo
the already displayed rows or automatically repeat loading. Concurrent loads,
redraws and retired/replaced/cleared owners reject instead of publishing stale rows.

Source-browser `/chat-jump` (`/chat-scrollto`, `/floor-teleport`) validates the
index against that snapshot, loads the missing prefix when needed, waits the source
100 ms debounce, then smoothly scrolls the actual source `#chat` to the requested
row and flashes it for 2000 ms. Invalid or unrendered targets warn and return an
empty pipe without navigating to a different row. Explicit navigation is not
disabled by the automatic bottom-scroll preference. It never scrolls the native
client, changes selection, saves transcripts or dispatches generation. Source
`utils.flashHighlight` uses real realm jQuery, the source opacity animation and
duration property; its interval/timeout are cleaned up on realm retirement.

Source-browser `/chat-render [count]` loads earlier rows through the same history
path. Omitted, empty or nonnumeric counts request all earlier messages; other
counts retain source numeric coercion. `scroll=true` explicitly moves the source
chat to the top after loading, independently of automatic scrolling preferences.
It returns an empty pipe and never reloads or changes the canonical transcript.


In that source browser, `/script.js:addOneMessage`, its context alias and the
installed Helper `builtin.addOneMessage` synchronously return real realm jQuery
after drawing text/participant DOM. Source force-ID/insertion precedence, append,
missing-target detachment, last-row markers and swipe-in-place root/listener
preservation apply. Swipe defaults affect only caller-owned mutable messages;
the canonical native chat stays frozen. This drawing function neither appends
to that chat array nor saves a transcript or emits message-rendered events.
Unsupported resource paths reject before DOM changes; formatting/highlighting/avatar
failure retains existing rows. It is not authority to use guarded chat saves.
The installed renderer's own DOM-recovery observers can recreate message iframes
after a successful redraw, running their approved message code again. This is
source browser behavior, not a replay of an existing native generation admission.
`updateMessageElement(message, {messageId, messageElement, adjustMediaScroll})`
uses the same renderer independently of insertion/swipe selection. It returns a
detached realm jQuery row by default, with the last canonical message ID, or
updates a supplied same-document jQuery collection in place. Existing root,
body and unrelated child listeners and last-row markers are retained. Unlike
`addOneMessage` swipe mode it does not assign caller swipe defaults, insert a row,
refresh swipe controls, scroll the chat or emit rendered events. Media scroll
adjustment defaults to `none`. Canonical snapshots remain frozen; foreign and
retired browser realms reject before reading the message.
`updateMessageBlock(messageId, message, {rerenderMessage:true})` updates mounted
rows only, returns `undefined` and preserves the row/body identity, participant
metadata and unrelated listeners. Text uses `extra.display_text ?? mes`, so an
empty display override stays empty. Reasoning comes from the canonical snapshot,
not a caller-supplied replacement. Code highlighting/copy controls and media
refresh through the same source display pipeline; media scroll defaults to
`adjust`. `rerenderMessage:false` retains the text while refreshing reasoning,
code controls and media. Formatting/highlighting and media admission failures
leave the old display intact. No transcript save or rendered event occurs.
Missing rows are a no-op; unbound/native and retired realms reject.

Rows show the source `.mes_ghost` indicator for `is_system` messages. A nonempty
`extra.bookmark_link` shows a literal `.mes_bookmark` flag and title; removing the
link clears the flag and row attribute. Canonical saved rows can open an existing
linked chat through the reviewed selection bridge; projection-only flags remain
read-only. Canonical saved rows also expose `.mes_create_branch`: one click creates
a branch at that row through the managed native lifecycle, then hands the new
conversation to the parent for fresh review. Script replacements of the Slash
command do not replace this row action. Repeated clicks and failed/uncertain
publication never replay it. Detached, renumbered and retired rows reject;
projection-only and temporary rows cannot create a saved branch. With fresh
`browser-v195` approval, `.mes_create_bookmark` and Shift-click on a checkpoint
flag open the name dialog. Cancellation writes nothing and permits reopening;
confirmation creates a checkpoint through that row without changing conversations.
Replacing a link preserves the old child chat. Names remain literal data, never
Slash pipelines or macro input. Publication retires the realm for fresh review;
repeated or uncertain submissions do not replay. Captioning requires separate
provider and media authority.



Source-browser `clearChat()` (also `clearData:false`) removes all children of
that realm's `#chat` and character zoom avatars, and replaces the local extension
prompt registry, updating its source module and context live bindings. It returns
`undefined` without emitting chat/rendered events or changing canonical messages.
A pending redraw cannot repopulate the cleared page; a later explicit
`printMessages()` reconstructs the admitted snapshot. Truthy `clearData` rejects
before any display or prompt change. Native transcript saves, editor/itemized
prompt persistence and independent managed `injectPrompts` registrations are not
part of this local clear operation.

The document hosts real mutable DOM and source child frames. `dom` approval
includes the selected chat's latest 500 committed messages and the extension's
initial redacted settings, including script variables; disabling `data` only
blocks further native bridge reads/writes, not this initial snapshot. Initial
chat HTML uses `native-safe-showdown-v1`. The initial extension settings and each
settings patch are limited to 1 MiB by the native extension store.
Inspection returns `chatMessages` with the exact mounted HTML, message indexes,
names, user flags and optional boolean `isSystem`. The latter restores source
`is_system` DOM identity for system rows; it does not mutate stored roles.
`plan.chat` binds both the transcript byte revision and
the SHA-256 of that array. The source renderer can execute message code blocks;
the panel displays this HTML for review before approval. Transcript changes or
display-only changes (including regex output) invalidate the old plan before
admission. The admitted document uses that same inspected snapshot, not a
separate later rendering. Earlier bridge plans require fresh approval.
Selected character and current/default Persona avatar pixels are embedded as
bounded PNG data URLs for synchronous thumbnail reads and initial message-iframe
avatar CSS. Group snapshots also include the loaded member avatars and the first
catalog character, which source iframe CSS reads before a member is selected.
The catalog revision fences that dependency. Character-card and other non-image
PNG chunks are removed; arbitrary files or avatars outside this snapshot are not
addressable.

In an approved data-backed browser, clicking a message avatar opens the source
`.zoomed_avatar[forChar]` view; clicking the same identity again closes it.
Character, selected Persona, forced and stock images still use only the admitted
image map or explicit browser URLs, never an authenticated legacy asset route.
Source `movingUI=false` keeps only the last bound avatar window; `true` retains
other identities. Header dragging, viewport/aspect-ratio constrained resizing,
close controls and optional source mouse/touch magnification operate on real DOM.
Desktop restores saved geometry; mobile does not restore moving-UI positions.
Clear-chat, Persona changes and realm retirement clean their bound avatar views.
Unbound extension-owned `.zoomed_avatar` elements are not removed by clear-chat.

`avatar-ui.snapshot` takes `{}` under `data` approval and returns
`{revision,movingUI,movingUIState,zoomed_avatar_magnification}`. Source defaults are
`false`, `{}` and `false` for absent settings. Only `zoomFor_` entries and the
caller-owned QuickReply `qr--popout` entry are projected, with `top`, `left`,
`right`, `bottom`, `margin`, `width`, and `height` fields, within 256 entries/256
KiB. Stored source `null` coordinates are omitted, matching an unset inline CSS
property; corrupt non-null geometry fails visibly.
These three source `power_user` queries are owner-bound and read-only; direct
settings assignment is not supported.

`avatar-ui.geometry` takes exactly `{id,geometry,expectedRevision}`. The source
popup serializes final drag/resize saves through durable request IDs. Only one
avatar window's whitelisted geometry is merged, preserving unrelated provider,
extension, non-avatar panel and opaque geometry fields. A scoped avatar revision
and full reviewed-owner/source checks fence stale writes. Confirmed own writes
rebase the owner; duplicates observe the original receipt and never move/write
again. A failed or unconfirmed save poisons the local save queue until fresh
inspection; no automatic retry or rollback is implied. Moving a preview does not
modify transcript rows or dispatch a generation.

`power_user.chat_truncation` query reports the actual 500-row browser window.
This read-only DOM data does not enable media playback or media mutations.
This initial renderer and these browser bindings do not establish complete source
macro/display lifecycle parity. Arbitrary browser DOM/JavaScript is not a
network firewall: CSP does not cover every connection channel. Network approval
is therefore mandatory and off by default in the interface. Approved code may
send any permitted account data to external services or load remote code not
covered by the local package/script digest. Browser-native requests
are not native provider dispatch: the host neither injects saved credentials
nor gives those requests a generation journal or an automatic retry policy.
The API bearer and saved provider keys remain outside the document.

With `data` approval, source-browser `personas.read` and successful
`personas.select.start`/`personas.select.poll` lifecycle results include a catalog
with a narrow `powerUser` snapshot: registered names,
standard descriptors/default and active Persona fields. The source view retains
legacy descriptor position `1` and is capped at 4 MiB. Every nested view is
read-only; it is not authority to edit Persona settings or unrelated `power_user`
state. A successful selection publishes the new fields before `PERSONA_CHANGED`,
and `{{persona}}` then reads the new description in both macro engines without
resetting pending variable effects. No new capability or automatic grant is
added. `browser-v4` plans require fresh approval of the updated host code.
Name/ID queries retain stored Persona order across selections and duplicate mutation receipts.

Clipboard and persistent browser storage have no grantable consumer in this
source bridge and remain explicit failures. Provider media/audio is also
unsupported here; source-iframe local media rendering and the separately
connected native client player are distinct limited paths. The panel
destroys its realm on selection change, unmount, startup failure or lost/expired
lease; it never silently restarts it. See Chrome's [outbound-connection security
guidance](https://developer.chrome.com/docs/modern-web-guidance/guides/security/restrict-outbound-connections)
for why CSP alone is not a general network boundary.

### Source character and group history

Approved data-enabled browser realms bind source `script.getPastCharacterChats`,
Helper `getChatHistoryBrief` / `getChatHistoryDetail` and
`RawCharacter.getChatsFromFiles`. `getPastCharacterChats(null)` uses the selected
character; an absent/invalid index returns `[]`. Helper briefs use source
name/avatar lookup, attach `ch_name` and `avatar_url`, and return `null` when no
character matches. A group selection does not select a character implicitly.
Explicit character-history reads remain independent of that group.

Source `/script.js` also exposes synchronous `getCurrentChatDetails()` with
`{sessionName,group,characterName,avatarImgURL}`. It reads only the approved owning
browser snapshots. No selection returns empty strings and `group:null`; a missing
group retains undefined source fields. A selected group wins over a temporary
generation speaker, retaining the same frozen group object as the source catalog.
The explicit native selected chat ID wins over the descriptor's last-opened ID;
this does not alter `group.chat_id`. Character avatars use the existing thumbnail
projection; group avatar values remain literal metadata, never fetched here.
The query neither refreshes catalogs nor writes or switches conversation, and
stopped/replaced/unapproved owners reject before data or avatar access.


With browser data approval, `/chat-manager` (`/chat-history`, `/manage-chats`)
opens a searchable list for the selected character or group and returns an
empty pipe. Closing it leaves the conversation unchanged. Choosing another
chat requires fresh review. The optional `history.brief` string `query` (256
UTF-16 units, 16 whitespace-separated terms) returns only existing matches,
with `mes` shortened to the last 400 characters prefixed by `...` if longer.
All terms must occur in the file ID or all in message bodies after the first
physical line, ignoring case. Empty search includes every existing file.

`history.brief` normally takes `{characterId}` and returns descending filename
summaries with `match`, `file_id`, `file_name`, formatted `file_size`,
`chat_items`, `mes` and `last_mes`, without Helper identity additions. Dates and
physical-line counts follow the [native history rules](#native-script-character-history).
The alternative `{groupId}` returns source group summaries in the descriptor's
chat order without sorting, including `{match:false}` for missing files. It backs
the approved browser module's `getGroupPastChats`; missing catalog IDs return
`[]` locally without filesystem reads. Group summaries retain source physical-line
counts, including its headerless first-row subtraction, and have no implicit
character identity fields. Corrupt/unsafe/oversized storage fails the whole
bounded read rather than silently dropping rows or returning partial history.
`history.read` takes exactly `{kind:'character',characterId,chatId}` or
`{kind:'group',chatId}` and returns every raw JSON object row, including any
character metadata header. The installed Helper itself unconditionally removes
the first character row, including a legacy headerless first message. It keeps
all group rows; group files must be attached to a managed group. IDs are exact
filename stems, not paths. The source fetch bridge recognizes only POST
`/api/characters/chats`, `/api/chats/get` and `/api/chats/group/get` and translates
them to named reads; no legacy backend route or generic API forwarding is exposed.
Group IDs are passed unchanged: `shared.jsonl` identifies the file
`shared.jsonl.jsonl`, not an alias for the ID `shared`.

Reads require only existing account-data approval, never files or generation
authority. Strict no-follow stable snapshots reject missing detail files, corrupt
UTF-8/JSONL and oversized storage rather than returning partial history. Bounds are 8 MiB
and 10001 physical lines per file, 512 character files or 256 group references,
and 32 MiB total for each brief query.
They never create directories, write transcripts or variables, change selection,
issue mutation receipts or force review. Stopped/replaced documents and invalid
owner/plan bindings reject, including after awaits. `browser-v6` plans require
fresh approval of the updated host code.

### Source Data Bank attachment catalogs

With browser data approval, `chats.getDataBankAttachments(includeDisabled=false)`
returns global, current-chat, then current-character metadata in source order,
including duplicates. `getDataBankAttachmentsForSource(source, includeDisabled=true)`
accepts exact `global`, `chat` or `character`; other values return an empty array.
Disabled URLs use strict equality. Temporary group speakers select their own
character attachments; idle groups have none. Queries never fetch URLs, inspect
files, convert, verify, link or delete attachments.

`/db-list` and `/db-get` include disabled attachments. Omitted or unknown
`source` searches global, chat, then character in that order. `/db-list`
returns a JSON array of URLs (`field=name` selects names), preserving duplicates.
`/db-get` trims and ignores case, matching the first URL before the first name,
and reads the file rather than cached text. A miss warns and returns no text.
Native scripts only read local account files; browser reads use `getFileAttachment`
and its separate network policy. `/db-add [source=chat] [name=Notes] text`
returns the linked URL. Unknown targets default to chat. Omitted names use a
localized timestamp; these labels are never file paths.

`/db-disable` and `/db-enable` search like `/db-get` and change visibility by URL
across all scopes. Disable adds a URL once; enable removes its first occurrence.
`/db-delete` and `/db-update` default to chat for missing or unknown sources.
Delete unlinks all matching URLs in the selected scope, clears their disabled
state and separately deletes the owned account file. Only successful file
deletion emits `FILE_ATTACHMENT_DELETED`. Update tries `url=` before `name=`,
deletes first, then adds the new text with the old name and returns its new URL.
These steps are not atomic: inspect metadata and files after interruption.

All seven commands
accept `databank-` and `data-bank-` in place of `db-`. Browser commands need
data approval, writes additionally need files approval. `browser-v110` requires
fresh approval. Automatic native QuickReplies receive no file grant.

Browser-only `/db`, `/databank` and `/data-bank` open one Data Bank dialog
and return an empty pipe. Data approval permits searching, sorting and reading
files in the available scopes. Download requires downloads approval. Files
approval adds uploads, notes, editing, moving and single or bulk visibility
and deletion controls. Enabling here clears all matching disabled URLs
(`attachments.change` action `enable-all`). Editing and moving delete the
original before uploading. Inspect both scopes after an interruption.
`/scripts/chats.js` exports `deleteAttachment(attachment, source, callback,
confirm = true)`. Cancellation skips changes and the callback. After unlinking
and requesting file deletion the active owner calls the callback once.

The owner-bound read operation `attachments.snapshot` takes only `{}` and returns
`{global,character,disabled}` from account attachment settings, bounded to 1 MiB
serialized UTF-8 and credential-redacted. Unrelated extension/provider settings
are excluded. The realm loads this catalog at startup and refreshes it after its
own successful Data Bank link; restart to observe unrelated account edits.
Current-chat attachments follow the approved metadata view. Returned arrays are
new, but their entries remain deeply read-only. Queries never initialize or save
missing containers. Retired documents reject.

With independent `data` and `files` approval,
`chats.uploadFileAttachmentToServer(file,target)` uploads converted text and links
one descriptor to `ATTACHMENT_SOURCE.GLOBAL`, `.CHAT` or `.CHARACTER` (literal
`global`, `chat`, `character`). HTML/Markdown, EPUB, PDF and Office conversion are supported;
invalid or unsupported documents reject before upload. Input and converted bytes are
bounded to 4 MiB. Names use the source timestamp/hash `.txt` scheme; descriptors
retain the original display name, fresh creation time and source converted-size
calculation `Math.round(base64.length * .75)` (up to two padding bytes above stored
bytes). Ordinary generation attachments retain their original `file.size`.

`attachments.inspect` takes `{target,avatar?}` and returns
`{revision,catalog,chatMetadata?}`. Durable `attachments.link` takes
`{target,avatar?,expectedRevision,attachment:{url,size,name,created}}` and returns
`{url,revision,catalog,chatMetadata?}`. Both require `data` and `files`; `avatar` is
valid only for character scope and must match the approved character or selected
group member. The revision covers raw Data Bank containers and the complete
selected transcript. Linking validates the bounded account-owned stored file,
preserves unrelated settings/rows and fences active/unresolved generations,
including other groups sharing the transcript. Headerless group chats remain
supported. Catalog and retained metadata views refresh after successful linking.
Owner retirement, cancellation, changed source plans/selections and stale revisions
prevent late links. Exact duplicate receipts do not append again. Upload and link
are separate durable operations: failure can leave an uploaded file for inspection,
and uncertain work never retries automatically. This grants no generic settings
write. `browser-v107` requires fresh approval for the expanded file surface.

With `data` and `files` approval, `chats.registerFileConverter(mimeType, converter)`
registers a synchronous or asynchronous `File → string` callback in the current
browser realm only. Registration returns `undefined`; invalid registrations and
duplicate keys log errors without replacing existing entries. Built-in MIME types
take precedence, then the first registered exact or trailing-`*` prefix match
wins. Message media follows its signature-checked upload path before conversion.
The Data Bank, message uploads and eligible composer sends pass the original
file to the callback; original and converted UTF-8 sizes are bounded independently.
Invalid output, exceptions, cancellation and owner retirement prevent upload of
the affected file. Unlike upstream, conversion failure never uploads raw input.
There is no server callback registration or implicit generation permission.

Built-in `application/epub+zip` conversion and the pure source utility
`utils.extractTextFromEpub(blob)` read local EPUB 2/3 container, manifest and spine
documents. Chapters follow spine order, retaining repeated sections; inert body
text uses source whitespace normalization without Readability. No chapter script,
remote reference or embedded resource is executed or fetched. ZIP metadata is
checked before inflation: at most 2048 entries, 32 MiB aggregate expansion and
4 MiB per entry; input and returned UTF-8 text are each bounded to 4 MiB. Malformed
XML/ZIP, unsafe or duplicate paths, missing required documents and external
container/manifest references reject; inert chapter links and media are not loaded.
Selection does not run conversion. Upload still requires
independent data/files approval and rechecks cancellation and realm ownership.
`browser-v198` requires fresh exact-code approval for EPUB conversion.

Built-in `application/pdf` conversion and `utils.extractTextFromPDF(blob)` use
bundled PDF.js 4.7.76, lazily imported from local Blob URLs with its module Worker.
Page text follows source item order (space-separated) and page order (newline-separated),
then source whitespace normalization. Input and extracted UTF-8 text are each
bounded to 4 MiB, documents to 2048 pages and conversion to 10 seconds. Invalid or
password-protected documents reject; no raw binary fallback or implicit password
prompt occurs. Retirement and timeout destroy the parser. Composer, message and
Data Bank paths share this converter; selecting a file retains the original File
without conversion. No remote font/CMap URL or upstream static library route is
provided. The PDF converter requires fresh `browser-v199` exact-code
approval; Office conversion is described below.

OOXML and OpenDocument conversion and `utils.extractTextFromOffice(blob)` use
the source server-plugin bridge for DOCX, XLSX, PPTX, ODT, ODS and ODP files.
The browser probes `/api/plugins/office/probe` and posts the bounded source
base64 data URL `{data}` payload (`getBase64Async` format) to
`/api/plugins/office/parse` through the loaded in-process office plugin. The plugin's text result receives source `postProcessText(false)`
normalization: carriage returns and tabs normalize, more than four newlines
collapse to four, whitespace-only lines clear, repeated spaces collapse and
outer whitespace trims. Probe failure rejects before parse, and parse failures
reject before upload; composer, message and Data Bank uploads share the
converter and registered converters cannot override built-ins. Input and
converted UTF-8 text are bounded to 4 MiB. Selecting a file retains the original
File without conversion; failed or cancelled conversion never uploads raw input.
`browser-v212` requires fresh exact-code approval.

Approved data-enabled source browsers also persist `.mes_img_caption` title
editing through the private durable `media.caption` operation. It takes exactly
`{invocationId,messageId,mediaIndex,caption}`: a UUID, a nonnegative safe integer
0-based message index into the selected chat, a nonnegative safe integer index
into that row's raw `extra.media` array and bounded UTF-8 caption text (at most
4,096 bytes, stored verbatim with no HTML or macro evaluation). The caption is
written to the selected raw media entry's `title`; every other media entry,
message, header, opaque field and file is preserved. The completed receipt
returns the exact caption string and, after a real change, `requiresReview:true`
while destroying the old realm; an unchanged caption returns without a save or
review. The source caption control stays disabled unless the host provides this
admitted callback, and it renders the verified receipt. The same owner,
generation/admission, transcript-CAS, shared-chat and durable no-replay fences
apply. The pinned JS-Slash-Runner 4.12.2 package defines no callable caption
provider or Stable Diffusion/image-generation API, so no `media.generate`
operation exists; local caption editing does not invoke a provider.
`browser-v213` requires fresh exact-code approval.

### Source Tavern files

The native helpers and actual installed browser Helper use the source file
signatures: `getTavernFile(path): Promise<Response>`,
`uploadTavernFile(filename, base64): Promise<string>`, and
`deleteTavernFile(filename): Promise<boolean>`. Upload returns the flat filename;
delete returns `false` for a missing file. Reads return actual byte-backed,
cloneable Responses, including a 404 Response for missing files. Managed
Responses are not network fetches and do not invent a response URL.

Native reads accept a bare owned filename or `/user/files/<filename>`; the
source protocol's `/users/files/` spelling is also accepted. Browser source
file URLs are bridged through `files.read` with `{url}`, returning
`{fileName,mimeType,dataBase64,byteLength}` or `null`. Remote URLs remain normal
browser-network requests and never receive native credentials. Account files
must be flat, no-follow regular files. Reads and uploads are limited to 4 MiB;
deletion checks metadata and filesystem identity without opening or reading the
payload and has no upload-size limit. Empty and binary files are supported;
unsafe names/chains, traversal and changed snapshots reject.

Browser `files.upload` takes exactly `{name,data}` (canonical base64), and
`files.delete` takes exactly `{name}`. Both require explicit `data` **and**
independent `files` approval, off by default and unrelated to generation. The
grant authorizes replacement/deletion by filename, without a caller revision.
Writes retain per-file serialization, filesystem identity checks, ownership
fencing, atomic staging and synchronization. Durable request IDs never replay,
including after a lost or uncertain receipt. The installed source's file fetch
requests use these operations; no legacy HTTP file routes or static assets are
served. Public `getRequestHeaders` supplies JSON content headers only; API,
provider and CSRF credentials remain outside the browser realm.

The source `chats.uploadFileAttachment(name, base64)` and
`deleteFileFromServer(url, silent=false)` module exports share this exact file
grant and durable operations. Upload returns `/users/files/<name>`; the attachment
text reader also accepts this spelling. Delete emits `FILE_ATTACHMENT_DELETED`
with the original URL only after a successful receipt. Missing deletion is false;
silent missing responses do not show an error. Active-realm failures retain source
upload `undefined` / delete `false` results and error notifications. A listener
failure after deletion returns false without repeating the deletion. Retirement
rejects before late events, notifications or success. These helpers do not link
metadata, run converters or modify any transcript.

Source `chats.deleteMediaFromServer(url, silent=false)` uses the same independent
`files` and `data` approvals for account media deletion. The grant's label names
this additional authority, and `browser-v5` requires fresh review of prior
file-only plans. Its managed `media.delete` operation takes exactly `{url}`,
accepting `user/images/` paths with an optional leading slash and safe nested
segments. It shares the display reader's strict single-decode path validation,
but never reads the payload or applies the display reader's size limit.
No-follow directory/regular-file identity checks, mutation locks, ownership and
plan fences, synchronized deletion and permanent request receipts apply.
The boolean result is true only for deletion and false for absence; duplicate
requests observe their receipt, and unknown outcomes never authorize replay.
The helper awaits `MEDIA_ATTACHMENT_DELETED` with the original URL only after
a successful receipt. Missing files return false without an error when silent;
listener failures return false with the source error notification and never
repeat deletion. Retirement rejects late events, notifications or success.
It neither edits transcript/attachment metadata nor exposes a legacy images
HTTP endpoint. Attachment removal, captions and media uploads remain separate
unsupported lifecycles.

The optional, default-off `downloads` capability permits browser downloads to
the client device. It is independent of `files`, `data` and `generation`; it
does not grant account file access. Source `utils.download(content, fileName,
contentType)` creates a local Blob, clicks its download link and revokes the
object URL synchronously. The owning browser sandbox receives `allow-downloads`
only for an admitted grant containing `downloads`. Page retirement or freezing
rejects further utility calls. Browser policy may still block a download; a
return value is not a delivery receipt, and downloads are never replayed.
There is no native/server-side device-download fallback.

Loaded message image/audio/video attachments expose **Download media** with
independent `downloads` approval. Account media still requires `data` approval
and uses the already loaded, bounded `media.read` bytes. HTTP(S) attachments use
the approved browser's fetch, subject to its network grant, CSP and CORS; there
is no backend proxy or permission bypass. Fetch omits credentials and referrers,
rejects redirects, and has a 10-second deadline through response-body completion
and filename preparation. HTTP errors, unsupported MIME types, empty bodies and
responses larger than 8 MiB reject without delivering or automatically retrying.
Both declared and streamed sizes are bounded. Names use the sanitized URL path
basename, excluding query/fragment, with an extension from the accepted media MIME.
Redraw, row removal and realm retirement abort pending browser reads; late results
cannot initiate a device download. Browser-owned `blob:` and media `data:` URLs
use the same bounded fetch lifecycle and MIME validation, with `media-<index>`
names rather than URL payloads or opaque blob IDs. They remain subject to the
separate network grant and browser CSP; revoked or foreign blobs fail without
fallback. This changes no transcript, account file or provider state, and a utility
return still is not a device delivery receipt.
The isolated message surface displays attachment actions as wrapping text buttons,
preserving source selector classes and accessible labels without applying icon-font
glyphs or fixed icon widths to the text. Hidden, unapproved controls occupy no space.


These signatures replace the former opaque-ID/envelope/revision overloads;
update native scripts rather than sending the old file document. Existing
`<id>.native-file/document.json` directories remain untouched for operator
inspection/export; they are not silently migrated into the source namespace.
File CRUD does not attach files to messages, select uploads, caption media or
grant download/execution authority. Raw imports have separate managed lifecycles below.

### Source message file removal

On an admitted persisted message, **Remove the file** is available only with
independent `data` and `files` approval. It opens the source confirmation popup,
`Are you sure you want to delete this file?`; Cancel performs no mutation.
The private `messages.file.delete` operation takes exactly
`{invocationId,messageId,fileIndex}`: a UUID and nonnegative safe integer indices
in the reviewed canonical conversation. The server resolves the account file URL
from that exact attachment, never from a caller-supplied URL or candidate message.
Unsafe or foreign paths are rejected rather than gaining filesystem authority.

After confirmation, native publication removes exactly one `extra.files` item,
retains an empty array when the last attachment is removed, and preserves the
message body, swipes and unrelated opaque fields. Legacy file normalization uses
the source projection. Character and attached-group ownership, full-transcript
CAS, shared active/unresolved generation fences and the complete 8 MiB JSONL
limit apply. Headerless group message zero remains a message; untouched physical
rows, header bytes, BOM, line endings and group descriptors remain unchanged.
The source order is metadata publication **before** account-file deletion. These
two resources are not one transaction: a failure after the row is published
retains that publication for inspection, not rollback or automatic replay.
Deletion validates filesystem metadata and identity without reading payload bytes
or inheriting file read/upload size ceilings. Before the first effect, native
storage checkpoints `{kind:'messages.file.delete',url,messageId,fileIndex,remaining,
metadataPublished,deletionConfirmed}`. The two progress flags are nullable durable
observations, not proof of the current filesystem state or permission to retry.
Uncertain `slash.poll` failures expose this bounded record as `error.nativeIntent`.
While the exact owner identity is still current, it may observe only this compact
unknown receipt after fencing, verified destruction or restart; this never returns
source snapshots, revives callbacks or authorizes dispatch.

The completed result is `{remaining,deleted,url}`. It shares the permanent Slash
invocation receipts and `slash.poll`/`slash.cancel` transport. A repeated invocation
cannot remove the next attachment or a file recreated after the first deletion.
Pending and uncertain operations disable competing controls on the same row.
By default, publication returns `requiresReview:true`: the old realm is destroyed
before stale callbacks or optimistic DOM changes, and fresh review renders the
saved file list.

Optional `live-chat` plus `data` and `files` permits only this exact file removal
to advance the approved context and continue its source lifecycle. It does not
require or grant managed generation. The backend verifies the native row receipt,
unchanged header/siblings, settings, catalog and full prepared plan before
continuation. Successful physical deletion then awaits one
`FILE_ATTACHMENT_DELETED(url)` event and redraws the remaining files with updated
indices. A listener failure is caught and reported per source; if the native result
is confirmed and the same render is still active, redraw/reindex still proceeds.
It never repeats deletion or restores the removed entry.
Retirement, cancellation, redraw and owner/plan drift block late events or DOM.
The current `browser-v18` plan requires fresh approval of the optional consent,
including the media-unlink lifecycle below; earlier v9, v8, v7/file-only or append-only
grants are not extended silently. Attachment linking, captioning and general
mutable chat saves remain separate.

### Source message media unlinking

Admitted image, video and audio delete controls use the source **Delete media
from message?** confirmation. **Delete one** removes the selected entry;
**Delete all** also removes the remaining entries. The **Also delete files from
server** checkbox is checked for each new confirmation. Cancel performs no
operation. Unchecking the option preserves physical account files.

The private managed `messages.media.unlink` operation takes exactly
`{invocationId,messageId,mediaIndex,all}`: an invocation identifier, nonnegative
safe integer indices and an explicit boolean `all`. It requires `data` only and
never accepts a caller URL, replacement message or physical-delete switch.
It applies source legacy conversion to the exact canonical row, removes the
selected item, and returns `{remaining}`. When the selected `media_index` equals
the removed index, source clamping selects its preceding surviving position;
removing a sole selected item leaves `-1`. All removal deletes `extra.media`,
`inline_image`, `title` and `append_title` while retaining `media_index`, display
preferences, file attachments, swipes and opaque fields. Complete transcript CAS,
8 MiB serialized limits, raw sibling/header/BOM/line-ending preservation and
character/group/headerless/shared-generation ownership rules apply.

This primitive performs **no physical deletion and no browser events**. The
source UI first stages the unlinked local chat projection, then, when checked,
sequentially calls the existing independently approved `media.delete` helper:
selected URL first, then remaining URLs for all removal, skipping empty URLs.
`MEDIA_ATTACHMENT_DELETED` callbacks see the staged source chat before metadata
is saved. Physical deletion and its source callbacks precede native metadata
publication, unlike file attachment removal. A source helper/listener failure
returning false does not cancel the later metadata save.

Each physical deletion and the final metadata mutation has its own permanent
receipt; no aggregate transaction, rollback or automatic continuation is implied.
Before its metadata effect, native storage checkpoints
`{kind:'messages.media.unlink',messageId,mediaIndex,all,remaining,metadataPublished}`.
The publication flag is null until the written transcript and selected binding
are verified; these are historical observations, not retry authority. An uncertain
`slash.poll` result retains this compact `error.nativeIntent`, observable only by
the exact current owner after fencing, destruction or restart, never with source
snapshots, callbacks or dispatch permission.
On lost ownership, cancellation, failed receipt or uncertain result, no later
file, callback, metadata save or optimistic redraw is dispatched. Previously
completed deletions remain completed and must be inspected rather than replayed.
Default metadata publication retires the realm for fresh review. Only explicit
v8 `live-chat` + `data` + `files` enables continuing source controls: the backend
verifies the exact changed row and untouched header/siblings/settings/catalog/
plan, then the owning render updates its remaining indices with KEEP behavior.
This does not grant generation, arbitrary chat saves, attachment linking or
captioning; prior grants cannot acquire this continuation implicitly.

### Source message visibility

In an approved data-enabled browser conversation, source `chats.hideChatMessageRange`
uses an inclusive range, defaults a falsey end to start and ignores a NaN start.
Missing rows are skipped; a truthy `nameFilter` compares the exact stored name,
without trimming or case folding. `unhide` controls `is_system` as `!unhide`.
Deprecated `hideChatMessage(messageId, unusedElement)` and `unhideChatMessage`
retain those source signatures and ignore the DOM argument.

The private `messages.visibility` operation takes exactly
`{invocationId,messageIds,hidden}`: a UUID invocation, at most 500 strictly
increasing unique nonnegative safe integer message indices and a boolean hidden
state. Every submitted index must exist in the selected canonical transcript.
The source wrapper selects only rows in its reviewed snapshot; the native
publisher reloads canonical rows and changes only `is_system`, including an
explicit false for unhide. No provider, file or generation approval is involved.

The mutation shares the durable Slash invocation namespace and
`slash.poll`/`slash.cancel` observations. Whole-transcript CAS, group/shared-chat
generation and owner fences apply. A single atomic publication preserves opaque
fields, swipe alternatives, untouched row/header bytes, BOM, line endings and
headerless groups. Helpers return no value; `/hide` and `/unhide` return an empty
pipe. Both commands default to the last message, trim the optional `name` filter
and skip invalid ranges. Without `live-chat`, the bridge returns an empty string;
a write retires the realm for fresh review. With separate `live-chat` consent,
`browser-v147` returns `{messageIds,hidden,revision}` after verifying the selected
flags, siblings, metadata and remaining approved inputs. Only a matching receipt
updates the frozen source snapshot, mounted controls and swipe visibility.
Empty or already equal batches retain approval and transcript bytes. Duplicate observations and lost or
uncertain outcomes never authorize replay. Arbitrarily mutable chat state remains
unsupported.

With account data, `/messages` and `/message` read an inclusive range of source
messages. `/message-name` and `/message-role` read locally, including negative
indices relative to the end. A missing target does not write. A valid change
uses `messages.sender` with exactly `{invocationId,index,field,value}`: UUID,
resolved nonnegative integer, `name` or `role` and trimmed nonempty text.
Only `user`, `assistant` or `system` are valid write roles; narrator status is
independent of hidden status. The server resolves the avatar, never the caller.
A saved edit returns the resolved value and requires review unless the owner
also approved live chat. With `browser-v148` and both grants, a verified
`{index,field,value,revision}` receipt may include the name's `force_avatar` and
`original_avatar`. The new frozen row is visible during `message_edited`, then
the mounted row is replaced before `message_updated`. Both events are awaited
even without a mounted row. A cancelled redraw does not undo or retry a save.

Browser-v153 adds `/persona-create`, `/persona-update`, `/persona-duplicate` and
`/persona-delete` under account data. Save commands return the avatar ID.
Creation selects by default; copies select only with `select=true`. Browser-v162
supports owned PNG paths and inline PNG/APNG, JPEG or WebP data URLs. The
browser crops unless `avatarPromptResize=false` or Never resize avatars applies.
`avatar=prompt` additionally requires files approval and an explicit file choice.
Images and the converted PNG must each fit 4 MiB; the encoded Slash callback,
including its graph, must fit 2 MiB. External URLs are not fetched.
Cancelling the picker or crop leaves other fields intact. Creation then uses the
default image. An avatar-only cancellation returns the existing key without
saving or emitting an update. A concurrent target change prevents replacement.
`personas.image {id,revision}` reads a
registered avatar as a PNG data URI. Refresh the catalog before handling
creation, rename, update or deletion. Deletion prompts unless `silent=true`,
returns false on cancellation, clears matching default and chat locks and
notifies deletion before switching to the first remaining registered avatar
when the active Persona was removed. This explicit fallback does not enable
automatic connection resolution. Inspect interrupted saves; never replay.

Browser-v152 `/persona-set` (`/persona`, `/name`) with account data uses
explicit source selection. A match by avatar ID or normalized name waits for
the new identity, configured lock, conversation updates and `PERSONA_CHANGED`
before continuing. Choosing the same avatar retains a temporary alias and
does not emit a second event. A miss in `mode=lookup` leaves the name alone.
`mode=temp` and unmatched names in the default mode change the display name
without renaming the descriptor. Changing a greeting without live-chat approval
requires review. Do not replay a missing acknowledgement.

With account data, browser-v151 `/persona-lock` (`/lock` or `/bind`),
`setPersonaLockState(state, type)` and `togglePersonaLock(type)` update the
selected Persona's lock. Browser-v180 can first register an unbound current
avatar using its owned pixels and current user name. With notifications enabled
the creation notice precedes the event. These calls leave messages and rendered rows
alone. The selected chat's metadata and the source Persona settings reflect
the saved state before the next command. Use `isPersonaLocked('default')` to
read the actual default: both explicit setters toggle the default marker
and the command returns the requested value. Do not repeat an unacknowledged
change. These calls do not grant automatic Persona selection.
When notifications are enabled, a character or group lock reports displaced
Personas by name, even with the panel open. Unlocking an empty chat lock or a
missing connection list produces no notice.

With account data, browser-v150 `/persona-sync` and `/sync` use the same inclusive
range and `from` filter as native execution. Only matching user messages receive
the current name and forced Persona thumbnail. The source dialog for
`quiet=false` accepts only OK. Cancel or dismissal does not write or reload.
Live chat reloads the saved conversation and awaits `CHAT_CHANGED` even with
zero matches. Without live chat or with an empty transcript, saving requires
fresh review. Do not retry on missing acknowledgements.

With account data, browser-v149 `slash.start` accepts `/cut first-last`,
`/del N` (`/delete`, `/delmode`), and `/delname sender` (`/cancel`). These
commands **do not prompt**. Without live chat, one save removes the entire
selection and stops the pipeline for fresh review. With live chat, each cut
prepares a `deletion` callback with strictly increasing zero-based `ids` and the
prior `length`. The browser loads the target and acknowledges with true. The
`deleted` callback carries `chatRevision`; acknowledge the exact saved revision
after removing and renumbering rows. Each cut awaits `message_deleted` with the
remaining count and contributes only the selected text and a newline to the pipe.
Adjacent preceding system tool rows are removed with assistant replies unless
`toolcalls=false`. The sender command resolves a character or literal name,
includes `name` in the preparation and reloads once instead of emitting deletion
events. An empty sender result needs review for fresh greetings. No match is a no-op.

Without a count, `/del` opens `delete-mode` with `deleteToolCalls` (ack true).
Selecting a message highlights it and the following messages. **Cancel** or
confirming without a selection does not write. **Delete** uses the data-approved
`messages.truncate` with exactly `{invocationId,index,length}`: UUID, first deleted
index and prior count (1–10000). It saves once. Without live chat it returns
an empty string and requires review; otherwise `{index,length,revision}` updates
the current view and emits a single `message_deleted`. Never repeat an uncertain
selection, publication or callback.

The source `.mes_hide` / `.mes_unhide` row controls are bound under `browser-v30`
with `data` approval only, including selected group chats. **Hide message** excludes
the row from prompts; **Unhide message** includes it again. Only the applicable
action is shown for each canonical row. Clicks resolve the mounted owning row,
including initial in-place rendering, then use the same range helper for that
single message. Pending controls disable both actions to prevent duplicate
admissions. Detached/renumbered/cleared rows and retired realms cannot dispatch.
There is no optimistic frozen-snapshot or `is_system` DOM mutation. A verified
no-op or live receipt may reenable controls;
failure leaves them disabled and diagnoses once, without retry. File, live-chat
and provider-generation approvals are not required or inferred.

### Source message editor

`browser-v31` binds source `script.messageEdit(id)` and `.mes_edit`,
`.mes_edit_done` and `.mes_edit_cancel` controls for a data-approved selected
character or group conversation. `#curEditTextarea.edit_textarea.mdHotkeys`
contains raw text, not rendered Markdown. The source `trim_spaces` setting
controls initial and saved trimming. Opening another row first completes the
current edit; a real write retires the realm rather than opening a stale editor.

The read-only `power_user.click_to_edit` preference opens this same control from
nested message or reasoning text. When absent, it defaults to true for legacy
document layouts and false otherwise. Reading does not write settings. Entering
or leaving document mode saves that prior effective value if it was implicit.
Selected text and any existing `.edit_textarea` suppress click editing,
so clicking another row cannot silently finish a draft. Reasoning-text clicks
focus `.reasoning_edit_textarea`. Data approval, canonical row ownership and
generation fences still apply; opening does not save, run edit macros or emit
edit-completion hooks. Retirement removes the delegated click handler.

Completion applies the source storage regex placement (`USER_INPUT`, narrator
`SLASH_COMMAND`, otherwise `AI_OUTPUT`) with `isEdit:true` and the speaker's
character override except for narrator messages. Bias extraction and macro
substitution follow source order. Existing selected swipe text changes before
hooks; alternatives, swipe metadata and opaque fields remain intact. The chat
metadata becomes tainted. `MESSAGE_EDITED` is awaited with only a detached target
row mutable and a frozen ordered chat array; siblings stay frozen. Unfinished
hooks cannot save or replace the chat. The target is frozen before rendering,
then `MESSAGE_UPDATED` is awaited before the existing owner/revision/generation
fenced `chat.save`. A listener's later text change is not reapplied to its swipe.

Cancel redraws the current raw message and emits `MESSAGE_UPDATED`, without edit
processing or a save. Configured `auto_save_msg_edits` processes input immediately
without `MESSAGE_EDITED` and uses the existing coalesced chat-save debounce;
cancel discards the textarea draft, not already-applied automatic edits. Pending
completion disables repeated saves. Retirement, row replacement, renumbering,
generation or lost ownership prevents late publication. Failed manual saves
restore the prior source snapshot and retain the raw draft for copying; saving
stays disabled and no uncertain outcome is retried. A real publication destroys
the realm and requires fresh review even with live-chat consent. No provider or
file approval is inferred. Reasoning editors have the separate lifecycle below.

`browser-v32` adds adjacent `.mes_edit_up` and `.mes_edit_down` controls under
`data` approval only. A move requires the target editor row and adjacent row to
remain mounted and current. It swaps the complete frozen canonical stored
records and their existing DOM rows, including `mesid`, `#id` and `last_mes`. The
textarea's raw unsaved draft is preserved, but the move saves the unchanged stored
messages—not the draft—and leaves opaque/swipe fields and metadata unchanged. It
does not run edit regexes, macros, hooks or input transforms. Repeated clicks
while a move is pending are ignored. Before and after awaits, editor and row
identity, generation and realm ownership are fenced.

Failure or an uncertain outcome restores the stored snapshot and DOM, retains a
copyable draft, disables mutation actions and diagnoses once; no move is replayed.
An actual saved move retires the realm and requires fresh review, while an
unchanged save may continue the editor. Adjacent moves do not provide full editor
parity or a new native API endpoint.

`browser-v33` adds data-authorized `.mes_edit_copy` and `.mes_edit_delete`.
Copy first awaits the source confirmation popup, clones the complete stored row,
sets `send_date` to the current numeric timestamp and replaces `mes` with the raw
textarea draft, trimmed only when `trim_spaces` is enabled. The copy is inserted
immediately after its original; alternatives, selected-swipe text, swipe metadata
and opaque fields are preserved without the edit regex/macro pipeline. The original
draft stays open; later mounted rows are renumbered. Chat metadata is unchanged.

With data approval, `power_user` exposes read-only `confirm_message_delete`,
`trim_spaces`, `auto_save_msg_edits` and `click_to_edit`. Getters follow editor
settings refreshes. After the browser session stops, a retained getter fails
instead of returning an earlier reasoning preference.

Delete honors the inspected `confirm_message_delete` preference (default true).
A final non-user row with multiple swipes and a selected index offers **Delete
Swipe** and **Delete Message**. Disabling confirmation or triggering the source
click with `fromSlashCommand:true` deletes the whole message, not just its selected
swipe. Whole-message deletion removes contiguous preceding
system rows with `extra.tool_invocations` for an assistant reply, taints metadata,
renumbers displayed rows and awaits `MESSAGE_DELETED(newChatLength)`.
Swipe deletion removes matching swipe information, selects the next surviving
alternative or the previous one at the end, and awaits
`MESSAGE_SWIPE_DELETED({messageId,swipeId,newSwipeId})` before restoring the selected
text/timestamps/extra and rendering it. Configured message token counts use the
existing async native tokenizer; `MESSAGE_SWIPED(messageId)` follows the redraw.
Other row fields remain intact. The textarea draft is not applied by deletion.

Confirmation, hooks, macro flush and save retain editor/realm/generation fences.
Concurrent clicks dispatch once. The source emitter diagnoses listener exceptions
and continues; it does not treat those exceptions as a deletion veto. Lifecycle
failure or uncertain save restores the
owned snapshot and displayed row numbering, retains a copyable draft, disables
mutations and never automatically retries. Unlike source whole-message deletion's
debounced save, the managed bridge awaits its existing durable `chat.save` receipt
after the awaited hook. Any actual publication retires the realm for fresh review,
including with live-chat approval; old plans cannot acquire this behavior.
These controls do not establish full editor parity.

Source module exports `deleteMessage(id, swipeDeletionIndex = undefined,
askConfirmation = false, deleteToolCalls = true)` and
`deleteSwipe(swipeId = null, messageId = chat.length - 1)` use the same mutation
lifecycle without creating editor controls. `deleteToolCalls:false` preserves
preceding tool rows. Whole-message deletion of an undisplayed row is a no-op;
explicit swipe deletion can target an undisplayed message. Deleting an alternative
before/after the current swipe adjusts its index without replacing visible text,
timing or extra, and emits only `MESSAGE_SWIPE_DELETED`. Deleting the selected
alternative also restores its neighbor and emits `MESSAGE_SWIPED`. Source invalid
swipe requests return without saving. A different active editor must be finished
or cancelled before an exported mutation; uncertain writes block further saves
and deletion calls in that realm rather than replaying them.

`browser-v45` enables the data-approved swipe counter's history dialog. It lists
literal alternatives with expand/copy, character/token/date metadata and confirmed
deletion through the existing managed save. Historical rows can be inspected and
have non-current alternatives deleted; only the last eligible message can jump.
Go accepts an existing one-based swipe ID, preserves the outgoing swipe's raw
text/timing/extra, restores the selected alternative and awaits `MESSAGE_SWIPED`
before saving. No generation or overswipe is admitted. Cancel and same-selection
Go never save. Metadata is not tainted by selection. Source Branch creation is
explicitly unavailable: its chat creation/navigation lifecycle is not bound.
Every awaited token count, confirmation, hook and macro flush retains row,
snapshot, generation and realm fences. Unknown saves restore the owned view and
block further mutation without replay; real publication retires the realm for
fresh review even with live-chat consent. Prior approvals cannot gain this UI.
The current alternative's read-only projection uses live text for non-pristine
chats and live timing/extra metadata; pristine greeting templates remain literal.
Dates use the source timestamp parser, including legacy ST persisted formats.
Missing/malformed alternatives are normalized only in the selected save candidate;
opening or cancelling history never repairs the stored transcript.

`browser-v46` exposes the source `/scripts/swipe-picker.js` exports
`canOpenSwipePickerForMessage(messageId)`, `canJumpToSwipeForMessage(messageId)`
and `initSwipePicker()`. Importing it adds the standard chat/character/settings
startup snapshots and requires `data` approval. Queries are read-only against the
approved snapshot, including malformed legacy swipes. Jump eligibility additionally
requires the last eligible row, idle generation and no active source editor or
display operation. Initialization rebinds the existing delegated controls without
duplicating handlers; an inactive or unapproved realm cannot revive them.

`browser-v47` binds mobile counter history through a 500 ms touch hold rather than
a short click. Touch movement/end/cancel clears the pending hold; the synthetic
click after a completed hold is suppressed. Reinitialization and teardown remove
all handlers/timers. The held row, snapshot, generation and owning realm are checked
again before opening. Desktop click, explicit picker buttons and Space/Enter remain.

`browser-v34` binds `.mes_reasoning_edit`, `.mes_reasoning_edit_done`,
`.mes_reasoning_edit_cancel`, `.mes_edit_add_reasoning` and confirmed
`.mes_reasoning_delete` with `data` approval only. Editing exposes raw
`extra.reasoning`, not its display override. Manual completion expands macros,
checks equality against the stored reasoning, then applies `REASONING` regex
with `isEdit:true`; whitespace is not trimmed. A truthy prior `reasoning_type`
becomes `edited`; otherwise it becomes `manual`. Visible text, swipes, timing,
opaque fields and metadata remain intact; reasoning-only changes do not taint.
Delete clears reasoning and removes its type/duration, but preserves
`reasoning_display_text` and all other extra fields. Cancel never evaluates the
draft. Automatic input applies edit regex without macro expansion or reasoning
events, sharing the one-second save debounce. Already-applied automatic edits
survive Cancel. Add opens absent/hidden reasoning and awaits an unchanged save.

Same-row main/reasoning drafts share one mutation owner and one joint save.
Either Save runs main edit/update hooks before persistence; main Cancel closes
both drafts, while reasoning Cancel leaves main text untouched. Another row and
structural copy/move/delete require reasoning to finish/cancel first. The joint
save is deliberately serialized instead of reproducing source asynchronous
cross-editor click races. Standalone reasoning redraw and
`MESSAGE_REASONING_EDITED`/`MESSAGE_REASONING_DELETED` occur only after the save
receipt. Actual publication always retires the realm for fresh review, even with
live-chat consent; no stale post-save event is emitted or replayed. Only a
verified unchanged receipt permits in-realm redraw and that event. Awaited
confirmation/flush/hooks retain row, container, snapshot, generation and owner
fences. Failures restore the owned snapshot, retain copyable drafts and disable
mutation without retry. This is not complete editor or native DOM parity.

`browser-v35` adds the source `closeMessageEditor(what = 'all')` export and
editor Escape handling. `message` cancels the main editor (and its same-row
reasoning); `reasoning` closes only reasoning; `all` closes both. Unknown modes
do nothing. Cancellation retains already-applied automatic edits without
evaluating unsaved drafts. Escape outside composition, prevented events and
source popups cancels both when automatic saving is off. When enabled, it
finishes a main editor with the shared fenced save; standalone reasoning closes
without macro expansion and its pending automatic save remains scheduled.
Accepted Escape focuses the script composer. Busy/failed/stale owners cannot
be dismissed or replayed. Teardown removes the handler. This preserves the
serialized save boundary rather than source fire-and-forget cross-editor races.

### Source-browser modern chat writes

The approved browser overrides `setChatMessages`, `createChatMessages`,
`deleteChatMessages` and `rotateChatMessages` with named, native-backed facades.
They require `data` and an explicitly selected character or attached group chat,
not `files` or `generation`. The `browser-v18` plan requires fresh review of earlier
approvals, including v10; account-data consent explicitly includes selected-chat edits.

`chat.set` and `chat.create` accept `{messages,options?}`; `chat.delete` accepts
`{messageIds,options?}`; `chat.rotate` accepts `{begin,middle,end,options?}`.
`options.refresh` is `none`, `affected` or `all`, defaulting to `affected`.
Creation also accepts integer/`end` `insert_at` and `insert_before`; `insert_at`
takes precedence. Message/swipe projection, negative indexes, insertion/rotation
bounds and raw storage validation use the native Helper chat adapter.

Admission is durable before asynchronous preparation. Preparation has no write
effects; the whole plan, owner, raw transcript and shared-chat generation fences
are checked again before atomic native publication. The complete serialized
JSONL remains limited to 8 MiB, without truncating opaque metadata or swipes.
Fresh success has result `{fresh:true,requiresReview:boolean}`; the four public
helper promises return no value. A real publication retires the old realm before
callbacks or rendering, even with `refresh:'none'` or `live-chat` approved.
New source code and DOM run only after another explicit review. A no-publication
no-op may retain approval. Conflicting payloads reject; duplicate, lost or unknown
receipts never authorize replay.

The source chat snapshot remains read-only. Conditional full-snapshot saving uses
the contract below; this does not bind arbitrary mutable source state or
uninterrupted upstream post-edit events.

### Source-browser explicit snapshot saves

The `script.js.saveChat` export supports `{chatName,withMetadata,mesId,force,chatData}`
and the positional legacy `(chatName,withMetadata,mesId,force)` form. It requires
approved `data` and the selected character conversation; groups use their own
source lifecycle and are rejected by this export. `chatName` may only identify
the current chat, and `force:true` never bypasses native ownership or revisions.
Unknown options reject. The `browser-v28` plan requires new review.

An explicit `chatData` array supplies the complete raw ordered message list,
including an empty list. Otherwise the source inclusive `mesId` prefix is used
when in range, or the complete immutable snapshot. `withMetadata` shallow-merges
over the current metadata. Caller-owned JSON is captured and validated before
awaited macro flushing; current metadata/variables are read afterwards, with
snapshot/selection drift rejected. Text is stored literally, without rerunning
input, edit or display regex or macros. Saving never dispatches providers.

The native operation is `chat.save` with exactly `{messages,metadata}`; metadata
is a full replacement, not a server-side patch. It supports explicitly selected
character or attached group files without allowing paths, target names or force.
Raw messages must be objects with string `mes`, optional text `name` and boolean
`is_user`/`is_system`; embedded metadata headers are forbidden. Other JSON fields,
including swipes and opaque media data, are retained without normalization.
The existing opaque header is preserved. Headerless groups retain that shape
with empty metadata and gain a header only when metadata is nonempty. At most
10000 messages and 8 MiB serialized JSONL are accepted; variables retain their
separate 7 MiB limit. Oversize/corrupt files reject without truncation.

Durable admission, prepared publication and final owner/whole-plan/raw-transcript/
group-descriptor/shared-generation fences match modern writes. Deep-equal data
and metadata preserve the original bytes and mtime and return the fresh
`{fresh:true,requiresReview:false}` result. A real write returns
`{fresh:true,requiresReview:true}`, destroys the old realm and rejects its pending
source call before successful continuation, even with live-chat. Lost, duplicate
or uncertain receipts cannot authorize replay. Only a verified no-publication
save resolves source `undefined`. Arbitrarily mutable source chat/metadata remains
unsupported.

`saveChatConditional` and `saveMetadata` also use `chat.save` for the complete
selected character or attached group snapshot, without accepting retargeting
arguments. `saveMetadata` delegates to the conditional dispatcher;
`getContext().saveChat` aliases that dispatcher rather than the raw export.
Concurrent conditional calls wait up to one second for the active save and
capture the current snapshot only afterwards. Timeout submits nothing and does
not cancel the first save; active-save errors propagate without reexecution.
Pending variables flush before metadata capture. Snapshot drift, active stream
drafts and unbound/no-data contexts reject before transport. Publication and
no-replay rules are identical to explicit saves, including group descriptor and
shared-chat generation fences. Group descriptors are not rewritten. Display-only
last-chat dates and IndexedDB token/prompt caches are not installed; failures
reject instead of upstream's logged/swallowed save errors.

The separate source exports `saveChatDebounced()` and `cancelDebouncedChatSave()`
preserve the one-second trailing chat-save timer. Repeated scheduling replaces
the timer. Its callback reads the latest complete snapshot only for the original
selected owner; explicit conditional saves, pagehide and freeze cancel pending
work. Cancellation does not abort admitted writes. Delayed errors are diagnosed
once without automatic replay. Scheduling requires a bound data-approved realm
before creating a timer; neither export invents a new context alias.

`browser-v44` extends the source `.mes_embed` message-row control under `data`,
`files` and `live-chat` approval. It accepts up to 100 selected files. Text files
retain the bounded UTF-8 conversion and account-file descriptors described below;
image, audio and video files use the source-compatible `utils.saveBase64AsFile`
path and append `extra.media` descriptors `{url,type,title,source:'upload'}`.
Media is sniffed before publication and is limited to 4 MiB per file and 4 MiB
total media bytes per invocation; text retains separate 4 MiB original and
converted totals. Supported media signatures are raster BMP/PNG/JPEG/JFIF/GIF/
TIFF/WebP, WAV/MP3/OGG/FLAC and MP4/WebM. Unsupported binary/document formats
are rejected, not converted or uploaded. Mixed text/media selection still obeys
the shared 100-file limit, but each class retains its own 4 MiB aggregate.

The media bridge maps the source POST `/api/images/upload` body
`{image,format,ch_name,filename}` to `media.upload` with exactly
`{dataBase64,format,subFolder,fileName}`. The operation requires `data` and the
independent default-off `files` approval, accepts canonical base64 up to 4 MiB,
and writes only owned `/user/images` paths with no-follow identity fencing.
The legacy HTTP image route is not exposed. Duplicate request IDs observe a
durable receipt without repeating the mutation. A lost owner, plan or publication
confirmation returns an unknown outcome; inspect the account media before any
new request. The source folder and filename follow upstream filename sanitizing,
then native safe-path checks.

The control awaits `MESSAGE_FILE_EMBEDDED(messageId)` with only the target row
temporarily mutable, displays files/media with keep-scroll semantics, then saves
the complete selected character/group snapshot. Successful publication retires
the realm for fresh review; upload/conflict failures never replay. Stopping or
clearing the chat cancels pending work without deleting uploaded files. The
separate `chats.js.populateFileAttachment(message,inputId='file_form_input')`
export uses the same upload operation and appends caller-owned file/media
descriptors without emitting or saving; frozen transcript rows reject before
upload. Ordinary Generate remains text-only and keeps its separate staged
`extra.files` lifecycle. Upload failures reject rather than being swallowed.
Both entry points reset the pending file form without retry.

`extensions.js.saveMetadataDebounced()` and its context alias use a separate
one-second trailing timer, invoking the current context's `saveMetadata` callback
at firing time. The default binding saves the complete selected snapshot, not
only variables. `extensions.js.cancelDebouncedMetadataSave()` cancels only this
timer; explicit conditional saves do not cancel it. `clearChat`, pagehide and
freeze cancel both pending save timers, never admitted writes. Metadata callbacks
use the same owner checks and diagnostic channel without retry. Automatic
macro-variable CAS flushing remains independent of these timers.

### Source-browser raw resource imports

The `browser-v18` data approval explicitly includes raw character, preset,
Worldbook, global Regex and character-chat imports. Earlier grants, including v14,
require new review. These operations do not infer file/provider permissions or enable
arbitrary upstream persistence.

`importRawChat(name,content)` uses `chat.import` with `{name,content}`. It requires
an explicitly selected character, not a group or inferred speaker, and creates
only a new chat. A trailing `.jsonl` is normalized; unsafe names or existing
targets reject. The current conversation and selection stay unchanged. Input
requires strict UTF-8 JSONL, one metadata header and at most 10000 messages/8 MiB.
Opaque rows, variables and swipes are retained; macros and regex do not run.
Effect-free preparation precedes the final whole-plan/owner/card/storage/target
and generation checks, then exclusive synchronized publication. The durable
result is `{fresh:true,requiresReview:true}`. The source signature is an async
Response, but this managed boundary retires and rejects the old promise before
a Response or successful callback can continue, including under live-chat.

`importRawWorldbook(name,content)` uses `worldbooks.mutate` with
`{method:'import-raw',name,expectedRevision,content}`. The source facade first uses
`worldbooks.inspect` with `{name,format:'revision'}`, returning only `{name,revision}`
without Helper entry projection; explicit null means absence. It parses bounded
4 MiB UTF-8 JSON and imports only `entries`: opaque entry fields survive without
modern/legacy Helper projection, while other top-level fields are discarded.
Native 20000-entry/book validation and full revision/plan fences still apply.
Proven local parse failure returns source `false`; once a mutation is dispatched,
failed or uncertain receipts cannot become a misleading false continuation.
Every actual publication requires fresh review before successful continuation;
the old realm does not reload an editor or emit post-save events. Neither raw
import replays a duplicate, interrupted or uncertain operation.

`importRawPreset(name,content)` uses `presets.mutate` with
`{invocationId,action:'import-raw',name,content}`. It saves bounded 1 MiB native
Chat Completion preset JSON directly, not the Helper `settings/prompts_unused`
projection, and then selects the named preset through the filtered
`OAI_PRESET_CHANGED_BEFORE` lifecycle. Opaque public fields survive in the file;
callback edits affect active settings without rewriting imported public fields.
Parsed JSON `null` uses the source OpenAI fallback `{}`. Replacements retain
write-only private leaves on retained objects. Explicitly omitting a whole
non-credential extension namespace from a supplied `extensions` object deletes
it and its private leaves without rebinding them to another namespace. Omitted
credential-named fields remain write-only; new presets never inherit another
preset's credentials. Connection changes still require consent.
Known pre-publication parsing/validation failures return `false`. Saving and
selection are ordered, not one transaction: failed or uncertain activation after
saving requires inspection, never a misleading `false` or automatic replay.
Successful browser publication retires before caller continuation and requires
fresh approval; the old realm does not execute replacement scripts or pretend
that upstream UI events completed. Native execution uses its existing scope handoff.

`importRawCharacter(name,content)` accepts a genuine Blob/File containing bounded
4 MiB PNG/APNG card bytes, regardless of its MIME type or original filename.
Native execution returns an actual `Response`; the former JSON file-envelope
overload is removed. The browser facade uses `characters.import-raw` with exactly
`{name,dataBase64}`. Its durable result is
`{id,revision,requestedAvatar,response:{status,statusText,headers,body},requiresReview:true,fresh}`.
The response is HTTP 200 JSON `{file_name:id}`, not a projected Helper character.
The helper strips one case-sensitive final `.png` or `.json`; backend basename
derivation is separate. For example, `Ada.v1.png` requests post-import avatar
`Ada.v1.png` but saves destination `Ada.png`. This distinction is retained.

Native preparation pins card/catalog/storage/selection and generation fences
before effects. Raw versioned and opaque card fields are retained, without
Helper projection; native private/reset aliases follow the bounded import path.
Existing browser-private leaves remain write-only and new credential inputs
reject. Publication is ordered: Risu sprites, replacement-or-create PNG, a
pristine explicitly selected nongroup conversation's greeting, then the
source-gated embedded Worldbook. Existing sprite basenames are not overwritten;
extracted Risu arrays are removed only from the prepared saved card. The embedded
book gate uses the pre-import source character's linked existing book, but saves
the imported book under its own name, retaining the native converted book data.
Only the selected requested avatar can refresh its empty or one-assistant,
untainted greeting; alternate greetings and staged macro/regex effects use the
shared native runtime. No chat is implicitly selected and imported scripts do
not gain execution authority.

These ordered effects are not one transaction. Any attempted/partial
publication followed by failure is `unknown`, requiring inspection rather than
a fake HTTP failure, `false` or replay. Browser success and uncertainty retire
the old realm before source continuation, including under live-chat, and require
fresh approval. Native lifecycle notifications are not proof of browser DOM
rendering; the old browser does not reload editors or execute imported scripts.

`importRawTavernRegex(name,content)` retains a synchronous boolean. Missing
`findRegex` returns false; malformed JSON throws. A valid rule receives a fresh
UUID and the supplied `scriptName`, retaining opaque raw fields. `true` accepts a
local draft, not a successful persisted receipt. Same-turn imports coalesce into
one ordered `regex.import-raw` operation with `{expectedRevision,scripts}`;
`regex.snapshot` supplies the global revision without exposing opaque stored
fields. A subsequent bridge call first drains that pending import.

Native preparation enforces the existing 512-rule/1 MiB schema and rechecks the
owner, reviewed plan and global revision before writing. Existing private leaves,
enabled state and character/preset scope grants remain unchanged; imported
credential values reject. Fresh success returns
`{fresh:true,requiresReview:true,revision,ids}`. Duplicates only observe their
permanent receipt. Failed/uncertain publication is never automatically replayed.
Publication retires the realm before unmanaged source refresh or `CHAT_CHANGED`;
the synchronous boolean does not promise a completed upstream editor lifecycle.

### Source-browser scoped Regex edits

`getTavernRegexes(option?)` keeps its synchronous detached source projection.
Modern `type` selects `global`, `character` (`name` defaults to `current`) or
`preset` (`name` defaults to `in_use`). Deprecated `scope` selects `all`,
`global` or `character`, with `enable_state` filtering on reads. Named character
lookup follows the source name/avatar order; a missing character read can select
the source last-card fallback, while a modern replacement rejects that target.
Missing named presets read empty and replacement is a no-op; no preset is created.

`regex.inspect` takes `{option?}` and returns `{revision,regexes}` without writes
or realm retirement. `regexes` exposes source fields only, never opaque stored
credential leaves. `regex.replace` takes `{option?,expectedRevision,regexes}`.
The revision binds the options, selected identities and all resolved resource
versions, not just the public projection. `replaceTavernRegexes` and
`updateTavernRegexesWith` inspect before committing; an asynchronous updater runs
once, keeps its exact source result, and cannot overwrite edits made while it
awaited. Options are captured before awaiting. Empty script names receive the
source `未命名-${id}` name and source conversion resets find-macro substitution.
Legacy writes partition global and character rules without granting either scope.

New `browser-v18` account-data approval explicitly covers global, character and
preset rule edits; neither file nor provider authority is required or inferred.
Preparation validates before publication and rechecks owner, selection, revisions
and the reviewed plan. Native settings, card/preset private fields and execution
scope grants remain protected. Fresh success returns
`{fresh:true,requiresReview:true}` and retires the old realm, including no-op
replacements. Duplicate mutation receipts are observation only. Multi-resource
publication is ordered, not transactional; a late publication or acknowledgement
failure is unknown and never automatically replayed. Native persistence is not
an upstream editor reload or unmanaged `CHAT_CHANGED` continuation.

### Source-browser raw Regex saves

Newly reviewed `browser-v63` data realms bind source engine
`saveScriptsByType(scripts,scriptType):Promise<void>`. `SCRIPT_TYPES.GLOBAL` (`0`)
replaces global rules; `SCOPED` (`1`) replaces the selected character's rules;
`PRESET` (`2`) calls the selected PresetManager's `writePresetExtensionField`
for `regex_scripts`, updating active and named extension data through the
existing skip-update lifecycle. It does not select a preset or synthesize
selection events. Unknown types retain the source warning/no-write result.

For global/character targets, `regex.source.inspect` takes exactly
`{type:"global"|"character"}` and returns `{revision}` without publishing or
exposing raw stored values. `regex.source.save` takes exactly
`{type,expectedRevision,scripts}`. The revision binds the target and approved
selection; no missing-character catalog fallback is writable. Scripts are raw
ST camelCase JSON, not Helper `TavernRegex` objects: names, IDs, placement `0`,
`substituteRegex` and bounded public opaque fields remain unchanged. No fresh
ID or empty-name normalization is applied. Empty arrays clear the target.

Capture occurs before awaiting inspection. Dense descriptor-only JSON,
native script fields, 512-rule/1 MiB limits and credential rejection are checked
before effects. Preparation rechecks ownership, target revisions, selection and
the reviewed plan immediately before publication. Other document fields and
existing execution-scope grants remain native; saving cannot enable Regex or
grant a character/preset scope. Fresh success is
`{fresh:true,requiresReview:true}`. Success and uncertain effects retire the old
realm even with live-chat; duplicate receipts never dispatch and a lost reply
must be inspected rather than replayed. Independent source allow functions and
the nonbrowser source save lifecycle remain unavailable.

### Source-browser Regex scope revocation

Newly reviewed `browser-v64` data realms bind synchronous
`disallowScopedScripts(character):void` and
`disallowPresetScripts(apiId,presetName):void`. Missing identities, missing lists
and absent memberships are no-ops. Existing membership is removed immediately
from detached permission reads and allowed-only rule evaluation, then persisted
through the managed barrier before another native operation can proceed. Only
the first matching entry is removed, as in source; unrelated grants and rule
data remain untouched. Neither function enables Regex or grants authority.

`regex.source.revoke` takes exactly `{expectedRevision,target}`. The revision is
the admitted `regex.snapshot` revision. Target is exactly
`{type:"character",avatar}` or `{type:"preset",apiId,presetName}`. It removes
authority only, without requiring the target card or preset to exist. All
identities are bounded strings; accessors are rejected without execution.
Revision, ownership, selection and the reviewed plan are rechecked before
publication. Latest unrelated/private account settings are preserved.

A fresh durable result is exactly `{fresh:true,requiresReview:true}` for an
actual removal, or `{fresh:true,requiresReview:false}` for a native no-op. Actual
changes retire the old realm even with live-chat. Duplicate/pending receipts
never authorize execution; failed or uncertain effects require inspection, not
replay. Browser `allowScopedScripts`/`allowPresetScripts` and all nonbrowser
source permission mutations remain unavailable: data approval cannot confer new
execution authority.




### Source-browser legacy single-message writes

The deprecated `setChatMessage(fieldValues,messageId,options?)` uses
`chat.set-legacy`, with the exact envelope `{fieldValues,messageId,options?}`.
`fieldValues` accepts the source string shorthand or a plain object with optional
`message` text and `data` object; other bounded JSON properties are ignored.
`messageId` is an integer and supports negative indexes. `options.swipe_id` is
`current` by default or a nonnegative integer. `options.refresh` accepts `none`,
`display_current`, `display_and_render_current` or `all`, defaulting to
`display_and_render_current`. It needs explicit `data` consent and a selected
character or attached group chat, not file or generation authority.

This is not a batch-edit translation. Missing text falls back to the addressed
swipe and then the stored message. Text runs once through the native macro worker,
without edit/storage regex. An explicit future swipe adds empty text and data
slots; `refresh:none` edits that alternate without selecting it or replacing the
currently displayed text. Other refresh modes select it. Existing no-swipe rows
and an explicit swipe zero retain their source shape; opaque fields, reasoning
and existing swipe information are preserved. A missing message is a no-write
no-op and does not evaluate macros.

Preparation does not publish variable effects. Local macro metadata and the
edited row share one atomic JSONL publication; the complete 8 MiB serialized
output is preflighted before any global effects. Headerless groups gain a header
only when local macro effects require one. Owner, whole plan, full transcript,
group/shared-chat admissions, Persona and global variable revisions fence the
save. Global settings effects can precede a later failed transcript write; such
partial outcomes remain unknown and must be inspected, never replayed.

Durable results use `{fresh:true,requiresReview:boolean}`. An existing target is
saved even when its text is unchanged. Every publication retires the old realm
before successful caller continuation or rendering, including `refresh:none`
and live-chat approval. Only a no-publication no-op resolves void in the current
realm. Duplicate, lost and uncertain receipts never grant another execution.
General upstream chat saving and stale post-edit events remain unbound.

### Source-browser modern Worldbook writes

With `data` approval, the browser binds `getWorldbook`, `createWorldbook`,
`createOrReplaceWorldbook`, `replaceWorldbook`, `deleteWorldbook`,
`updateWorldbookWith`, `createWorldbookEntries` and `deleteWorldbookEntries`.
These are account-scoped; no selected conversation, `files` or `generation`
permission is implied or required. Earlier approvals, including v10, require
explicit review of the `browser-v18` plan and its Worldbook write consent.
Legacy `createLorebook(name)` creates an empty book and `deleteLorebook(name)`
deletes one through the same managed operations. Existing creation and absent
deletion return false without writes. Actual publication retires the realm and
requires fresh review; it cannot resume old source callbacks.

`worldbooks.inspect` takes `{name}` and returns `{name,revision,entries}` in the
normal receipt result. A genuinely absent book has `revision:null` and empty
entries; unsafe, corrupt or oversized storage fails visibly. Entries use native
source conversion and `displayIndex` sorting. RegExp values in primary/secondary
strategy key arrays cross the wire as `{source,flags}` and are reconstructed in
the source realm; string keys remain strings.

The optional inspection `format:"legacy"` uses native Lorebook projection and
stored UID enumeration order instead of modern display sorting. Keywords remain
raw strings, and the browser reconstructs the shared `key`/`keys` and
`filter`/`filters` aliases. `getLorebookEntries(name,{filter})` retains source
array-subset, string-substring and strict-scalar filtering without writes.

`worldbooks.mutate` takes `{method,name,expectedRevision,entries?}`. `method` is
`create`, `upsert`, `replace`, `replace-legacy` or `delete`; `expectedRevision` is
required, including explicit null for absence. Non-delete methods require
`entries`; `replace-legacy` takes partial legacy fields and all others modern
source-shaped fields. Delete omits entries. Source RegExp keyword inputs become intrinsic `/source/flags`
strings before native conversion. No callback crosses the bridge: async updaters
and entry predicates run once in the admitted browser after inspection, retaining
the inspected revision across awaits. Concurrent mutations are rejected.
`replaceLorebookEntries`, `updateLorebookEntriesWith`, `setLorebookEntries`,
`createLorebookEntries`/`createLorebookEntry` and
`deleteLorebookEntries`/`deleteLorebookEntry` use `replace-legacy` against an
existing inspected book. Legacy UID allocation, explicit display indexes,
array-index merges, defaults and lossy projection remain source behavior.
Every legacy replacement publishes, including deletion of no matching UID;
the old realm retires before composite return values or post-save callbacks.

Durable admission precedes effect-free preparation. Owner, complete plan and book
revision are checked again before synchronous atomic publication. Creation saves
the complete book once, not an empty book followed by another write. Native
4 MiB/book, 20000-entry and 512-book limits and no-follow storage checks remain.
Deletion checks native references and never silently removes bindings.

Fresh mutation success is `{fresh:true,requiresReview:boolean,value?:boolean}`.
Create/upsert/delete have their source boolean value; both replacement methods have no value.
Creating an existing book or deleting an absent book is a no-publication false
no-op. Actual publication always retires the old realm before source callbacks,
including live-chat approval. Repeated, lost or uncertain receipts never grant
replay. `render` accepts source `debounced`/`immediate` options, but no stale native
editor is rendered; new source code runs only after another explicit review.

This does not bind legacy low-level ST `saveWorldInfo`/`createNewWorldInfo`/
`deleteWorldInfo`, scanner execution, or uninterrupted upstream post-write
events. Bindings use the separate operations below.

### Source-browser Worldbook bindings

The `browser-v18` plan binds modern `rebindGlobalWorldbooks`,
`rebindCharWorldbooks`, `rebindChatWorldbook` and `getOrCreateChatWorldbook`
with explicit `data` approval. Earlier approvals, including v10, do not grant
this authority. Global, character and chat binding getters remain synchronous
reads of the admitted source snapshot; they do not become promises. The managed
chat getter returns null for an absent or uncatalogued book without attempting
the source's implicit metadata cleanup. No selected chat still rejects.
Only `current` may be edited for character or chat bindings. Global bindings
need no target; character writes need the explicitly selected character but no
chat, never an inferred group member. Chat bindings support the selected character
or attached group conversation, with the native shared-chat admission fence.
Legacy `setCurrentCharLorebooks(bindings)`, `setChatLorebook(name|null)` and
`getOrCreateChatLorebook(name?)` use the same current-target operations.
`getChatLorebook()` shares the synchronous, non-writing managed chat getter;
missing/dangling books return null and a missing chat rejects. Falsy legacy
get-or-create names retain the source default naming behavior.

`worldbooks.bindings.inspect` takes `{scope}` (`global`, `character` or `chat`)
and returns `{scope,revision,value}`. Values are a string array for global,
`{primary,additional}` for character, and a string or null for chat. The opaque
revision covers all affected document snapshots and selection, not merely the
binding value. Inspection never silently clears a stale stored binding.

`worldbooks.bindings.mutate` takes `{scope,method,expectedRevision,value?,name?}`
as one of four strict shapes:

- Global `bind`: `value:string[]`.
- Character `bind`: `value:{primary?:string|null,additional?:string[]}`;
  omitted fields remain unchanged.
- Chat `bind`: `value:string|null`; null clears the binding.
- Chat `getOrCreate`: optional `name`, with no `value`. A valid existing binding
  returns its name without creating or saving anything. Otherwise a supplied
  existing name conflicts; the default is `Chat Book ${chatId}`, non-alphanumeric
  characters replaced with underscores, consecutive underscores collapsed and
  the result truncated to 64 characters.

All shapes require the inspected revision. Referenced books use bounded native
no-follow validation. Global edits retain unrelated settings and budget controls;
character edits retain opaque card fields and source first-match
additional-binding rows. Removing an existing primary also removes its embedded
`character_book`. Chat writes retain unrelated metadata and every transcript row.
Book creation and chat binding, or primary-card and additional-settings edits,
are fully preflighted before the first publication. These are ordered writes,
not a multi-file transaction: failure after a possible publication is `unknown`,
retains inspectable partial state, and never rolls back or retries automatically.

Fresh mutation success is `{fresh:true,requiresReview:boolean}`; only
`getOrCreate` also includes `value:string`. Unchanged bindings and an already
bound chat book retain the realm. Actual publication always retires it, including
live-chat approval, before old-source callbacks, UI or successful return values
can continue. Duplicate receipts are observation only. This does not enable
private legacy Lorebook imports or arbitrary ST settings/metadata saves.

### Source-browser Lorebook settings

The managed `getLorebookSettings()` remains synchronous and returns a detached
source-format snapshot initialized before the installed package executes.
`setLorebookSettings(patch)` is an asynchronous managed write: callers must await
it. Both require account-data approval, without a selected chat, files or generation.
Missing scan depth, include-names and insertion strategy read as `2`, `true` and
`character_first`. Reapplying those defaults does not create missing controls.
Minimum activations and a maximum recursion limit are mutually exclusive;
when both change, the minimum-activations control runs first.
This is not authority to call upstream settings saves or simulate input/change UI.

`worldbooks.settings.inspect` takes `{}` and returns `{revision,value}`. The
revision fences the complete saved settings file and all referenced global and
additional-character books. `worldbooks.settings.mutate` takes
`{expectedRevision,patch}` and returns `{fresh:true,requiresReview:boolean}`.
Supported edits are `selected_global_lorebooks`, `scan_depth`, `min_activations`,
`max_depth`, `max_recursion_steps`, `insertion_strategy` (`evenly`,
`character_first`, `global_first`), `include_names`, `recursive`, `case_sensitive`,
`match_whole_words`, `use_group_scoring`, `context_percentage`, `budget_cap` and
`overflow_alert`, within native validation limits. Budget numbers must be finite
in `0..Number.MAX_SAFE_INTEGER`; fractions are retained. The percentage and optional
cap control real model-token-counted World Info activation; cap `0` disables the
additional token cap. Overflow alerts become preparation diagnostics, not a browser
toast. This does not enable prompt/history token-budget trimming.
Undefined and bounded unknown fields are ignored. Unchanged scalars are no-ops;
an explicitly supplied global selection array retains the source setter's write
semantics even when its contents match.

Publication retains unrelated provider/extension settings, opaque World Info
fields and duplicate character-binding rows. Only supplied settings change. Selected
books must validate as bounded no-follow native files; unsafe or missing saved
references fail inspection rather than disappearing. Owner, explicit selection,
whole source plan and revisions are rechecked before publication. A real write
retires the old realm even under live-chat approval, before successful callbacks
or subsequent UI work; no-publication no-ops resolve without a value and retain
the realm. Duplicate or uncertain receipts never authorize replay.

### Source-browser Slash

The installed Helper's original `triggerSlash` export calls the browser binding
of `executeSlashCommandsWithOptions`; it is not replaced with a native imitation
of the Helper wrapper. `data` approval is required in addition to browser startup
permissions. The native per-invocation STScript registry overlays the exact
browser parser command snapshot. Actual command and event callbacks run only in
the admitted realm, including aliases, named arguments and source error handling.
This does not grant unimplemented native commands or managed-provider authority.

Source-browser `appendMediaToMessage()` renders image/video/audio attachments and
file metadata into real `.mes_media_wrapper`/`.mes_file_wrapper` nodes. It retains
source list/gallery selection, titles, file sizes, inline-text visibility, loading
errors, playback state and none/keep/adjust scrolling. It returns `undefined`;
attachment publication follows source's bounded 200 ms loading wait. Superseded
renders, cleared rows and disposed realms cannot publish late DOM or resume playback.
Initial rendering, append, swipe and redraw use detached migration projections for
frozen canonical messages; direct migration helpers do not make snapshots mutable.
Loaded image clicks and image/video enlargement buttons open the real source
DISPLAY popup over the authorized projection. Images toggle zoom; videos have
native controls/autoplay. Titles remain literal code text with the existing copy
control. Escape, Cancel and backdrop close the popup; replacement, removal or
realm disposal also stop expanded playback and release the media source. Opening
a popup neither rereads the native file nor mutates attachment metadata.

Gallery arrows on admitted, persisted source message rows perform real selection
writes through the private durable `media.navigate` operation; detached display-only
rows do not acquire transcript authority. With `data` approval, clicking a gallery
arrow captures the current index and retained media array, then awaits the local
source `IMAGE_SWIPED({message,element,direction})` listeners. `element` is the actual
jQuery message row; `message` is a detached, mutable complete raw row, not the frozen
canonical snapshot. The next index uses the captured index and the retained array's
post-listener length: left wraps at zero, and right advances or wraps. Listener
changes to opaque message/attachment metadata are preserved, not silently projected
away. A retained array of one item causes no native write and retains approval.
Source `.mes_img.fa-fade` or `.mes_video.fa-fade` animation state blocks arrows
before listeners or native saves; removing that state permits ordinary navigation.

Native persistence validates the complete bounded candidate and selected index,
then atomically replaces only the admitted row behind ownership, active/unresolved
generation, whole-transcript comparison and group/shared-chat/headerless fences.
Redraw, row replacement, disposal or concurrent changes reject stale work before
publication; failed or uncertain durable invocations are never automatically
replayed. A changed row retires the old realm and requires inspecting and approving
fresh source/browser context before the saved selection renders again. This is
gallery navigation, not general attachment upload/link/delete, captioning or SD
generation support, and it grants no provider or extra filesystem access.

The source display switches are also persistent: `.mes_media_list` (**Show gallery**)
selects `gallery`, and `.mes_media_gallery` (**Show list**) selects `list`. With
`data` approval, the private durable `media.display` operation takes exactly
`{invocationId,messageId,display}`: a UUID, a nonnegative safe integer for the
admitted message, and `display:'gallery'|'list'`. Its completed receipt contains
the exact target display string, not a replacement message. Native persistence
initializes missing/nonobject `extra` and changes only that raw row's
`extra.media_display`; media arrays/indexes, opaque fields, other physical rows,
settings and files remain unchanged. No source event is emitted. The same owner,
generation, transcript-CAS, group/shared/headerless and durable no-replay fences
apply. Changed state returns `requiresReview:true`, destroys the old realm and
requires explicit inspection/approval before the saved layout renders; an
unchanged row may return without a save or fresh review. This does not grant
general attachment mutation or generation authority.

Approved data-enabled source browsers can import `getFileAttachment(url)` from
`/scripts/chats.js`. It shares the bounded text reader used by View contents,
returns literal UTF-8 text (including a valid empty string), and reports download
failures with the source error toast and `undefined`, not fabricated content.
Browser-owned reads use GET/force-cache but omit credentials and reject redirects;
account paths use `files.readText`, never upstream static routes. Pending reads
are fenced by redraw/disposal; retired reads cannot publish a late error toast.
The function remains callable after redraw. Without browser data approval the
module rejects explicitly; it does not gain file access from import alone.
`appendFileContent(message, messageText)` in the same approved module prepends
the source `extra.files` texts in order, preferring truthy inline text and using
the same reader otherwise. Nonempty texts are joined with two newlines, followed
by two more newlines even when every listed file is empty or failed. The helper
clears nonnegative stale `extra.fileLength` and records the new prefix's UTF-16
length on the caller-owned message. It does not mutate frozen native snapshots,
format/evaluate text, or persist a transcript. Redraw/disposal during an awaited
read rejects before another file read or late prefix metadata publication.

The approved `/scripts/chats.js` module also exposes `encodeStyleTags`,
`decodeStyleTags(text, {prefix})`, `getCurrentEntityId` and
`isExternalMediaAllowed`. Style encoding/decoding shares the message formatter's
source CSS parser: custom class names, nested rules, import removal and escaped
closing HTML tags follow the same rules. The default selector prefix is
`.mes_text `; an explicitly supplied options object retains source semantics.
Entity lookup uses the inspected group ID or character avatar, and external
media preference applies allowed override before forbidden override before the
global setting. CSS parse failures return `CSS ERROR: …`. These helpers do not
render, fetch media, evaluate macros, persist settings or grant URL access;
decoding is not a replacement for sanitizing message HTML.
`hasPendingFileAttachment()` reads the current owning document's
`#file_form_input` `FileList` on every call. Missing/non-input elements return
false; an actual input reports whether its file list is nonempty. The query
does not read file contents, upload, submit, persist a draft or grant file access.
Retired realms reject before inspecting the document. This does not advertise
a native attachment picker or upload lifecycle.

`formatCreatorNotes(text, avatarId)` uses source macro substitution, the shared
Showdown converter and supported DOMPurify before decoding embedded styles.
CSS defaults to `#creator_notes_spoiler `; an avatar whose real account setting
`AllowGlobalStyles-${avatarId}` stringifies to `true` permits unscoped CSS.
An omitted avatar always remains scoped. Media filtering still follows the
admitted current entity, not the notes avatar. `display.snapshot` projects only
the enabled avatar IDs in `powerUser.creatorNotesGlobalStyleAvatars`, never the
account-storage document or its other values. Invalid stored account storage
fails visibly. The formatter does not grant account-storage editing or media
access; macro evaluation keeps the existing approved macro-runtime boundaries.


`media.read` takes `{url}` and requires the current owner's `data` approval. It
returns `{url,dataUrl,mimeType,byteLength}` for bounded regular account media under
`/user/images/` (nested paths) or `/user/files/` (flat filenames), with an optional
leading slash, never an arbitrary path, remote fetch or provider credential.
Each read checks directory/file identities and no-follow storage. Files are
bounded to 8 MiB; raster images also use the source image validator's 4 MiB bound.
Unsupported/non-media bytes reject.
A missing local file returns `status: "done"` with `error.code: "not_found"`
instead of media bytes. The attachment shows an error without stopping the realm.
Browser data/blob and explicitly network-approved HTTP(S) URLs stay browser-owned.
The file View contents button opens the source TEXT popup with wide/large layout,
literal `.file_modal pre code.txt` text and the existing copy control. Truthy
inline attachment text wins; empty inline text reads the attachment URL. Native
`files.readText` requires the live owner's `data` approval, takes only `{url}` and
returns `{url,text,byteLength}` for a flat `/user/files/` filename (leading slash
optional). The same no-follow stable-snapshot and 8 MiB file bounds apply. UTF-8
decoding removes a leading BOM and replaces malformed sequences; HTML/NUL remain
inert text, never markup. Browser-owned URLs are fetched without credentials or
redirects and capped at 8 MiB. Errors are reported, not converted to fake contents.
Replacement, removal and realm disposal fence late reads and close open viewers.
These reads do not themselves grant file deletion or transcript changes. Persisted
gallery selection uses the separately fenced mutation described above.

Named resource operations use these inner arguments:

- `slash.start`: `{invocationId,command,commands,parserFlags?,source?,initialScope?,handleParserErrors?,handleExecutionErrors?,controllerState?}`;
  `commands` contains bounded command metadata and owner-local callback IDs, never
  executable JavaScript. Admission is durable before execution; a duplicate ID
  observes rather than executes, and a changed payload conflicts.
  `source` is an execution label, not a command origin, script body, debugger or
  authority. It accepts strings up to 4096 UTF-16 code units without NUL, `null`,
  or tagged `undefined`; absent uses the source API's `null` default. It is part
  of the immutable admission fingerprint. Literal bodies inherit the label
  recursively. Closure graphs carry `source` through copies and later member
  calls; setting a copy's label retags its shared literal body but not the original
  closure's own label. Empty strings, null and undefined remain distinct.
  Optional `initialScope:{root,revision,scopes,closures}` captures a caller-owned
  scope graph before admission. `revision` must be zero, `root` names a supplied
  scope, and `closures` must be empty. Only fresh `browser:` scope handles and
  portable data are accepted; native function/closure capabilities are not moved
  between root invocations. Existing graph size, parent-depth and codec limits
  apply. The initial graph is part of the immutable admission fingerprint. Native
  parsing attaches this scope as the parsed root's parent; local declarations
  remain local, while assignments to existing caller/ancestor variables update
  the returned graph. Own and inherited pipe values remain distinct.
  Optional `controllerState:{paused,reason}` requires a boolean and bounded text
  (at most 4096 UTF-16 code units, no NUL). Initial pause is applied before the
  first native command, not as a later control request. It is part of the immutable
  admission fingerprint; changing it under the same ID conflicts. A source
  whitespace-only pipeline is valid. Browser executor falsy inputs (including
  empty text, null, undefined, false, zero and NaN) return `null` without admission;
  this does not relax the HTTP command-string contract. Null browser options use
  source defaults, including on the chat-input entry point.
- `slash.poll`: `{invocationId,taskId?}`. Results are `pending`, `callback`, `done`
  or `error`; callbacks include the native scope/closure graph and its revision.
  Root observations may additionally contain `progress:{sequence,done,total}`:
  one bounded latest native-progress snapshot per invocation, not an event queue.
  `sequence` is a positive safe integer increasing with native progress callbacks;
  `done` and `total` are finite nonnegative numbers. Repeated observations retain
  the same sequence until another callback; several callbacks may coalesce before
  a poll. Pending, callback, done and error observations can all carry it, including
  the final root snapshot. Literal named/unnamed closure bodies count recursively,
  even unexecuted branches, and their execution relays offsets into the active root.
  Raw `done` can repeat, decrease or exceed `total` with source calls/break offsets;
  it is not an exactly-once effect count. Nested `taskId` observations never carry
  root progress; separately admitted calls and later retained-closure execution
  do not update it. Cancellation fences also suppress parent progress reported by
  the source executor after an inner body aborts. Progress is observation-only:
  it never runs commands, acknowledges callbacks, resumes work, rewrites durable
  terminal receipts or survives reconstruction as replayable data.
  Native diagnostic callbacks deliver bounded, credential-redacted text to the
  source realm's console before execution continues. Handled browser Slash errors
  additionally carry `diagnostic:{type:"parser"|"execution",line?,column?,hint?}`
  on `kind:"diagnostic"` callbacks. Positions are paired finite nonnegative numbers;
  message plus hint share the 65536-byte UTF-8 diagnostic bound, without NUL.
  The owner acknowledges only after real presentation succeeds. Duplicate polls
  never repeat the toast; failed UI, cancellation or lost ACK cannot grant success.
  Under `browser-v185`, indexed QuickReply scripts and commands from expanded text
  request `kind:"chat-input"` with `action:"begin"` before execution. False skips
  execution when busy. True binds source pause/stop to the enclosing invocation
  until `end` (true receipt) or terminal cleanup. Only promoted commands use
  `clear`, which empties the captured draft and dispatches a bubbling input event
  before acknowledging `{written:true}`. A busy source ignores ordinary send
  clicks, retaining the draft. Named scripts do not claim chat input.
  QuickReply input callbacks use `kind:"composer"`, a per-operation `composerId`
  and `action:"open"|"read"|"substitute"|"write"|"clear"|"send"`. Open captures the approved source realm's
  actual `#send_textarea` and acknowledges `{opened:true}`; read returns its
  literal draft. Substitute takes a template (up to 131073 UTF-16 code units with
  an injected draft) and returns the source `substituteParams` result (up to 65536,
  no NUL) after variable commits. Changing the draft prevents a later write, not
  rollback of earlier commits. Write takes bounded `text` and optional boolean `focus`, and
  acknowledges `{written:true}` only after the write and requested focus succeed.
  These callbacks never address the native client's composer. Send exists only
  with independent `send`, `data` and `generation` approval; it carries exact
  literal `text` and uses the parent-only prepare/consent/admit flow above. The
  source verifies the captured textarea identity/value and rejects pending
  attachments. `{sent:false}` is a non-send acknowledgement; `{sent:true,requestId}`
  is accepted only against an actual canonical server admission, never as consent.
  Replacement, removal, disabled/read-only inputs, cancellation and realm disposal
  fence later operations. Duplicate callback observations never repeat a write.
  Browser focus policy still applies; a fresh source UI gesture may be required.
  Failed focus rejects the receipt even if macros or the literal draft write
  already took effect. Those effects are neither rolled back nor replayed.
- `slash.ack`: `{invocationId,callbackId,revision,scopes,closures,result?,error?,settingsToUpdate?}`.
  Tagged graph values preserve undefined, non-finite numbers and closure identity.
  Duplicate acknowledgements cannot execute another callback.
  Event acknowledgements put the mutated argument array in `result`; only
  known public non-connection preset fields may be added, edited or removed.
  Preset-before acknowledgements additionally carry their live public control
  table, including when a listener fails; table mutations survive that failure,
  but the failed selection does not activate.
- `slash.call`: `{invocationId,callId,method,target,args,revision,scopes,closures,settingsToUpdate?}`
  for `closure.execute`, `closure.substituteParams`, `executeSubcommand` or the
  narrowly registered `preset.save` capability. The last is bound to its pending
  preset-before callback and closes on acknowledgement/cancellation; no arbitrary
  native function RPC is available. Provider URLs, headers, keys and connection
  fields remain in the trusted parent.
  `preset.save` captures the public control table synchronously with its settings
  arguments, before waiting for admission; other methods cannot supply that table.
  Scope reads/writes remain synchronous in the browser; closure execution remains
  asynchronous. Graph revisions reject stale overwrites and concurrent branches.
  After successful root completion, a retained closure can receive a fresh
  `closure.execute` admission with a new `callId`, its captured scope and a new
  bounded execution budget. This does not rerun or replace the root receipt.
  Repeated calls observe their own immutable receipts; cancelled, uncertain,
  retired or disposed owners cannot execute retained closures. Other callback
  capabilities do not reopen, and retained execution shares existing task/byte
  limits and live exact-plan checks.
  A callback ACK waits for member calls started by that callback, including an
  asynchronous click closure whose toast has already been dismissed. Nested
  callbacks drain only their own calls, without waiting on their parent task.
- `slash.control`: `{invocationId,sequence,action,reason}` pauses or continues the
  invocation's native Slash controller; `action` is `pause` or `continue`, and
  `reason` is a string of at most 4096 UTF-16 code units. Positive integer sequences
  start at 1 and are bounded to 10000 per invocation. The exact most recent request
  is observation only; conflicting, stale or skipped sequences fail without changing
  controller state. Responses contain `{sequence,paused}`. The current live,
  data-approved owner and an unsettled invocation are required.
  Source callback `_abortController.pause()` and `.continue()` synchronously update
  their signal and dispatch their corresponding source events. Their single-attempt
  control requests are ordered, and callback acknowledgements and nested calls drain
  that queue before native execution continues. A lost or malformed control receipt
  cancels the invocation rather than retrying. Pause prevents later commands; it
  does not undo prior writes, interrupt an in-flight provider, extend execution
  deadlines or replace cancellation. Retired or disposed controllers cannot resume.
  Caller-owned source controllers passed to `executeSlashCommandsWithOptions`
  retain their identity in callbacks. Their real `pause`/`continue` events feed
  the same ordered transport; state changed before dispatch is captured by
  `controllerState`. Listeners are removed on completion, abort and disposal.
  Live transitions do not roll back commands already dispatched before receipt.
  Browser imports expose `/scripts/slash-commands/AbstractEventTarget.js` and
  `/scripts/slash-commands/SlashCommandAbortController.js` (controller and signal).
  Callback controllers inherit the public source controller, whose initial
  signal reason is null. Source listener-array semantics apply in both runtimes:
  duplicates are retained, options including `once` are ignored, removal deletes
  only the first match, dispatch returns true even for a prevented event, and
  listener exceptions propagate synchronously. This is not DOM EventTarget
  dispatch. Managed controllers still reject use after their invocation ends.
- `slash.cancel`: `{invocationId}`. Cancellation fences later commands and late
  callbacks without undoing earlier persisted effects. Disposal cancels the owner.

Source macro effects flush before native execution and callback acknowledgement;
callbacks and completed executions refresh native variable snapshots in place.
Plain global/chat variable writes may retain the exact code/HTML approval through
the existing serialized CAS path. Any native transcript or other write that
changes that approved state returns `requiresReview:true`, stops subsequent
commands and destroys the realm before renewed inspection. Earlier command
effects may already be saved; inspect them instead of replaying the pipeline.
Lost or interrupted invocations are never automatically resumed after restart.
An unconfirmed final ledger write returns `unknown` and fences further actions;
the client destroys the realm, because earlier effects may already be saved.
Only the matching live owner identity can observe that retained compact unknown
receipt after its authorization is fenced. New starts, calls and acknowledgements
remain rejected, including duplicate starts and reconstructed services.
The service permits four active invocations and 128 retained invocation records
per realm. Each invocation has at most 128 tasks and 512 callbacks, with at most
16 pending callbacks and 512 combined scope/closure/break-controller handles. Inputs
and replies are limited to 2 MiB each, with a 32 MiB retained-byte budget.

The source `executeSlashCommandsWithOptions` and positional `executeSlashCommands`
bindings deliver `options.onProgress(done,total)` only for a newly observed root
sequence, after validating the safe sequence and finite nonnegative counters.
This is bounded coalesced delivery, not a promise to deliver every native callback.
Progress polling grants no additional execution, write or generation authority.

`executeSlashCommandsOnChatInput(text, options)` owns one source chat-input run
at a time; a reentrant call returns `null` without admitting another invocation.
It uses the approved realm's actual `#send_textarea` and `#form_sheld`, not the
native client's composer. `clearChatInput:true` clears that input and dispatches
a bubbling `input` event. The source script controls activate for that run:
pause/resume uses the sequenced native controller and stop cancels its invocation.
The textarea's `--prog` advances monotonically from root progress; completion
publishes source `script_success`, `script_error` or `script_aborted` status and
releases control ownership, with delayed progress/status cleanup. Errors return
the source-shaped result flags and error message rather than an invented success;
abort/error status follows the result and owned controller. Replacement or realm
disposal fences late controls and progress, without replaying the script or
undoing earlier effects. This lifecycle is separate from provider generation.
The source `SlashCommandScope` module constructs caller-owned scopes for the
generic and chat-input executors. Variables, macros, parent links and own versus
inherited pipes use the existing native graph, retaining browser object identity
on replies. Completed data-only scopes can be reused sequentially. Concurrent
sharing, parent cycles, nonportable values and moving native closures/functions
between root invocations reject rather than overwrite a newer scope. A local
mutation racing an in-flight native graph still cancels that invocation; there
is no automatic replay. Execution labels retain the separate `source` contract
above. Native callback scope/closure graphs keep their existing managed lifetime.
Under `browser-v201`, indexed scope writes preserve source conversions: JSON
`null` remains null for object/dict/dictionary, a non-string type leaves the value
unchanged, and source closures retain their identity regardless of the requested
type. These local conversions do not execute a closure or authorize a mutation.
The `SlashCommandBreakController.js` module supplies Source's mutable `isBreak`
flag and synchronous `break()`. Closure bindings, `getCopy()` and scope values
retain one shared controller object through nested native calls. Native `/break`
sets that object; subsequent bound closures skip their commands until the caller
explicitly resets `isBreak = false`. Unbinding one closure does not detach its
copies or siblings. Graphs carry `breakControllers:[{id,isBreak}]`, value references
use `{__browserSlash:"breakController",id}`, and each closure's `breakController`
is a retained controller ID or `null` to unbind. Omitted incoming fields leave
retained bindings/state unchanged. Full snapshots include both. These handles
share the existing bounded graph budget and CAS: racing local changes cancel,
and observation or duplicate receipts never execute commands again.
The source `ButtonUi` module renders caller-supplied visible QuickReply links in
the owning source form or popout. It requires browser account-data approval but
does not load account QuickReply settings or grant sends. With `browser-v69`,
rendering is bound to the original document/root/parent and active owner;
pagehide/freeze removes views and cancels drag/resize. Retained mode controls
cannot reopen or save a hidden/replaced view. Rendering after owner loss rejects
before invoking caller renderers. Caller-provided reply handlers remain caller
code and use the separate execution and consent boundaries.
With `browser-v70`, QuickReply ContextMenu/SubMenu and menu-item DOM interactions
share that owner lifetime. Hidden nodes cannot invoke callbacks or expand;
pagehide/freeze retires active and retained menu objects and deferred placement.
Render/show rejects after owner loss, while normal hide/reopen is supported.
Direct caller calls to callback functions remain caller code, not a UI grant.
`browser-v71` binds source `/script.js` `getOneCharacter(avatar)` to a bounded,
data-approved native read of one existing avatar. It preserves the source array's
identity and read-only shape, replaces only that slot, sanitizes its display name
and keeps the explicit native chat binding. Retained old cards remain frozen.
Later macro/card reads use the refreshed data; selected-character regex scripts
refresh without adding scope grants. No character file, transcript, selection
or UI is rewritten. Catalog membership/order changes and approved-code or
rendered-conversation drift reject rather than silently accepting new authority.
Full `getCharacters`/selection/catalog UI refresh remains a separate gap.
`browser-v72` separates source `getUserAvatars(false)` from Persona metadata.
Its data-approved `personas.avatars {}` resource returns real regular image-file
names (source MIME filtering and locale-collator sorting), including unregistered
files and excluding missing named Personas. Reads do not decode pixels, refresh
identity, create descriptors or change files. At most 512 images/10000 entries are
inspected through checked account-owned directories; links are not followed and
overflow rejects without a partial array.
With rendering enabled (the default), the approved browser instead journals
`personas.render {expectedRevision}`. It silently creates unnamed entries for
missing image IDs before drawing the list. Invalid IDs or catalog overflow fail
before any registration. No selection, greeting or Persona-created event occurs.
`openPageAt` targets the sorted page without changing the returned filename order.
Opening the drawer loads visible images through the revision-bound image reader.
With fresh `browser-v190` data approval, rendering returns `sort`, `perPage`,
`grid` and a separate `viewRevision` for the account. The drawer saves one
change at a time with `personas.view`: send the catalog's `expectedRevision`,
latest `viewRevision` and one of `sort` (`asc` or `desc`), `perPage` (5, 10, 25,
50, 100, 250, 500 or 1000) or `grid` (boolean). Use the returned preferences
and new view revision only on `fresh:true`. On conflict or an uncertain save,
render again instead of replaying. Search relevance and page number stay local.
Selecting a row uses the normal explicit selection lifecycle.
With fresh `browser-v186` approval, the drawer shows the current Persona, default
and applicable chat, character or group locks. Confirmed Slash catalog changes
update the existing list before its corresponding events, without reopening
the drawer or clearing search. Only live rows in an open drawer can select.
With fresh `browser-v187` approval the lock controls always refer to the
current Persona, even if search filters it out. Chat and character or group
controls need a bound target. A temporary Persona notice appears if the chat
locks another Persona, or if the chat has no lock and the default differs.
With fresh `browser-v189` data approval, `updatePersonaConnectionsAvatarList()`
shows the current Persona’s known characters and groups. `showCharConnections()`
opens the inverse list, including chat-use highlights. Click to select a Persona;
Shift-click unlinks it and reopens the list. **Remove All Connections** applies
only to the selected character or group. Unlinking uses `personas.unlink` with
`expectedRevision` from `personas.read` and `personaId` (one ID or explicit
`null` for all). Do not pass a target. A repeated request returns `fresh:false`,
not permission to publish or retry. Unlinking does not change the active Persona,
chat lock, greetings or transcript.
`browser-v73` provides the source theme/control primitives missing from the
isolated document, not a copy of the upstream application stylesheet. They sit
in an earlier CSS layer than inspected package styles; caller/package overrides
remain effective. Package CSS remains bounded, snapshotted and part of the code
identity. There are no new asset routes or network privileges. Existing plans
need fresh review. Actual Vue buttons preserve source order/visibility, literal
labels, per-instance event IDs and source composer focus. `browser-v75` adds a
hash-locked 4.12.2 destination adaptation: a script's own `.qr--buttons` strip is
never its combined Teleport target. Source mode changes and caller-owned bar or
combined-target replacement retain the Vue nodes and event ownership without
restarting scripts. Unknown destination bodies fail inspection, and installed
package files are unchanged. Account QuickReply settings UI and full theme
management remain outside this verification.

Confirmed global script-editor name/content/info or membership changes publish
once and return `requiresReview:true`; the trusted client destroys the realm
before continuing. Exact duplicate settings saves observe the durable receipt
without replay. Cancelling the source editor changes no stored script. Malformed
script replacements fail before publication; button/data-only edits retain the
reviewed code identity. Further managed bridge actions require a new reviewed
plan. Source can apply local UI/code changes before its save is acknowledged;
this receipt fence does not mediate every JavaScript evaluation.
Empty source folders can be created, renamed and deleted through their actual
confirmation forms, including offline icon selection. Cancelling leaves stored
state unchanged. These folder-only metadata changes do not alter executable
script identities, so they retain the running owner; deleting contained scripts
still requires new code review. The real source JSON chooser additionally imports
global scripts, legacy top-level `buttons` scripts and empty/populated folders.
Top-level imports are disabled and receive fresh IDs, as do folder children;
enabled child flags remain inside a disabled folder. New script identities require
fresh review, while empty folders do not. Actual script/folder downloads support
variable/button exclusions without changing stored settings; cancellation produces
no file. Device downloads require independent approval, not account-file authority.
The batch/error and same-library drag workflows are described below.

`browser-v76` additionally supports the real source selected-character script
editor through `characters.source-settings`, exactly `{avatar,settings}`.
`settings` replaces only `data.extensions.tavern_helper` (or the equivalent flat
card extension) after Helper schema/private-leaf validation. The avatar must match
the inspected selected character; other namespaces, full-card fields and sibling
characters reject. No legacy `/api/characters/edit` backend route is restored.
The inspected 4.12.2 source writer is hash-pinned and redirected before its broad
legacy form serialization. Cancel leaves the card unchanged. Confirmed writes,
including enable/button/data-only changes, return
`{id,revision,requiresReview:true,render:{requested:"none",performed:false,reason:"approval-required"},fresh:true}`
and retire the realm. Exact duplicate request IDs observe the durable receipt
with `fresh:false`, never write again or authorize more source code. A changed
payload with the same key conflicts. Raw card/PNG metadata, other extensions and
provider settings remain unchanged. Fresh code review is required before restart.
This is a narrow source settings adapter, not general `writeExtensionField`.

`browser-v77` additionally adapts the exact inspected 4.12.2 preset-script writer
to `PresetManager.writePresetExtensionField({name,path:"tavern_helper",value})`.
The existing `presets.extensions.write` transaction checks active/file revisions,
updates only that namespace in both documents, preserves their independent
sampling/provider/private and unrelated fields, and retires the old realm.
Cancellation leaves both documents unchanged; confirmation and enabling require
fresh review before the edited script runs. The installed package remains
unchanged, and a changed/missing/duplicate compiled writer fails inspection.
The source's synchronous `oai_settings.extensions` edits use a detached realm-local
draft; ordinary settings saves cannot persist it. Provider/sampling fields and
prompts remain read-only. Only the explicit extension transaction publishes it.
Partial publication is unknown and observation-only, never retried. Real source
target selection, file chooser and completed-download receipts cover script JSON,
legacy top-level buttons and empty/populated script folders in both selected
libraries. Folder cancellation, creation, offline icon choice, renaming and
cancelled/confirmed deletion preserve unrelated data. Every scoped save requires
fresh review, even an empty-folder change. Imports assign fresh IDs, disable the
top-level item and leave the global library unchanged. Script and per-child folder
export exclusions affect only the download. General character/preset import/export
and cross-library transfers are not established. `browser-v78` reads every selected file
before one ordered library append, so scoped retirement cannot lose later imports.
Malformed JSON/schema files show source error toasts without entering storage;
entirely invalid batches leave storage and owner unchanged. The exact inspected
4.12.2 importer is hash-pinned, and changed/missing/duplicate bodies reject.

Real Chrome pointer gestures cover root reordering, child reordering within a folder
and script moves into/out of a folder in each global, selected-character and
selected-preset library. Rows, IDs, script data/buttons and unrelated card,
active/named-preset and provider values survive publication. A reordered flattened
script sequence requires new review even when its scripts are disabled. Regrouping
disabled global scripts without changing that sequence retains the running owner;
every character/preset publication retires its realm. The gestures execute no
disabled scripts and create no account files or generation admissions. Cross-library
moves/copies and complete script-editor parity remain unverified.

Only data-approved browsers receive a realm-local `quickReplyV2.isCombined`
display snapshot so the actual source Vue hook can choose its initial slot.
Account QuickReply definitions, other settings and automation authority remain
excluded; ordinary namespace saves still target only the extension itself.
Browser modules also expose the pure Source
`/scripts/extensions/quick-reply/src/AutoExecuteHandler.js` class. Explicit calls
operate on caller-owned settings/reply objects: source scope/link ordering,
serial `{isAutoExecute:true}` calls, last-frame nested prevention, error warnings
with `finally` cleanup, and exact World Info automation-ID matching are retained.
Import alone reads no native settings and installs no automatic subscriptions.
This is not an authorization for account automation, native startup or sending;
callback Slash effects use the same separately approved transport and receipts.
Handled Source parser errors display a `SlashCommandParserError` toast and return
the Source default result (`isError:false`, unassigned pipe and error message) only
after presentation is acknowledged. Handled execution errors keep `isError:true`
and their message. Positioned errors display line/column and a literal escaped
source excerpt; clicking the 10-second toast opens real scrollable details.
Popup dismissal is not required for the toast ACK. The no-UI native API retains
its documented parser-error marker. Strict error options still throw without
presenting UI. Genuine unhandled parser/execution terminal failures can carry
`error.diagnostic` with the same redacted literal metadata and combined text
bound; they remain `state:"error"`, never a presentation callback or success ACK.
Chat-input execution catches positioned failures and displays the Source
`Slash Command Execution Error` toast with click-open details, returns an error
result and clears its controller/buttons. Earlier completed effects remain saved;
later pipeline commands do not run. Failed or missing structured UI rejects after
cleanup. Abort, ownership loss, review and uncertain-receipt failures do not gain
source diagnostic metadata or replay authority. A standalone debugger UI is not supplied.
The original `SlashCommandParserError.js` and `SlashCommandExecutionError.js`
modules export pure Source-compatible exception constructors. Parser arguments
are `(message,text,index)`; execution arguments are
`(cause,message,commandName,start,end,commandText,fullText)`. Their writable source
fields drive live `index`/`line`/`column`/`hint` getters, including Source's bounded
context scan. Native errors use the same constructor contract and retain nested
causes and exact command slices. These local classes do not expose native Error
objects across the transport: browser terminal failures remain ordinary Errors
with the bounded/redacted diagnostic metadata above, not reconstructed native
cause chains or unredacted source text. Imported constructors alone do not imply
cross-process `instanceof` parity or debugger support.

The original `SlashCommandClosureResult.js` module exports the Source result
constructor. Successful generic, chat-input and nested closure/subcommand results
use that local prototype. `interrupt`, `isBreak`, `isAborted`, `isQuietlyAborted`
and `isError` default to false; `pipe`, `abortReason` and `errorMessage` start as
own undefined fields. Success assigns the actual pipe, handled execution errors
assign only the error fields, and script aborts assign the abort fields. Native
HTTP snapshots omit unassigned text fields; browser callback transport preserves
them with the existing tagged undefined codec. No empty text is fabricated.
Managed external cancellation and uncertain outcomes still reject/fence execution;
the result constructor grants neither success nor replay authority.

The in-process native `executeNativeSlash` API separately accepts a
`SlashCommandDebugController`. Source-derived resume/step/stepInto/stepOut,
closure/command stacks and resolved arguments are available to an awaited
`onBreakPoint` callback, including before immediate closure argument evaluation.
Explicit native `/breakpoint` statements stop the following command. Nested
literal closures and native subcommands share that controller and the original
deadline/cancellation/ownership fences. Failed or cancelled execution unwinds its
frames and releases argument references.

Approved browsers can import `SlashCommandDebugController.js` at its original
module path and supply an idle instance with `onBreakPoint` to
`executeSlashCommandsWithOptions`. Initial boolean flags are captured in
`slash.start.debugState`. A `kind:"debugger"` callback carries a bounded `debug`
snapshot: closure handles, inspection-only command frames, boolean step stack,
flags and resolved named/unnamed arguments. Stack arrays and frame identity are
retained locally; closure scopes use the existing revision-checked graph.
The awaited callback may inspect/edit its scope, then use `awaitContinue` with
resume/step/stepInto/stepOut. `slash.ack` returns a boolean result plus `debugState`
containing those flags and the complete boolean step stack; ordinary callbacks
and nested `slash.call` also carry their current `debugState`. Controls apply only
after fresh durable admission/acknowledgement, never on duplicate observation.
Nested completion restores parent frames. Invalid flags, stale graphs, cancellation,
owner loss or uncertain receipts stop execution rather than replaying a command.
The same 30-second execution deadline and existing graph/callback byte budgets
still apply while paused in a breakpoint. Concurrent controller reuse and malformed
controllers reject before hooks/admission. Command frames use the local Source
`SlashCommandExecutor` / `SlashCommandBreakPoint` classes and named/unnamed
argument-assignment classes, importable at their original module paths. Native
closure snapshots include a read-only parsed-body `commandCount`; echoing a
different count in a graph receipt is rejected. Executor counting and source/
progress propagation into nested closure objects follow Source locally. Restoring
a snapshot does not rerun its source setter against existing child handles.

Closure `argumentList` / `providedArgumentList` also retain local Source assignment
objects, including assignments constructed by scripts. Their enumerable data fields
use the existing bounded codec and native parameter validation; local copies share
their argument arrays. Imports retain local list/assignment identity, while a
mutation during a native task still invalidates the graph rather than overwriting
it. Neither the class prototype nor any extra data field grants execution authority.

These are inspection projections, not authority to replace the admitted command
list or execute a locally constructed executor. No standalone debugger editor UI
or native executor identity across processes is claimed.
Falsy-command no-ops and null-controller defaults remain unchanged.

Browser `/echo` renders actual offline toasts, not diagnostics. Source severity,
title, escaping/sanitized HTML, color, CSS classes, duplicate suppression,
timeouts and `awaitDismissal` run in that realm. `onClick` executes a genuine
owned closure, including after the original pipeline returned, through the
fresh retained-call admission above. Modal dialogs move the actual toast
container into the top layer; notifications do not grant mutation authority.

Native `/echo` instead requires the explicitly connected native display. It accepts
`title`, `severity`, `raw` and literal text by default (`escapeHtml=true`). Invalid severity
mounts a warning first and falls back to info. Empty text returns immediately.
The default `timeout` is 4000 ms. Hover pauses expiry; leaving starts
`extendedTimeout` (10000 ms). Each accepts 0–300000 ms, where zero disables
that timer. A visible consecutive duplicate with `preventDuplicates=true`
shares the original toast. By default the pipe returns on mount. With
`awaitDismissal=true` it waits for manual dismissal or expiry, including for
a duplicate. A valid `onClick={: ... :}` closure makes the message a
button. Activating it closes the toast and starts the closure once with the
captured Slash scope. The pipe does not wait for callback completion. Invalid
nonempty handlers produce a warning instead. Dismiss, expiry, lost ownership
and duplicate suppression never activate a callback. A shared toast keeps
only the original action. Awaited interactions and retained actions are limited
to five minutes on the transport. The script deadline can end the wait earlier.
`color` sets only the notification background. The browser ignores invalid
colors. `cssClass` accepts whitespace-separated style names: `wide_dialogue_popup`,
`wider_dialogue_popup`, `text_muted` (message), and `toast-success`, `toast-error`,
`toast-info` or `toast-warning` (background). An explicit valid color wins.
Both options accept up to 256 characters each. Other class names are inert:
scripts cannot select client controls. Suppressed duplicates keep the first style.
With `escapeHtml=false` the server sanitizes both title and message using the
native tag-only policy before delivery. The client validates both independently.
The sanitized body determines duplicate matching and the returned pipe. No
Markdown pass, attributes, images or styles. Unlike browser DOMPurify, this
mode keeps only native display tags. Both raw and sanitized values must fit
the display limits. No replay. Data-only
source-browser fallback callbacks retain diagnostics only; they never borrow
the native display grant. Full source `/echo` presentation remains browser-only.

Browser `/listvar` and its `/listchatvar` alias read the refreshed owner-bound
variable snapshots. The default `popup-html` and explicit `popup-text` await the
actual wide, scrollable Popup; `toast-html` and `toast-text` use real toastr.
Browser `/listinjects` uses the same output surfaces for the selected chat's
frozen `script_injects` snapshot, not the live Helper prompt registry. Object and
console returns preserve opaque fields and filter strings; text shows the source
position, depth, scan and role. Absent metadata remains empty without a write.
HTML passes through source Showdown then DOMPurify; text follows the source
escaping path, including toastr's additional text escaping. Popup/toast presentation
returns an empty pipe without changing the transcript. Data-only returns remain
available without a presentation library. Stored macros and filters are never evaluated.
`chat-html`/`chat-text` instead use the data-approved durable `messages.system`
bridge with `{invocationId,text}`. The preformatted text is limited to 262144 UTF-16
code units without NUL and the Slash argument-byte budget. A source generic system
row is atomically appended, preserving opaque/headerless group records and generation
fences. Empty output uses the source generic placeholder. No storage regex, macro
pass or synthetic message event runs. Unlike upstream's local-only unsaved append,
headless publishes durably. Without `live-chat` the old realm retires before the
callback ACK or later pipeline commands. Approve the changed plan to render the row.
With `live-chat` the terminal result contains `{message,previousLength,revision}`:
the exact saved generic row, prior message count and lowercase transcript SHA-256.
The source renders that row without changing metadata before continuing.
Duplicate observations never append again; uncertain/restarted writes
remain non-replayable. Unbound and native-only list chat surfaces remain unsupported.

Data-approved browser `/?` and `/help` use the same write, review and continuation
rules. They send a nonempty page with an additional `topic` field: `help`,
`slash_commands`, `formatting`, `hotkeys` or `macros`. This is the exact saved
`extra.type` and is checked on live receipt. Numeric topics 1–4 select commands,
formatting, hotkeys and macros. Unknown input opens the help index. The lists
use the current frame's command aliases and macro names. Help escapes examples
and descriptions without evaluating commands, macros or enum providers.

`/css-var varname=--accent to=chat teal` sets an inline custom property on
existing elements in that frame. Targets are `chat` (default), `background`,
`gallery` and `zoomedAvatar`. An invalid name, unknown target or absent element
produces an error toast. No target is created, no parent style changes and
the property is lost on reload.

The separate data-approved `messages.narrator` operation accepts exactly
`{invocationId,text,options:{name?,at?,compact?}}`. `invocationId` is a UUID; text
and each supplied option are scalar strings bounded to 262144 UTF-16 code units
without NUL, subject to the shared Slash argument-byte limit. The options record
is required; arbitrary fields, arrays, closures, numeric indexes and boolean
compact flags are rejected rather than coerced. It writes a native narrator row,
not a generic system row: the saved chat narrator name is the default, `at` uses
source insertion/negative-depth rules, and `compact` uses the source true spellings.
The original text determines bias and bias-only system visibility. Its trimmed
macro pass publishes local/global variable effects before the writer reads the
latest header; opaque metadata and existing rows remain intact, with the chat
marked tainted. Active/unresolved generation, owner, selection and cancellation
fences apply before publication. This operation never dispatches a provider or
applies Slash-command regex on behalf of its caller.

Without `live-chat`, durable narrator publication immediately fences other invocations of that owner.
Its one native `message_sent` event is delivered through the existing Slash event
callback/acknowledgement bridge with the source insertion index and
`afterPublication:true`. Only saved narrator/comment/user `message_sent`,
assistant `message_received`, group-member
`group_updated` and preset `oai_preset_changed_after`/`preset_changed` events may carry that marker. The
browser retires macro evaluation and variable writes before running its listeners,
without refreshing the obsolete plan or flushing stale effects afterward. The terminal
`done` observation contains the actual saved message object and
`requiresReview:true`; the trusted parent destroys the old realm before the
original command callback can be acknowledged or its pipeline continued. No
`USER_MESSAGE_RENDERED` event is fabricated. Inspect and approve the new transcript
to render it. Repeated or reconstructed observations never evaluate macros or
insert another row; a pending/unknown receipt is not authorization to retry.
Cancellation after publication retains the saved row and variable effects.

`/comment` uses `messages.comment` with `{invocationId,text,options}`. Only
`at` and `compact` are accepted as optional strings. The same publication and
acknowledgement rules apply to the hidden `Note` row, without narrator bias.
`/sysname` uses `messages.narrator-name` with `{invocationId,name}`. Empty text
resets `chat_metadata.narrator_name` to `System`. Without `live-chat`, saving
returns `""` with `requiresReview:true`. With `live-chat`, the terminal result
is `{name,revision}`: the effective name and lowercase SHA-256 of the saved chat.
The existing metadata view updates before the next command. Neither path adds a
message or fires a message event. Both commands need data, not generation approval.

The source browser's `/chat-reload` and `reloadCurrentChat()` use `chat.snapshot`
with empty arguments under data approval. A managed read returns the latest
approved rows and metadata, including live writes. Only idle, nonempty character
and attached group chats can reload. A failed read leaves the view intact.
Reload clears temporary extension prompts and redraws before awaiting
`chat_id_changed(chatId)`. For a character with one remaining row it then awaits
`MESSAGE_RECEIVED(0, 'first_message')` and `CHARACTER_MESSAGE_RENDERED(0, 'first_message')`.
Only characters emit `chatLoaded({detail:{id,character}})`.
Reload neither creates a greeting nor selects a different conversation.

With `data` approval, use `type: "resource"`, `operation: "display.mode.set"`
and `args: {mode, expectedRevision}`. Copy `powerUser.chatDisplayRevision` from
`display.snapshot`. The modes are 0 (`/flat`, `/default`), 1 (`/bubble`,
`/bubbles`) and 2 (`/single`, `/story`). A successful receipt returns
`{mode, revision}`. The browser updates `power_user.chat_display`, the body
classes and `#chat_display` before notifying change listeners. A stale revision
returns a `conflict` receipt without writing. An uncertain write stops the
realm for review; inspect the saved setting rather than replaying the command.

Under `slash.start`, `/addswipe` (`/swipeadd`), `/delswipe` (`/swipedel`) and
`/swipe` save only the last message. With `data` and `live-chat` the runner
first receives a `kind: "swipe"` callback with zero-based `index`, complete
`message`, booleans `selected` and `deleted`, and `chatRevision` (SHA-256).
Update the current chat and counter; replace the displayed row only for a
selection. Return the exact `chatRevision` in `slash.ack.result`. Deletion
taints the chat and emits `message_swipe_deleted` before any `message_swiped`.
An inactive append emits neither. Deletion takes a one-based argument; both
commands return zero-based IDs. Without live chat, a save requires fresh review.
Inspect state on interrupted presentation; never reissue a write. Navigation
does not authorize generation or edit-and-generate overswipe.

`/reroll-pick` uses `messages.reroll-pick` with `{invocationId,input}` under data
approval. Pass text, including `""` for an increment. A decimal integer prefix
sets the seed; otherwise the command adds one to the current seed (zero when
absent). Without `live-chat` the result is the seed as text and
`requiresReview:true`. With it, `{seed,revision}` carries the saved number or
legacy string and the lowercase SHA-256 of the transcript. The existing
`chatMetadata.pick_reroll_seed` updates before the next experimental `{{pick}}`.
No message is added. Observe the original invocation instead of retrying.

With `files` approval, source `/send` uploads pending composer attachments before
message admission. It does not clear the draft. The picker supports text and
registered conversions. The message upload path also supports validated account
media. Manual sends wait for selection validation and cannot share an in-flight
upload. Resetting or replacing the selection cancels the handoff; a late upload
cannot clear newer files. Only `messages.user` accepts
an optional `attachments:{files,media}` alongside text and options. Use both
arrays, with 1–100 unique entries total. Text entries have `url,name,size,created`;
media entries have `url,title,type,source:"upload"`. The original text bytes,
converted text and media are each bounded to 4 MiB per category. Only the latest
100 unused upload receipts from this execution are eligible, consumed once on
fresh admission. Changed contents prevent publication. Cancellation or failure
can leave uploaded files without a row; inspect them and do not retry automatically.
The saved user row includes `extra.files` or `extra.media` before message events.

The source `/script.js` helper `removeMacros(text)` strips complete double-brace
spans (including multiline spans) and trims the result without evaluating them.
Nullish input returns an empty string.

The approved browser `/script.js` export `sendMessageAsUser(text, bias, insertAt,
compact, name, avatar)` returns the saved row. It shares the upload, persistence,
review and live-event rules of `/send`, but passes untrimmed input to user regex.
It uses the supplied bias (empty by default), not bias extracted from text. Name
and avatar default independently to the current user; only a registered avatar
pins a thumbnail. An integer index from zero through chat length inserts;
negative or out-of-range indices append, not a depth relative to the end.
The direct form of `messages.user` is identified by a string `options.messageBias`,
allows `avatar` and cannot be combined with `ask`. No reply is requested.
User regex and macro expansion run once on the raw text. Escaped macro braces
become literal saved text and are not expanded again by the browser message bridge.

`/send` and `/sendas` use `messages.user` and `messages.assistant` respectively.
Both accept `{invocationId,text,options}` with optional string `name`, `compact`
and `at`; for these two Slash commands only the assistant accepts `avatar`. User input regex and Persona
selection apply to `/send`. Slash regex, character lookup, avatar override and
initial swipe metadata apply to `/sendas`. An unknown explicit avatar issues a
diagnostic and returns `null` (empty pipe) without inserting a row. On success
the saved index is delivered once as `message_sent(index)` or
`message_received(index,"command")`. Without `live-chat`, macro access retires
before the event and the saved row requires fresh review.

With `live-chat`, all four message operations (including narrator publication
after separately approved `/sysgen` generation) use the same two callbacks. The
first callback carries `manualMessage` and sees the updated array but the prior
DOM. After its ACK, the matching `manualRevision` callback redraws the visible
messages for an in-range `at` (including `-0`), or appends one row otherwise.
For indexed rows the browser uses the confirmed transcript for its normal chat
reload events, awaiting `chat_id_changed` after redraw. Character chats also
emit the single-row first-message events when applicable and notify `chatLoaded`.
Append-only commands do not reload. Cancellation stops later notifications but
does not roll back the saved insertion. This requires fresh `browser-v145` approval.
It then emits `user_message_rendered(index)` for users, narrators and comments or
`character_message_rendered(index,"command")`. Only a matching terminal row
after both ACKs permits continuation. No generation is implied. With live chat,
`return=chat-text` or `return=chat-html` then publishes the formatted saved message
text through a separate `messages.system` invocation. Each write checks ownership
and generation independently. Failure or cancellation retains committed rows.
Inspect uncertain writes; do not repeat them. Without live chat these return
modes reject before publishing or invoking `/sysgen` generation.

Browser `/reasoning-get` (`/get-reasoning`) reads the selected chat snapshot's
stored reasoning without formatting or writes. Omitted/invalid indices select the
last message; source `parseInt` semantics apply, and negative/missing rows return
an empty pipe. `/reasoning-parse` (`/parse-reasoning`) extracts the first configured
literal prefix/suffix block independently of automatic parsing. `strict=false`
permits a block after introductory text; `return=content` bypasses reasoning regex,
while reasoning output uses the authorized source REASONING rules unless
`regex=false`. Trimming occurs only after a block matched. Missing delimiters warn
and return the original input; invalid/omitted return types warn and default to
reasoning. `/reasoning-format` (`/format-reasoning`) requires nonempty reasoning
and nonempty configured delimiters, warning and returning an empty pipe otherwise
(delimiter warnings take precedence). It formats prefix + reasoning + suffix +
separator + optional content; empty content still keeps the separator. Template
parts alone expand source macros in prefix/suffix/separator order. Reasoning and
content are literal, never regexed or trimmed, independent of automatic parsing
and `trim_spaces`. Macro templates require the approved browser macro binding;
unbound realms reject instead of returning raw macros. The read-only settings
projection includes template `name` and `separator`, using the source defaults
`Think XML` and a newline when absent (default delimiters are `<think>`/`</think>`).
The source `formatReasoning` export also accepts an explicit template; unlike the
Slash command, empty reasoning or delimiters return unchanged content without
evaluating template macros. `/reasoning-template` (`/reasoning-formatting`,
`/reasoning-preset`) returns the stored current name when no name is supplied.
Supplying a nonempty name uses the managed reasoning mutation below. Matching
and formatting use the native template catalog; active parts are otherwise used
as stored, without looking up a template merely because its name is active.
Read-only callbacks never edit messages or replace parsing templates.
The three template-command aliases suggest the managed bundled/user reasoning
catalog as literal enum values with the source preset icon. Names follow ordinal
filename order, without macro evaluation, selection or transcript writes. Startup
requires an intact catalog (at most 512 entries and 4 MiB); unreadable entries,
oversized responses and retired sessions fail rather than showing a partial list.

Source `SlashCommand.renderHelpItem(key)` returns a cloned summary list item;
`renderHelpDetails(key)` returns a cloned document fragment. Both cache per key,
retain source named/unnamed, optional/multiple, enum/type and return markers, and
do not invoke commands or dynamic enum providers. Details include default values,
HTML argument descriptions, aliases excluding the requested name, extension
provenance and raw-quote intent. Summary help flattens HTML to text; details retain
the approved source HTML and highlight `pre > code` as STscript. A missing or failed
highlighter rejects without caching incomplete details. Returned DOM can be edited
or mounted without consuming or changing later clones. No account read, save or
upstream autocomplete navigation UI is implied.

Native `ctx.parseReasoningFromString(text, { strict = true } = {}, template)`
returns `{ reasoning, content }` without macros or storage regex. With no
explicit template it reads the current delimiters. Missing or empty delimiters
in an explicit template return `null`. Only the first complete block matches;
strict mode permits only whitespace before it. Unmatched content is unchanged
with empty reasoning. Matched parts respect the current `trim_spaces` setting.
`ctx.getReasoningTemplateByName(name)` requires exact spelling and returns a
detached `{ name, prefix, suffix, separator }` or throws for an unknown name.
It never selects the template. Both are also available on `SillyTavern`.

Native `/reasoning-template` and both aliases support selection from bundled
and user `reasoning` presets. Matching uses case-insensitive exact names before
the source extended Fuse search (`threshold: 0.2`, location ignored); missing
names return an empty pipe. `quiet=true` suppresses selection/not-found
diagnostics. No argument reads the stored selected name. Selection reapplies
even the same name, copies only the three formatting parts, preserves flags,
checks file/active revisions after queued settings flush and rechecks ownership
before publication. It never dispatches a provider or edits a transcript.

Browser `/reasoning-collapse`, `/reasoning-expand` and `/reasoning-toggle` expose
the corresponding reversed-name aliases and operate on real admitted reasoning
`details`, without transcript/settings writes. Source message IDs and inclusive
ranges are accepted; omitted input selects the final message. Invalid ranges or
missing blocks emit warning toasts. Expand/toggle never open a block without
visible content. Rendering/redrawing honors reasoning display formatting and
auto-expansion; this is not the streaming or editor lifecycle.

The on-message `.mes_reasoning_close_all` button closes every open reasoning
block in the admitted chat: empty blocks close directly, while content-bearing
blocks receive their source header clicks. The button appears only on expanded
content-bearing blocks outside the reasoning editor. Its click does not toggle
the enclosing header or write transcript/settings, and retired/detached controls
cannot affect the current document. Append, redraw and older-message display
bind the same control.

`/scripts/reasoning.js` also exports source `ReasoningType`, `ReasoningState`,
`isHiddenReasoningModel()`, `extractReasoningSignatureFromData(data, options)` and
`parseReasoningInSwipes(swipes, swipeInfoArray, duration)`. Hidden-model detection
uses the current safe Chat Completion model snapshot and source case-sensitive
prefixes; it is not provider capability discovery. Signature extraction returns
the first truthy OpenRouter `reasoning.encrypted` entry that is not a `tool_` ID,
independently of the thoughts switch. Direct Gemini parts preserve the source
`forEach` return behavior and return `null`. These data helpers do not enable
unsupported provider formats or dispatch requests.

Swipe parsing mutates only the arrays supplied by the caller, with no transcript
publication. Disabled auto-parse, unequal/non-array inputs or missing delimiters
do not execute regex. With configured delimiters, even unmatched text goes
through REASONING storage regex; captured reasoning is not regexed. Matching
retains the source strict prefix and `trim_spaces` behavior, writes parsed
reasoning/type/duration, and preserves unrelated swipe metadata. Macro-dependent
regex still requires its existing owned callback context. These helpers do not
make canonical chat snapshots writable.

The module exports source-derived `ReasoningHandler` and `updateReasoningUI`, including
`initContinue`, `initHandleMessage`, `updateReasoning`, `process`, `finish`,
`getDuration` and `updateDom`. It preserves source trim-before-REASONING-regex
ordering, incremental delimiter/continuation parsing, hidden-model states and
awaited `STREAM_REASONING_DONE` callbacks. The DOM methods use the actual admitted
reasoning rows, Markdown/display regex, localized duration headers and optional
word-segment/morph fade-in; unchanged segments retain DOM identity and code blocks
are not segmented. These are display/state operations, not an editor or a save
API. Canonical messages and nested extras remain frozen; persistence or creation
of a missing `extra` on those messages throws. A handler can hold independent
state without publishing that state to the transcript. Ordinary native streams
drive this class only within the private generation-owned tail under explicit
`live-chat` approval, as described in the ordinary generation contract above.

The native script/HTTP Slash catalog additionally supplies `/reasoning-get`
(`/get-reasoning`), `/reasoning-format` (`/format-reasoning`) and
`/reasoning-parse` (`/parse-reasoning`). Reads use the complete bounded character
or attached-group transcript, including headerless group message zero, without
acquiring a mutation admission. Formatting expands template parts through the
native macro binding. Parsing uses the bounded worker's authorized REASONING
storage regex, not display/prompt rules or a final expansion over raw reasoning.
Content returns and `regex=false` do not execute regex replacement macros.
Template and replacement macros retain owner-bound variable persistence;
cancellation prevents late effects, local effects require an idle unchanged
transcript, and global effects use CAS. Neither command edits message rows or the
template. Repeated observations of one HTTP command ID never reevaluate macros.
Native `/reasoning-set` (`/set-reasoning`) stores text in the selected message's
`extra.reasoning` with `extra.reasoning_type: "manual"`, preserving all other
message fields and swipe records. The `at` argument uses source `Number`
conversion; invalid numeric input defaults to the final message, whereas negative,
fractional or absent row indices return an empty pipe. Empty text clears the
reasoning. Writes retain idle-generation/ownership/transcript guards for character
and attached-group chats, including headerless groups. A connected display must
confirm the saved revision before the pipeline continues. No rendered event fires.
The headless `collapse`
argument does not create a UI effect. Browser realms still reject this native
fallback; source callbacks instead use the explicit managed publication below.

With `data` approval, browser `/reasoning-set` and both template-selection aliases
use `reasoning.mutate`, not a generated native command or mutable source snapshot.
Its arguments are `{invocationId,action:"set",value,at?}` or
`{invocationId,action:"template",name}`. `invocationId` is a UUID sharing the
owner-bound Slash namespace; `value` and `name` are bounded strings, and `at` is
an optional string, finite number or null with source `Number` conversion.
Admission precedes any write. Polling, cancellation and permanent observations
use the existing `slash.poll`/`slash.cancel` transport; conflicting reuse returns
`409`, and uncertain/restarted requests never authorize another write.

Missing message rows, unmatched template names and empty-name template queries
publish nothing and keep the realm live. An unmatched source template emits its
warning unless `quiet=true`. Template writes (including reapplication) and
reasoning writes without `live-chat` return `{state:"done",result:<string>,requiresReview:true}`.
The trusted client destroys the old realm before any continuation. Inspect and
approve the changed plan to render it with the current `auto_expand` setting.

With separate `live-chat` approval under `browser-v146`, a saved set instead returns
`{state:"done",result:{index,value,revision}}`. The server verifies the manual
reasoning change, unchanged metadata, swipe history, other rows and remaining
approved inputs. The matching source command closes an idle standalone reasoning
draft, updates the frozen chat and redraws the visible row before returning the
string to the pipeline. `collapse=true` closes the details; `false` opens them only
with display content. This choice is not saved. Finish main edits or staged
changes first. Cancellation cannot roll back a completed save. Partial or
uncertain writes require review and must not be replayed.




### Managed browser generation

The independent `generation` approval is off by default and requires `data`.
It authorizes billable requests using the account's managed connection, not
merely outbound browser networking. Changing the approved capabilities fences
the earlier owner. Saved credentials and authenticated request headers stay
on the server; network approval alone cannot use the managed connection.

Saving mutable global Helper data does not invalidate code approval merely by
changing the settings-file revision. Script names/source/info and execution
order are checked independently; concurrent non-Helper settings, preset/card
file or transcript changes still reject the inspection snapshot.

The actual source `TavernHelper` object delegates `generate`, `generateRaw`,
model/proxy discovery and generation stops through named resource operations.
These use the native transient character or attached-group lifecycle: no transcript
row is committed. Tool proposals remain observational by default. Explicit
`client_tool_execution: true` with a nonempty validated `tools` catalog opts
`generate` and `generateRaw` into the generation-owned client-tool lifecycle.
The external executor claims the batch, then needs a fresh per-call attempt
authorization and a durable result receipt for every call before the provider
continues. Batch ownership alone never authorizes dispatch.

The approved browser's `SillyTavern.getContext()` exposes
`registerFunctionTool({name,displayName?,description,parameters,action,formatMessage?,shouldRegister?,stealth?})`
and `unregisterFunctionTool(name)`. Registration also accepts the source legacy form
`registerFunctionTool(name, description, parameters, action)`, with the same validation,
replacement semantics and authorization boundaries. Legacy entries use the function
name for display and are not stealth tools. The registry participates in opted-in Helper
`TavernHelper.generate`/`generateRaw` and eligible ordinary/source `Generate`
rounds below, not source raw or quiet methods. This is not full `toolCalling` parity.
Registration alone grants neither generation approval nor permission to dispatch.
In the approved browser's ordinary group wrapper each eligible member starts
with a fresh tool catalog at depth zero. A stealth action ends the member turn
without a tool row. Only a saved member reply counts in group progress; a
tool-only member without a reply is skipped. Each provider call still needs
independent consent. No live-chat approval means review before any action.
If a follow-up is declined, the partial group snapshot's `messageIndex` identifies
the saved member reply (or `null` without one), never the system tool row. The
member does not count as completed.
Names contain 1–64 ASCII letters, digits, underscores or hyphens. Optional display
names contain at most 200 characters; omitted or blank names display the tool name.
The registry accepts at most 32 tools; each plain-JSON parameter schema and the complete serialized catalog must
fit within 256 KiB UTF-8. Registering the same exact name replaces its registry
entry; unregistering affects subsequent snapshots, not an admitted invocation.

The native and approved-browser `SillyTavern.getContext().ToolManager` facade
provides the same registration/unregistration plus `getDisplayName(name)`,
`isStealthTool(name)` and asynchronous `formatToolCallMessage(name, parameters)`.
These queries never run eligibility or actions. Formatters receive detached,
bounded JSON arguments; malformed arguments, failed/nontext/over-4096-byte
formatters use `Invoking tool: name`, and unknown names use
`Invoked unknown tool: name`. Native and approved-browser formatting remains
owner-fenced after awaiting and cannot borrow an approved tool action's generation write lease.
Source formatters may return `undefined` or `null` to suppress batch progress;
the direct formatting result is preserved and the action still runs. A native
standalone batch with no progress message needs no display connection. Nonempty
progress retains its authenticated display requirement; managed provider
execution retains bounded text/fallback presentation.
`invokeFunctionTool(name, parameters)` explicitly calls a registered action and
returns its text/JSON result, or an Error with `cause` set to the tool name.
It skips eligibility and formatting; malformed/bounded-input and result failures
also become Error values. Native ownership/cancellation and browser realm-retirement
failures still reject, including after awaited actions. Direct calls neither claim provider batches nor
borrow an approved callback's generation write lease. The rejecting Slash
`/tools-invoke` contract is unchanged. Managed provider batch execution and
dispatch still require their separate authorization; the complete source
ToolManager is not claimed.
Genuine native VM errors retain their original object, error name/message and
tool-name `cause` in direct calls and standalone batch `errors`. Visible failed
batch records use the original `Error.toString()`; stealth failures are returned
only in `errors` and `stealthCalls`. Thrown plain objects remain unknown errors.
Explicitly approved provider executions retain bounded error messages in durable
receipts and followup tool messages, without stack traces or execution retries.
Source direct calls also return `undefined` when the action has no return value
or `JSON.stringify` produces `undefined`, including function/symbol results and
`toJSON()` returning `undefined`. Standalone batches preserve that result, do
not add an error and continue subsequent calls, including stealth handling.
Captured ToolDefinition methods retain raw results. `/tools-invoke` and managed
provider execution still require JSON/text: missing results reject or produce
a durable error receipt, never a fabricated successful result or a replay.


Browser registration, queries, projections and captured ToolDefinition methods
also reject once their owning realm retires or its document/parent changes.
Request-catalog preparation checks ownership around every awaited predicate,
stops before subsequent predicates after retirement, and publishes no late fields
into the caller's request object. Captured callbacks cannot extend realm authority.
`hasToolCalls(data)` separately observes source streaming, OpenAI choice-zero,
Google response parts, Claude content and Cohere message shapes in source priority
order. It neither validates completion nor runs callbacks, persists proposals,
adds reasoning signatures, or authorizes execution. Empty earlier formats mask
later formats, as in the source. Full provider parsing remains a separate contract.
`RECURSE_LIMIT` is read-only metadata for the shared maximum provider tool-call
round count (5). It describes no extra authorization or direct Slash recursion.
`isToolCallingSupported(settings = null, model = null)` and
`canPerformToolCalls(type, settings = null, model = null)` inspect the bound active
settings or explicit detached settings/model. The latter excludes `impersonate`,
`quiet` and `continue`. Both honor function calling, tool-preserving post-processing,
GPT-6 Astra restrictions and all 25 source-supported provider IDs. Known models use
public tool-capability metadata for Pollinations, Fireworks, OpenRouter, Mistral,
AIMLAPI, Chutes, ElectronHub and Workers AI. This read-only source query does not
expand implemented provider wire formats. Queries do not run predicates or actions,
grant provider consent, claim batches or promise admission: reply-count, depth,
ownership and executor checks still apply separately. Native queries reject after
owner revocation. Browser queries require initialized safe settings; no credentials
or connection fields enter the snapshot.
`parseToolCalls(toolCalls, parsed, toolSignatures = {})` mutates only the caller's
stream projection when the bound settings support tools. It merges indexed OpenAI,
Cohere and Claude deltas, finalizes Claude input JSON at block stop (retaining
malformed fragments), and appends Google function parts with source signatures.
Repeated ID/name/type fragments are not concatenated; argument strings are.
Array fragments replace older arrays. Their nested values and structured signatures
are detached from the input, including when another projection reuses the same chunk.
Indices are bounded to 0..4095 and nested deltas to 64 levels. Native calls remain
owner-fenced. This observer neither invokes registered callbacks nor validates a
provider terminal, persists proposals, claims execution or grants provider access;
managed provider decoding and its unknown-outcome rules remain separate.
`registerFunctionToolsOpenAI(data)` separately prepares a bounded catalog: it awaits
the registered predicates in registration order, replaces `data.tools` and sets
`data.tool_choice = 'auto'` only when eligible tools exist. Empty catalogs leave
existing fields intact; predicate failures reject without partial replacement.
Schemas are detached. Native preparation checks ownership before publishing after
the await and cannot borrow a tool action's generation lease. Preparing this
caller-owned object is neither provider admission nor permission to execute tools.
`invokeFunctionTools(data, {reasoningText = null} = {})` is an explicit local batch
call, not the managed provider executor. It selects the first source response
format (streamed calls, Google, OpenAI choice 0, Claude, then Cohere), awaits each
formatter/action sequentially and returns `{invocations, errors, stealthCalls}`.
Visible rows retain arguments, result/error, signature and reasoning; stealth
names and Error objects are returned separately. Predicate gates are not run.
OpenAI choice-0 signatures inspect only the first reasoning detail with the call's
ID. It overrides the existing signature only when it is nonempty encrypted
reasoning; a later same-ID detail cannot supply a replacement. Input response
objects remain unchanged.
Ordinary source impersonation excludes registry snapshots and tool execution,
matching `canPerformToolCalls('impersonate')`: it only writes the composer and
does not recurse into normal generation. Unsolicited provider calls are retained
for observation and fail without executing or publishing invocation rows.
Browser progress toasts are escaped and cleared, including realm retirement;
native/browser ownership is checked after every awaited callback and before the
next action. Native callbacks cannot borrow a provider generation write lease.
This method does not persist transcript rows, claim tool batches, resume provider
requests or grant provider consent.
Native batches await a connected display's mounted receipt for each nonempty
formatted **Tool Calling** progress notification before invoking that action.
Progress has no automatic expiry; completion, action failure, inherited
cancellation or owner retirement closes only that invocation's notification.
Missing/rejected/uncertain presentation stops before the action without replay.
An empty formatter intentionally needs no display. Stealth calls retain source
progress semantics while their results remain excluded from visible invocations.

Approved-browser `ToolManager.showToolCallError(errors)` displays a five-second
Tool Calling toast; clicking opens escaped cause/message details. It shares
managed tool-error presentation and owner retirement cleanup, with no provider,
execution or persistence authority.
Native `ToolManager.showToolCallError(errors)` returns `Promise<void>` after an
explicitly connected native display confirms mounting its five-second error
notification. At most 128 errors and 65536 UTF-16 code units of joined
`cause: message` details are accepted. The accessible **Show details** control
opens a literal **Tool Calling Errors** dialog; no HTML, macro, tool or provider
execution occurs. Closing or Escape dismisses details. Owner/selection/view
retirement closes the matching notification and details, even after toast expiry;
details have a five-minute maximum lifetime. An absent native display rejects,
never silently substitutes a log or fabricates a mounted receipt.
`ToolManager.tools` exposes registration-ordered captured ToolDefinition views
with `displayName`, `stealth`, `toFunctionOpenAI()`, `invoke(parameters)`,
`formatMessage(parameters)` and `shouldRegister()`. A view retains its original
registration after overwrite/unregister, not after its owner retires. Direct
invocation passes the actual caller object and returns the raw action result;
formatter and predicate errors propagate. OpenAI projections detach schema data
and escape metadata in their HTML `toString`. Native methods strip inherited
generation leases and every callback rechecks ownership after awaiting. These
methods neither persist invocations nor authorize provider/batch execution.
`ToolManager.registerFunctionToolsOpenAI(data)` uses the same escaped OpenAI
definition renderer as `toFunctionOpenAI()`. Its definitions can be passed directly
to a native generation helper: rendering methods are stripped before bounded schema
validation and never enter the provider request. Original optional `displayName` and
`stealth` values stay unchanged on captured definitions; query/persistence views
apply the source `name`/`false` fallbacks without invoking callbacks.
`ToolManager.initToolSlashCommands()` synchronously reinstalls `/tools-list`,
`/tools-register`, `/tools-invoke`, `/tools-unregister` and their `/tool-*` aliases
on the same owned Slash registry. Repeated calls restore overridden entries,
preserving unrelated commands and current tool registrations. Initialization
does not evaluate callbacks or authorize provider requests/tool batches. Native
calls require the current script's Slash registry; approved browser calls require
live data and managed-Slash ownership. Captured calls reject after retirement.
The approved browser `/scripts/tool-calling.js` import exposes the identical
`ToolManager` object returned by `SillyTavern.getContext()`.
Approved-browser `ToolManager.saveFunctionToolInvocations(invocations)` uses the
existing `chat.save` admission/receipt contract: non-array/empty input returns
without work; otherwise at most 128 detached JSON records fit 8 MiB aggregate.
It stages the source system row and its metadata, awaits `TOOL_CALLS_PERFORMED`,
renders real details, awaits `TOOL_CALLS_RENDERED`, then saves the full reviewed
conversation. Hooks may edit only the new row and their invocation data; nested
saves, active generations and obsolete owner/display/snapshot state are fenced.
The formatted details escape all text and never evaluate macros. Changed rows
retire approval and require fresh review; interrupted saves must be inspected,
not replayed. This is message persistence only, never an execution receipt or
provider authorization.
Native `ToolManager.saveFunctionToolInvocations(invocations)` persists the same
escaped details and Chat Completion metadata in the selected idle character or
group chat, preserving headerless groups. It awaits `TOOL_CALLS_PERFORMED` with
detached, bounded records and retains hook edits in invocation metadata. Display
text is prepared before that hook, as in source. It does not emit a synthetic
`TOOL_CALLS_RENDERED` without a renderer. Owner, selection, Persona, transcript and
active-generation fences are rechecked before atomic publication. Failed hooks
or stale snapshots do not overwrite the chat; no tool is executed or provider
batch authorized. Native and browser persistence remain separate contracts.


Helper calls do not execute registered tools by default. Explicit
`client_tool_execution:true` without a `tools` catalog selects this registry.
Only that opt-in snapshots registered entries and awaits each optional
`shouldRegister()` once, using source JavaScript truthiness: falsy excludes that
tool and truthy includes it. Rejection still fails preparation. Selection grants
no execution authority. `browser-v105` requires fresh exact-code approval.
The selected definitions, callbacks and metadata remain bound to the generation.
A nonempty snapshot supplies `tools` and `tool_metadata`; the execution opt-in
must remain true through requested-config callbacks. Explicit `tool_metadata`
cannot replace registered metadata. An explicit `tools` catalog instead uses
the manual executor lifecycle and never evaluates registered callbacks.

Optional Helper config `tool_metadata` is opt-in only: it requires
`client_tool_execution:true` and a nonempty validated catalog. Its object keys
must be every and only the exact submitted function names. Each value contains
only `displayName` (a string of length 1–200) and `stealth` (a boolean).
It describes display behavior, never additional dispatch authority.

For each freshly authorized registered call, non-stealth `formatMessage(args)`
is awaited before `action(args)`; `args` is the parsed argument object.
Without a formatter, the execution observation is `Invoking tool: <displayName>`.
The formatter may return a string or `Promise<string>` within 4096 UTF-8 bytes.
Thrown, invalid or oversized formatter results use `Invoking tool: <name>` instead;
the freshly authorized action runs only after cancellation/ownership rechecks.
Actions may return text or JSON-serializable values, synchronously or promised.
Non-string results use source `JSON.stringify` semantics. The serialized result is
bounded to 1,000,000 UTF-8 bytes; serialization failures, undefined results and
oversized output become error receipts without replaying the action. The batch's
existing 1 MiB total receipt bound still applies. Stealth calls skip formatting and omit their
display text, while retaining invocation metadata, protocol rows and durable
journal history; stealth is not deletion or hidden execution authority.

In the approved browser, nonempty, valid non-stealth formatter text appears as
literal **Tool Calling** progress only after a fresh durable per-call claim and
before the action. Each call clears only its own progress on return, failure,
cancellation or realm retirement; stealth has no ordinary progress. Freshly
persisted error receipts are aggregated per batch into a five-second error toast,
with no error UI after cancellation. Its guarded click opens literal
**Tool Calling Errors** details, even after completion, only while the same approved
realm survives. This presentation grants no replay, provider approval or writes.
Native HTTP/headless execution retains unchanged journal receipts without implied
notification UI. It adds no API fields or flags and claims no remaining
`ToolManager` methods or full `toolCalling` support.

Saved ordinary invocation `mes` uses the source collapsed `<details>` presentation,
not `formatMessage` progress text: a `Tool calls: ` summary groups
`displayName || name` values in first-seen order (repeats as `name (count)`), and
`<pre><code class="language-json">` contains two-space pretty JSON. Only the display
copy parses parameters/results as JSON where valid, retaining invalid JSON as
strings; original metadata and parameter/result strings remain unchanged. All
dynamic content is escaped as literal text. Native fixed-policy rendering and
the approved browser independently sanitize `renderedHTML`. Visible tool rows use
the canonical `SillyTavern System` identity and stock system avatar, preventing
participant quote formatting from altering literal JSON. Transient Helper
execution uses the same presentation for visible tool rows, while stealth rows
retain blank `mes`. Formatter receipts remain execution observations. No API field,
permission or compatibility flag changes; this is not full `ToolManager` support.

Ordinary/source `Generate` uses registered tools automatically only when saved
Chat Completion `function_calling` is enabled, reply count is one, the source
and prompt post-processing retain tool history, and recursion depth is below
five. Dry runs, quiet and continue turns never snapshot or execute the registry.
Normal, regenerate and swipe use a new `shouldRegister` snapshot per eligible
round; the browser's callbacks remain bound to that round's exact catalog.
After predicates run, OpenAI/Azure model names starting with `o1`, OpenRouter
names starting with `openai/o1` and names containing `gpt-5-chat-latest` on
those three sources omit automatic `tools` and `tool_choice` before the settings
callback. This also applies to native Helper generation, using the active model
before per-call overrides. Explicit Helper definitions bypass this filter.
The private `sourceTools` callback carries `depth` and returns `{tools,metadata}`;
private `sourceToolRound` carries recursive `depth` without changing source
lifecycle event options. Neither callback authorizes an action or provider send.

Every provider request, including followups, requires its own trusted-parent send
confirmation. One durable admission, caller key, captured connection and chat
lock own the entire recursion. Nonempty intermediary assistant replies are
published before actions; empty tool-only placeholders are omitted except swipe
targets. Visible invocation rows publish before a fresh normal prompt is built,
rerunning macros, World Info and source lifecycle hooks. Intermediate
`sourceTranscript` receipts carry `intermediate:true`; they are accepted only
for that live canonical worker and its journaled source tool round. Live-chat
approval is required to continue after publication; otherwise the partial turn
is retained with `requiresReview:true`, without action execution or followup.

In ordinary generation, any stealth call stops recursion and returns `undefined`.
Its execution receipt remains durable, but no invocation row (including other
calls in that batch) is added to the transcript and no followup is sent. This
differs from the explicit Helper execution extension, which retains protocol
rows and continues. Cancellation, declined followup consent and failures retain
already published intermediary rows and journaled execution outcomes; they never
authorize replay. The native HTTP opt-in below now supplies bounded ordinary tool
rounds; native JS source `Generate` remains unexported, the remaining source
`ToolManager` methods/lifecycle remain unimplemented, and full `toolCalling`
compatibility remains false; approved-browser notifications are separate.

#### Native function-tool execution

Native VM scripts expose the same registration signature through
`SillyTavern.getContext().registerFunctionTool` and `unregisterFunctionTool`.
This context currently supplies these tool methods, not an upstream browser context.
The native runtime shares registrations across its scripts; replacement is by exact
name. Stopping a script removes only registrations it still owns. A replaced
registration is never removed by the old owner's cleanup.

Native scripts also share this registry through `/tools-list`, `/tools-register`,
`/tools-invoke` and `/tools-unregister` (including `/tool-*` aliases). Listing and
direct invocation do not evaluate eligibility or message formatting. A direct
invocation executes trusted script code, not a provider proposal or batch approval.
Registered STScript closures retain captured scopes, use fresh bounded execution
budgets and populate source `arg.*` variables, including arrays and dotted nested
keys. Each invocation has an independent frame. Cancellation and owner disposal
abort suspended closures before later commands; direct recursion is bounded to 64.
Provider-driven closure actions still require the explicit execution endpoint below.

Native `generate`/`generateRaw` capture registered definitions and presentation
metadata when saved `function_calling` and the source provider/model/post-processing
gates permit them. Nonempty explicit `tools` bypass registration and retain the
external-executor contract. The native snapshot runs `shouldRegister` once per
invocation; no action runs during registration, snapshotting or provider proposal.
These calls remain transient and never add transcript rows.

For durable ordinary turns, `POST /api/v1/generations` and
`POST /api/v1/groups/{groupId}/chats/{chatId}/generations` accept
`nativeToolRuntimeExecutionId` (UUID). This explicit HTTP opt-in is separate
from JS `Generate`. It requires a live native runtime in the same account with
the exact selected character or group and chat. Runtime and selection stay fenced
throughout preparation, publication, action execution and followups. The field
participates in normal durable caller-key identity. Omission leaves the existing
generation behavior unchanged.

Only `normal` (also the default) and `regenerate` accept the field. `quiet`,
`continue`, `rawPrompt`, `promptOverrides` and nonempty manual `tools` reject;
an empty `tools` array does not supply a manual catalog. Both character and group
previews reject this field with `422` before registry snapshots, registration
predicates or other runtime callbacks.

Group turns select speakers once and consume submitted input only once. The
original group, complete transcript bytes and ordered character catalog remain
bound during tool approval. External edits, including header-only changes,
invalidate approval. The turn advances its revision after its own transcript,
macro and approved local-variable saves. A second group referencing the same file cannot
reuse the selected runtime. Each drafted member starts at depth zero. Stealth
ends only that member; a silent tool-only result has no reply index and is
listed in `groupProgress.sourceSkippedMembers`. A visible reply carries the
member avatar and the shared generation ID. Group regeneration keeps the old
batch until a replacement reply commits; preceding tool-only results remain in
the execution journal and enter the replacement history with that reply.
No active members means no tool predicates or dispatch.

The opt-in uses the sourceOrdinary lifecycle, including partial transcript
commits instead of the default HTTP generation's single final transcript write.
User and nonempty intermediary assistant rows can publish before per-call action
approval; cancellation or failure does not roll them back. Each eligible round
captures a fresh registry snapshot and reevaluates `shouldRegister` under the
saved source gates: `function_calling` enabled, one reply, eligible provider/model
and tool-history-preserving prompt post-processing. At most five tool rounds
execute per speaker; depth five excludes further registrations. A round's callbacks stay
bound to that exact catalog and registration identities.

Submitting this opt-in explicitly admits those partial publications and bounded
provider followups under one durable admission, rather than the approved source
browser's separate trusted-parent confirmation per provider send. It never
authorizes tool actions automatically. The caller must inspect each journaled
batch and use the existing execution endpoint below separately for **every call**.
Each result persists before visible invocation rows publish and a fresh normal
prompt is built, rerunning macros, World Info and the source lifecycle. Any stealth
call stops with `sourceOrdinaryUndefined`: receipts persist, but no invocation row
for that batch or provider followup is added. Already published rows and durable
outcomes survive cancellation or failure, without action or provider replay.

After inspecting the complete batch through the generation observation API, the
authenticated caller explicitly sends:

`POST /api/v1/tavern-helper/runtime/generations/{requestId}/tool-batches/{batchId}/execute`

```json
{
  "runtimeExecutionId": "<current native runtime UUID>",
  "expectedRevision": "<inspected batch revision>",
  "catalogRevision": "<inspected catalog SHA-256>",
  "executionId": "<caller-owned batch execution ID>",
  "callId": "<inspected call ID>",
  "attemptId": "<unique caller-owned attempt ID>"
}
```

The no-store endpoint verifies the live script and generation owners and unchanged
registrations, then persists batch ownership and the individual dispatch claim.
Only a fresh individual claim runs the captured callback with the journaled JSON
arguments. The request cannot substitute arguments or code. Non-stealth formatting
precedes the action with the same bounds and error receipts as the browser executor;
stealth skips formatting, not protocol receipts. Each result is persisted through
the existing client-tool receipt path before any provider followup.

During freshly approved `formatMessage` and `action` callbacks, chat-scoped variable
APIs, including `replaceVariables` and `insertOrAssignVariables`, and variable
effects from `substitudeMacros` may save only the generation's selected chat. This
applies to ordinary HTTP generation and transient native `generate`/`generateRaw`
when they use that same chat. Saves preserve live transcript rows and update active
chat metadata, so ordinary followup prompt rebuilds and later generation commits
retain the changes. Transient Helper followups extend the admitted prompt without
rerunning macros; later generations read the saved variables. No additional request field is required.

Awaited nested tool invocations inherit this bounded permission. `shouldRegister`,
direct calls outside an approved callback and other scripts do not acquire it.
Detached work cannot write after its callback returns, or after cancellation,
catalog invalidation or loss of ownership, even if the generation later completes;
it cannot fall back to an idle-chat write. Other active/unresolved generations and
message/history mutations remain fenced. This is not full `toolCalling` support.

The response includes the observed `batch`, `idempotent`, `executed` and
`dispatchAuthorized:false`: it is a server execution receipt, never permission for
the caller to execute the action again. Concurrent/repeated attempts cannot run
twice. Changed registrations (including new code with identical definitions),
stopped owners, cancellation and restarted runtimes conflict. A stopped snapshot
cannot resume; after completion the executor binding is released and duplicate
requests must use the generation observation API. An action interrupted after its
durable claim can have external effects without a result receipt. Inspect that
uncertain outcome; never automatically retry it.

This endpoint serves both transient native Helper tools and the explicit HTTP
ordinary opt-in above. Neither exports native JS source `Generate`, completes
the remaining tool-management UI or enables the full `toolCalling` capability.

The approved browser Slash registry also exposes `/tools-list`, `/tools-register`,
`/tools-invoke` and `/tools-unregister`, with their singular `/tool-*` aliases.
They share registrations with `SillyTavern.getContext()`; listing returns all
definitions, without evaluating `shouldRegister` or actions. `/tools-list`
supports the source return modes `pipe`, `object`, `toast-html`, `toast-text`,
`console` and `none`.
`/tools-register` requires source `name`, `description`, JSON `parameters`, a
`formatMessage` closure and the unnamed action closure; `displayName`, `stealth`
and `shouldRegister` are optional. Every invocation copies its closure scope;
parameters bind `arg.<path>`, including serialized arrays and indexed elements.
Closures remain callable after the registration command completes, within the
same approved realm. `/tools-invoke parameters=<JSON object> <name>` is explicit
script execution: it calls the selected action directly, independently of
`shouldRegister`, formatting and provider tool-batch receipts. It does not send a
provider request. It returns string results verbatim or JSON-serialized results,
bounded to 1,000,000 UTF-8 bytes. Errors reject without retry. Commands require
approved data access and an active owned Slash invocation; they do not grant
generation/network approval or survive realm destruction. Registration does not
replace the source tool-management UI, which remains unsupported.

The private callback kind `toolBatch` carries `batch`; its successful
`generation.ack` has no `value`. The browser uses the named batch/call operations
listed below, bound to the invocation, inspected revision and exact catalog.
Only a fresh individual attempt with `dispatchAuthorized:true` grants execution;
duplicate observations never rerun a formatter or action. Cancellation, realm
retirement, lost claims/results and restored/restarted workers never authorize
replay or resumption. Already performed action effects are not rolled back;
inspect uncertain attempts/results instead of trying a replacement invocation.
These adapters do not enable full tool-calling or media compatibility.
With the same independent generation/data approval, `injectPrompts` and
`uninjectPrompts` use the shared native prompt registry, including ordinary HTTP
previews and generation.

Helper `generate` and `generateRaw`, including active and named presets, retain
the invoking runtime's ownership throughout their awaited source lifecycle:
`js_generation_requested` → `GENERATION_AFTER_COMMANDS('normal', {}, false)` →
`chat_completion_prompt_ready({chat,dryRun:false})` →
`generate_after_data({prompt}, false)` → `js_generation_started` →
`chat_completion_settings_ready` → the existing completion events.
After-commands runs after input macro/regex preprocessing and before World Info,
card and prompt assembly; acknowledged variable edits affect that later assembly.
Prompt-ready chat replacement/mutations flow into final-data, whose prompt edits
reach the provider. Preexisting tool history remains verbatim through these
callbacks: a tool-containing prompt allows only an observational, exactly unchanged
ACK, not rewritten tool rows or new tool-execution authority. Awaited lifecycle
events belong to the invoking Helper runtime; they are not also dispatched to
unrelated native runtime listeners. This Helper sequence is distinct from ordinary
`Generate` and direct source raw methods; it adds no transcript rows or replay
authority and exposes no caller-settable lifecycle-owner field.

Managed Helper and source quiet preparations await `WORLDINFO_ENTRIES_LOADED`,
`WORLDINFO_SCAN_DONE` and nonempty `WORLD_INFO_ACTIVATED` in the approved source
event bus, with native listeners excluded. Loaded and scan callbacks may edit
the same source-supported fields as native scripts. In-place arrays, Maps,
Sets, cycles, shared entries and detached original collections retain identity
within one callback. `timedEffects` exposes the actual synchronous source methods
over this preparation's isolated metadata. Changes follow the existing fenced
pre-dispatch effects boundary; books are never written. Final entry edits do
not rebuild frozen prompt strings or change the scanner's activated Set.

`WORLDINFO_FORCE_ACTIVATE` uses full entries with own `world`/`uid` fields,
deduplicated by the source key, with a realm-local 20000-entry/32 MiB queue.
Queued entries retain browser references until captured; their current shape is
bounded again at capture. During a loaded/scan callback, emissions also update
its live external-activation Map. Final-activation emissions target the next
scan. The scanner still applies disable/filter/timing/recursion gates before
forced replacement and cannot activate an unselected book or UID. Only an actual
external-effects reset consumes matching claims. Preview, empty early return,
failure or cancellation before reset retains pending entries. A still-pending
cancelled listener fences new force emissions until it settles; destroying the
realm discards all pending work. There are no cross-worker object handles or
browser callbacks for unrelated ordinary HTTP turns.

The private generation transport uses callback kind `worldInfo`, its canonical
event name and `graph`, a JSON-encoded data-only reference graph. Success ACK
returns the encoded updated graph as `value`. Larger replies upload through
`generation.ack.chunk` with `{invocationId,callbackId,offset,totalLength,json}`:
contiguous 262144-code-unit chunks, except the final remainder, return
`{nextOffset}`. Exact duplicate chunks observe; conflicting or out-of-order
chunks reject. Uploading alone applies nothing. The final `generation.ack` uses
`ok:true,chunked:true` without `value` and validates/applies the complete graph
atomically. Cancellation or realm retirement discards staged bytes. Lost replies
never rerun listeners or automatically retry uploads. Each POST fits the existing
8 MiB companion limit. Kind `worldInfoReset` acknowledges the actual scanner
reset without a value and emits no public event. The graph is limited to 262144
objects and 32 MiB UTF-8; normal argument/ACK limits remain unchanged.
Unsupported functions/accessors/prototypes, malformed references, type changes
of retained objects or oversized graphs reject rather than truncating. Polling
and chunk reads are observation only; an exact repeated ACK never reruns a
listener, and conflicting or late ACKs reject. All scanner callbacks, including
the private reset, share the worker's 32-callback/deadline/byte limits. Nested
shared-worker preparation rejects instead of deadlocking.

Named-preset text substitution uses the authenticated native character/chat macro
context; browser-registered JavaScript macro hooks do not run in the native worker.
Source `getProxyPresetNames()` remains synchronous and returns a detached copy of
the credential-free names captured for that approved realm. Recreate the realm
to refresh that snapshot; `generation.proxies` is a separate asynchronous read.
Ordinary generation and read-only prompt previews derive provider streaming from
the admitted active `stream_openai` preference (defaulting to enabled when absent).
Helper `should_stream` remains an explicit per-call override, defaulting to false,
even with a named preset; source raw/quiet helpers remain non-streaming. Existing
model-specific forced non-streaming rules still apply. Later account edits do not
change admitted calls, and neither conversion saves settings. The final callback
may inspect but cannot change the admitted stream/result lifecycle.

`js_generation_started` is emitted after prompt preparation and publication of
input macro effects, not merely after admission. Before dispatch,
`chat_completion_settings_ready` receives the public request after private
connection overrides. Listeners may edit model, sampling, token limits, stop,
reasoning/verbosity and validated text messages when no tool context is present.
Provider/source, stream/result lifecycle, reply count and tool/Schema authority
are immutable; unsupported or invalid changes fail before dispatch. URLs, headers
and credentials never enter the event. JSON Schema defaults `strict` to `true`
when omitted, while preserving explicit `false`.
OpenRouter `min_p`, `top_a` and `repetition_penalty` are included as numeric public
sampling fields from the admitted settings snapshot. Native listeners and browser
callback ACKs may change or delete them; deletion omits the provider field instead
of restoring its saved value. Nonnumeric/nonfinite edits fail before dispatch.
These edits do not save account settings or change the captured endpoint/key;
later account edits cannot alter an already admitted snapshot.
OpenRouter also projects admitted `openrouter_use_fallback`, `openrouter_providers`,
`openrouter_quantizations`, `openrouter_allow_fallbacks` and `openrouter_middleout`
under the source public names `use_fallback`, `provider`, `quantizations`,
`allow_fallbacks` and `middleout`. Final callbacks may replace or delete these
request-only preferences without changing the connection or saving settings.
The two lists allow at most 256 nonblank strings of at most 200 characters;
fallback switches must be booleans and middle-out must be `on`, `off` or `auto`.
Nonempty provider order creates the wire `provider.order` and defaults omitted
`allow_fallbacks` to true; quantizations can be sent without an order. Empty or
deleted lists omit their wire fields. Only true `use_fallback` adds the fallback
route; middle-out on/off adds `['middle-out']`/`[]`, while auto/deletion omits it.
Deleted preferences are never restored from private settings. OpenRouter may
choose downstream providers/fallbacks according to these preferences; the backend
still sends one request to the admitted OpenRouter endpoint and never replays it.
The admitted active `bias_presets[bias_preset_selected]` is converted before the
final callback to public `logit_bias` for OpenAI, custom, Azure and OpenRouter.
Text uses real offline tiktoken, SentencePiece or model-file tokenizers, never
UTF-8 estimates. Trimmed numeric JSON arrays retain source Uint32Array coercion;
later entries overwrite earlier token IDs. Source Claude tokenization returns an
empty map. Source model gates suppress the initial map for GPT vision, o1/o3/o4
and non-chat GPT-5 on the three GPT sources; custom endpoints retain their own
model behavior. A later callback may add, replace or delete the public map without
re-tokenizing, restoring the preset or saving settings/transcripts. Private custom
YAML remains later, as in source. Other provider formats omit this parameter.
Saved presets are bounded to 1024 entries and 1 MiB aggregate UTF-8 text. Public
maps allow at most 65536 canonical unsigned 32-bit decimal IDs with finite numeric
values from -100 to 100. Invalid edits or unavailable encoders fail before dispatch.
The existing bounded prompt worker owns tokenization, with a 10-second deadline,
256 MiB old-generation limit and a bounded real-encoder cache; provider credentials
never enter it. Tokenizer assets are packaged offline with provenance and SHA-256
pins. OpenRouter uses source-recognized architecture metadata from a successful
explicit connection check while its settings/vault-bound observation is current
(five minutes); absent, stale or unrecognized metadata uses source's name fallback.
An admitted call retains its captured encoding choice. No generation/preview
performs implicit catalog lookup or downloads. This implements bias conversion,
not token-count fitting, prompt trimming or full preset/Instruct compatibility.
OpenAI/Azure `o1*` and OpenRouter `openai/o1*` convert existing system messages
to user messages using the admitted model, before per-call model overrides and
settings-ready callbacks. Custom endpoints and o3/o4 do not perform this frontend
conversion. Later callback role edits remain final except for OpenAI's separate
final-model backend o1 conversion; previews and stored transcript rows are unchanged.
Active `top_k_openai` is converted to a finite number for Claude, AI Studio,
Vertex AI and OpenRouter only. Other implemented sources omit that saved field;
Claude Fable/Opus 5/Sonnet 5 models also omit it, including through compatible
proxies. Numeric strings and zero retain their source numeric meaning. Explicit
Helper per-call/named-preset parameters are a later, separate override. Public
callbacks may change or delete admitted top-k without restoring the saved value;
invalid callback values fail before dispatch.
Claude, AI Studio and Vertex AI expose active `use_sysprompt` as a public boolean.
Listeners may enable, disable or delete it; deletion disables dedicated system
extraction without dropping the text or restoring saved connection settings.
Nonboolean edits fail before dispatch. The flag is converted into the provider's
system representation, not forwarded as a wire field; callbacks do not save it.
Claude `assistant_prefill` is macro-expanded once during provider preparation,
before the public callback. Normal/regenerate and Helper generation use the saved
prefill; quiet and continue with `continue_prefill` omit it. Listeners can replace
or delete the public string; replacement text is literal, not macro-evaluated again.
Nonstring edits fail before dispatch. The adapter trims trailing whitespace and
appends only a nonempty prefill; no private saved copy restores a deleted value.
Macro effects use the existing pre-dispatch publication fence, not transcript commits.
Public reasoning controls follow Source conversion before per-call model overrides:
Claude/Google keep the raw effort (including `auto`); DeepSeek maps min/low to low,
max to max and other non-auto values to high. OpenRouter min with hidden reasoning
becomes none; OpenAI/Azure keep their GPT-specific mappings, and custom Kobold keeps
minimal/xhigh. Public verbosity is present for non-auto values regardless of model;
final wire model gates still decide whether to send it. `include_reasoning` starts
from the active display switch; Helper normal/raw overrides it to true. Listener
changes/deletions are authoritative, with no private effort/display restoration.
Azure active model IDs matching `^gpt-[34]` omit public `reasoning_effort` before
Helper custom-model replacement and the settings-ready callback. A later `o3`
override does not restore the saved effort; a validated listener may supply it.
Other Azure model IDs retain the normal public conversion and final wire gates.
DeepSeek converts an active `top_p` of zero to `Number.EPSILON` before the public
callback. xAI Grok 3 mini, Grok 4 and Grok code omit active frequency/presence
penalties; their stop strings are omitted except for Grok 4 fast non-reasoning.
Only Grok 3 mini retains active xAI reasoning effort (`min` → `low`, `max` →
`high`). These conversions precede Helper custom model/parameter overrides.
Validated callback edits remain effective, including deleting xAI reasoning
effort; private connection state does not restore it afterward.
Active `seed` is omitted for Claude, DeepSeek and Perplexity. Active token-probability
requests are omitted for Claude, AI Studio, Vertex AI and Perplexity; the other
implemented sources project `logprobs`/`top_logprobs` when enabled. OpenAI, Azure and OpenRouter also
omit probabilities for GPT vision, GPT 4.5 and the source-defined reasoning-model
families. Custom endpoints do not inherit those model-name restrictions. These
are pre-callback defaults: validated listeners may delete fields without saved
values being restored, and Google seeds use the provider `generationConfig`.

Helper `generate` (active or named) and `generateRaw` also accept a nonempty `image`
array of at most 128 nonempty string image references, within 6 MiB JSON. References
use the bounded raster data URLs and account-local no-follow paths documented for
`sourceQuiet` below; remote URLs are not admitted. Native and approved browser Helper calls
normalize real `File`/`Blob` inputs in `image` or its array entries to ordinary data
URLs before admission, including requested-event replacements. Native scripts expose both
constructors. Cancellation during local reads rejects without late admission or replay.
Each must contain 1 byte through 4 MiB and declare a supported
BMP/GIF/JPEG/PNG/TIFF/WebP MIME type; empty/unsupported MIME types visibly reject.
Encoded references share the 6 MiB budget and 128-entry array limit. The server
still validates raster bytes; this adds no file envelope or arbitrary fetch. Arrays
follow source input/history ordering, bypass the media-inlining/model probe and do
not apply single-image conversion/compression. Saved `inline_image_quality` is used,
falling back to `low` for absent/empty quality. The provider still validates its wire
format. Invalid or unreadable entries reject the whole invocation before input
macro publication, rather than silently omitting an image. Settings-ready listeners
may edit bounded image messages but cannot change admitted tool authority. Falsy
`image` and empty arrays do not request media. Ordinary active-preset `generate`
also accepts one string image reference on only its temporary user input, including
empty input, gated by active `media_inlining` and the source model probe. Stored
history attachments are neither enabled nor modified. Named `generate` follows
the source raw-plan conversion, retaining active image settings/quality rather
than the named file's values. As with `generateRaw`, an explicit `user_input` ordered
placeholder adds a single image without the media/model probe; history-only placement
requires that probe, and filtered/absent history without `user_input` ignores it.
Consumed singles use source conversion/compression and `auto` as the absent/empty quality fallback.
Unsafe consumed images reject before macro publication; calls never save message rows.

The admitted active `custom_prompt_post_processing` mode then applies source
message merging, speaker names, strict role/placeholder rules and optional
tool-history preservation to the private provider copy. Named-preset `generate`
and `generateRaw` retain this active mode rather than adopting a named preset's
format setting. Custom YAML replacement messages keep their source override
ordering. This does not change saved prompts/transcripts or grant tool execution;
prompt previews still show the pre-wire assembly.

Helper generation resolves source prompt bias after processing the temporary user
input: message `{{bias "…"}}` helpers take precedence, then (only for empty input)
the nearest user/system/narrator row's `extra.bias`, then `power_user.user_prompt_bias`.
The nearest relevant row ends the history search even when it has no bias.
Source message-bias and prompt-bias macro substitutions are separate evaluations;
their effects publish before `js_generation_started` and provider dispatch.
Active-preset `generate` adds the resulting assistant prefix through Prompt Manager.
Named-preset `generate` and `generateRaw` execute the same preparation effects but
do not insert that prefix into the raw plan. This does not implement the browser
context's synchronous `getBiasStrings` API or change ordinary HTTP generation.

Helper raw/named `chat_history` plans use the source's reverse-history tail for
`send_if_empty`: the oldest selected role after clipping or history replacement.
An assistant there adds a literal user filler immediately after the new-chat
boundary and before history/depth injections. Filler macros are not evaluated,
and the filler does not count toward injection depth. Omitted/filtered history
adds none. This applies equally to native and managed-browser Helper calls,
including groups; ordinary HTTP raw generation retains its separate newest-row
replacement rule.


All operations use `POST /requests` with `type:resource`; the usual resource
response encloses the operation result in `{status:"done",result:…}`.

| Operation | `args` |
| --- | --- |
| `generation.start` | `{invocationId, method:"generate"\|"generateRaw"\|"sourceRawData"\|"sourceRaw"\|"sourceQuiet"\|"sourceOrdinary", config}` |
| `generation.poll` | `{invocationId, offset?}` |
| `generation.ack` | `{invocationId, callbackId, ok, value?, error?, ephemeralStoppingStrings?}` |
| `generation.toolBatch.claim` | `{invocationId, batchId, expectedRevision, catalogRevision, executionId}` |
| `generation.toolCall.claim` | `{invocationId, batchId, expectedRevision, executionId, callId, attemptId}` |
| `generation.toolCall.result` | `{invocationId, batchId, expectedRevision, executionId, callId, attemptId, result, isError, displayMessage?}`; optional display text is at most 4096 UTF-8 bytes |
| `generation.cancel` | The **same** `{invocationId, method, config}` as start |
| `generation.models` | `{option?}` using the native model-discovery options |
| `generation.proxies` | `{}` |
| `generation.prompts.register` | `{sequence, registrationId, prompts, options?}` |
| `generation.prompts.remove` | `{sequence, ids}` |
| `generation.prompts.release` | `{sequence, registrationId}` |
| `generation.prompts.poll` | `{}` |
| `generation.prompts.ack` | `{callbackId, ok, value?, error?}` |

`invocationId` is a fresh per-call browser key, separate from the source
`generation_id` alias and the canonical journal `requestId`. Start persists its
admission before work and returns without waiting for the provider or a user
callback. Duplicate starts observe the existing invocation; they never dispatch
again. A cancel arriving before start permanently tombstones that exact start
fingerprint. A late start cannot turn the earlier cancel into a billable request.
Lost replies, restarts, pending receipts and persistence uncertainty never
authorize a fresh invocation or provider replay. Inspect the retained journal
using the canonical observation IDs when available.

`sourceRawData` and `sourceRaw` accept either an admitted character chat or an
attached group chat. Group raw retains idle `this_chid`/`name2`, source-ordered
member names (including disabled and repeated members, omitting missing cards),
and the selected group's macro/history context. Only the prepared text messages
are dispatched; no implicit history, card, Persona or World Info assembly occurs.
The shared chat file fences admission, callback macro writes and private custom
connection macro effects. Local effects may add a metadata header but never
change message rows. Raw calls do not choose a speaker, emit group-wrapper or
Helper lifecycle events, acquire source send controls or clear ephemeral stops.
Snapshots identify the original group, and repeated starts/restored observations
never replay provider calls or output cleanup.

`sourceRawData` returns the redacted provider envelope for OpenAI-compatible
sources. Claude returns `{choices:[{message:{content:text}}],content}`; Google
returns `{choices:[{message:{content:text}}],responseContent}` as in the source
backend proxy. Claude's wrapper takes only the first content block's text;
raw/quiet message extraction instead joins all Claude text blocks with two
newlines. Google takes the first candidate in array order and joins non-thought
text parts with two newlines. These source-only projections leave native
transport decoding unchanged. `sourceRaw` passes extracted text to source cleanup
and rejects an empty cleaned result as an unknown billable outcome;
`sourceQuiet` and direct `Generate('quiet')` permit empty output. Schema results read Claude tool input or
source-visible Google text, preserving the invalid-JSON policy. No projection
grants tool execution or retries a provider request.

`sourceQuiet` binds source `/script.js` and context `generateQuietPrompt`, not a
Helper generation alias. Its config is `{quietPrompt, quietToLoud, skipWIAN,
quietName, forceChId, responseLength?, jsonSchema?, removeReasoning, trimToSentence,
quietImage?}`. The browser normalizes source object defaults and the eight legacy
positional arguments.

Direct `Generate('quiet', options, dryRun)` uses `method:"sourceOrdinary"` with
`config:{type:"quiet",options,input:"",dryRun}`. Non-dry calls use the same quiet
character/group prompt and one non-streaming provider request, without ordinary
command/input/consent callbacks or a saved assistant row. They require independent
`data` and `generation` approval, not ordinary `send` approval; the explicit
group empty-activation publication rules below still apply. Caller options use
source names (`quiet_prompt`, `force_chid`, `quietToLoud`, `skipWIAN`, `quietImage`,
`jsonSchema`). Started/after-commands retain supplied flags and omissions, excluding
`quietName`, `jsonSchema` and `depth` as in source. Direct quiet does not force
`force_name2:true` or apply wrapper defaults to those event arguments.

Direct non-schema output still awaits both source message-cleanup passes and
reasoning processing, then source unblock, but does **not** run the wrapper's
optional sentence trimming or default reasoning removal. Its `sourceOutput`
callback carries `trimToSentence:false` and `removeReasoning:false`; the successful
string, including empty output, is journaled for observation-only recovery with
source method `Generate`. Schema output bypasses message/reasoning cleanup and
returns source JSON extraction. Quiet ignores `depth`, including nonzero values;
it does not start or authorize tool execution.
`dryRun:true` instead uses the read-only source Generate path described above:
no provider, admission, controls, output cleanup or textarea consumption, and an
`undefined` result. It ignores schema/depth and, for groups, uses the first enabled
existing member with blank character name rather than quiet forced/swipe selection.

Provider-backed wrapper and direct quiet await `generate_after_data({prompt},false)`
after `chat_completion_prompt_ready` and before stop/prefill preparation and
`chat_completion_settings_ready`. Listeners may edit or replace `prompt`; the
callback acknowledgement is `{args:[{prompt:messages},false]}`. Only the prompt
key is writable and the dry-run flag cannot change. The same bounded text/raster
data-URL validation applies as to prompt-ready, without tools or remote fetching.
Macro effects use the current admitted callback; duplicate ACKs do not reapply
them. Cancellation or failed validation prevents provider dispatch, without
rolling back previously published preparation/callback effects or replaying work.

Source quiet selects prompt bias from the nearest user/system/narrator row,
falling back to `user_prompt_bias`; an empty or whitespace stored bias stops
history lookup and uses the configured fallback. Bias macros expand after the
quiet instruction and before card fields, and their effects publish before
prompt callbacks. Bias is an assistant control prompt before the quiet system
instruction, not a transcript row; quiet never consumes textarea bias.

`quietImage` follows the source media-inlining/model probe
and the expanded quiet control prompt. Falsy images, disabled media inlining,
unsupported source models and empty expanded control prompts do not consume an
image and may dispatch one text request. Consumed images accept bounded raster
data URLs or authenticated account-local `/user/files/<filename>` and
`user/images/<path>` images (optional leading slash). Image path segments are
decoded once, bounded and checked before no-follow reads; remote URLs, traversal,
unsafe paths and links fail before variable publication or dispatch. Each
image is limited to 4 MiB and 16 million pixels, image transfers to 8 MiB per
preparation and the final prompt to 6 MiB/128 images. Source compression rules
apply (JPEG conversion for other raster formats; 2048px fitting for large
Google/Vertex/OpenRouter inputs). JPEG bytes can differ from browser Canvas.
Catalog-dependent media probes use only the exact settings/credential-bound,
five-minute observation from explicit provider status/model discovery, captured
at admission. Missing/stale observations never trigger implicit discovery.
Branches returning without a provider ignore `quietImage`; general media flags stay false.
Claude and Google convert source system-role image control prompts to user turns;
OpenAI/custom, Azure and xAI retain source image parts. Active-model matching for
`deepseek-v4-flash-vision-exp` is case-insensitive: preparation removes system/assistant
image parts, including system-role `quietImage`, and omits array-content rows empty
afterward. User images and other text remain. This precedes per-call model overrides
and public settings callbacks; callbacks reintroducing non-user images still fail
the provider boundary before dispatch. Caller-owned arrays and stored rows remain
unchanged, including when roles share a content array. OpenRouter media probes
require a matching explicitly observed model catalog.
`forceChId` has no effect in a character chat. In an attached group,
quiet selection follows source swipe activation with system messages allowed,
then first-member fallback; the disabled-member list does not exclude quiet
selection. Numeric `forceChId` is a global catalog index and may select a nonmember.
The temporary character/name is visible before `group_member_drafted` and through
provider/output callbacks, then restored to idle before `group_wrapper_finished`.
The live group wrapper emits `group_wrapper_finished` once even when forced
selection, prompt preparation, a provider or output callback fails. A cancelled,
revoked or review-retired realm receives no late lifecycle callback; observation
never replays wrapper events.
Source group quiet sets `isGenerating()` before wrapper/input callbacks and
restores the idle group flag before `group_wrapper_finished`, or when the live
invocation is cancelled or disposed. This does not set `is_send_press` or enroll
source quiet in Helper stop-by-ID/all or stop-button bindings. Native provider and
independent Helper activity remain visible when a source wrapper finishes.
Character-chat source quiet awaits the private `sourceControls` callback after
admission and before prompt preparation. The approved host shows its actual
source Stop control and acknowledges without a value. Duplicate observations
do not reacquire controls. Quiet cleanup hides the control and emits non-awaited
`generation_ended(chat.length)`; failed and cancelled invocations release their
owned controls too, without acquiring Helper stop bindings or native composer locks.
Provider-backed attached-group quiet activates the actual approved script form's
source Stop control before `group_member_drafted`. Successful quiet cleanup
unblocks those controls before restoring the temporary speaker or group busy
state. Hiding the visible Stop control emits `generation_ended(chat.length)`
without awaiting listeners; it is not the last-message index or a Helper-ended
event. The later wrapper cleanup does not emit a second notification. Missing
controls fail visibly, and duplicate observation never reacquires them.
Zero-member and missing-card-only branches do not enter this control lifecycle.
Browser review binds the complete global catalog needed for these selections.
With an empty catalog, source iframe construction retains the empty character
thumbnail URL (no avatar file or substitute pixels), rather than aborting the
script before its content can run.
The source group wrapper drops `quietToLoud`, `skipWIAN`, `quietName` and
`force_name2` before nested generation: group cleanup uses `quietToLoud:false`,
and depth/outlet lore is not skipped. Invalid forced indices reject before provider
or transcript publication, except that a zero-member group returns before forced
selection. Provider-backed quiet checks the source media-inlining/model probes,
legacy image/swipe/video migration and list/gallery selection. Attachments the
source would ignore do not block a text request. Consumed images use the same
bounded image reader/compression path. Consumed audio/video accepts container-
validated inline data or the same account-local no-follow paths, at most 16 MiB
per item, 128 items and 24 MiB encoded aggregate. WAV, MP3, ADTS AAC, FLAC,
Opus/Vorbis Ogg, MP4 and WebM retain their actual container MIME/kind; malformed,
mismatched or unsupported adapter inputs reject before dispatch. Google maps AV
to inlineData; OpenAI/custom accept WAV/MP3 input_audio; OpenRouter also accepts
video_url when the observed model declares it. Attachment metadata stays unchanged.
Text files use current `extra.files` order followed by legacy `extra.file`:
nonempty inline text wins, otherwise an authenticated
`/user/files/<filename>.txt` is read without following links or fetching URLs.
Files must be valid UTF-8 text, at most 4 MiB each and 8 MiB of prefixes in total.
Prefixes join with two newlines after prompt regex and before reasoning, World
Info and final history macro expansion; stored text/attachment metadata stays
unchanged. Empty attachment collections remain valid; attached empty files retain
the source two-newline prefix. Hidden system rows are not loaded, except enabled
tool-invocation history. Text-completion dispatch and binary-document extraction
remain unsupported.

Quiet output processing uses source-visible reasoning only when `show_thoughts`
is enabled: DeepSeek/xAI use `reasoning_content`, OpenRouter prefers `reasoning`,
and custom prefers `reasoning_content`, with nullish fallback rather than truthy
fallback. Claude thinking blocks and Google thought parts join with two newlines
before the browser runs source reasoning regex. Google uses the first candidate
in array order, matching upstream's `responseContent` wrapper rather than the
native wire decoder's indexed primary candidate.
OpenAI/Azure expose no reasoning in this source helper even if the provider reports
it; the durable journal still retains the provider's normalized reasoning.
Schema responses bypass source reasoning cleanup. No extraction replays a request.

Saved `request_images`, `request_image_resolution` and `request_image_aspect_ratio`
reach the exact source-supported Gemini image models. Enabled image requests set
text/image response modalities, omit function declarations/hosted search and
keep system content in conversation turns. Gemini 3 image models also receive
imageSize. Other models retain their ordinary text/tool configuration.
The decoder accepts image-only and mixed text/image replies, ignores thought
images and preserves continuation signatures. Raster validation and aggregate
output bounds apply before publication. `generatedImages` in generation snapshots
retains validated data URLs even after interruption/cancellation, without saving
a transcript row. Successful ordinary character/group turns persist canonical
account-local `extra.media` image attachments with `source:"api"` and
`inline_image:true`; quiet returns text without publishing attachments. Later
history uses those same stored attachments. No outcome is automatically replayed.

A group may contain 0–32 members. With no members, `kind:"sourceEmptyGroup"`
renders the source system message in the actual browser chat and updates its live
chat context, without appending a transcript row, clearing textarea input, choosing
a speaker, or requesting a provider. This return precedes provider-format and
credential checks. The outer quiet trim/reasoning options retain the source result:
normally `undefined`, `""` after sentence trimming, or `"undefined"` when automatic
reasoning parsing stringifies the untrimmed value. JSON poll omits `result` for
undefined; the journal preserves `sourceQuietReturnedUndefined:true` for exact
observation-only recovery. `sourceQuietEmptyGroup.state` records `attempted` or
`rendered`, and successful presentation has `sourceUiLifecycle.performed:true`
with no invented message/group-wrapper lifecycle events. An uncertain presentation
is never replayed.

When members exist but none resolve to a card, source quiet instead sends the
actual reviewed host `#send_textarea` value, including an empty string, as a user
row. It does not send `quietPrompt`, prepare provider credentials or validate an
unused provider connection. Quiet speaker selection runs once (including any
source shuffle) before provider-backed admission; group/transcript/catalog drift
then rejects instead of selecting again. It does not dispatch a provider. Existing media/file
metadata in earlier rows is preserved without reading or sending those assets;
new file attachments remain unsupported. This labeled input
belongs to the approved browser realm, not the native client's composer draft.
The private
`kind:"sourceInput"` callback performs source bias, user-input regex and macro
processing; `kind:"sourceOutput"` carries `sourceQuiet:true`,
`sourceNoActivation:true`, empty text/reasoning and `quietToLoud:false`, applying
only outer quiet cleanup, retaining ephemeral stopping strings because no nested
provider generation consumed them. The transcript write rechecks group/chat identity,
generation ownership and the approved plan.
Without separate `live-chat` approval, successful poll returns
`state:"done",result:"",requiresReview:true` with `observation.committed:true`.
The canonical generation snapshot retains `sourceQuietUserMessage.state` as
`attempted` or `committed`, plus `requiresReview:true` and
`sourceUiLifecycle:{performed:false,reason:"approval-required",events:[...]}`.
The pending source events are `message_sent`, `user_message_rendered`,
`group_wrapper_started` and `group_wrapper_finished`: they are not replayed in
stale approved HTML. The trusted client destroys that realm before forwarding
the result. Only this invocation's receipt poll remains available to the old
realm; further callbacks, reads and writes require fresh inspection/approval.
Competing prompt-barrier polls and lease renewals fail with HTTP 409 and
`error.details.requiresReview:true`, so the trusted client still requests fresh
review if one reaches the retired bridge before the final receipt poll.
Failed publication remains observable without replay; an attempted uncertain
write is not reported as successful.

The optional `live-chat` capability is off by default and requires `data`.
This generation lifecycle still independently
requires `generation`: it authorizes this exact source-quiet committed append
to advance the approved conversation without destroying its realm or requiring
per-message review. Ordinary character generation has the separate verified
suffix lifecycle above. The private `sourceUserMessage` callback carries
the committed `message`, `metadata` and source `messageIndex`. It first updates
the source chat bindings, emits awaited `message_sent`, renders the real user
row and emits awaited `user_message_rendered`. Only then does it clear the
unchanged source draft and dispatch `input`; edits made during rendering survive.
The current callback can persist local and global variables against their
revisions until acknowledgement or cancellation. Source `group_wrapper_started` and
`group_wrapper_finished` follow. New HTML code blocks may execute under this
permission; the native client composer is not changed. Successful completion
retains `sourceQuietUserMessage:{state:"committed",rendered:true}` and
`sourceUiLifecycle:{performed:true,events:[...]}` without `requiresReview`.
The UI clears live chat when account data is deselected. Changing any approval
requires renewed code confirmation. Manual Slash rows do not require generation,
file changes or automatic Persona selection. Each of those operations still
requires its own permission.
Unrelated transcript/plan changes still require review. Duplicate callback
observations cannot append, render, clear or emit twice. Cancellation, revocation,
owner disposal and plan drift fence continuation after awaited callbacks.
Failed or interrupted presentation retains the committed row and an uncertain
journal outcome; it is never silently retried or rolled back.

It emits awaited source `generation_started` and `GENERATION_AFTER_COMMANDS` for
`quiet`, prepares the current character/Persona/history/World Info, then awaits
mutable prompt-ready and settings-ready callbacks. Quiet input macros precede
card-field and lore evaluation. `skipWIAN` omits the source depth/outlet lore
additions, not normal lore, examples, Persona or the floating author note.
`responseLength` changes only the admitted private request, not saved settings.
`GENERATION_AFTER_COMMANDS` is case-sensitive, matching the source event constant;
no lowercase alias is emitted. Both callbacks finish before provider admission.

Non-schema output sends `kind:"sourceOutput"` with `{sourceQuiet:true,text,
reasoning,quietToLoud,trimToSentence,removeReasoning}` and `sourceGroup:true` for
the source group wrapper's nested cleanup behavior. The browser preserves both
source message-cleanup passes and the intervening reasoning regex, including
their durable macro effects. It unblocks the quiet generation, then applies the
wrapper's optional sentence trim and reasoning removal. Schema output additionally
sets `schema:true`, skips both cleanup passes and reasoning regex, and still
applies the wrapper flags. Empty output is valid. A handled failure without an
output callback may return `sourceQuietUnblocked:true` so the live realm performs
that source cleanup once; restored observations never perform cleanup again.
Source unblocking flushes ephemeral stops without acquiring Helper stop-button
ownership. Cancellation of a suspended callback cannot publish late effects or
acknowledgements. Provider-backed exact final strings remain in the quiet journal
with `committed:false`; the no-activation user publication above is separately
marked `committed:true`. Duplicate starts and restored observations never dispatch,
republish a row or rerun callbacks.


Poll returns an inner result with `state` equal to `pending`, `callback`, `done`
or `error`. A callback has a stable `callbackId` and a nonnegative integer
`macroEpoch` watermark. The watermark advances only after native generation macro
effects are published. The browser drains prior effects, binds the exact callback
and refreshes its variable snapshot when this epoch changes, before awaited user
listeners/filters; all callback effects drain before ACK. Consecutive callbacks in
one streaming frame reuse the snapshot, without redundant full variable reads.

Cancellation releases the callback scheduling lane even when a source listener
never returns. JavaScript itself is not terminated: until every detached cancelled
listener settles, browser macro evaluation and local/global variable replacement
reject before effects. Read-only variable snapshots and callbacks without macro
evaluation can continue. Destroy and reapprove the realm if such a listener never
settles. Its late result is discarded without an ACK or inherited write token.

`kind:"event"` includes `event`, `args` and optional `undefinedIndices`, while
`kind:"filter"` includes `filterId`.
An internal `kind:"lifecycle"` callback carries `boundToStopButton:boolean` after
source config conversion and before preparation. It changes only the browser's
stop-binding bookkeeping, emits no user event, and accepts success without `value`.
The same callback remains pending until its matching acknowledgement. Repeated
polls/chunk reads must not rerun user code. Successful requested-event and
settings-ready acknowledgements use `value:{args,undefinedIndices?}`; the latter
echoes one mutable public request object for native revalidation. Other
observational events need only `ok:true`, without echoing their generated text.
Filter success uses a boolean `value`. Exact repeated acknowledgements are
idempotent; conflicts fail.

The browser includes its current `ephemeralStoppingStrings` in callback ACKs:
at most 128 strings/64 KiB aggregate UTF-8, preserving empty strings and literal
macros. The native worker captures the latest vector after request filters and
before generation admission. That exact vector participates in the journal
fingerprint and remains fixed for provider stops and streamed cleanup. Permanent
settings-derived stops precede it. Post-admission edits do not change accepted
work. ACK fingerprints include this vector; conflicting repeats never reapply it.
Stop-button binding follows converted `should_silence`, not streaming mode. Only
the last bound call flushes the realm's shared ephemeral list on success, error,
explicit stop or disposal. Silent calls and named-preset conversion failures do
not acquire that binding or flush pending strings. No ephemeral state is saved
to account settings or transcripts, and no new provider authority is granted.

Actual delegated `#mes_stop` clicks cancel the realm's configured, bound Helper
calls through the private managed transport. Silent calls and calls suspended in
`js_generation_requested` are not button-bound and survive the click. Cancellation
does not wait for stopped listeners, and each cancelled Helper call emits one
`generation_stopped(id)` observation. The installed source's separate button
handler still emits the unscoped main-stop notification. Programmatic
`script.js.stopGeneration()` remains distinct: it aborts the realm-local source
controller with `Clicked stop button` and returns true even while idle or already
aborted, as the source controller exists at initialization. The source
`setExternalAbortController` replaces only that controller; setting it to null
returns false on stop but still emits the unscoped notification. A visible
realm-owned `#mes_stop` is hidden before `generation_ended(chat.length)` and then
`generation_stopped()`; repeated stops do not repeat the ended event. The chat
length requires the complete approved snapshot, not a paged or invented count.
Source quiet Generate replaces its controller after the outer started listeners;
nested group members inherit that signal. Quiet cancellation binds directly to
the signal, so an indefinitely suspended stopped observer cannot delay cancellation.
Helper ID-scoped stopped notifications do not cancel quiet. A private synchronous
main-stop boundary also fences quiet before controller installation, including
an old aborted or null source controller. Unscoped stopped events remain a fence;
awaited lifecycle callbacks cannot revive a cancelled admission. Source raw requests retain their separate
controllers and subscribe to every source stopped event. Completed/retired quiet
calls detach their signal listeners. Programmatic main stop never acquires Helper
controllers or cancels another realm's work.

External controller replacements switch quiet's signal ownership immediately
after the initial reset and before provider capture. Already-aborted or null
replacements cancel that preparation without requiring a stopped notification.
The signal is captured before settings-ready listeners; later replacements
cannot retarget that provider call. A completed call's controller has no authority
over a subsequent invocation.
Approved-browser `/stop` (`/generate-stop`) uses this same source function and
returns its Boolean as a pipe string. It does not fall through to native
selected-chat cancellation or claim that a provider has stopped. Automation
commands remain independent of the blocked input; the interrupted generation
pipeline cannot continue or replay. Helper's separate controller rules above
remain unchanged.

Native `/stop` and `/generate-stop` target the selected character or group and
chat, including work started outside Helper. Another group using the same
transcript blocks writes but cannot cancel that work. Idle, already stopping
and unrelated turns return `false`. Repeating a command ID observes the prior
result without cancelling a later turn.

Persistent prompt mutations use a single increasing owner-local `sequence`
(1..2048), durable admission and exact receipts. Registration IDs are UUIDs;
an owner can create at most 128 registrations of at most 128 prompts each.
Duplicate mutation receipts do not reinstall prompts. A handle releases only
its own registration; it cannot delete a later replacement with the same prompt
ID. Explicit ID removal acts on the current shared registry entry.

Before native collection, including ordinary HTTP preview/generation, the server
requests a `kind:"barrier"` callback. Newly reviewed `browser-v67` realms with
data plus generation approval can use source `setExtensionPrompt` and its shared
`extension_prompts` registry. The barrier resolves a detached source snapshot's
predicates once in sorted-key order, then drains registrations queued before or
during those predicates. It acknowledges
`value:{watermark:sequence,extensionPrompts:{...}}`; a barrier without
`extensionPrompts` contributes no source entries. An uncommitted watermark rejects.
The optional source map retains literal keys and `{value,position,depth,scan,role}`
only, at most 128 entries and 1 MiB UTF-8 in the combined native collection.
Position is `-1`, `0`, `1` or `2`; depth is `0..10000`, role is `0..2`, and one
value is at most 65536 UTF-16 code units. Source filters remain in the realm;
false omits, rejection stops preparation before dispatch, and cancellation or
ownership loss prevents late results or later predicates. This is the managed
collection contract, not a replacement for upstream DOM query helpers.
Source values are per collection, never cached or saved to settings. Native
Slash and persistent Helper injections retain their existing namespaces and
precedence. Replacing, deleting or clearing the source registry affects the next
collection. Source raw dispatch paths that bypass collection remain unchanged.
Source `/script.js` also exports `getExtensionPromptByName(name)` and
`getExtensionPromptMaxDepth()` (10000). Named queries return `''` for missing or
excluded entries, await source-truthiness predicates with the original entry as
`this`, then expand that entry's current value without trimming. They propagate
predicate failures and recheck ownership before macro evaluation. Managed
collection uses the same predicate receiver but keeps its pre-await data
snapshot. `getExtensionPrompt(position=0,depth=undefined,separator='\n',role=undefined,wrap=true)`
selects sorted registry entries by position, optional depth and optional role.
Selected predicates run sequentially with their original entry as `this`;
included current values are trimmed, joined, optionally wrapped and expanded
once. Empty results do not evaluate macros. Separators must be strings of at
most 65536 UTF-16 units; joined input is at most 1 MiB UTF-8. This deliberately
fixes upstream's `Array.filter(async ...)` behavior: false excludes and rejection
fails, rather than silently including excluded text or detaching rejection.
Ownership loss fences later predicates and macro evaluation. The registry's
entry bounds apply to queries as well as collection.
Source calls cannot race past their earlier registrations. A persistent
filter stays in the browser and crosses JSON only as
`filter:{__nativeGenerationFilter:registrationId}`. The control mailbox returns
`{sequence,callbacks,releases}`; filter callbacks include `registrationId` and
`promptId` and require a boolean acknowledgement. Polling continues while user
filters wait. Cancelled callbacks cannot later publish or be acknowledged as
new work; exact repeated acknowledgements are observational only.

`once` registrations expire on native terminal generation, not preview.
Cancellation drains suspended filters without destroying other registrations;
preview disconnect also cancels its pending filter without consuming `once`.
Owner disposal/revocation removes its registry entries without removing newer
replacements. Uncertain or failed serial mutation receipts fence collection;
the queue is not retried. The existing approved-chat boundary still applies:
a committed turn changes that snapshot and requires a new inspection/approval
before the browser realm can continue. This is not unrestricted source lifecycle
parity.

The client awaits the real source event listeners while continuing terminal
observations. External cancellation settles a generation without waiting for a
suspended callback or sending a late acknowledgement. Idle
`stopAllGeneration()` returns `true` without a provider cancellation or synthetic
stop event. Requested-config changes, including deleted fields and per-request
filter functions, round-trip before native normalization. Only
`injects[].filter` functions become opaque per-invocation callback IDs; the server
never evaluates arbitrary source functions. Top-level undefined event arguments
round-trip through `undefinedIndices`. Mutating a completion-event payload does
not rewrite the provider's saved output.

Per-call injection filters run only for active-preset `generate`. Source raw
assembly (including named-preset `generate`) ignores per-call `filter` and
`should_scan`, inserting their content at depth after World Info regardless of
`position`. Registered `injectPrompts` keep their filters, scan flags and positions
on all paths.

Large poll responses use `state:"chunk"` with `offset`, `nextOffset`,
`totalLength` and `json`. Each `json` contains at most 262144 UTF-16 code units
from one immutable serialized normal response. Read successive offsets until
`nextOffset:null`, join the pieces, then parse once and handle the normal result.
Do not acknowledge an incomplete callback. Generation text, reasoning and tool
proposals are not silently truncated to fit a mutation receipt; the durable
receipt retains compact invocation/observation metadata instead.

Per owner, at most 128 invocations may be retained and eight may be active.
Each invocation permits at most 16384 callbacks, with four pending at once.
JSON arguments/acknowledgements are limited to 6 MiB, one encoded response to
64 MiB, and retained transport/configuration to 128 MiB; byte quotas use UTF-8,
while chunk offsets use UTF-16 code units. Invocation IDs are 16–128 URL-safe
opaque characters. Source streaming backlog is bounded to 1024 callbacks or
32 Mi UTF-16 code units. Exceeding a quota fails visibly and retains canonical
observation IDs when available; it never silently trims output or replays work.

Cancellation remains usable while a source callback is unresolved. Owner stop,
lease expiry, revoked approval or realm destruction disposes the native bridge;
it does not wait for arbitrary user code or replay an interrupted provider call.
Stopping a completion callback preserves an already `done` journal and its full
result. This disposal does not release the durable browser-owner barrier:
actual realm-destruction acknowledgement is still required.


## Native runtime

`GET /api/v1/tavern-helper/runtime` returns `available`, `mode`, `revision`, `active`, the selected preset/character/chat, per-script state, and bounded diagnostics. An active owner also has an `executionId`; it changes when the runtime is replaced. The persisted mode is `legacy` by default.

`PUT /api/v1/tavern-helper/runtime/mode` requires `{ mode, expectedRevision }` and optionally accepts `presetName`, `characterId` or `groupId`, `chatId`, and `nativeContext`. Modes are `native`, `legacy`, and `browser`. A native-mode transition stops the current native owner, persists the selected mode, and starts enabled native scripts in global → preset → character order. Switching to `legacy` or `browser` stops native execution but does not start a client adapter. An unresolved browser owner must first acknowledge actual realm destruction before another mode can take ownership.

`POST /api/v1/tavern-helper/runtime/start` and `/reload` accept an optional `{ presetName, characterId, groupId, chatId, nativeContext }` body and replace the native owner. Select at most one of character or group; a chat requires a target and a group requires an attached chat. Reload or change the mode explicitly to apply a new execution context; editing saved data alone never runs it.

`nativeContext` uses the generation API's device/UI whitelist: `input`, `firstDisplayedMessageId`, `isMobile`, `locale`, `timeZone`, and `lastGenerationType`. Validation occurs before any previous owner is stopped or mode settings are written. Each admission captures a detached, immutable snapshot for native macro substitution and Helper `generate`/`generateRaw`, including group calls. Script-only reload and preset-scope handoff retain that owner's facts; a new start/reload without facts clears the old snapshot. Facts are not persisted, returned in runtime status, or inferred from the backend device. The client sends its current locale, time zone and responsive mobile state when switching mode or reloading.
For standalone native macro calls, `lastGenerationType` uses that snapshot, including an explicitly empty string; omission retains the historical `normal` default. Actual admitted generations still use their accepted generation type during prompt assembly, rather than treating a previous-type fact as a requested generation kind.

Native `/is-mobile` returns the admitted `isMobile` as `"true"` or `"false"`, matching the source command's boolean string. Without that fact it rejects explicitly rather than guessing. Existing macro defaults when no device facts were supplied remain unchanged; this command does not imply a browser DOM or live composer bridge.

Native-script `loadPreset` (also used by `/preset`) serializes activation with the runtime lifecycle. It drains already queued saves, validates the replacement preset scripts and duplicate IDs before activation, and replaces only preset-scoped instances. Global and character instances keep their callbacks and state; their preset variables target the new scope. Deferred preset-variable updaters reject if the preset changed, even when both variable documents have identical values. Successful activation emits `oai_preset_changed_after` and then `preset_changed({ apiId: 'openai', name })`; provider connection changes still require separate confirmation.

The native Slash catalog includes `/prompt-post-processing` (`/ppp`): an empty
invocation queries without writing; selections trim and lowercase the value.
Allowed source options are `none`, `merge_tools`, `semi_tools`, `strict_tools`,
`merge`, `semi`, `strict`, and `single`. `none` stores and returns an empty string;
a later query returns `none`. Invalid and historical non-option modes such as
`claude` reject before later pipeline effects. Only this fixed setting is writable,
after queued-save, active-revision, owner, selection and cancellation checks;
generic active-preset connection edits remain forbidden. Future provider
admissions use the new mode; previously admitted calls retain their captured mode.

Before queuing that handoff, `loadPreset` and a selecting `/preset` emit
`oai_preset_changed_before({ preset, presetName, presetNameBefore, settings, settingsToUpdate, savePreset })`.
`preset` is a detached, credential-redacted native preset object, using raw
fields such as `temperature` and `prompts`, not the Helper `settings` projection.
Listeners may await and add, edit or remove its known public non-connection fields for this activation only. The
named file is unchanged, private leaves retain their server-side identity, and
callback references are detached again before entering the lifecycle queue.
Connection fields, credentials and Helper script-scope changes reject before
the settings write. Owner loss, a changed named file or changed active preset
settings also reject without activation or automatic retry; unrelated settings
changes are preserved. The original selection remains visible during the
callback, while `settings.preset_settings_openai` already names the incoming
preset, matching the source BEFORE event. This staged identity cannot be changed
by a browser ACK and grants no connection authority. The remaining `settings`
fields are a detached, redacted current raw-settings snapshot, including the live
preset-variable subtree. Public non-connection setting edits
and deletions are applied atomically with activation, before the incoming preset
overwrites its own keys. An omitted incoming field retains the callback's value;
removing a current setting deletes it unless the incoming preset supplies it.
The final combined state is validated before writing. Credentials, connections,
unknown setting aliases and Helper script-scope edits reject without activation.
Explicit deleted aliases remain absent after settings reloads and unrelated saves,
even when packaged defaults define them; an incoming preset's explicit value wins.
Retained preset/settings callback objects have no authority after the handoff.
`settingsToUpdate` is one live source control table per execution world, with
entries `[selector, settingsKey, isCheckbox, isConnection]`. Deleting a row,
deleting/reinserting it to change order, and redirecting a known public scalar
alias with an empty selector affect both application and later saves. Colliding
aliases apply in table order; saves read each row's current alias. Deleting the
`extensions` row suppresses its application reset and omits it from serialization.
Mutations survive later callbacks and preset switches, but reset on runtime
replacement or browser-realm destruction. Replacing only the event's table
property does not replace the live table. Browser snapshots exclude connection
rows and retain the same public table object across callbacks.

Unknown rows, private/connection alias redirection, and changed nonempty selectors
reject before publication. Prompt/order/extension aliases retain their protected
identities. Empty selectors suppress source input handling; existing nonempty
selectors remain descriptive and do not execute upstream DOM input, model-list,
reconnect or status handlers. The connection flag only gates application against
`bind_preset_to_connection`; it never grants connection consent or weakens the
fixed credential/private-field checks. This is bounded mutable-table behavior,
not complete source preset UI compatibility.

The callback `await savePreset(name, settings?, triggerUi = true)` serializes that
raw-settings shape with the source preset mapping and returns `void`. Omitted or
`undefined` settings capture the live source settings object at call time, including
earlier edits in the same listener; later edits do not change the pending save.
Existing private leaves stay server-side. Passing `false` saves only; it neither selects
the preset nor changes active settings. An awaited browser save updates that
named preset's public cache before returning, so the source `getPreset(name)`
immediately reads its saved contents. The default saves and then selects
through the same lifecycle and connection-consent checks as `loadPreset`.
A nested selection supersedes the pending outer operation, which rejects rather
than overwriting it. If saving succeeded but activation cannot be confirmed,
the callback reports `409 unknown` with no automatic retry; inspect both the
named file and active settings. Owner, selection and file-revision checks apply
after pending saves and at activation. Only the callback's own successful file
writes advance the outer operation's expected revisions. A save-only creation
also advances its inspected catalog without changing the already chosen fallback;
foreign catalog additions before or after that save still reject. Saving its
target rebases unchanged read-only metadata while preserving detached public
edits; explicit read-only edits still reject. Callback authority
expires when either its emitting or receiving script instance stops, even if a
surviving script retained the function. This is not the full browser UI contract.

A target preset without `extensions` clears the previous active preset's
extensions instead of inheriting its scripts, variables or regex entries.
The account-wide extension settings and target preset file remain unchanged.

Selecting the same preset name applies its saved settings and emits the after-change events without restarting its existing script instances. Changing away and back creates a different preset scope: a pending variable updater from the first scope still rejects even if the name and values match again. Slash cancellation is rechecked at the actual activation boundary, so a cancelled queued `/preset` cannot publish settings later.

Native `getScriptTrees` returns an isolated source-schema snapshot. Parsing applies
source defaults and string coercions, strips undeclared tree/button fields, and
retains arbitrary script `data` keys. Folder color defaults to the account's
`power_user.quote_text_color` (empty when no native color is configured).
`replaceScriptTrees` returns `undefined` synchronously; synchronous
`updateScriptTreesWith` returns the normalized detached tree array immediately,
while a Promise/thenable updater returns a Promise of that array. Invalid trees
and duplicate enabled IDs reject before changing the execution store.
The native 7 MiB document, nesting-depth and tree-count bounds, JSON serialization,
and structured-clone checks run before publishing; rejection leaves the current
tree and subsequent valid saves intact.


Tree changes enter the revision-checked save queue and differential runtime
reconciliation, serialized with preset selection. Unchanged script realms retain
their local state; changed code/names restart only those realms, and disabled or
removed scripts stop. HTTP event/button replies drain the queued work. A script's
synchronous return confirms the in-memory change, not completed disk persistence;
save failures remain visible in runtime diagnostics and fence later writes until
reload. Deferred updaters pin the original scope and complete tree snapshot,
including script data, and cannot overwrite an intervening update or a newly
selected preset.

Button catalogs and bound name/info/button reads use the current enabled tree
immediately, including within the replacement callback. They do not wait for
realm reconciliation: new buttons appear, disabled/removed buttons disappear,
and a self-removed script reads empty name/info/buttons. Its bound metadata
setters become no-ops until the old realm is stopped. Button updaters retain
synchronous array returns and support Promise or callable-thenable results.
Replacing buttons with a deeply equal list does not save the scope. Append
checks names against the original list only, so new same-name entries keep
their order and share one event ID. The deprecated `eventOnButton(name, fn)`
returns `undefined`; use `eventOn(getButtonEvent(name), fn)` for a subscription.

Current and explicitly named script-variable reads/writes resolve the same live
enabled definitions, including newly enabled scripts whose realms have not yet
started. Missing/removed destinations read `{}` and ignore writes. A pending
variable updater is fenced to its original definition as well as its data; an
intervening tree replacement rejects it even if the copied data is unchanged.
`updateVariablesWith` and its bound counterpart return the updater's exact valid
object, synchronously or after Promise/callable-thenable resolution. Validation
and persistence use a separate bounded JSON copy: omitted `undefined` properties
remain on the returned object, and later edits of it do not alter saved variables.

Native-script `renamePreset` and `deletePreset` use that same lifecycle queue, including the save drain. Deleting an active user preset selects the first remaining catalog entry, as the source does. An absent rename destination is created from the Helper projection captured before deletion callbacks, with source prompt normalization; public native-only root fields and legacy prompt/name aliases are omitted, while write-only leaves remain server-side. Later BEFORE saves of the outgoing file do not change this detached copy. When the destination already exists, it is left untouched and the original is still deleted; a same-name rename therefore deletes that preset too. Successful calls return `true`. Both paths apply the deletion lifecycle and do not necessarily select the destination. Provider/connection checks and duplicate enabled-script checks still run before activation. Global and character owners remain live while the preset scope is replaced. Ordinary HTTP preset management retains its separate occupied-name rejection and inactive-user-delete restriction.

The live native owner's preset catalog preserves its initial order and appends
successful creations and renamed copies. Script instances and `/preset` use the
same order; active deletion/rename fallback does not alphabetize newly added
entries. Catalog drift is checked again at an awaited activation handoff.
Saving `in_use` Helper variables updates the actual preset scope without detaching
running script objects. Subsequent scope/script persistence retains the change;
pending updates reject even after selection leaves and returns to identical
public preset settings.

Native `replaceTavernRegexes` and `updateTavernRegexesWith` accept
`{ type: 'preset', name: 'in_use' }` (the default preset target) or an explicit
named preset. Active edits change only `extensions.regex_scripts`; named edits
do not activate or alter the active snapshot. Both preserve unrelated private
prompt/extension/provider fields server-side and leave regex execution grants
unchanged. Updaters pin their target options and relevant native revision before
awaiting the callback and return its exact array only after a successful save.
Missing named targets read as `[]`; replacement is a no-op and never creates a preset. A newly created
or modified target during an updater conflicts rather than receiving stale rules.
Private-bearing regex arrays remain atomic and reject changed public copies;
no private array identity is inferred from rule IDs. These native writes do not
fabricate source DOM rerenders or grant character/preset regex execution.
Successful writes coalesce for one second. With a connected display, the runtime
requests one redraw and awaits rendered callbacks for the mounted rows before
`CHAT_CHANGED`. A failed redraw produces a diagnostic instead of a chat-change
event. Without a display, only `CHAT_CHANGED` fires.

Batch message swipe arrays replace to the maximum supplied length, including
zero. Supplied short arrays do not recover old tail elements; omitted arrays may
retain old values, with source empty defaults and selected-index clamping.
An inherited index may be a canonical decimal string such as `"1"`. Malformed
indices such as `"01"` reject instead of selecting a different branch. A batch
array replacement can supply a new numeric selection explicitly.
`setChatMessage` expands supplied or selected fallback text through the native
macro worker without edit/storage regex. Local variable effects and the edited
row share one JSONL publication; global effects can precede an uncertain file
write and must not be automatically retried. Owner, selection, Persona,
transcript, generation and global-variable checks fence prepared writes.

Legacy edits preserve numeric-keyed swipe-variable maps for in-range selections;
expanding an existing swipe array still requires array-backed variables.

Batch `extra` edits update numeric-keyed legacy `swipe_info` maps in place,
preserving the other swipe entries.

`setChatMessages` does not expand text. New user messages use the current Persona
name unless an explicit sender is supplied, and late identity changes reject.

Helper Persona deletion rejects a missing/symlink/non-file registered avatar
before changing Persona metadata, defaults or the successor. This also applies
to unselected defaults; ordinary HTTP Persona deletion keeps its separate policy.

These filesystem and settings changes are not a transaction. An unchanged rename copy is removed if selection fails before activation begins. After an attempted settings write, an error does not trigger automatic compensation or replay. If settings switch successfully but removal fails, the runtime still completes its handoff to the replacement and reports the removal error; inspect the remaining files and current selection before trying another mutation.

`POST /api/v1/tavern-helper/runtime/stop` disposes owned timers, subscriptions, macros, prompt injections and pending helper generations, then drains queued saves. Send `{ executionId }` from the inspected status to prevent a stale client from stopping a replacement owner; a mismatch returns `409`.

`POST /api/v1/tavern-helper/runtime/scripts/:scriptKey/reload` restarts one loaded script. `POST /api/v1/tavern-helper/runtime/scripts/:scriptKey/buttons/:buttonName` requires `{ executionId, instanceId }` from the inspected runtime status and its `scripts` entry. The script-level UUID is also its Slash `instanceId` and log `logId`; it changes on both single-script and whole-runtime reload. Missing/invalid bindings return `400`, replaced/stopped owners `409`, without dispatching a new click. Ownership is rechecked between asynchronous listeners and while draining saves; effects already performed cannot be rolled back. Listener/save failure is an error, not a successful delivery. Never automatically retry a failed/lost button response. The script must be active and its button controls enabled; at least one same-name button must be visible, so an earlier hidden duplicate does not hide a later visible button. Missing or hidden-only buttons return `404`. Encode both path values as URI components.

Native conversation composers show the running selection's visible script buttons in runtime/button order, preserving literal names and composer focus. They observe runtime status without starting scripts or switching context. Optional `selection:{kind:"character"|"group",id,chatId}` binds a button request to that exact conversation and is rechecked across awaited callbacks; malformed selection returns `400`, mismatches `409`. Another group sharing a chat is not the same selection. Settings-only clients may omit this field. Hidden, disabled, stopped and other-conversation controls are not dispatched. Failed or lost clicks are never automatically retried.

`POST /api/v1/tavern-helper/runtime/events` accepts `{ event, args? }`; names have at most 256 characters and `args` at most 64 items. For `message_swiped`, `message_sent`, `message_received`, `message_edited`, `message_updated`, `user_message_rendered`, and `character_message_rendered`, listeners receive the first argument parsed as an integer; invalid indexes skip that listener, matching the source event wrapper. Listener failures appear in runtime diagnostics. Script-state persistence conflicts are reported there rather than overwriting newer settings.

Clients reporting a scoped event may additionally supply all three fields:
`executionId`, `selection:{kind:"character"|"group",id,chatId}` and UUID `eventId`.
They bind the inspected active native owner and exact conversation. Partial
bindings reject, as do stale executions, another group sharing the same chat,
and reused IDs with different payloads. Selection IDs use the safe resource-ID
rules and at most 240 UTF-8 bytes. Bound arguments are limited to 1 MiB serialized
JSON and 128 nesting levels. The server records the ID before callbacks: fresh successful
delivery returns `emitted:true,admitted:true,status:"done",eventId`; exact repeats
return `emitted:false,admitted:false,eventId,status` without waiting for or
reexecuting callbacks. Status is `running`, `done`, `error` or `cancelled`.
A runtime retains at most 4096 IDs without eviction; exhaustion rejects before
effects. A failed or lost fresh response never permits replay under another ID.
This event API reports a caller observation; it does not certify DOM rendering
or authorize a message send or provider request.

The native client captures this binding before a local generation admission.
For its successful committed normal/regenerate/continue result, it reports only
the affected user/AI rows actually committed to its visible rendered DOM, user
before AI. IDs are source zero-based message indexes, excluding a metadata
header; headerless group message zero stays zero. No rendered event is inferred
from initial history, raw view, paging, reload, recovery or quiet/failed output.
Because native generations atomically publish user and AI together, the user
rendered callback follows provider completion, not the upstream pre-provider
user-render phase. Callbacks receive no automatic permission to send another
message. A stopped/replaced owner cannot receive a late notification.

Committed character generations deliver `message_received(messageId, type)` to
native script listeners, retaining the numeric index and source generation type.
Quiet and transient Helper calls do not synthesize a received transcript row.

`initializeGlobal` publishes a shared in-memory root reference. The public
`TavernHelper.waitGlobalInitialized` only waits; the iframe-bound
`waitGlobalInitialized` installs a configurable live getter under the original
name, including a literal dotted property name. Reinitialization changes what
existing getters read. Already-published `Mvu` is prebound for new scripts with
the source's assignment-ignoring setter. Bound Mvu waits check `stat_data` on
the first or last ten messages' selected swipes, immediately and at 50 ms
intervals, with a 5000 ms loading safeguard; the public wait does not poll data.
Native owner stop/reload rejects outstanding waits and cleans their timers and
listeners. Runtime-global/prototype overrides reject. Chat readiness reads use
the strict 8 MiB / 10000-message character-chat snapshot; unsafe/corrupt storage
and selection changes reject rather than being mistaken for a loading timeout.

`TavernHelper.errorCatched(fn)` returns a wrapper that keeps the return value
or thenable chain and rethrows the original failure. The global `errorCatched`
is the iframe-bound `TavernHelper._bind._errorCatched`: it also logs the error
under the current iframe name and prefixes the notification title with it.
Both record a runtime diagnostic and send a literal error toast only when a
matching display is connected. They never wait for, or retry, delivery. Native
stacks show the script's own frames, not host paths or imported module URLs.

`GET /api/v1/tavern-helper/runtime/scripts/:scriptKey/logs` returns the current instance's ephemeral iframe logs and an opaque `logId`; entries are source-style `{ iframeName, level, message, timestamp }` projections. The native identity is `TH-script--<script name>--<script id>`; other caller-defined names are limited to 128 characters. Each message is capped at 2048 characters, one script instance retains at most 16 iframe names, and the runtime retains at most 2048 entries / 1 MiB of iframe-name and message characters in aggregate. Restarting or stopping a script discards its logs.

`DELETE` on the same path requires `{ logId }` from the inspected response. A script replacement returns `409` without clearing the new instance's logs. Reads are `no-store`; logs are not persisted.

### Native Slash execution

`resources.tavernHelperSlash` advertises a bounded STScript executor, not the
complete browser command library. In an active native script, `triggerSlash`
and `triggerSlashWithResult` execute the same native registry and return its
pipe. Unknown commands and unimplemented UI/provider/extension callbacks fail;
registering metadata in an isolated extension iframe does not install a backend
callback. The standalone chat-data adapter has no execution owner and retains
its unsupported guard.

All paths below begin with
`/api/v1/tavern-helper/runtime/scripts/:scriptKey/slash`; encode path components.
Every response is `Cache-Control: no-store`.

| Method and suffix | Contract |
| --- | --- |
| `GET` | Inspect `{ scriptKey, instanceId, commands: [{ name, aliases, returns, helpString, namedArguments, unnamedArguments, splitUnnamedArgument, rawQuotes }], limits }`. Only actually registered native callbacks appear. |
| `POST` | `{ instanceId, commandId, command, parserFlags?, debug? }` returns `202` with an execution snapshot and `admitted`. `debug` must be a boolean; true pauses before the first executable command. The debug choice is part of the command fingerprint. An identical repeated ID is observation only (`admitted:false`); different text, flags or debug mode with that ID returns `409`. |
| `GET /:commandId?instanceId=...` | Observe without executing. States are `running`, `cancelling`, `done`, `error`, `cancelled`; terminal observations include `finishedAt`. Debug admissions additionally expose `{ status: running|paused|finished, pauseId, frames: [{ commandName, start, end }] }`; each pause increments `pauseId`, and frames expose names and UTF-16 source ranges, never command text or argument values. |
| `POST /:commandId/debug` | `{ instanceId, action, pauseId }` controls only the currently observed pause. Actions: `resume`, `step`, `stepInto`, `stepOut`. Supply the `pauseId` from that exact paused snapshot. Stale/duplicate controls return `409`, including after execution reaches another pause; malformed tokens return `400`. |
| `POST /:commandId/cancel` | `{ instanceId }` requests cooperative cancellation. Later commands do not run; earlier effects are not rolled back. A command already inside a native mutation may have partially applied it. |

Each argument entry includes source metadata (`typeList`, `isRequired`, `acceptsMultiple`, `hasDefaultValue`, `enumValues`, `enumValuesComplete`, `hasEnumProvider`, `forceEnum`); named entries also include `name` and `aliases`. Only JSON-scalar defaults and enum values are exposed. A false `enumValuesComplete` means some static entries were omitted. Dynamic enum providers are described but never invoked by catalog inspection. `helpString` may contain markup; treat it as inert text or sanitize before rendering. This is descriptive metadata, not server-side validation or default application.

Inspect the catalog before submitting a command. Save the caller-chosen
`commandId` **before** POST; on a lost response use GET with that exact ID and
instance, never a new admission to discover what happened. Snapshots contain
`effectsMayBePartial` and a source-shaped `result` or bounded execution `error`.
The client retains uncertain requests, provides explicit read/cancel controls,
and never automatically resends commands. Dismissing an unconfirmed result
requires explicit acknowledgement and neither cancels nor replays it.

Debug execution uses the same 30-second deadline as ordinary Slash execution; time spent paused is not excluded or extended. If a control response is lost, observe the exact command ID and use that snapshot's `pauseId` before taking another action. Pause IDs increase within the admission, preventing a retried action from advancing a later breakpoint. Cancelling or replacing the script owner releases a suspended debugger before aborting the execution. Debug observations intentionally omit source snippets, resolved arguments and scope-variable values.

Thrown strict-parser errors include `error.diagnostic: { kind: 'parser', index, line, column }`. Runtime callback errors include `kind: 'command'`, the bounded command name and its source span; execution-limit failures use `kind: 'limit'`. Offsets, lines and columns are zero-based JavaScript UTF-16 code units. The API does not return source snippets or error causes. Parser diagnostics set `effectsMayBePartial: false` because the complete command is parsed before callbacks run; runtime errors remain conservatively partial.

The registry and observations belong to one live script instance. Reload,
replacement, stop and process restart discard them and rotate the instance ID;
stale requests cannot execute against the replacement. This is **not** a durable
cross-restart journal: an old outcome can be unobservable, and no replay or
rollback is inferred. Direct Helper calls are cancelled on owner disposal.

Inputs are nonblank, NUL-free text of at most 262144 UTF-16 code units. IDs match
`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$`. Each call is bounded to 64 closure levels,
10000 operations and 30 seconds of execution; reviewed generation callbacks
(`/gen`, `/genraw`, `/sysgen`, `/autobg`, `/ask`, `/trigger`, `/continue`/`/cont`, `/regenerate`/`/regen`, `/impersonate`/`/imp`)
have a separate bounded ten-minute external-wait allowance. Other command waits,
including popups and debugger pauses, still consume the execution budget.
Pipe/error/abort strings share a 1 MiB output budget and pipes are never silently
truncated. Each instance allows four
in-flight calls, 128 retained HTTP admissions and an 8 MiB shared observation
budget; a full budget rejects **before** running another command. Inspect
outcomes before explicitly reloading an instance to release its observations.
`/replace` (including literal mode), `/test` and `/match` run in the existing
serialized evaluation worker, not on the HTTP event loop. A running regex job
has a two-second deadline and the worker's 256 MiB old-generation limit; worker
failure or timeout rejects without replay. Their text, pattern, replacement and
result are each limited to 1 MiB characters. Cancellation prevents subsequent
commands; an already queued read-only regex job may finish independently, but
cannot publish variable writes or restart the cancelled pipeline.

The parser supports quoted/named/repeated arguments, source escaping flags,
comments, `|`/`||`, scoped variables and nested/immediate `{: :}` closures.
`parserFlags` accepts booleans at keys `1` (`STRICT_ESCAPING`) and `2`
(`REPLACE_GETVAR`). Required/default/type/enum argument metadata is not an
automatic validator or default injector, matching the upstream executor.
Handled parser errors return the Source default result: `isError:false`, with
unassigned `pipe` and `errorMessage`. Consequently `triggerSlash` and
`triggerSlashWithResult` resolve to `undefined` without executing any commands
in the invalid pipeline. Explicit `handleParserErrors:false` still rejects;
runtime command exceptions also reject unless `handleExecutionErrors:true` is
requested. HTTP Slash admissions use strict parser handling and retain their
positioned error diagnostics. `/echo` maps to a native diagnostic plus pipe,
not a toast; UI-only options reject. See the inspected catalog for the exact
command names supported by this build.

Math commands retain the source sequence, binary and unary argument shapes.
Sequence and binary commands split declared operands without breaking quoted
variable names; unary commands keep one unsplit operand. JSON-array operands
continue through the source numeric-list conversion. Quoting a later variable
name containing spaces therefore does not silently drop that operand.
Variable lookup checks the executing scope, then the selected chat when one is
available, then globals. Math, condition and fuzzy operands can therefore use
global variables without selecting a chat. Explicit chat-variable reads/writes
still require a selected conversation, and corrupt selected chats still reject.

`/closure-serialize` returns a closure's verbatim inner source text, including
default arguments; it does not execute the closure or serialize captured scope.
Store that text in chat/global variables and use `/closure-deserialize` to parse
it back into a closure bound to the current executing scope. Parsing does not
execute its commands. The restored closure uses the current parser flags,
registered native command catalog and cancellation controller, and shares the
call's operation, depth, input/output and deadline limits; deserialization cannot
reset those limits or enable unimplemented commands. It can be assigned using
`/let f {{pipe}}` and invoked using `/:f` with named arguments.

`/reroll-pick` increments the selected character chat's `pick_reroll_seed`, or
sets it using source decimal `parseInt` semantics when given a parsable value.
It returns the new seed as text. The existing source macro engine consumes that
metadata on subsequent `{{pick}}` expansions; old messages are not rewritten.
The full header and message rows survive an atomic, revision-checked write.
Missing/corrupt chats, active or unresolved generation, lost ownership and
cancellation reject before publication. Non-finite seeds reject rather than
being silently persisted as JSON `null`. HTTP duplicate IDs only observe the
original outcome and cannot reroll again.

`/forcesave` waits until the owning native runtime's queued Helper state saves
have drained, including queued script/preset variables, and propagates save
failures instead of reporting success. Native chat mutations already commit
before their callbacks complete; this command does not rewrite the transcript,
replay prior mutations or dispatch a generation. After saving it shows the source
literal success notification, `Chat and settings saved.`, on the explicitly
connected native display and returns an empty pipe only after a mounted receipt.
Missing/disconnected displays or rejected receipts fail visibly; already completed
saves are retained, not rolled back or replayed. Cancellation or lost ownership
while waiting prevents the notification and later pipeline commands.

With browser data approval, `/forcesave` drains Helper settings and macro
writes, then uses the conditional save for a selected conversation. It does
not create a missing conversation. A changed transcript requires fresh review;
only acknowledged saves on a still-active owner show the success toast and
return the empty pipe. A later error never rolls back an earlier save.

Native `/note`, `/note-depth` (`/depth`), `/note-frequency` (`/freq`, `/note-freq`),
`/note-position` (`/pos`, `/note-pos`) and `/note-role` read or update the selected
character/group chat's Author's Note metadata. Empty arguments read effective saved
values or configured defaults without persisting defaults, expanding stored macros
or requiring an idle generation. Setters retain unrelated metadata, opaque headers
and exact raw message rows; headerless groups acquire metadata only on a write.
Depth/frequency use absolute finite numbers, including fractions and zero. Position
aliases normalize to `after`, `chat` or `before_scenario`; roles to `system`, `user`
or `assistant`. Invalid values return an empty pipe with diagnostics, without writes;
nonfinite numbers never become JSON null. Real publications recheck selected owner,
Persona identity, transcript revision and active/unresolved admissions. Cancelled
pipelines cannot publish later, and duplicate HTTP IDs never replay. Existing prompt
assembly consumes the saved note role, placement, depth and frequency; no UI or
provider permission is implied.

Native `/regex name="Rule name" text` finds the first case-insensitive saved name
in global → active preset → selected character order. `/regex-state Rule name`
uses case/accent-insensitive matching and returns `true` or `false`, or an empty
pipe with a diagnostic when missing. `/regex-toggle [state=toggle|on|off]
[quiet=false] Rule name` uses that same state lookup; source boolean spellings
enable/disable explicitly, and other state values toggle. Successful toggles return
the saved name, preserving unrelated settings, raw rule fields and scope grants.

Named execution calls the source capture/trim/substitution routine in the isolated
macro/regex Worker. It deliberately bypasses placement, depth and extension-wide
enablement filters, but disabled/missing rules return the input with a diagnostic.
It never expands the entire returned text again: only source find/trim/replacement
macro sites run. Text input/output is bounded to 1 MiB UTF-8; timeout, conflict or
cancellation cannot publish computed macro effects. Local effects require an idle,
unchanged selected transcript; global effects retain the existing variable CAS.

Character/preset execution and toggles require an existing native scope grant.
Upstream `saveRegexScript` automatically grants its scope even when disabling a
rule; the managed host rejects an unapproved scope instead. State reads do not grant
or execute anything. Browser publication requires fresh source review and stops
later commands; repeated durable admission IDs never repeat toggles or macro effects.
The upstream debugger UI is not included.

Native `/regex-preset` returns the selected ID (first entry if none marked,
empty for no presets). A name, ID or piped value selects the first match ignoring
case and accents. A miss returns an empty pipe; `quiet=true` suppresses its
diagnostic. For each saved list, omitted scripts move first in their original
order and are disabled. Listed IDs are enabled in list order; unknown IDs
do not create scripts. A missing or null list leaves its scope unchanged.
Character and Chat Completion preset lists require existing scope grants when
they affect scripts. No grant or browser permission is created. Active and
named presets keep separate script contents. The current chat reloads after
publication. Settings, named preset, character and reload are not one atomic
write. Inspect all affected resources after an error; never replay automatically.

Native `/persona-get` (`/persona-data`) returns JSON or a specific `field=`:
avatar, name, description, title, position, depth, role, lorebook, default or
connections. It accepts the normal `return=` destinations. Missing targets and
unknown fields yield an empty pipe. `persona=` follows the lookup order below;
omitting it prefers the current Persona, then the first entry.

`/persona-create name=…` (select by default), `/persona-duplicate` (select only
with `select=true`) and `/persona-update` return the avatar key. Copies retain
description placement and PNG, not locks or default status. Create and update
take name, title, description, descriptionPosition (inprompt, topan, bottoman,
atdepth, none or stored number), descriptionDepth (0–10000), descriptionRole
(system, user, assistant or 0–2) and lorebook. Supply owned PNG paths under
`characters/` or `User Avatars/` with `avatarPromptResize=false` or the never
resize preference. Inline base64 PNG/APNG, JPEG and WebP data URLs use the same
resize rules. Native file pickers, cropping and external URLs are unavailable.

`/persona-delete` returns true on deletion, false on cancellation or missing
target. It confirms the name and key on a connected native display unless
`silent=true`. Persona, avatar or selected transcript changes invalidate pending
confirmation. The deletion event precedes successor notification. Selection,
greeting refresh or event failure after publication does not undo a save or
deletion. Inspect the receipt and current state; do not automatically retry.

`/persona-set` (aliases `/persona`, `/name`) accepts `mode=all` (default),
`lookup` or `temp`. Lookup trims its input and retains source current-Persona, exact avatar-ID and
case/accent-insensitive name precedence. `lookup` misses and invalid modes
return an empty pipe with diagnostics and no writes. `temp`, or an `all` miss,
changes only the active display name, never the registered descriptor/avatar
or chat lock. Selecting the already current avatar is a no-op, including when
the display name is a temporary alias. A real switch requires an available
registered avatar and reuses Persona revision/context/admission checks,
configured auto-lock and pristine character-greeting reconstruction before
the changed event. It does not import arbitrary avatars, select a group or
display browser notifications. Names retain the native 200-character bound.
`/send` captures that current name/avatar for both message attribution and native
input macros; a late identity change cannot publish the prepared row or effects.

`/persona-sync` (alias `/sync`) attributes user messages to the current display
name/avatar. An omitted range selects all user rows; an explicit inclusive
index/range and optional case/accent-insensitive `from` filter narrow it.
Hidden user rows qualify; non-user rows and all unrelated fields remain intact.
The update is one revision/admission/identity-fenced transcript publication,
followed by the native `/chat-reload` lifecycle, even if the filter matched no
user rows. A connected display confirms the redraw before `CHAT_CHANGED`.
Quiet defaults to true. `quiet=false` (also `off`/`0`) requests the connected native
display's confirmation dialog with the source all/range/from wording. Only an
explicit OK receipt authorizes this captured update; Cancel or dismissal returns
an empty pipe without writes or events. Owner, selection, Persona, transcript and
generation state are rechecked after confirmation. A disconnected display
cannot grant native consent. Browser scripts use their own dialog. Repeated command
IDs or display receipts do not repeat the dialog or publication.

`/cut` deletes an inclusive nonnegative message index/range. Numeric `/del`
(aliases `/delete`, `/delmode`) cuts the last N messages; omitting N rejects
because it requests browser deletion mode. Returned text retains each selected
row's trailing newline. Default tool-call cleanup removes contiguous hidden
tool-invocation rows before a selected ordinary assistant reply; `toolcalls=false`
retains them. Every selected deletion marks metadata tainted and publishes
`MESSAGE_DELETED` with the current message count only after its atomic write
and any connected display's confirmation. The next deletion waits for listeners.
Cancellation or listener drift can leave earlier deletions committed; duplicate
command IDs observe that outcome rather than replaying or resuming it.

Standalone native `/popup` uses a distinct blocking `nativeDisplay.showDialog`
operation on the explicitly connected selected conversation; it never sends or
appends a transcript row. Its default pipe is the original input, independently
of which button closes it. `result=true` returns `1` for OK, `0` for Cancel, and
an empty string for Escape or normal close. `scroll` defaults true and is disabled
by `off`, `false` or `0`; `large`, `wide`, `wider`, `transparent` and `result`
default false and accept `on`, `true` or `1` (case-insensitive). `okButton` defaults
to `OK`; optional `cancelButton` is hidden when absent or empty. Button captions
and optional `tooltip` are plain text, not HTML. An empty OK caption does not hide
the OK button. The source callback's optional `header` is also accepted even though
upstream does not declare it in the command registration.

Body and header are raw HTML, **not Markdown**: the server alone produces sanitized
HTML with the same fixed native tag-only allowlist used by native popup output.
This deliberately permits less than upstream DOMPurify and does not provide
arbitrary source DOM, attributes, media, hooks or full Slash/API compatibility.
Body is limited to 65,536 characters, header to 8,192, tooltip to 4,096 and each
button caption to 256. Generated body/header HTML is bounded to 262,144/32,768
characters. Callers cannot supply pre-sanitized `html` or `headerHtml`.
The exact dismissal result is `{ closed: true, choice: 0 | 1 | null }`; `0` requires
a nonempty Cancel caption. The existing popup/toast return-mode wire contracts
are unchanged. `showDialog` shares the native popup owner heartbeat,
`dialogCommandId` fence, eight-second pending-delivery and five-minute delivered
deadlines, plus Slash's earlier whole-execution deadline. Cancellation or loss of
account, selection, view or owner invalidates uncertain delivery without replay
or pipeline continuation. Isolated-browser commands cannot inherit native display
authority through `nativeComposer: false`; they require their reviewed source callback.

Native `/reasoning-expand`, `/reasoning-collapse` and `/reasoning-toggle`
(also `/expand-reasoning`, `/collapse-reasoning` and `/toggle-reasoning`)
use inclusive message IDs, excluding the metadata header. Without an argument
they target the final message in the transcript. Only mounted projected
reasoning changes. Nothing loads older pages or opens stored reasoning.
An invalid range or no matching block gives a diagnostic and an empty pipe.
`nativeDisplay.setReasoningVisibility(surfaceHandle, {mode,start,end})`
uses the same display action with a `reasoning` object. Modes are `expand`,
`collapse` and `toggle`. The exact `{matched:boolean}` receipt reports a
matching block, not whether it opened. Expansion checks the projected text
before HTML formatting. It leaves already open blocks alone, even if blank. A delivered
toggle without a confirmed outcome must not be retried.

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
`nativeDisplay.togglePanels(surfaceHandle)` and
`nativeDisplay.showChatManager(surfaceHandle)` resolve to void. These native
actions do not grant an isolated browser realm authority over the workspace.

Native `/pick-icon` opens a searchable Font Awesome picker on the selected
display. `nativeDisplay.showIconPicker(surfaceHandle)` returns `Promise<string|null>`.
The `showIconPicker` action accepts no text, HTML, custom list or other options.
Poll supplies `icons` as ordered groups of class names. Case-insensitive search
matches any alias, but the receipt `{closed:true,value}` must use the first
class (e.g. `fa-cog` for `gear`), `''` for **No Icon**, or `null` for cancellation.
Only cancellation becomes the string `false` in the Slash pipe. This uses the
same heartbeat, stale-view rejection and no-replay rules as `showDialog`.

Native `/buttons labels=["Yes","No"] multiple=false Body` follows the readable
upstream registration/callback (`slash-commands.js:2773–2819,4021–4131`) and
variable resolver (`variables.js:218–232`). Labels and body are required. Labels
resolve chat → global → literal using existing variable numeric conversion and
JavaScript `JSON.parse` coercion; closure scope is deliberately not consulted.
Invalid JSON, non-array/empty lists, and entries without nonempty string text
return `''` before requiring display. Strings normalize to `{text}`; objects retain
only `text`, `icon`, `tooltip`, ignoring unrelated fields. Whitespace text is valid.
Truthy number/boolean metadata stringifies as source DOM assignment would;
falsy non-string metadata is absent and empty strings are preserved. Object/array
metadata rejects explicitly instead of silently disappearing.

`multiple` defaults false with the source `on`/`true`/`1` predicate. Single mode
returns the selected caption, or `''` on dismissal. Multiple mode returns a JSON
caption array in toggle insertion order, preserving duplicate captions from
distinct buttons; dismissal and empty confirmation both return `'[]'`. These are
UI results, never transcript writes or generation requests. Cancellation and
owner loss throw to fence later pipeline effects. A connected native surface is
required; isolated-browser callbacks cannot borrow its grant.

`nativeDisplay.showButtons(surfaceHandle,text,buttons)` returns
`Promise<number[] | null>`. The distinct `showButtons` action requires exact
`buttons: {multiple: boolean, labels: {text: string, icon?: string, tooltip?: string}[]}`.
There are 1–128 labels; nonempty caption text is at most 4,096 UTF-16 code units,
icon 256, tooltip 4,096, and `JSON.stringify(buttons).length` at most 65,536.
Optional strings may be empty. Nonempty icons allow only whitespace-separated
`fa-[a-z0-9-]+` tokens using the native bundled Font Awesome solid font, not
arbitrary CSS, remote fonts or source theme parity. Otherwise source-valid
over-limit inputs fail explicitly, not with an empty-result fallback.
Body is raw HTML, never Markdown, at most 65,536 UTF-16 code units. Only the
server adds sanitized `html` (at most 262,144), using the fixed native tag-only
policy above; the client independently validates bounds and renders safe tags.
There is no DOMPurify parity claim. Caller `html`, `format`, `headerHtml`, `dialog`,
`nodeId`, `messageId`, and `focus` are forbidden. The exact result is
`{closed:true,selection:number[]|null}`: zero-based unique integer indexes in range,
in supplied order, never sorted. Single mode requires exactly one index; multiple
permits an empty array. `null` means dismissal. Both sides independently enforce
fields and aggregate bounds. Lifecycle shares `showDialog` heartbeat,
`dialogCommandId`, eight-second pending/five-minute delivered deadlines,
ten-second surface lease, and terminal no-replay semantics. Full Slash/API
compatibility flags remain false.

Standalone native `/input` (alias `/prompt`) waits for the connected client's
real textarea modal. It supports `default`, `rows`, `wide`, `large`, `okButton`,
`placeholder`, `tooltip`, `onSuccess` and `onCancel`. Confirmed empty text runs
`onSuccess`; only dismissal runs `onCancel`. The selected callback must be a
closure, its pipe is discarded, and callback errors propagate. Owner loss,
abort and uncertain delivery fail without manufacturing a cancel callback.

`nativeDisplay.showInput(surfaceHandle,text,input)` returns `Promise<string|null>`.
The distinct `showInput` wire action takes exact required options
`{defaultValue,rows,wide,large,okButton,placeholder,tooltip,submitOnEnter}` and
server-sanitized raw HTML, not Markdown. Rows are integers 1–100; default and
returned text are bounded to 65536 UTF-16 code units, button text to 256,
placeholder/tooltip to 4096 each, serialized normalized options to 131072,
and sanitized body HTML to 262144. Results are exactly
`{closed:true,value:string|null}`: `''` is confirmation, `null` is dismissal.
The existing modal lease, heartbeat, ownership and no-replay rules apply.

`nativeDisplay.showTagImport(surfaceHandle,preview)` presents one tag-selection
dialog: grouped initially selected existing/new/folder checkboxes, Remember my
choice, Import, Import All, Import Existing, Import None and Cancel. Names are
literal text. Preview is `{revision,characterName,mode,candidates:[{kind,name}]}`,
bounded to 100 candidates and 65536 UTF-16 code units per name. Only this command
has a 16 MiB UTF-8 JSON limit; other display limits are unchanged. It resolves to
`{action,selected,remember}` or `null` for dismissal. Wire success is exactly
`{closed:true,tagImport:decision|null}`; selected indexes must be unique and in
range. Unknown fields and conflicting receipts reject. Existing modal leases,
heartbeats, cancellation and no-replay rules apply.


The Slash adapter derives `submitOnEnter` from account `power_user.send_on_enter`
(-1 disabled, 0 automatic, 1 enabled) and admitted `nativeContext.isMobile`
(default false). When enabled, Enter confirms a one-row field; multiline fields
require Ctrl+Enter. Shift, Alt and composition never confirm; when disabled,
confirmation still works through the button. Captions, defaults, placeholder
and tooltip remain literal data. This bounded native surface is not arbitrary
browser DOM access and does not enable full compatibility flags.

`/api [quiet=true]` and `/model [quiet=true]` read the current account's saved
selectors at execution time. They need no selected chat. Browser calls require
data approval (`browser-v129`). These are identifiers, not an online status,
provider probe or list of available models. Google AI Studio returns `google`;
OpenRouter returns `openrouter` for chat and `openrouter-text` for text. The
chat model selector retains `OR_Website`. Horde uses the first saved model.
Unknown subtypes and absent model controls (including Azure) return an empty pipe.
Only a known selector's model string is readable, limited to 8192 characters.
An explicit or piped value that already matches is accepted, including current
API aliases. An unknown API name returns an empty pipe. `quiet` never authorizes
a change. Each new command ID reads fresh settings; retries observe the original
receipt.

Only native Slash HTTP admission can include `connectionApproval` with
`confirm: true`, `selector` (`api`, `model` or `endpoint`), exact `target` and
`expectedActiveRevision` from `GET /api/v1/preset-settings/chat-completion`.
This authorizes one change in that execution, not a reusable script permission.
`/api` selects a supported Chat Completion source (`google` means `makersuite`,
`oai` means `openai`); `/model` saves an exact ID for the current supported
Chat Completion source with a model control, excluding Azure. No fuzzy lookup,
catalog validation, endpoint or credential update, or provider dispatch occurs.
The settings revision is checked after pending saves. A mismatch fails the
command. Approval is part of command identity. A later pipeline error does not
roll back an earlier switch. Browser calls cannot change selectors.

`/count` counts nonempty, non-system message bodies in chat order with one
space between them. It ignores piped text, names, reasoning and the draft.
The 1 MiB limit and saved tokenizer are the same as `/tokens`. A connected
native display shows `Token count: N`. Without a display the count is still
returned. The data-approved browser callback reports it as a diagnostic.

Native `/wi-set-timed-effect file=Book uid=1 effect=sticky toggle` changes
the selected chat's sticky timer. Both `sticky` and `cooldown` accept `on`,
`off` or `toggle` and require a positive duration on the entry. Writes return
an empty pipe and require an idle chat. `/wi-get-timed-effect file=Book
effect=sticky 1` reports whether the saved timer exists. `format=number`
returns its end minus the number of non-system messages (zero if missing).
Reading does not expire a timer. The next scan keeps the usual rules,
including removing unprotected timers when the chat has not advanced.

Native `/stop-strings` (aliases `/stopping-strings`, `/custom-stopping-strings`,
`/custom-stop-strings`) trims its input, requires a JSON array, converts each
item to text and returns compact JSON. `/start-reply-with` preserves the given
prefix including quoted whitespace. An empty input reads the saved value unless
`force=true` clears it to `[]` or an empty prefix respectively. Nonempty pipes
set the value. Each saved string is limited to 65,536 UTF-8 bytes. Subsequent
generation retains its normal bias precedence, stop macros and provider limits.

Native `/api-url` (alias `/server`) reads the current Chat Completion source's
fixed endpoint option, or the source specified by `api=`. The first option is
the default: `zai` (common/coding), `minimax` and `siliconflow` (global/cn),
`pollinations` (authenticated/anonymous). Unknown options return an empty pipe;
invalid saved values fail without returning the stored text. A nonempty argument
or pipe requests a selection. Use `connect=false` to save, even for an inactive
source. Changes require the `endpoint` approval above with the exact source
and option joined by a colon, e.g. `siliconflow:cn`. The default `connect=true`
returns an empty pipe for an inactive source and rejects automatic connection
for the active one. No custom URL, Kobold or text server, Vertex region,
browser command, source switch or dispatch support is granted.

Native VM scripts can retain `const ctx = SillyTavern.getContext()`. `ctx.mainApi`
reads the backend family (`openai` for Chat Completion, not the provider alias).
`ctx.getChatCompletionModel(settings?)` looks up the given Chat Completion
settings or the current saved ones for null/omitted input. Unknown sources give
`''`; OpenRouter's `OR_Website` returns `null` here but the literal selector in
`/model`. Azure has a context model even though it lacks a Slash control. Tool
support queries use current settings too. These reads do not change an admitted
turn's connection or expose the account's settings object.

`ctx.extractMessageFromData(data, activeApi?)` reads a supplied reply, using
the saved family if the argument is null or omitted. Strings pass through.
`openai` joins text blocks with blank lines and prefers message content over
choice text; `textgenerationwebui` prefers choice text. Other recognized
families are `kobold`, `koboldhorde` and `novel`. Unknown families return an
empty string for structured input. This does not request or validate a generation.

`ctx.setExtensionPrompt(key, value, position, depth, scan = false, role = 0, filter = null)`
sets a shared entry for the current conversation. Positions are none (-1), after (0),
in chat (1), before (2); roles are system (0), user (1), assistant (2). Depth is
0–10000. The registry accepts 128 entries, 128 UTF-16 units per key, 65536 per
value and 1 MiB of serialized prompt data. Invalid writes leave earlier entries intact.
Read, replace or delete whole entries via `ctx.extensionPrompts[key]`. Reads are
copies; other scripts see null instead of the registering script's predicate.
Native `injectPrompts` uses the same keys and limits. The last valid write wins.
`uninjectPrompts([key])` and `delete ctx.extensionPrompts[key]` remove either
kind. A returned `uninject()` handle removes only its original registration.
Predicates run in key order. A replacement during filtering takes effect on
the next collection; the retired entry is excluded immediately. One-shot
registrations expire on a terminal generation, including cancellation.
Stopping a script removes its entries. Changing chats retires old registry views;
use `ctx.extensionPrompts` again. These prompts do not edit saved chat metadata.

`ctx.timestampToMoment(value)` accepts Dates, millisecond timestamps, ISO strings,
legacy English AM/PM dates and SillyTavern humanized timestamps. Humanized dates
are UTC; strings without zone information otherwise use server local time.
Numeric zero is invalid; `'0'` is the Unix epoch. Invalid Dates and out-of-range
finite milliseconds throw, as do strings longer than 1024 UTF-16 units.
Valid results use the admitted locale when available. Each script has its own
`window.moment` and caches up to 4096 conversions. Clone before mutating a result.

`ctx.tags` and `ctx.tagMap` return fresh account snapshots using the same settings
and defaults as `/tag-list`. Definitions retain saved order, ID, name and typed
display, ordering, creation and visibility fields, not arbitrary extensions.
Assignments use avatar filenames or group IDs and keep repeated and unresolved IDs.
Neither read sorts, edits or repairs the catalog. Both reject malformed definitions
or assignments and catalogs over 4096 definitions, 10000 entities, 4096 assignments
per entity or 4 MiB combined. These are not embedded character card tags.

`ctx.addLocaleData(locale, entries)` adds strings only for the exact current
lower-case locale. First definition wins across scripts in this activation.
The dictionary resets on runtime reload. Additions exceeding 4096 keys or
1 MiB of UTF-8 keys and values fail atomically. `ctx.translate(text, key?)`
falls back to the original text for absent or empty translations. The `ctx.t`
template tag supports reordering indexed placeholders (`${0}`, `${1}`);
substitutions are limited to 1 MiB. No bundled SPA translations or remote service.

`ctx.isMobile()` returns the admitted boolean and rejects a missing device fact.
`ctx.shouldSendOnEnter()` reads the saved preference at each call: enabled (1)
and disabled (-1) work without a device, while automatic (0 or absent) returns
`!ctx.isMobile()`. `ctx.getCurrentLocale()` lowercases the admitted locale
and defaults to `en`. Reload the runtime to change device or locale facts.

`ctx.onlineStatus` is `Valid` only for the current account's matching, successful
provider check within five minutes, otherwise `no_connection`. The synchronous
`ctx.getTokenizerModel()` selects the saved Chat Completion tokenizer name.
OpenRouter uses a matching observed architecture first, then the source model-name
fallback. Neither method contacts a provider or authorizes generation. The
selector does not count tokens or enable text-completion API discovery.
For Text Completion OpenRouter, an explicitly checked catalog also supplies its
selected model's architecture. Source ordering is preserved: OpenAI, Azure and
DeepSeek selectors win first; otherwise OpenRouter architecture precedes the
saved Chat Completion OpenRouter name fallback (not the text model name), then
remaining Chat Completion selectors. Unchecked, failed, expired or changed
account/settings/vault observations never trigger discovery and use the fallback.
Under `browser-v208`, data-approved browser `ctx.getTokenizerModel()` and
`/scripts/tokenizers.js:getTokenizerModel` share this selector through the latest
initialized or refreshed `macro.snapshot.context.tokenizerModel`. The synchronous
read performs no bridge call; uninitialized, failed or retired snapshots reject.
Empty or absent source model values retain their source shape. Old grants require
fresh exact-code approval. This does not add browser token encoding or change its
existing synchronous estimated token count.

`ctx.chatCompletionSettings` returns a fresh copy of public model selectors,
preset name, token limits, sampling and generation switches, including saved
`request_image_resolution` and `request_image_aspect_ratio`. Strings are limited
to 8192 UTF-16 units. `ctx.powerUserSettings` returns selected display, editor,
macro, token, persona, auto-continue, Instruct, context and system prompt fields
(64 KiB per string, 1 MiB total). Invalid projected fields fail the read.
Provider transport, credentials, private extensions and unlisted fields are
excluded. Re-read after a settings change. Editing copies never changes the account.

Native `ctx.textCompletionSettings` exposes the saved Text Generation WebUI
settings independently of `main_api`: model/type/preset selectors, sampling and
streaming switches, grammar and negative prompt, stopping strings, sampler lists,
logit-bias rows and JSON schema. Each read returns a detached copy; edits do not
persist, and a later read observes saved changes. Server URLs, transport switches,
credentials, extension data and unknown root fields are excluded. Structured
values are bounded to depth 32, 20,000 nodes, 512 items per array, 64 KiB UTF-8 per
string and 1 MiB total. Invalid projected fields reject without echoing their
values. This native read does not grant provider dispatch or settings writes.
Under `browser-v202`, the approved browser context exposes the same detached
`textCompletionSettings` data through `macro.snapshot`. It requires `data` approval
and shares the macro snapshot's combined 1 MiB bound. Browser reads use the latest
initialized or refreshed snapshot; refresh failure or retirement fences the getter.
Out-of-band account changes are rejected by the existing settings identity check,
not silently adopted by an old owner. Earlier browser grants require fresh review.

Native `ctx.extensionSettings` is an 8 MiB detached snapshot. It includes
`variables.global`, `note.allowWIScan`, `quickReplyV2.isCombined`,
`disabledExtensions`, `regex` with migrated placements, `character_allowed_regex`
and `preset_allowed_regex`. For a global owner, `tavern_helper.script.scripts`
contains just its own ID and public data. Other owners see an empty list.
Use the variable and regex APIs to persist edits. Unlisted namespaces are omitted.

`ctx.maxContext` is the general context value (including account defaults),
not necessarily the active preset's limit. Both macro engines use Chat Completion
limits for `openai` and the general context and response settings for Kobold,
Horde, Text Generation WebUI and NovelAI. `{{maxPrompt}}` subtracts the response
allowance from `{{maxContext}}`. NovelAI uses offline model caps only, without
subscription lookup. This does not enable dispatch to those backends.

The same native context exposes `eventSource` and `eventTypes` (also
`event_types`). Direct `on`, `once`, `makeFirst` and `makeLast` registrations
return `undefined`, preserve raw message IDs and call listeners with the
script's event source as `this`. `removeListener(event, callback)` removes one
ordinary direct registration. Helper `eventOn` subscriptions normalize message
IDs separately; `eventClearAll` does not clear direct listeners. Stopping the
script retires both sets. `chatId` and `getCurrentChatId()` follow the
selected transcript and return `undefined` without one. `characterId` is the
numeric index in the current `getCharacterIds()` list, not the v1 card ID.
An idle group has `groupId` but no `characterId`. `name1` is the user name;
`name2` is the card name, empty for an idle group, `Assistant` in temporary chat
or `SillyTavern System` with no selection. `getCurrentCharacterName()` returns
that name, converting only an empty string to `null`. `getCurrentCharacterId()`
returns the selected card's avatar filename or `null` when there is no card.
These reads do not open chats or select speakers.
During an opted-in native HTTP group member turn, the draft event, registration
predicates and explicitly approved format/action callbacks see the temporary
speaker through these getters, raw current-card reads, card fields and macros.
`getCharacter('current')`, `getCharAvatarPath()`, `getCharWorldbookNames()` and the
legacy lorebook getters use the same speaker. Explicit names still search the catalog.
Current-character history reads resolve the speaker's own chat files, not the
group transcript. Direct World Info scans, ordinary member prompts and their
tool followups use the speaker's primary and avatar-bound additional books.
Character Regex reads, grant checks, formatting, reasoning
parsing and the read-only Slash commands `/regex` and `/regex-state` also follow
the speaker. Execution still requires the stored avatar grant.
The numeric ID indexes the global catalog even when group order differs.
Unrelated events during approval and the finished wrapper see the idle group.
This does not select a character chat or grant a character write scope.

Native `ctx.constants.unset` is the deletion marker for `writeExtensionField` and
`writeExtensionFieldBulk`. Passing `null` instead preserves the field with a null value.

`getCharacterSource(index?)` reads the selected card when omitted, or the current
member during an owned native group callback. Unrelated events and the finished
group wrapper have no default card. For other cards, use the numeric position in
`getCharacterIds()` or its decimal string. Unknown cards and missing provenance
return `''`. Source precedence is Chub, Pygmalion, GitHub, explicit URL, Risu Realm,
then Perchance. Truthy non-string `source_url` values retain their source value
shape in a detached credential-redacted projection. No URL is fetched.
Data-approved browser `SillyTavern.getContext().getCharacterSource` shares the
existing source script reader, including its live group speaker selection.
`browser-v206` requires fresh exact-code approval for this context binding.
Browser context also exposes the existing `timestampToMoment`,
`humanizedDateTime`, `isMobile` and `shouldSendOnEnter` module functions. Dates use
the browser realm's local time and locale; device classification uses its parsed
user agent, while Enter behavior reads the existing approved settings snapshot.
These aliases do not add storage, networking or dispatch authority.
`getThumbnailUrl(type, file, refresh?)` builds a source `/thumbnail` identifier
with an encoded filename and optional current millisecond `t` parameter. This
does not grant file access or serve a new route. `uuidv4()` returns a fresh
UUID and `humanizedDateTime(timestamp?)` formats milliseconds in server local time.

Native `getWorldInfoNames()` returns a fresh managed catalog. `updateWorldInfoList()`
rechecks that catalog without rendering an editor. `loadWorldInfo(name)` returns
a detached raw book, `{entries:{}}` for a missing file or `undefined` for no name.
Use the returned object for `saveWorldInfo(name, book, immediately = false)`:
only that draft can replace its inspected revision. New objects can only create
new books. Redacted books cannot be written back. Normal limits and validation apply.
One deferred save per script is visible to subsequent loads and runs after one
second. A newer save supersedes it; stopping the script discards it. Pass `true`
to publish immediately and await `worldinfo_updated(name, book)`. A later listener
failure cannot roll back the file. Deferred conflicts are reported without retry.

`convertCharacterBook(book)` assigns missing source IDs and returns a native
book with `originalData`. Repeated IDs use the last entry. Conversion does not save.
`await getWorldInfoPrompt(lines, maxContext, isDryRun = false, globalScanData?)`
scans the active books with newest-first strings, without adding speaker names
or reserving response tokens. Pass scan fields such as `scenario` and `trigger`
explicitly. The result contains `worldInfoString` (before followed by after),
`worldInfoBefore`, `worldInfoAfter`, `worldInfoExamples`, `worldInfoDepth`,
`anBefore`, `anAfter` and `outletEntries`. Both modes await loading and scan
hooks. Only live scans emit `world_info_activated` for matches and publish
scanner variable and timed effects. Listener writes are independent. Conflicting
chat changes prevent stale metadata publication. Neither mode calls a provider.

Native `unshallowCharacter(index)` and `unshallowGroupMembers(groupId)` resolve
without a value. They check full card data for the requested index or present
member avatars. Absent targets are skipped. A damaged target rejects the call.
Read `characters` again for fresh full records; older copies are not mutated.
For group lookup, string IDs match exactly. Numeric IDs select the first
numerically equal group in catalog order, including zero-padded IDs.
Native `getCharacterCardFields({ chid }?)` uses the selected card by default.
Explicit numeric indexes or canonical index strings select an account card even
in a group. Missing cards and idle groups have empty card fields while Persona
still resolves. The synchronous call expands macros, including first and alternate
greetings, and publishes their variable effects under the usual chat fences.
It respects chat overrides and saved system and post-history preferences.
Card and Persona fields inherit live named macros, including modern definitions
when enabled. A call's dynamic overrides are not passed into field expansion.
The legacy engine may still substitute matching tokens in the resulting outer text.
Native `getOneCharacter(avatar)` checks a matching PNG without decoding other cards.
`getCharacters()` checks both character and group catalogs, retaining the active
character by avatar, not position. A missing active card rejects the full refresh.
Both resolve without a value; neither redraws menus nor reloads a transcript.

In native scripts, `SillyTavern.getPresetManager('openai')` and the context
method expose the same Chat Completion selector. Omitting the API uses the
current main API; unsupported managers return `null`. Use `getAllPresets()`,
`getSelectedPresetName()` and `await manager.selectPreset(manager.findPreset(name))`.
Option values are strings. `getPresetList()` returns detached public `presets`,
a name-to-index `preset_names` map and active `settings` with OpenAI aliases.
`getCompletionPresetByName` reads a file; `readPresetExtensionField` reads active
extensions for the selected name. `getDefaultPreset` reads packaged defaults.

For advanced formatting, pass `context`, `instruct`, `sysprompt` or `reasoning`.
Use exact names, not indices. `getPresetList(api)` also works across managers;
template `preset_names` is an array. Context and Instruct check both revisions
and apply a matching bound pair together. Enable Instruct explicitly first.
System prompt selection enables that prompt; reasoning selection preserves
the reasoning switches. Template saves and renames serialize current settings
when no data is supplied. An explicit Instruct draft with `system_prompt`
requires a connected display: Yes imports and selects the separate prompt,
No discards the embedded prompt, dismissal cancels. Inspect before retrying
any failed multi-file change. A temporary template does not create a file.

`savePreset(name, data)` saves then selects. `{ skipUpdate: true }` writes only
the file. Supply explicit data: OpenAI's generic `getPresetSettings` serializes
to `{}`, including for `updatePreset` and omitted save data. `deletePreset(name)`
does not apply fallback settings; omit the name to select a remaining preset.
Read again on conflicts. Selection cannot authorize a connection change. If
activation fails after a save, inspect the retained file; do not replay the save.

`writePresetExtensionField({ name?, path?, value? })` edits the selected active
settings and matching file independently, or only the named inactive file.
A path can be a dotted string or an array of literal keys. An empty string
replaces the extension root; Helper script scopes must remain unchanged.
The writes are not atomic across files. Inspect partial failures before editing.
`renamePreset(newName)` saves the generic OpenAI serializer (`{}`), activates
the replacement and removes the old file. It does not copy the old settings.
On an interrupted rename inspect both names and the selected settings.

`await manager.savePresetAs()` opens a one-line name prompt on the selected
chat display. Cancel and empty names do nothing. A changed catalog or active
revision invalidates confirmation. A confirmed name saves and selects the
generic OpenAI serializer (`{}`), **not** the previous file contents. The
success toast follows activation. A missed toast does not undo the save.

Native `manager.updateList(name, preset)` returns `undefined`. The calling
manager shows a detached temporary option immediately. Activation checks the
catalog and active revision and runs the usual BEFORE, AFTER and preset change
events. BEFORE edits affect active settings, not the detached option. No named
file is saved unless a callback explicitly saves one. An unsaved name has no
file-backed Helper script or variable scope. Incoming scripts are not started.
An implicit file edit, rename or deletion needs a saved selection. Use
`savePreset(name, data)` to persist a temporary option by exact name first.
The temporary view ends on the next manager write, a conflicting selection or
revision, or script teardown. After an unconfirmed update, inspect settings
and diagnostics and restart the script before further manager writes.

Native `window.SillyTavern` exposes the same managed fields and calls as
`SillyTavern.getContext()`, including Helper `writeExtensionField`. Both
follow the selected chat after checkpoint navigation. `chat` contains source
message rows without the JSONL header; `chatMetadata` contains its metadata.
The two entry points share one draft per script and conversation revision.
Without a selection these fields return `[]` and `{}`. Group greeting hooks
see detached pending rows and metadata. Credentials are redacted. Neither
staged greetings nor redacted drafts can replace a transcript.

`ctx.ensureMessageMediaIsArray(message)` mutates the supplied extra object.
It appends legacy files, image swipes, images and videos in source order.
Image selection precedes URL deduplication. The legacy `file`, `image` and
`video` properties read the first matching item and ignore assignments.
Change the arrays directly. Saving writes the arrays, not these accessors;
script-defined getters still prevent publication. No files are opened.
`ctx.getMediaDisplay(message)` checks the message, then the current media
preference, with invalid modes falling back to `list`. `getMediaIndex`
checks bounds by coercion but returns the original in-range value.

`ctx.updateChatMetadata(values, reset = false)` replaces the draft metadata
object with a shallow merge, or just the supplied fields when resetting.
Previously held roots are not modified. Nested values retain their identity.
This call neither schedules nor cancels a save; existing debounces see the
latest draft. The same restrictions on staged and redacted chats apply.

`await ctx.saveChat()`, `saveChatConditional()` and `saveMetadata()` save the
entire draft, not just its metadata. A successful save preserves retained
references. Unchanged data leaves the original bytes alone. Saves require an
idle chat, matching transcript bytes, group descriptor, selection and Persona.
A fresh read after a competing change returns a new draft. Use plain JSON:
at most 10,000 messages, 8 MiB total and 7 MiB for metadata variables.
Saving does not redraw the display or emit message events.

`saveMetadataDebounced()` schedules a save of the latest edits after one
second. `cancelDebouncedMetadataSave()` cancels that timer. `saveChatDebounced()`
and `cancelDebouncedChatSave()` use a separate timer. A direct save cancels
pending writes. Reloading, switching conversations or stopping the script
discards unsaved drafts and timers. A failed deferred save is reported to
the script log, not replayed.

`writeExtensionField(index, key, value)` targets a catalog index. Native
`writeExtensionFieldBulk(avatars, key, value, { filterPath }?)` takes up to 512
exact PNG filenames, or `null` or `[]` for the managed catalog. Duplicate targets
run once. A filter checks the stored card before editing; null counts as present.
Both calls merge object fields, replace arrays and store null. Use
`__@@UNSET@@__` to delete; bulk deletion defaults to filtering on
`data.extensions.<key>`. Fields accept nested object paths. The batch returns
`{updated, skipped, failed}` filename lists. Each card commits separately under
its own revision and generation fence. A stopped script cannot publish later
cards; earlier writes are not rolled back. Browser approval is unchanged.

`characters` and `groups` are fresh, redacted account catalogs in managed
order. Use `characters[characterId]` for the active card, and match groups
by `id`. Entries expose native avatar filenames and normalized card data or
group descriptors, not v1 revision wrappers. The selected entry's `chat` or
`chat_id` follows the selected chat without changing the stored pointer.
Each catalog allows 512 files, 32 MiB on disk and 16 MiB of projected JSON.
An unreadable entry fails the whole read rather than changing script indexes.

Native `/delchat` opens the character chat with the latest last-message
timestamp or the group's last remaining attachment. With no remaining
chat it creates one. The same detached, idle rules as `/newchat` apply.
No confirmation dialog appears. A successful handoff removes only the
unchanged original, then emits `CHAT_DELETED` or `GROUP_CHAT_DELETED` with
the old ID (no extension) and returns an empty pipe. Shared group files
cannot be deleted. Cancellation or failure can leave the replacement
selected. Inspect the chats before proceeding; do not replay the command.

Native and data-approved browser Slash support `/bg` (alias `/background`).
It returns the global filename even when a
chat override is active. Supply a filename or partial name to select an account
background or a local `user/images` entry in `chat_backgrounds`. Selecting a
chat image sets `custom_background`. Selecting an account background changes
that override if locked, otherwise it changes the global setting. `/lockbg`
(`/bglock`) copies the global choice into a saved chat. `/unlockbg` (`/bgunlock`)
clears the override. Changes and misses return an empty pipe. The commands
do not load remote images, invoke a provider or redraw the client.
In the browser, changed settings or chat overrides require fresh review.
Reads, misses and unchanged selections leave the approval active.

`/autobg` (`/bgauto`) sends account image titles without extensions and
the usual quiet chat context to the configured provider. It excludes chat-only
choices from the list. With no titles it skips generation. Native uses the
approved connected display without clearing input. Browser execution uses
source quiet generation with account data and managed generation approval;
a changed background requires fresh review. Ordinary group quiet activation
rules still apply.
It matches the reply against the titles and respects the current lock. A miss
returns an empty pipe without changing the background. A changed catalog,
selection or lock blocks a late choice. Inspect the journal before retrying.

Native `/closechat` clears the selected character, group and chat before
emitting `CHAT_CHANGED` with one `undefined` argument. It awaits listeners and
returns an empty pipe. Only global or preset scripts on an idle detached
runtime can close. Character scripts stop and unsaved chat drafts are
discarded. The saved transcripts and active chat pointers do not change.

Native `/tempchat` closes the current chat under those same rules. After
the close listeners finish, it opens Assistant with a hidden `assistant_note`
and empty metadata, without emitting another change or creating a chat file.
The pipe is empty. No character, group or chat ID is assigned. Cancelling
during close leaves the selection cleared and does not open Assistant.
Helper message edits, manual Slash messages, local and message variables,
macros and explicit draft saves operate in memory. Reload retains published
rows and emits `CHAT_CHANGED` with `undefined`. Leaving, opening another
temporary chat or stopping the runtime discards the conversation. Global
variables still persist. This does not provide a connected display, provider
generation, JSONL import/export controls or a saved chat for file operations.

Author's note commands and links to existing Worldbooks also use temporary
metadata. Scripts can bind or unlink a book, but looking up or creating the
chat book still requires a chat ID. Chat Quick Reply sets stay inactive.
Arithmetic resolves script variables before chat variables, then globals.
World Info scans include the linked book. Macros in scans, named Regex scripts,
reasoning parsing and display formatting see Assistant and the temporary history.
Live scans and storage Regex can change local variables; dry runs and display
formatting discard their macro changes. Changing the conversation during a scan
prevents the scanner from overwriting newer metadata.

Native `/rename-char [chats=true] New name` returns `true` for a completed
rename, `false` for no character, missing name or no change. A global or
preset script can rename a selected idle character chat without an attached
display. No interactive prompt is available. The name must be a valid local
identifier. An occupied PNG name takes a numeric suffix. Existing destination
chat or CHARX directories and conflicting bindings block the move.

The new selection, script owners and group references are in place before
`CHARACTER_RENAMED(oldAvatar, newAvatar)`. The selected chat reloads. Matching
group avatar rows change even when `chats` is false. With `chats=true`, named
assistant rows in personal chats change too, excluding narrator, system and
user rows, followed by a second reload. `CHARACTER_RENAMED_IN_PAST_CHAT`
receives the pending rows and both avatar filenames before each save. A newer
chat revision wins. The inventory is limited to 10000 files and 64 MiB.
The multi-file move and subsequent callbacks are not crash-atomic. Inspect
both IDs, groups, settings and chats after interruption. Do not replay.

Native `/renamechat New name` trims the new ID, moves the selected transcript
and reloads it. It returns an empty pipe. A case- or accent-only change does
nothing. It requires detached idle navigation and a free target. Neither
group filename can be shared with another descriptor. A group keeps its
saved active pointer if it referred to a different chat. After reload,
`CHAT_RENAMED` supplies `avatarId` or `groupId` plus `oldFileName` and
`newFileName` including `.jsonl`. A callback failure does not undo the move.

Native `await ctx.renameChat(oldFileName, newName)` and the direct
`SillyTavern.renameChat` alias use the same guarded lifecycle. The old ID may
name another chat owned by the selected character or attached to the selected
group. Renaming another chat keeps the current selection, reloads that current
chat and then emits `CHAT_RENAMED`. Saved character/group pointers change only
when they referred to the renamed ID. The return value is `undefined`; unsafe
IDs, occupied destinations, shared group files and active generation reject
without replay. This adds no browser execution grant or public HTTP route.

Native `/go` (alias `/char`) resolves a character like `/char-find`, then a
group by case- and accent-insensitive name. It returns the selected name
or an empty pipe on a miss. Reopening a character reloads the current chat;
reopening a group leaves its current selection intact. Switching to a
different group requires an attached active chat, stops character scripts
and uses the same detached navigation checks as a character switch.

Native `/random [tag]` draws a character and returns its name. Tag lookup
checks assigned tags case-insensitively by exact name, then prefix, then
substring in catalog order. Only existing character avatars are candidates.
No match returns an empty pipe without leaving the current chat. Drawing
the current character reloads its chat. Switching owners follows the same
detached navigation requirements as `selectCharacterById`.
When the runtime has a character but no chat, `/go`, `/char` and `/random`
open that character's saved chat or create its greeting if absent. Unlike
switching characters, this does not restart the character's scripts.

Native `await ctx.selectCharacterById(index, { switchMenu: false })` uses the
current character catalog's numeric index or its canonical decimal string.
Unknown indices do nothing. Selecting the open card checks it without reloading
the chat. There is no edit menu. To change characters, call from a global or
preset script in a detached, idle runtime. The switch leaves a group, retires
the previous character's scripts, and starts only enabled scripts on the new
card. It opens that card's saved chat, creating a greeting if missing and
recording a new pointer if absent. Inspect saved changes after failure; no
automatic rollback or replay occurs.

Native `await triggerSlash('/newchat')` creates a timestamped character or
group conversation and returns an empty string. Use `/getchatname` for the
new ID. Requires detached, idle navigation; without a selected owner it
does nothing. New character chats prepare the main greeting and alternates
in order, saving them as swipes. If the processed main greeting is empty,
the first alternate becomes current. If that is empty too, the chat opens
without a greeting and does not emit `CHAT_CREATED` or first-message events.
By default the previous chat remains available. With `delete=true` the
unchanged previous chat is removed only after reload, subject to the same
selection, cancellation, generation and group sharing checks. A failed
handoff or deletion can leave both chats saved. Inspect before retrying.

Detached native scripts can call `await ctx.openCharacterChat(chatId)` on an
existing character transcript or `await ctx.openGroupChat(groupId, chatId)`
on the selected group. A different group or unattached ID does nothing. A
missing file for an attached group chat can receive member greetings. Both
opens save the active chat pointer, switch the live selection and run the
reload lifecycle even when reopening the same chat. Both resolve to
`undefined`. A listener failure cannot undo the committed switch.
As with checkpoint navigation, disconnect the display, clear chat-specific
input/view context and finish concurrent Slash, generation and bound event
work first. Only the initiating pipeline may continue through the switch.
This includes pending model queries, generation preparation and completion
callbacks across all running scripts. A blocked navigation leaves the chat
pointer and prompt registrations unchanged. On an actual switch, retained
`generate` and `generateRaw` functions use the new chat. The old chat's
`injectPrompts` and `setExtensionPrompt` entries are released before the
change event, not restored on return. Saved Slash injections stay in their
own transcript. Reopening the same chat preserves live registrations.
Cancelling a Slash command also cancels its pending direct context deletion
dialog or reload redraw. A late confirmation cannot authorize a deletion.
Already published changes remain saved; inspect them before issuing a new command.

Native `ctx.getTokenCountAsync(text, padding?)` captures the current Chat
Completion model at each call. It returns zero for empty or non-string input.
Otherwise text is limited to 1 MiB of UTF-8. Omit padding for a model count;
only a finite number matching the saved `token_padding` selects the padded
estimate. A different finite value does not add to the count. Stopping the
script cancels pending counts. No selected chat or remote request is required.
`ctx.tokenizers` is a read-only map of source IDs, including IDs not offered
by `/tokenizer`. It does not enable additional backends.

Legacy `ctx.getTokenCount(text, padding?)` applies the same Chat Completion
counting and padding rules synchronously. Prefer the async form: synchronous
requests block the server while counting or encoding (two-second wait limit).
`ctx.getTextTokens(type, text)` returns raw IDs without message overhead and
exposes a non-enumerable `chunks` array. `OPENAI` selects the current model;
explicit offline families use their own encoders, including the bundled
`NERD` (NerdStash) and `NERD2` (NerdStash v2) models. Their IDs and SentencePiece
chunks are independent of the current Chat Completion model. Unsupported IDs
and remote tokenizers return `[]` without a network call.
Text is limited to 1 MiB and raw output to 65,536 IDs.

Native Slash saves `power_user.chat_display` for the current account:
`/flat` or `/default` selects 0, `/bubble` or `/bubbles` selects 1, and
`/single` or `/story` selects 2. All return an empty pipe. Switching to or
from document mode preserves the effective `click_to_edit` choice even if
it was inferred at load time. Invalid stored modes reject without a write.
These commands do not redraw another client or grant browser access.

`ctx.substituteParams(text, options?)` uses the active source macro engine.
Options include `name1Override`, `name2Override`, `original`, `groupOverride`,
`replaceCharacterCard`, `dynamicMacros` and `postProcessFn`. The legacy
positional form takes those values in that order after `text`.
`ctx.substituteParamsExtended(text, dynamicMacros?, postProcessFn?)` supplies
only the last two options. Dynamic values and name overrides are call-local;
macro variable writes use the same persistence rules as `substitudeMacros`.

Use `ctx.registerMacro(name, value, description?)` for a named value or a
synchronous callback receiving a nonce. Native context substitution,
`substitudeMacros` and native Helper Slash share live registrations. A later
registration replaces the same name. Only the current owner can unregister
it with `ctx.unregisterMacro(name)`. Stopping that script also removes it.
When the experimental engine is enabled, both registration interfaces use
one case-insensitive registry. `ctx.registerMacro` creates a zero-argument
`legacy` definition with its description. Either interface can remove it.
With the engine disabled, the legacy names stay separate from that registry.
For an identical key, per-call values win in the new engine; registered
values win in the legacy engine. Up to 256 names of 128 characters and
65,536 characters per stored string are allowed. No callbacks are transferred
to prompt workers or unrelated runtimes.

With the experimental macro engine enabled, `ctx.macros.register(name, options)`
accepts a synchronous `handler`, typed `unnamedArgs`, list arguments and
`aliases`. Use `ctx.macros.category` and `ctx.macros.valueType` for the source
constants. Invalid definitions return `null` and preserve the earlier definition.
`registerAlias(target, alias, { visible })` adds another case-insensitive name
for a definition owned by that script. `registry.registerMacro` and
`registry.registerMacroAlias` are the corresponding long forms. Use
`registry.hasMacro` and `registry.getMacro` for discovery. Metadata is detached
and excludes handlers. `registry.unregisterMacro` removes one owned name,
not its aliases or built-ins. The legacy engine does not evaluate these definitions.
Limits: 256 names including aliases, 128 positional arguments and 128 aliases
per definition. The handler receives arguments and call details without the
parser tree or the caller's macro environment.
Set `delayArgResolution: true` to receive unexpanded arguments. Call
`resolve(args[i])` synchronously to evaluate just that argument in the caller's
frame. Unselected branches do not write variables. The resolver expires when
the handler returns. Per-call definitions override the registration's delay mode.
The engine looks up each registered name when it executes, so updates affect
later calls in the same text. A dynamic handler's `env.dynamicMacros` contains
only per-call entries, not registered callbacks. Alias handlers receive the
alias's registered spelling as `name`.
`registry.getPrimaryMacro(name)` resolves aliases against the current catalog.
It returns `undefined` when the primary was removed. `registry.getAllMacros()`
returns detached definitions in registration order. Pass `{ excludeAliases: true }`
to list primary names only or `{ excludeHiddenAliases: true }` to keep visible aliases.

Native `ctx.accountStorage` and `SillyTavern.accountStorage` share a persistent
`TavernHelper:` namespace per account. Use unprefixed keys. `getItem(key)` returns
a string or `null`; `setItem(key, value)` converts the value to a string and
`removeItem(key)` deletes it. Changes save synchronously. `getState()` returns
a detached object without host preferences or permissions. No browser storage
migration runs. Do not store credentials. Prototype and credential field names
are rejected. Limits: 512 UTF-16 units per key, 64 KiB per value, 1,024 entries
and 1 MiB of UTF-8 JSON for the unprefixed snapshot.

`ctx.variables.local` targets the current chat, including a temporary chat;
`ctx.variables.global` targets the account. Both expose synchronous
`get(name, { key?, index? }?)`, `set(name, value, { index?, as? }?)`,
`add(name, value)`, `inc(name)`, `dec(name)`, `has(name)` and `del(name)`.
Names are literal. Indexed operations use JSON strings, not nested paths.
Numeric strings read as numbers, whitespace is preserved, and adding to a
JSON array returns the expanded array. `set` returns its input and `del`
returns an empty string. Saved values are detached, bounded JSON. Local
access requires a chat; writes share the macro editor's revision and size
checks. During group greeting hooks both scopes use pending values.

During fresh group greetings after `/persona-set`, awaited native listeners
see the rows appended so far, including the current row on receipt and render.
`getChatMessages('{{lastMessageId}}')`, `/messages` and history macros read
that same view. Variable macros read and update the pending greeting maps;
later greetings see those changes before publication. Direct file reads and
unrelated tasks do not see a partially written greeting list.

The context also exposes the managed source Slash surface: `executeSlashCommandsWithOptions(command, options?)`, the legacy positional `executeSlashCommands(...)`, `SlashCommand`, argument/scope/abort/break classes, `ARGUMENT_TYPE`, `PARSER_FLAG`, `registerSlashCommand`, and `SlashCommandParser.addCommand[Object]()`. Registrations live only in that script instance's command registry. Parser errors are explicit `isError` results by default; execution errors throw unless `handleExecutionErrors` is enabled. Supported options are `scope`, parser flags, abort controller, progress callback, source label, and the two error switches. HTTP `connectionApproval`, browser parser/autocomplete/debug UI, and global registration are not exposed.

Use `null` for absent positional parser flags, scope, controller or progress
callback. An already aborted controller stops execution without redispatching.
`/abort` and caller cancellation preserve `abortReason` and `isQuietlyAborted`
even when cancelling queued work. After a non-quiet result the controller's
`signal.isQuiet` becomes true; the original result remains non-quiet. No toast
is displayed. A script may pass its own `new ctx.SlashCommandDebugController()`
as `debugController`. Set `onBreakPoint(closure, executor)` before running;
return a stepping decision or await the controller's `awaitContinue()`. The
same debugger cannot control two simultaneous executions.

`new ctx.SlashCommandParser().parse(text, verifyCommandNames = true, flags = null,
abortController = null, debugController = null)` returns a `SlashCommandClosure`.
Verified closures support repeated `execute()` with fresh execution budgets.
Unverified input is for inspection only. Explicit flags override saved
`power_user.stscript.parser.flags`. The per-script `commands` table exposes
metadata and aliases without exposing native callbacks or their registries.

`/world [state=on|off|toggle] [silent=true] [names]` uses case-insensitive
comma-separated global book names, applies repeated selections in input order
and saves the result in catalog order. Empty input clears all. Missing names
do not select a book. `worldinfo_settings_updated` follows the selection.
With data-approved browser Slash, a changed selection retires the realm:
the event can settle but the next command cannot run. Unchanged selections
do not require a restart. `browser-v142` requires fresh review.

Native and data-approved browser `/theme` returns the current name. `/theme name`
matches the account and packaged catalogs by fuzzy name, preferring an account
theme of the same name. It returns an empty pipe, including on a miss (with a
diagnostic). Only supplied theme fields change. Selection accepts RGB(A) or
hex colors, source slider ranges, display choices and switches. A theme with
nonempty custom CSS cannot be selected. The approved frame uses validated
theme variables and display classes, not arbitrary stored styles. A browser
write requires fresh review. Reading or selecting unchanged settings does not.

`/bgcol [bg=filename] [name="My Theme"] [force=true]` generates an Oklch
palette from a local background, saves a theme and applies it. Without `bg`,
the chat lock takes precedence over the active account background. Use exact
account filenames or listed chat image paths, not remote URLs. Images are
limited to 4 MiB and 16 megapixels. Source sampling uses a reduced raster
up to 150 pixels on its longest side; resampling may differ from browser canvas.
The default name is `bgcol - ` followed by the cleaned filename stem. Missing
active backgrounds and name collisions produce a diagnostic and empty pipe.
Use `force=true` only to replace the matching named theme. A packaged theme
is shadowed, never modified. Saved themes exclude custom CSS. Browser saves
require data approval and retire the review. If the settings write fails,
inspect the saved theme and active settings before retrying.

Native and data-approved browser `/vn` toggle Visual Novel Mode. Native
auto-scroll reveals the last mounted message at the start when enabled or the
end when disabled. `/resetpanels` (`/resetui`) clears all stored panel positions
and selects the Default layout without disabling Moving UI. `/movingui name`
uses fuzzy matching on saved layout names. A miss reports a diagnostic without
changing the layout. The account catalog accepts up to 512 JSON files, 256 KiB
each, 8 MiB total. Presets can set up to 256 panels with position, size and
unset margin only. Reset and selection emit `movable_panels_reset` after saving.
All three commands return an empty pipe. Browser writes require fresh review
before running further commands. The new frame uses the saved mode and the
supported zoomed-avatar and Quick Reply popout positions.

With data approval, browser `/char-find` (alias `/findchar`) returns an avatar key or
an empty string. Repeated `tag=` arguments require all exact assigned tag names,
not embedded card tags. The active character or group member order takes priority
unless `preferCurrent=false`. Next come avatar keys (with or without `.png`), then
accent- and case-insensitive names. `quiet=true` suppresses ambiguity toasts.

With data access, browser Slash supports `/char-get` (`/char-data`) and
`/persona-get` (`/persona-data`) with `pipe`, `object`, `console`, `none` or
browser display output. Character queries read the redacted browser snapshot.
Without `char=`, they use the current character, including a temporary group
speaker, or return empty in an idle group. Explicit names prefer matching
group members in group order. Use
`popup-html`, `popup-text`, `toast-html` or `toast-text` for local display.
`chat-html` and `chat-text` save a generic system message and require fresh
review unless live chat is approved. A server-only command without an
attached source callback cannot present these outputs. Other commands include the generation preferences
`/stop-strings` (including aliases) and `/start-reply-with`, and the selected
chat's `/wi-get-timed-effect` and `/wi-set-timed-effect`. Reads and unchanged
preferences keep the approval. Changed preferences and timer publications
require fresh review before another command. Timer writes check both the
selected chat and the saved book again before publishing.

`/checkpoint-parent` returns the selected character or attached group chat's
truthy `chat_metadata.main_chat`. Without that value, only a character chat
can infer a parent: the trimmed text before the last literal `Checkpoint #` in
its ID. This preserves a preceding hyphen. No parent means an empty pipe. The
command never opens a chat, evaluates the name or writes inferred metadata.
Invalid transcripts and detached group chats stop the pipeline. The same rules
apply to data-approved browser Slash calls.

Native `await ctx.saveReply({ type, getMessage, fromStreaming, title, swipes,
reasoning })` accepts script-supplied text and returns `{ type, getMessage }`.
The positional form follows that order. `normal` starts a new assistant row
in a character or temporary chat. `append` and `continue` extend the selected
assistant reply; `appendFinal` replaces its text and appends reasoning.
`swipe` selects a new alternative, falling back to normal after a user row
or without a selected swipe. An idle group can extend an existing assistant
row but cannot choose a new speaker. Supply up to 128 additional text swipes.
Existing replies accept canonical decimal swipe indices such as `"1"` and
numeric-keyed `swipe_info` objects. Alternatives use their actual text indices,
preserving gaps, unrelated metadata and message variables. Invalid or out-of-range
selections reject before saving or notifying listeners.
With automatic reasoning parsing and both delimiters configured, a leading
block in the assembled non-streaming reply is split unless reasoning is
already present. Reasoning regex runs on that thought, then on the remaining
text of each additional swipe, not on its thought. The selected swipe and
listeners see the parsed reply; `getMessage` in the return value still gives
the supplied fragment. The resulting chat must fit within 8 MiB.
Provider signatures and images are not accepted. This does not dispatch a
generation. The row and alternatives publish before `message_received`; only
a confirmed mounted row gets a render event. `fromStreaming` suppresses both
events. A callback or display failure after saving does not undo the write.

Native `ctx.sendSystemMessage(type, text?, extra?)` synchronously appends a
system row to the selected idle character, group or temporary chat. It returns
`undefined`. `generic`, `empty`, `help`, `formatting` and `hotkeys` use default
content if no text is supplied. `slash_commands` and `macros` always use the
live catalog instead of caller text. The text is not expanded. The optional extra object accepts
`bias` text and boolean `swipeable` and `isSmallSys`. The argument type wins
over `extra.type`. Other fields and browser template types are rejected.
No send, received or rendered event is synthesized.
A connected display refreshes in the background for a saved system note.
Reply saves instead wait for the original display to confirm the updated chat.
A replacement display never receives a previous page's pending reply refresh.
Native `/?` (`/help`) appends a help row and returns an empty pipe. Use `slash`,
`format`, `hotkeys` or `macros` (also `1` through `4`); unknown topics show the
index. The native list is text, not the upstream interactive browser. It shows
current command names and aliases, named arguments and help, or visible macro
names (common examples and registered names on the legacy engine). No macro
handlers or command callbacks run. `new ctx.SlashCommandParser().getHelpString()`
reads the same command list without writing a message.

Native `/ask name=Character [return=pipe] [prompt]` requires an authenticated
runtime and an approved display. It clears the input. Groups, missing names and
unresolved cards produce a notice and empty pipe. A supplied prompt goes through
Slash and user regex in the original chat and is saved before generation. The
named card or avatar key supplies the speaker for ordinary generation and output
cleanup, not a new active chat or script selection. The confirmation identifies
both the target and speaker. The reply stays in the original chat. The default
pipe is its saved text; `object` returns the saved reply as public JSON. The
usual console, none, chat, popup and toast sinks also apply. Declining consent
does not undo the prompt. Inspect the chat after interruption; never retry blindly.

Approved browser `/ask` needs `data`, `generation`, `send` and `live-chat`.
An optional question is a separate user message saved before the speaker
changes. Each normal request shows the original target and temporary speaker
`{id,name,avatar,revision}` in trusted confirmation. Only the original chat owns
the transcript and journal. Refusal leaves the question in place. The selected
speaker is restored on message receipt or exit; object output uses the saved
reply, not the last row after listeners. Groups cannot use `/ask`.

Native `ctx.loader` exposes `show(options)`, `Handle`, `active()`, `get(id)`, `hide(handle?)`,
`isBlocking()` and `ToastMode`. The handle is synchronous; the display mounts
asynchronously. Read `id`, `slug`, `isBlocking` and `isActive`, or await `stop()` or
`hide()`. Only one callback runs: `onStop` (default: source generation stop) or
`onHide`. Legacy `showLoader()` and `hideLoader()` share one dedicated handle.
Custom DOM, CSS and overlay templates are not supported. A script can hold 16
handles on its current display. New views and script retirement revoke them.
Both runtimes expose `loader.Handle.EMPTY` for an inactive handle with no ID.
It does not require a display, and neither stop nor hide affects other work.

`/loader-show` waits for the display receipt and returns the ID. `/loader-wrap`
executes a closure after that receipt, returns its pipe and finally hides the
handle. Both take `message`, `title`, `stopTooltip`, `slug`, `blocking` (default true),
`toast` (`stoppable`, `static` or `none`) and `onStop` closure. Show also takes
`onHide`. Use `/loader-stop handle=ID` or `/loader-hide [handle=ID]` (omit to
hide all your handles). Both return a boolean string. The display blocks only
transcript rows, not confirmation dialogs, send controls or disconnect.

In a data-approved source browser the same four commands, `ctx.loader` and
the legacy `ctx.showLoader()`/`ctx.hideLoader()` share a **realm-local** stack
of at most 16 active handles. The virtual `/scripts/action-loader.js` and
`/scripts/loader.js` modules use that stack. Unlike the native display, this
uses a modal within the isolated browser. The first blocking handle supplies
the overlay (`loader.createOverlay()` by default, or `overlayContent` as a
sanitized string or local element). Its last blocking handle releases it.
Toasts remain until stopped or hidden. Stop without a callback targets only
the browser's own generation controller. Retirement drops pending handles
without firing their stop/hide handlers or replaying closures.

Native `SillyTavern.deleteLastMessage()` removes only the last saved message,
without marking the chat tainted or collecting tool rows. An empty chat rejects.
`deleteMessage(id, swipeDeletionIndex, askConfirmation = false, deleteToolCalls = true)`
uses zero-based integer indices. A missing row or an unmounted row on a connected
display is skipped. Offline, the selected saved history supplies the rows.
Whole-row deletion marks the chat tainted and includes contiguous preceding
hidden tool calls for an ordinary assistant reply unless disabled. Both methods
persist before awaiting any connected redraw and `MESSAGE_DELETED` with the
remaining count. Neither reloads the chat or creates a new greeting.

A non-null swipe index selects a single alternative on that row, not necessarily
the tail. Invalid swipe indices reject. The last alternative cannot be removed.
`MESSAGE_SWIPE_DELETED` precedes redraw; only a replacement selection emits
`MESSAGE_SWIPED`. Confirmation needs a connected display and lets the user choose
the swipe or entire message when applicable. Dismissal preserves the transcript.
Stale views or changes during approval cannot authorize a later deletion. Both
methods are also available on `getContext()`. No upstream DOM is required.

Native `/chat-reload` returns an empty pipe. `SillyTavern.reloadCurrentChat()`
and the same method on `getContext()` await the same operation. They keep the
selected chat and script instance. A reload requires an idle character chat
with a metadata header or an explicitly attached group conversation. Overlapping
reloads and checkpoint navigation during reload fail rather than queue.

An empty character history can acquire a saved greeting with alternate swipes.
An existing row is never replaced. A fresh group stages each member's greeting
and awaits its two `first_message` events before saving; a header alone counts
as an existing group transcript. After any connected display confirms the redraw,
reload awaits `CHAT_CHANGED(chatId)`, then `CHAT_CREATED` or `GROUP_CHAT_CREATED`
only for a newly seeded chat. A character with exactly one row after those hooks
awaits `MESSAGE_RECEIVED(0, 'first_message')` and `CHARACTER_MESSAGE_RENDERED(0, 'first_message')`,
even on later reloads. Only characters emit `CHAT_LOADED` without waiting for it.

Native `setChatMessages`, `setChatMessage`, `createChatMessages`, `deleteChatMessages`
and `rotateChatMessages` with `refresh: 'all'` save before reloading. Creation
does not also emit per-row `extension` events. A missing legacy target or no
valid deletion IDs skips reload. A display or listener failure after a save does
not undo it. Inspect the transcript and command receipt; do not replay the edit.

`refresh: 'none'` saves without display or message events. With the default
`affected` mode, a connected native view redraws first. Creation then emits
`MESSAGE_SENT` or `MESSAGE_RECEIVED` with the actual zero-based insertion IDs
and `extension`, even without a display. This deliberately uses saved row IDs
rather than the source DOM's batch-relative offsets. Only confirmed mounted
rows get `USER_MESSAGE_RENDERED(id)` or `CHARACTER_MESSAGE_RENDERED(id)`.
Bulk edits target the merged IDs. Insertion, deletion and rotation target the
changed suffix. Legacy `display_current` only redraws; `display_and_render_current`
also notifies the edited row if mounted. A replaced display or a redraw of a
different revision cannot confirm these events.
Slash cancellation stops unpublished edits, pending redraws and full reloads.
It never rolls back saved rows. A late display receipt cannot resume the
cancelled command or confirm its rendered events.

Detached native scripts can use `/checkpoint-go [messageId]` and
`/checkpoint-exit`. Entry uses `/checkpoint-get` argument precedence and
exit uses `/checkpoint-parent`. The target must exist under the same character
or be attached to the same group. Missing targets return an empty pipe;
unsafe IDs and corrupt transcripts reject. A change updates the runtime's
`selection.chatId` for all scripts and emits `chat_id_changed` with the new ID
before the pipeline resumes. The pipe is the opened ID. Listener failures do
not undo a switch. Stored group defaults and client tabs are not changed.
Other active Slash work, generation fences, bound events, connected display
and chat-specific macro input/view facts prevent a switch. Reconnect audio and
re-authorize automation for the destination. Browser plans do not switch chats:
review a new selection instead.

With browser data approval, `/checkpoint-go`, `/checkpoint-exit` and
`/branch-create` use those same message and parent lookup rules. Run the
switch as the last command of a top-level invocation. A missing or detached
target returns an empty pipe. A link back to the current chat returns its ID
without stopping the owner. For a different chat, the first successful root
`slash.poll` includes `requiresReview:true` and a one-use `reviewTarget` with
`chatId`, `selectRevision` and either `avatar` or `groupId`. The parent stops
the old owner before selecting the destination for review. Observing the
receipt again cannot switch the selection. Browser branches attach the new
chat but do not change saved chat pointers. If a later pipeline step fails
or the reply is lost, check the source and destination before taking another
action: a published branch is not rolled back or replayed.

Browser `/tempchat` returns `reviewTarget: {temporary: true}` on the successful root poll.
Stop the previous owner, then inspect `/browser/plan?temporary=true` and approve the returned selection.
This selection accepts a preset but no character, group or chat ID. It is distinct from no target.
Each start creates a new Assistant chat with a system note and no saved `plan.chat`.
Temporary messages, metadata, local variables and operation results live only for that owner.
Request IDs remain fenced after shutdown. Message changes require data and live-chat approval;
account writes, uploads and outbound requests are not undone. This does not authorize generation.

Browser `/closechat` clears the review target after the same stop confirmation.
It preserves the preset and saved files. With no target, it returns
an empty pipe without stopping. These transitions require an idle conversation;
they do not emit a chat-change event into the old document.

Browser `/newchat` creates a timestamped character or group conversation,
saves the owner's pointer and prepares greetings under the current settings.
`/newchat delete=true` also removes the previous chat. `/delchat` chooses
the remaining character chat with the latest message or the last remaining
group attachment, creating a fresh chat when no other chat remains.
These commands do not prompt for confirmation. Deletion requires the old
transcript to be unchanged and idle, the replacement to load successfully,
and the group file not to be shared. A failed reload can leave a new
attachment or changed pointer; inspect the saved chats rather than retrying.
Only the first successful terminal poll returns the destination and updated
owner revision in `reviewTarget`. Review the new conversation before starting
scripts. The old document cannot run reload listeners or continue its pipeline.

With data approval, browser `/rename-char [chats=true] NewName` moves the
selected idle character, its chats, CHARX assets and account bindings. The
new ID may have a numeric suffix. Matching group members and historical
avatar references change even when `chats` is false. Set it to true to
rename personal assistant messages too. Missing or unchanged names return
`false`; a completed move returns `true` and ends the old approval. The first
successful root poll includes `renamedFrom` (old avatar), `avatar` (new
avatar), unchanged `chatId` and `selectRevision` in `reviewTarget`. Match the
old selection and verify the new PNG revision before selecting it. A failure
during history updates may follow a saved move; inspect before continuing.
The retiring document receives no past-chat callbacks or new script access.

Browser `/renamechat New name` moves the selected idle transcript without
rewriting its messages. It updates the character's saved chat or replaces the
group attachment (and its active pointer if selected). An equivalent name
leaves the owner running. Occupied or unsafe destinations, shared group files
and pending generations block the move. The first successful terminal poll
carries the new ID and updated owner revision in `reviewTarget`. Stop the old
runtime before selecting it. No rename event or pipeline continuation runs
in the old document. Inspect saved data after an uncertain result; do not retry.

Under data approval, browser `/script.js:renameChat(oldFileName, newName)` and
`SillyTavern.getContext().renameChat` use the same durable invocation transport,
without parsing filenames as Slash code or calling a script replacement command.
Another owned/attached chat may be renamed without changing the reviewed current
selection or unrelated saved pointer. The first terminal poll carries the current
selection and fresh owner revision; even a non-current rename ends the old realm
and requires fresh approval. Equivalent names return `undefined` without retiring
approval. `browser-v204` invalidates older exact-code grants.

`/branch-create [messageId]` uses the same argument precedence and detached
navigation checks as `/checkpoint-go`. A blocked switch creates no branch.
The selected prefix is saved with a new integrity UUID and `main_chat` pointing
to its immediate parent. Only the original row gains the new ID in
`extra.branches`; the checkpoint link, existing branch history and selected
swipe are retained. Names use the first available ` - Branch #N` suffix after
removing a prior branch suffix or legacy prefix. The pipe and runtime selection
both become the new ID. Use `/checkpoint-exit` to return. As with checkpoints,
inspect partial writes rather than retrying after interruption.

`/checkpoint-create [mesId=N] [name]` returns a new chat ID and replaces only
the selected message's `extra.bookmark_link`. The default index skips swipes in
progress. Missing messages yield an empty pipe and a diagnostic. A blank name
selects the first free ` - Checkpoint #N` suffix (1–1000) after removing the old
suffix or legacy prefix. Existing files and reserved group IDs cannot be reused.
The copy contains the earlier link, messages through the selected index and
inherited chat metadata with a new integrity UUID and `main_chat` set to the
selected ID. Group checkpoints attach without changing `chat_id`. This operation
does not switch chats, copy browser prompt caches or open a dialog. The file,
group attachment and parent link are separate commits: interruption can leave
an unlinked copy. Inspect the target, group and parent before taking action;
never auto-retry. Browser `data` approval permits creation but not continued
execution under the old plan: the terminal receipt sets `requiresReview:true`.


`/listvar` (alias `/listchatvar`) supports exact-case `object`, `pipe`, `console`
and `none` read-only returns, connected native `popup-html`, `popup-text`,
`toast-html` and `toast-text`, and persistent `chat-html`/`chat-text` returns described below.
Object output is local then global `{ key, value, scope }` entries. As in the
source, `scope` filters only textual output, not JSON/console rows. Pipe, popup
and toast text retain source headings, empty-state text, entry order and value
coercion. Native console output uses the existing diagnostic channel with JSON
of the original value; `none` returns an empty pipe. The source default remains
`popup-html`, which requires an explicitly connected native display; Headless
never substitutes another output mode. Approved-browser presentation remains
separate from the native display connection.

`/listinjects` provides the same read-only, connected popup and toast return modes for the selected
character or attached group chat's saved `script_injects`, including during active
generation. Headerless group chats remain headerless. Object/console retain opaque fields and literal
filter strings; pipe text retains source position names and depth/scan/role
defaults. Missing/null metadata or no selected chat yields `{}` in object mode
and the source empty-state heading in pipe mode without writing defaults.
Like the source, text conversion runs before choosing any return mode, including
`object`, `console` and `none`. Invalid injection entries or values that cannot
be converted to text reject before output and before later pipeline commands;
variable `scope` still excludes unselected scopes from text conversion.
Strict bounded transcript reads reject malformed storage. Missing native display
connections and unsupported UI output modes reject before later pipeline commands
run. Repeated HTTP command IDs retain their original snapshot even after metadata
changes. This reads saved chat metadata, not the live owned `injectPrompts`
registry; `/listinjects` is read-only and does not install, revive, evaluate or
flush saved entries.

Native Slash `/inject <prompt>` persists one selected-chat entry. Optional `id`
generates a random ID when omitted; `position` accepts `before`, `after`, `chat`
or `none` (default `after`), `depth` defaults to 4, `role` to `system`, and
`scan`/`ephemeral` default to false. Empty prompt text removes the matching saved
entry. A known completed or cancelled generation removes ephemeral entries;
unknown outcomes retain them. `/flushinject [id]` (alias `/flushinjects`) removes one saved entry or all
saved entries when omitted. `filter={: ... :}` captures a live script-owned Slash
closure. Each assembly executes a fresh copy/budget and admits only source true
boolean results (`true`, `on`, `1`); a failed closure excludes the prompt and
reports a diagnostic. Cancellation interrupts its pending commands. Replacement,
flush, ephemeral cleanup and script retirement release the closure. Disk text is
never rehydrated as executable code: after retirement/restart or an external
metadata edit, filtered entries require re-running their owning `/inject` command.
The native worker honors the stored position, role, depth and scan fields.
The native saved-injection set is bounded to 128 entries and 4 MiB per chat.
Saving into a headerless group chat adds the required metadata header while preserving message order.

Both popup modes await actual dialog dismissal, then return an empty pipe. They
never append a transcript row or save variables. `popup-text` is literal text;
`popup-html` uses the server's fixed `native-safe-showdown-v1` Markdown policy,
not source DOMPurify parity: no HTML attributes, active HTML or media survive.
The original source text conversion is retained, without an extra macro, regex
or injection-filter pass. Popup output needs the matching conversation's explicit
native display connection and does not grant generation or sending permission.
Approved isolated-browser commands use their separate source ReturnHelper popup
and never inherit this native display capability. Cancellation, owner loss or a
lost receipt prevents later pipeline effects; duplicate command IDs observe the
original outcome without reopening the dialog. The display transport bounds a
delivered dialog to five minutes, with the client renewing the ten-second display
lease while open. Native Slash still has its overall 30-second execution deadline,
which can cancel the popup earlier; opening a dialog does not pause or extend it.
Cancellation closes the dialog on its next heartbeat and prevents pipeline continuation.

Native `toast-text` is literal text; `toast-html` uses the same separate bounded
`native-safe-showdown-v1` policy as native popups. Both await only a successful
`{ shown: true }` client receipt confirming that the non-modal notification was
mounted, then immediately return an empty pipe; neither waits for dismissal.
The parent client displays each notification for five seconds with an explicit
dismiss button, without moving focus or writing transcript rows or variables.
At most three notifications may be onscreen; a full surface rejects the next
notification rather than displacing one. Selection/view changes and disconnect
remove all notifications. Toast commands use the ordinary eight-second delivery
deadline, not popup heartbeats or `dialogCommandId`. Cancellation, owner loss,
failed mounting or a lost delivered receipt prevents later pipeline effects;
uncertain outcomes and duplicate command IDs never replay notifications.
The upstream ReturnHelper converts text, calls `toastr.info` and returns an empty
pipe without awaiting a timeout. Native mounting confirmation and the fixed
five-second/capacity-three presentation are a distinct bounded native contract,
not toastr, source sanitizer or complete source UI parity. Isolated-browser
execution must use its separately reviewed source callback, never this connection.

For either list command, native `return=chat-text` applies the source ReturnHelper's
HTML text escaping; `return=chat-html` renders Markdown using the existing fixed
`native-safe-showdown-v1` policy before storage. The latter retains headings, lists,
code and safe inline tags, removes attributes and active/embed subtrees, and never
loads media or invokes source formatter hooks. It is deliberately stricter than
browser Showdown/DOMPurify, not a claim of source DOM equivalence. Both append one
durable generic system row and return an empty pipe without requiring a display
connection. Neither expands stored macros, runs regex or injection filters, or fabricates
browser rendered events. This mutation requires an explicitly selected character
or attached group chat and rejects active or unresolved generation, including a
different group's admission on a shared chat. Owner, cancellation, Persona,
selection, descriptor and transcript checks remain in force at publication.
Existing rows and opaque metadata remain intact; a headerless group's message zero
stays message zero and this output alone does not create a metadata header.
The complete serialized native chat publication must fit within 8 MiB. Oversized
escaped text or an otherwise full transcript rejects without partial appends,
truncation or later pipeline effects. Duplicate HTTP command IDs observe the
original result without adding another system row, even after variable changes.

`/preset` returns the selected native Chat Completion preset. A name selects a
case-insensitive trimmed exact match, then the source Fuse default fuzzy match;
no match returns the current name without rewriting settings. Selection uses the
revision-checked native preset service: provider/model/URL changes still require
separate explicit authorization and reject here. Selection does not rewrite the
preset file or credentials, dispatch a provider request, or reconnect a browser
realm. In the persistent native runtime it also replaces the preset script scope
as described above. HTTP duplicate command IDs observe the original result rather
than selecting the preset again.

`/instruct-on` and `/instruct-off` change only the revision-checked active
Instruct enabled switch and return an empty string. `/instruct-state` (alias
`/instruct-toggle`) queries its string state when no text is supplied; supplied
text uses source boolean parsing to set and return the new state. The alias does
not invert the state implicitly, and closure values query without executing the
closure. Writes retain the selected template, sequences, opaque/private fields,
context and provider settings. Owner/cancellation checks and HTTP command-ID
observation prevent stale writes or replay. These commands do not select templates,
reconnect, dispatch a provider request or claim complete Instruct compatibility.

`/context` queries the selected context template without writing. Supplied text
selects the source default Fuse winner; unlike `/preset`, there is no trimmed
exact-match shortcut. A miss returns an empty string. `quiet=true` suppresses
native diagnostics, not validation errors. Selection synchronizes native `name`
and source `preset`, applies the source context controls/defaults and legacy
story-anchor migration, and updates the three source global controls without
copying opaque template metadata into active settings.

When context binding is enabled, an exact same-name Instruct template is applied
only if Instruct is already enabled; implicit enabling rejects before flushing
or writing. An already selected paired template retains its active edits. Both
template files, active settings, binding and global controls are checked again
after the pending settings flush before one publication. Cancellation/owner
fences and duplicate HTTP command-ID observation apply. This source Slash path
does not change ordinary HTTP template-activation semantics, dispatch a provider
request, fabricate DOM events or establish full Instruct compatibility.

`/sysprompt` (alias `/system-prompt`) queries the selected system prompt. While
disabled, both query and named selection return an empty string unless
`forceGet=true`; a forced query does not enable or save. A permitted named
selection uses case-insensitive exact matching, then the source default Fuse
winner. Selection enables the system prompt and reloads its named content even
when that same name is already active. It updates only `enabled`, `name`,
`content` and `post_history`, clearing missing/falsy content and post-history;
unrelated active opaque/private fields and other templates remain intact.
The named file and active revision are rechecked after queued saves drain and
the owner must still be active. `quiet=true` suppresses native diagnostics.

`/sysprompt-on` (`/sysprompt-enable`) and `/sysprompt-off`
(`/sysprompt-disable`) change only the active system-prompt switch and return an
empty string. `/sysprompt-state` (`/sysprompt-toggle`) queries without changing
anything when its argument is absent; an explicit string sets source boolean
state rather than implicitly toggling. These commands use the same per-instance
HTTP admission, observation and cancellation protocol, never replay a duplicate
command and do not fabricate browser input events or legacy import dialogs.
These system-template settings do not replace Chat Completion Prompt Manager
entries or add text-completion provider support.

`/run` (aliases `/call`, `/exec`) keeps closure and named closure-variable
precedence, then resolves named QuickReply scripts from this account's native
`QuickReplies` JSON library. Active links are searched in source order: global
`extension_settings.quickReplyV2.config`, selected chat `chat_metadata.quickReply`,
then the selected character's `characterConfigs[avatar]`; group contexts omit the
character scope. The first exact label wins, even when it contains a dot.
Otherwise `Set.Label.with.dots` resolves the first dot as the set separator.
Hidden replies, invisible links and disabled QuickReply buttons do not prevent an
explicit invocation. Legacy settings and sets are interpreted in memory only.

The reply executes as bounded native STScript with a fresh scope, an empty input
pipe and `arg::<name>` macros for public named arguments. Private argument names
and `isAutoExecute` are excluded; unknown `arg::*` reads return an empty string.
Caller-local variables and loop breaks do not leak across that boundary. Nested
replies share the command's cancellation and execution limits. An empty reply
returns an empty string. Previously queued Helper saves must finish successfully
before lookup. Lookup and legacy conversion add no settings, transcript or set-file
writes and trigger no automatic events. Replies gain no additional command or
JavaScript execution authority beyond the inspected native catalog.

Slash-prefixed replies execute when `disableSend` is false. With `disableSend`
true, an explicitly connected native composer receives the source macro-expanded
text, including its trailing space, and focuses that actual input; slash-looking
text is not executed. An approved browser realm instead captures and writes its
own source `#send_textarea` through the owner-bound Slash callback/ACK protocol.
The source input must remain the same live enabled, writable textarea through
read/substitute/write and requested focus. It never addresses the native client's composer.
Named invocation never injects the existing draft or exposes argument macros to
this composer substitution. The result is an empty pipe. Missing inputs fail
before macro effects. Without the independent `send` grant, plain-text sending
fails before macro substitution, draft writes or provider dispatch. With it, the
real source textarea and exact pending callback enter the per-message parent
consent and durable generation handoff above, not a fabricated send-button click.
Library reads require no-follow regular JSON snapshots, with
at most 512 files, 1 MiB per file, 8 MiB total, 4096 replies per set and 65536
UTF-16 code units per message. Corrupt or unsafe data fails visibly. Commands
inside an accepted reply retain their normal persistence fences; cancellation
stops later effects without rolling back earlier committed ones. Reusing an HTTP
command ID observes its original outcome, even if a reply file has since changed,
and never runs the replacement body.

`/qr N` explicitly invokes the zero-based reply across global then selected-chat
links. Repeated links count repeatedly; missing sets are filtered, hidden replies
and invisible/disabled buttons still count, and character links are excluded.
Non-integer, negative or out-of-range indices emit the source diagnostic and
return an empty pipe. The body gets a fresh scope and pipe, without `/run`'s
argument macros. Nested indexed execution is a source chat-input no-op while an
indexed reply is running. Cancellation, reviewed command authority, queued-save
barriers and immutable admission receipts still apply. `injectInput` reads the
connected draft and joins it before or after the reply with one space, according
to `placeBeforeInput`; an empty draft instead leaves the reply's trailing space.
The resulting slash-prefixed input executes only with sending enabled; a
`disableSend` set writes macro-expanded literal text, including an empty indexed
reply's single space. Plain-text auto-send still fails before macro or write
effects. Native read and write retain the same surface handle, cancellation and
lease; a changed epoch cannot silently retarget the write. Browser operations
retain their captured source node for that invocation, with no automatic callback
replay or fallback to native input authority. Named empty replies remain no-ops.
`/qrset` only emits the source deprecation notice; use `/qr-set`, `/qr-set-on` or
`/qr-set-off` to edit links.

`/qr-arg name value` sets a source argument-macro fallback, including inside a
named reply or imported closure. An exact argument already defined in the current
or parent scope wins; repeated exact defaults keep the first value. Wildcard names
may replace an existing wildcard default. Quote multiword defaults; values retain
their source string/list representation rather than becoming settings or code.

`/import from=Set.Label first second as alias` parses the stored QuickReply and
imports only closures directly assigned by top-level `/let` or `/var`, including
`key=` declarations. The first matching definition wins. It executes no library
commands, assignments, immediate closures or macros. Imported names replace a
current-scope variable or shadow a parent variable; `/run` invokes them with the
normal closure argument and caller-scope rules. Import uses global then chat
links, followed by explicit first-dot qualification, **not character links**.
It does not inspect a selected character card, require an enabled send action or
edit a composer; `disableSend` does not block reading a closure library. Missing
functions and unsupported library commands fail visibly before later pipeline
effects. Native reserved variable keys remain rejected. Parsing and later calls
share the admission's input, operation, depth, cancellation and ownership fences.
Imports use the same bounded read-only snapshots and non-replaying HTTP receipts
as named replies; they do not install arbitrary JavaScript or extension commands.

`/qr-set-list` returns the JSON array of all set names in source filename order;
`/qr-set-list global` and `/qr-set-list chat` return linked set names in their
configured order, omitting missing sets but retaining repeated links. Other source
strings use the source all-sets fallback. Character links are not part of these
two configured lists. `/qr-list Set` returns the first exact set's labels,
including hidden, repeated and empty labels. A missing set returns an empty pipe
with a native diagnostic, not a fabricated empty catalog. These reads execute no
reply bodies, macros or automatic triggers. All-set and label reads inspect only
the library, global reads additionally inspect settings, and chat reads inspect
the selected transcript; none requires a character-card read. Unsafe or corrupt
required snapshots still fail. Query receipts obey the same owner, cancellation,
size and non-replay bounds as execution; a fresh command ID reads current files.

`/qr-set`, `/qr-set-on` and `/qr-set-off` toggle, add or remove a global set link;
`/qr-chat-set`, `/qr-chat-set-on` and `/qr-chat-set-off` act on the selected
character or attached group chat. All return an empty pipe. New links use
`visible=true` unless explicitly changed; adding an existing link is a no-op and
does not change its visibility. Removing or toggling a repeated link removes only
its first occurrence, preserving the remaining order and opaque fields. A missing
target set produces a diagnostic without writing; chat commands without a selected
chat are no-ops. Visibility and links configure source lookup, not permission to
execute or an automatic trigger. Explicit qualified invocation remains available.

Global writes preserve unrelated settings and private provider/vault state, and
perform legacy/default conversion only for an actual link change. Chat writes
change only `chat_metadata.quickReply`, preserve raw message rows and unrelated
metadata, and reject active or unresolved generation admissions. A headerless chat
gets a header only when a real metadata change needs one. Both paths drain prior
Helper saves, capture and recheck the owner/selection and stored revision, and fail
visibly instead of overwriting raced or corrupt state. Cancellation stops later
writes; duplicate command IDs never toggle again. These commands persist source
links; they do not create native QuickReply buttons, edit reply bodies, dispatch a
provider, send composer text or install startup/chat/message automation.

`/qr-get set=Set label=Label` returns the source QuickReply property JSON;
`id=N` takes precedence over `label`. Integer IDs use the source numeric lookup,
including string-valued stored IDs; non-integer numeric selectors use source
label coercion. The first matching set/reply wins. Missing targets return an empty
pipe; missing both selectors additionally emits the source diagnostic. Reads do
not require an enabled/visible link and never execute the stored message.
The projection includes source defaults and canonical automation/context fields,
not opaque stored fields or runtime hooks. Context links resolve against the full
bounded library; unavailable sets omit the `set` property. Legacy slot IDs and
properties migrate only in memory. Queries drain prior saves and recheck the
active owner/selection; repeated command IDs retain the original property snapshot.

`/qr-create set=Set label=Label command`, `/qr-update set=Set id=N command` and
`/qr-delete set=Set Label` edit replies in an existing set. All return empty pipes.
Updates/deletes use the same first-match ID/label rules as `/qr-get`; `id` wins,
and delete's unnamed label is used only when `label` is absent. Creation permits
duplicate/empty labels and preserves the source allocator: the next stored ID and
`idIndex` are the maximum prior index/reply ID plus two, not plus one. Stored
missing/nonnumeric IDs retain the source non-finite-to-JSON-null behavior.

Create/update accept `icon`, `showlabel`, `title`, `hidden`, `startup`, `user`,
`bot`, `load`, `new`, `group`, `generation` and `automationId`; update additionally
accepts `newlabel`. An omitted or whitespace-only update body retains the message.
Omitted icon/title/showlabel/newlabel retain their values, including explicit
empty title/label edits. Source Slash argument defaults reset omitted automation
flags to false and `automationId` to an empty string. These fields are stored
configuration, not an authorization to run automation. Management never executes
the message, macros, hooks, a composer or provider.

Each mutation drains queued saves, fences account/selection/ownership and the
complete inspected library, then atomically replaces only the first matching
set's inspected file. It never derives a filename from the set label. Unrelated
settings, vaults, transcripts, other sets and opaque stored fields are retained.
Legacy slots migrate to V2 only on successful publication. Existing catalog,
reply-count/message and final serialized set/library bounds also apply to writes.
Missing set/reply diagnostics permit the pipeline to continue; corrupt storage,
conflicts, cancellation and publication failures do not become successful no-ops.
Duplicate HTTP/browser invocation IDs observe the original outcome and never
create twice, reapply updates or delete a replacement reply.

`/qr-contextadd set=Set label=Label chain=true ContextSet` appends a context link,
including duplicates. `chain` defaults to false. `/qr-contextdel` removes only the
first matching link, while `/qr-contextclear set=Set Label` clears all links.
`id` overrides the label in all three commands; only clear takes an unnamed reply
label. Add/delete require the named context set to exist. Source removal stops
with a diagnostic if an earlier dangling link has no resolved set; it never
silently repairs that link. Clear can remove dangling links. Empty clears and
absent-link deletes are byte-preserving no-ops, including legacy sets.
Context edits preserve reply automation settings, share the same atomic publisher
and receipt fences, and do not render menus or execute chained replies.

`/qr-set-create Set` (alias `/qr-presetadd`) creates a set or resets the first
existing set's replies and ID counter. This is replacement, not add-if-absent.
`/qr-set-update Set` (`/qr-presetupdate`) retains replies and updates composer
flags. Both accept `nosend`, `before`, `inject` and a `name` override; omitted flags
reset to false. `/qr-set-delete Set` (`/qr-presetdelete`) deletes only that set's
inspected file, not settings/chat links or context links. Later reads filter
dangling set references as usual. These operations never run replies.

New files use the source sanitized `name + '.json'` convention. Empty names,
names whose sanitized/truncated filename is not JSON, and collisions with another
set fail rather than losing an unrelated file. Existing sets keep their inspected
physical filename even when it differs from the set name. New sets obey the
512-file/8-MiB inventory bounds; all publications share ownership, queued-save,
complete-library checks, atomic replacement and final directory synchronization.
Deletion errors remain errors, including uncertain post-unlink synchronization;
duplicate command/invocation IDs never reset or delete a later replacement.

`/instruct` returns the selected Instruct template only while the mode is enabled;
`forceGet=true` also returns its name while disabled. Neither query enables or
saves settings. A supplied name selects the source default Fuse winner and
explicitly enables Instruct mode. A miss returns an empty string; `quiet=true`
suppresses native diagnostics. Unlike implicit `/context` binding, this command
is itself an explicit mode-enable request, equivalent in authority to the
existing `/instruct-on` switch.

Selection migrates legacy sequences/names, applies source control defaults and
conversions, and preserves unrelated active opaque/private fields. Selecting an
already current enabled template is a no-op; re-enabling a current template keeps
its active edits. When binding is enabled by the resulting controls, selection
or re-enabling also selects only an exact same-name context template, using the
source context/global controls and preserving current paired-template edits.
Instruct/context files, active revisions and affected global controls are
rechecked after awaited saves before one settings publication. Duplicate and
cancelled HTTP command IDs never repeat selection. This does not enable another
provider format, submit a generation, fabricate DOM control events or change
ordinary HTTP template activation.

`/getpromptentry` (alias `/getpromptentries`) reads active prompt enablement by
exact `identifier` or `name`, accepting repeated selector arguments. As in the
source executor, a literal JSON-list string inside a repeated-argument array is
not reparsed into selectors; pass each identifier or name separately.
`return=list` returns states, `return=dict` keys states by identifier, and the
default `simple` returns one boolean or, for multiple matches, a dict when
identifiers were supplied and a list otherwise. Missing entries are omitted on
reads; a write targeting an existing unused prompt rejects before changing any
selected state rather than pretending it enabled an inactive entry.
`/setpromptentry` (alias `/setpromptentries`) changes the same entries with
source boolean spellings or `toggle`/`t`/empty input; duplicate selectors toggle
an entry only once. Only selected active-order enablement changes: prompt text,
opaque fields, other orders, named preset files and provider configuration stay
unchanged. These states affect the shared generation/preview assembler without
restarting script owners. Per-command cancellation and duplicate-ID observation
apply. Native calls do not refresh token counters or render a browser panel.
In an approved browser, a saved `/setpromptentry` or `/setpromptentries`
updates the read-only order before the next command. Captured rows stay frozen;
local extension drafts survive. The panel redraws asynchronously, with a dry run
only when generation is approved and a character is selected. Missing selectors
do not trigger a redraw. An unacknowledged save requires review, not replay.

`/messages` (alias `/message`) reads the selected character or attached group chat through the
guarded native transcript reader without Helper DTO normalization. Source inclusive
ranges must be in bounds and ascending; invalid, negative and out-of-bounds ranges
return an empty string, not a clamped message. Messages join with two newlines.
Omitted `names` includes authors and omitted `hidden` excludes hidden rows; help
metadata does not inject callback defaults. `role` uses source narrator semantics.
Role and hidden filters retain original row truthiness. With names, raw values use
source string interpolation, including `undefined` names and null bodies; without
names, source `Array.join` coercion applies. Reads do not format, regex-transform or
rewrite stored messages. Duplicate HTTP IDs retain the original observation even
if the transcript later changes.

`/sys` (alias `/nar`) persists a system-narrator message without generation.
It retains source narrator names, raw-quote handling, bias-only hiding, compact
and manual-message metadata, macro substitution and insertion indexes, including
negative depth and `-0`. `return=none` is the default; `pipe` returns message text
and `object` returns the JSON message. `console` records the complete message in
the owning script's native diagnostic log. `chat-text` appends a second, escaped
generic system row from the message text, without a second macro/regex/Markdown
pass or message event. `chat-html` instead converts that text with the fixed native
Markdown/sanitizer policy before the same guarded generic-row append. The same
`console`/`chat-html`/`chat-text`, connected `popup-html`/`popup-text` and
`toast-html`/`toast-text` sinks are available to `/comment`, `/send`, `/sendas` and
`/char-get` (`/char-data`); character reads
retain the source field/full-object text conversion. Popup sinks await dismissal;
toast sinks await mounting only. Both return an empty pipe without adding another
message. Message commands commit their original row before invoking the sink,
then request the existing native display refresh and await its exact committed
view before showing the popup or toast. Read-only return callers do not refresh.
The refresh and output retain the explicit connection's ownership, selection and
view fences; neither grants extra capabilities. All native return names are
case-sensitive. Invalid return modes reject before appending. Cancellation,
refresh/output failure or owner loss after the original message event retain
that committed row but prevent later pipeline effects; uncertain refreshes and
duplicate command IDs never replay publication or output.
The atomic write preserves the latest macro-written metadata and
opaque rows behind ownership, selection, transcript and generation fences.
`message_sent(index)` follows publication. Regardless of return mode, a
connected display then confirms the saved revision. Only a mounted inserted
row triggers `user_message_rendered(index)` before the return sink. This also
applies to `/comment`, `/send` and generated `/sysgen` narration. Without a
display no rendered event fires. Later listener edits are not overwritten. Cancellation prevents
later effects without rolling back a committed message; duplicate HTTP command
IDs observe the original result without appending or emitting again.

`/sysname` changes only this chat's display name for future narrator messages;
an empty argument resets it to `System`. Existing messages, other metadata and
account settings remain unchanged. It emits no message or rendered event and
does not simulate the source toast. The same write fences and duplicate-ID
observation apply.

`/comment` uses the same fenced manual-message publication and non-UI return
modes. Its source row is always hidden, named `Note`, uses the comment avatar
and `extra.type: "comment"`, and has no bias field. It does not inherit
`/sysname` or produce a provider request or browser reload.

`/send` appends or inserts a user message without generation. It applies the
source storage `USER_INPUT` regex and native macros in the bounded worker,
then registered Helper macro-like rules. Explicit names stay literal; matching
Personas select only the avatar, preferring the current matching Persona before
an exact avatar key or first source-ordered name match. An unmatched name keeps
the current avatar, which is forced only when registered as a Persona. Source
bias metadata does not hide user rows; no assistant type, generation ID, model
or swipe metadata is invented. Non-UI returns, indexes, cancellation and
duplicate-ID observation follow the same message contract above. Transcript
and generation fences are rechecked after input evaluation, before any computed
variable effects publish. When `power_user.message_token_count_enabled` is enabled,
the offline source tokenizer counts the fully processed text with padding `0`,
before bias removes remaining macros, and stores `extra.token_count`, including
zero for empty text. Counting uses the captured saved model and source padding
semantics; it is not provider usage. Failure never fabricates a count or appends
a row. Preparation variable effects may already be persisted, as in source; do
not automatically retry. Cancellation aborts the count job, and owner, selected
conversation, Persona, transcript and generation fences are rechecked before
publication. Native scripts have no browser picker. Only the separately approved browser path can attach pending files. Message statistics are not simulated.

`/sendas` inserts an assistant message without generation. It runs storage
`SLASH_COMMAND` regex in the bounded worker, retaining the selected character's
authorized scope and the requested name's trim-macro override, then extracts
bias before final macro substitution. Source name/avatar matching supports an
independent `avatar` override; unknown literal senders use the default avatar,
while a missing explicit avatar emits a diagnostic and appends nothing. The
initial selected swipe and its info retain the source timestamp and manual
metadata without a narrator type. Publication emits
`message_received(index, "command")`, followed by
`character_message_rendered(index, "command")` only for a confirmed mounted row.
Ownership, cancellation and transcript/generation fences apply across awaited
regex and avatar lookups; duplicate IDs observe the original result.
Group sender/avatar lookup prefers matching members in descriptor order before
the catalog. Group messages always retain the matched forced avatar: a card ID
equal to the group ID does not make it the current solo character.

`/addswipe` (`/swipeadd`) appends literal text to the selected character or group chat's
last message, provided it is visible and not user-authored; `switch=true` selects it.
The result is its zero-based index. Manual swipe metadata retains the source
timestamp, bias extraction and `api: "manual"` / `model: "slash command"` fields.
`/delswipe` (`/swipedel`) accepts a one-based index, defaults to the current swipe,
and returns the new zero-based selection. It cannot delete the final alternative;
Navigation and deletion accept canonical decimal strings for stored selections.
Default deletion requires an existing in-range selection. A malformed or
out-of-range stored index never redirects deletion to the first or last swipe;
the command returns the string `"undefined"`. Both commands preserve
the header and opaque message fields and recheck ownership, transcript and
generation fences before atomic publication. Per-swipe variables and metadata
follow the text, including in sparse numeric-keyed objects. Removing a swipe
shifts subsequent slots down without filling gaps or discarding unrelated keys.
Committed deletion emits `message_swipe_deleted` with its index payload, followed
by `message_swiped` only when the selected alternative changes; selecting an added
swipe also emits `message_swiped`. Listeners observe committed data, and their
newer edits are not overwritten. No rendered/animation event or provider request
is synthesized. HTTP duplicate IDs only observe; cancellation prevents later
swipe mutations rather than rolling back an already committed one.

With a connected native display, `/addswipe`, `/delswipe` and `/swipe` wait for
the saved revision after deletion callbacks and before selection callbacks.
Counter-only edits also redraw. A failed redraw leaves the saved change in place
but prevents the pending selection callback. Detached execution needs no receipt.

Native scripts can call `SillyTavern.swipe` or `ctx.swipe` directly. Await
`left(event?, options?)`, `right(event?, options?)` or
`to(event, 'left' | 'right', options?)` to navigate saved alternatives. Pass
`null` for the DOM event. `message` must be a current `ctx.chat` object.
`to` also takes zero-based `forceMesId` and `forceSwipeId`. Ordinary calls
require an eligible last message. `source: 'keyboard', repeated: true` stops at
the edges. `swipe_picker`, `slash_command` and `auto_swipe` sources can target
earlier messages and bypass the swipe preference, not generation or ownership
checks. On a connected display the target must be mounted on the current revision.
Navigation saves edits to that row only; save unrelated draft edits first.
The display confirms publication before `message_swiped`. Cancellation cannot
undo a saved selection. `state()` returns `swiping` through event delivery and
`none` when idle. `isAllowed()` reports general availability, not eligibility
of a particular message. Direct calls skip busy chats rather than waiting for
generation. Direct navigation never starts overswipe generation.

On a connected native display `swipe.hide()` replaces reply selectors with
read-only counts. `hide({ hideCounters: true })` also hides the final row's
count. `show()` releases only this script's visibility lock. Like the send
controls these are synchronous calls with asynchronous delivery; failures
are reported to the script. `isAllowed()` and ordinary direct navigation
respect queued and active hides across owners. Picker, Slash and auto sources
can still select stored alternatives. `refresh(updateCounters?, fade?)`
returns false for an empty chat and otherwise reapplies this owner's visibility.
Counts follow the mounted rows automatically; no chevron animation or chat
reload occurs. The display command `setSwipeButtonsEnabled` expects `controlId`
and `enabled`, accepts boolean `hideCounters` only when disabling, and returns
`{written:true}`. It cannot take a generation ID. Its locks expire on owner
disposal, disconnect or view replacement, independently of send locks.

`/swipe` navigates the last message's saved alternatives on the next timer turn.
`direction=left` moves backward and wraps; other text/default direction moves
right. Right-edge `loop`/`pristine_greeting`, hidden/user-message looping and
`none` follow the source persistence rules. Current branch text/metadata is
captured before switching; pristine greeting templates are not overwritten.
The selected branch restores its dates, generation timings and extras while
retaining per-swipe variables. Only a changed selection emits `message_swiped`,
after atomic publication. Duplicate HTTP IDs observe and never navigate again.
The source default (`await` omitted/false) returns the pipeline before navigation;
`await=true` waits for publication and event delivery. Both retain script ownership,
the original 30-second execution deadline, cancellation and active-execution limits.
At most 16 background operations may be pending per pipeline. HTTP observations
remain running until background work finishes; failures are reported, not silently
converted into success, and duplicate IDs never reschedule work. Stopping the owner
or aborting the pipeline cancels queued operations. Live generation locks are
polled every 100 ms for at most 10 seconds; a still-busy chat produces a diagnostic
and skips the swipe, as in the source. Waiting is cancellable and does not extend
the original execution deadline. Unknown/unacknowledged outcomes still reject at
the durable history fence; a timeout never authorizes mutation or provider replay.
Overswipe generation/editing, animation and token-counter rendering remain
unsupported. Unsupported overswipes reject before any write or provider request.

`/delname` (`/cancel`) deletes all rows whose exact sender name matches the
source-resolved character name, including hidden and user-authored rows. Lookup
shares current-character, avatar-key, case/accent and source-order precedence
with `/char-find`; an unmatched name is used literally without trimming.
Deletion and no-match both produce an empty pipe; no-match performs no write.
One atomic write preserves the metadata header and all retained opaque rows,
rechecking cancellation, owner, selection, transcript and generation fences
after asynchronous name lookup. HTTP duplicate IDs observe the original result.
After a match, native scripts await the same chat reload as `/chat-reload`,
including any connected display and applicable greeting and chat events.
No separate deletion event fires. A miss skips reloading. Failure or cancellation
after deletion does not restore the rows.

An explicitly completed provider reply may contain no text, including a
reasoning-only completion. Native `generate` and `generateRaw` then return an empty
string, or `{ content: '', reasoning }` when `should_return_reasoning` is enabled.
The completion still needs a valid response and terminal marker/reason; malformed
or interrupted responses remain unknown and are never replayed automatically.
Helper calls retain their quiet, non-committing transcript behavior.

The inspected non-DOM catalog also includes `/fuzzy`, `/array-wrap` (`/list-wrap`),
`/array-unwrap` (`/list-unwrap`), `/trimstart`, `/trimend` and `/getchatname`.
Array wrapping keeps JSON primitives inside an array with `stringify=false`;
trimming preserves the pinned source's punctuation edge cases. Variable flush
commands accept a closure result as the key.

`/getglobalbooks` (aliases `/getgloballore`, `/getglobalwi`) returns the selected
global lorebook names as a JSON array in selection order. `/getentryfield`
(aliases `/getlorefield`, `/getwifield`) reads `file=<book>` and an exact entry
UID; `field` defaults to `content`. It retains the source field whitelist,
field defaults, macro expansion and JSON-array output, including character
filter names, tag names in saved tag order and exclusion state. Missing books,
UIDs or unknown fields return an empty string with a native diagnostic; unsafe
paths, unreadable/corrupt books and the existing 4 MiB limit fail visibly before
later commands. These reads do not rewrite books or change World Info selection
or token-budget behavior. HTTP retries observe the original result, not newer
book contents; this does not install source toasts or editor UI.

`/findentry` (aliases `/findlore`, `/findwi`) returns a matching UID using the
source Fuse field search and `0.3` threshold; `field` defaults to `key`. Raw
stored values, nested field paths, boolean query normalization and source entry
order are retained. A zero UID is a valid result and can pipe directly into
`/getentryfield`. Empty/missing books and unmatched queries return an empty pipe;
unsafe or invalid storage uses the same fail-closed reader as field retrieval.
Repeating a command ID observes the first UID even if later book edits change
the best match. Stored entry macros are not expanded before fuzzy matching.
The search runs in the existing serialized evaluation Worker with a two-second
deadline and its 256 MiB old-generation limit, not on the HTTP event loop.
Timeout rejects without replay; cancellation prevents later pipeline effects
even if an already admitted read-only worker job is still draining.

`/getchatbook` (`/getchatlore`, `/getchatwi`), `/getpersonabook`
(`/getpersonalore`, `/getpersonawi`) and `/getcharbook`
(`/getcharlore`, `/getcharwi`) query native bindings and can create an empty
book when unbound. Chat creation defaults to `true`; Persona and character
creation default to `false`. `name` supplies an exact new name and an existing
name rejects. Otherwise source-style names are sanitized to 64 characters and
receive a unique ` (n)` suffix when needed. A bound chat book must still exist.
No open character or attached group chat gives an empty chat result without creating a book.

Character lookup accepts an optional name/avatar key, preferring the current
matching character before exact avatar and case/accent-insensitive source-order
name matches. `type=primary` returns one name; `additional` and `all` return
deduplicated JSON arrays of nonempty names. Source `type=all` retains an empty
primary slot before its creation decision, so `create=true` does not implicitly create
a primary book in that case. Reading another character is allowed, but creating
its primary binding is rejected before any file is written; it never silently
edits the current character instead. Additional creation targets the explicitly
resolved character.

Creation and binding use native ownership, revision, admission, settings-size,
path and PNG/card validation. A Persona requires its existing registered avatar;
this operation does not create one. Predictable target failures reject before
creating the book. Per-command cancellation is rechecked after asynchronous
reads and before later writes, even when the Slash executor has already returned
a cancellation result. Completed writes are not rolled back: an unexpected
later multi-file failure can leave partial effects and must be inspected, not
automatically retried. Duplicate HTTP command IDs remain observation-only.

`/createentry` (`/createlore`, `/createwi`) adds a source-template entry to an
existing `file` and returns its lowest free integer storage key as a string.
Optional `key` is one keyword, also used as its memo; unnamed text is content.
`/setentryfield` (`/setlorefield`, `/setwifield`) updates an existing storage-key
`uid`; `field` defaults to `content`. Missing unnamed text and explicit `""`
both clear text, as the source executor normalizes them to an empty string.
Only source-defined fields are accepted. Conversion follows the
existing field value, including nullable defaults becoming strings. Arrays use
source JSON/comma parsing and trigger filtering. Character filters use source
name/avatar matching, unresolved-name current-character fallback, and tag order.
Imported `originalData` mappings retain the source's strict string-UID match.

Each successful save emits `WORLDINFO_UPDATED` (`worldinfo_updated`) with the
book name and updated data after persistence. Writes recheck per-command
cancellation and the book revision after asynchronous reads. Missing books,
entries and unknown fields diagnose without writing; unsafe paths, invalid
storage and revision conflicts reject. Listener failure after a save does not
roll it back. Inspect completed effects instead of replaying the command;
duplicate HTTP command IDs remain observation-only.

`/message-role [role]` queries or changes a committed message's sender role.
`at` is a zero-based index; omission selects the last message, and negative
indexes count from the end (`at=-1` selects the last). Missing or invalid roles
query without writing; an absent target returns an empty string. Valid writes
use the native chat mutation service and its transcript/admission fences.
Repeated HTTP command IDs observe the original result rather than writing again.
A valid write normalizes metadata even for the current role. As with
`/message-name`, persistence precedes `message_edited`. A connected display must
confirm the saved revision before `message_updated`, even if the row is offscreen.
Neither command adds a rendered event. Cancellation
after persistence retains that committed edit but suppresses later events and
pipeline commands.
This does not install the upstream message DOM refresh or toast callbacks.

`/hide` and `/unhide` change committed messages' prompt-visibility flags.
Their optional unnamed index or inclusive range defaults to the last message.
Source range parsing uses nonnegative bounds and `parseInt`; negative, reversed
or out-of-bounds ranges diagnose without writing. Optional `name` is trimmed
and then matched exactly, including case and accents. Text, roles, swipes and
opaque metadata remain intact. Transcript, ownership and generation-admission
fences apply. A connected display confirms the saved revision before the pipeline
continues. No message event fires. Duplicate HTTP IDs never repeat the change.

`/message-name [name]` uses the same source index convention. Empty names query
without writes. Renaming a user message resolves the current Persona first,
then an exact avatar key, then the first case/accent-insensitive name match.
Assistant/narrator messages similarly prefer the selected solo character or
matching group members in descriptor order, then an exact avatar filename
(also without `.png`), then the first matching catalog name. Matched senders
retain their actual stored name; unmatched names use the source default avatar.
Only the selected solo character clears forced-avatar metadata; group members
keep it even when a card ID equals the group ID. Roles, swipes, opaque fields,
Persona selection and account settings remain unchanged.
The native service rechecks command cancellation, ownership, transcript and
generation admission after avatar lookup. It commits sender/avatar metadata
before emitting `message_edited` then `message_updated`, so listeners read the
committed row; it never overwrites a listener's later edits. Cancellation or
owner changes stop later events but do not roll back a completed rename. A
listener failure may therefore follow a committed rename; duplicate HTTP IDs
never replay it.
These are source-compatible stored avatar references, not new avatar downloads,
upstream thumbnail routes or a source DOM/rendering capability.

`/char-get` (alias `/char-data`) reads the selected character or `char=<name/avatar>`.
`field=<name>` reads a field; omitted fields return the source character-data
projection. Source tag joining, talkativeness defaults and pipe/object returns
are retained. Missing characters or fields yield an empty string. `popup-html`
and `popup-text` use the explicit native display connection and await dismissal;
`toast-html` and `toast-text` use that connection but await mounting only.
`chat-html` uses the fixed native-safe Markdown policy and appends a guarded generic
system row in the explicitly selected conversation, without requiring a display connection.
The selected character's `field=chat` and full `chat` projection use the live
selected conversation ID, not a stale card field. Explicit other-character
lookups retain their stored chat value.
Explicit names use source current-character preference, then exact avatar keys
(optionally without `.png`), then the first case/accent-insensitive name match.
`current` is a literal character name, not a special alias in these Slash commands.

`/char-create name="New Character" select=false` creates a source V2 card and returns
its new `.png` avatar key. Text/tag/favorite/talkativeness/depth fields follow the
source create mapping, including string talkativeness and numeric depth. Trimmed
names are filename-sanitized and remain subject to native card/identifier bounds.
Occupied filenames use `Name1`, `Name2`, etc., not duplication's `_number` scheme;
exclusive publication rejects a concurrent claim rather than overwriting or retrying.
The optional avatar follows `/char-update`'s crop/picker restrictions, and image
validation completes before any default card is persisted. A linked native World
Info book embeds source-converted entries or its imported `originalData`. Missing
books retain the link with a diagnostic; corrupt/unsafe books reject before writes.
Empty names diagnose and return empty. This command does not synthesize character
edit/duplicate events or change account tags. Native creation selects by default
from a detached, idle global or preset script, opening the saved card's greeting
through the normal character lifecycle. Use `select=false` to avoid navigation.
Ownership, selection,
cancellation and destination generation admissions fence publication. Repeated
HTTP IDs only observe the initial creation, including after subsequent card edits.
The approved browser uses `characters.source-create` with the same field and
owned-image rules. Creation ends the current approval and selects the saved
card as the next review target unless `select=false`.

`/char-update` updates that same selected character or explicit `char` target and
returns its unchanged avatar key. Source text fields, comma-separated card tags,
favorite, talkativeness, lorebook link and depth-prompt fields are supported.
Omitted fields remain intact; supplied empty strings clear fields. V1/V2/V3 schema,
opaque fields, alternate greetings, chats and account folder/filter tags survive.
One PNG publication combines metadata and an optional character or registered
Persona PNG (`characters/<id>.png`, `User Avatars/<id>`; leading slash optional;
a bare PNG filename means a character). Inline base64 PNG/APNG, JPEG and WebP
images are bounded to 4 MiB and 16 megapixels; converted PNGs must also fit.
Command and request limits still apply. Native calls require `avatarPromptResize=false`
or Never resize avatars. Approved browser forms otherwise open the crop dialog.
`avatar=prompt` requires additional account files approval and a user file choice.
Cancelling either dialog skips the avatar, not other fields. Avatar-only edit
cancellation releases its inspection without writing. Other asset directories
and external URLs are unavailable.
Writes recheck command cancellation, selection, ownership, generation admissions
and the inspected PNG digest. Successful publication emits `character_edited`
with source `{detail:{id,character}}` shape; `id` is the string character-catalog
index and the payload contains the committed character. Missing targets diagnose
and return empty; no provided fields returns the avatar without writing/events.
Listener errors or cancellation after publication retain that edit, suppress later
pipeline commands and never trigger rollback or replay. Duplicate HTTP command IDs
only observe the original outcome. Native failures reject rather than toast and
return success. Source side-panel selection and cache-busting remain unbound.
The approved browser resolves the source target and pins its avatar, name and
revision before editing. It refreshes the local character for the final edit
event, then stops for review. A no-op returns the avatar without retiring the
realm. Neither browser command inherits unrestricted native write authority.

`/char-duplicate` (alias `/dupe`) copies the selected character or an explicit
`char=<name/avatar>` target and returns the new avatar key. Copying preserves every
PNG byte, including V1/V2/V3 card schema, opaque fields and image chunks. Source
`_number` suffix incrementing and occupied-name skipping are retained; files are
reserved exclusively, so a concurrent claim rejects rather than overwriting or
automatically repeating the command. Missing targets return empty with diagnostics.
The source default `select=false` leaves selection, chats, account tags and settings
unchanged. Native `select=true` checks detached navigation before copying and
opens the exact copy after listeners finish. A listener that replaces the card
blocks selection. Opening a copy with no chat pointer can update its PNG to
record the new chat. Never replay a save if navigation fails. Source inspection,
ownership, cancellation and active/unresolved
generation admissions are rechecked before copying. Publication precedes awaited
`character_duplicated` with `{oldAvatar,newAvatar}`. Listener failure/cancellation
does not undo a completed copy or run later pipeline commands; a listener's newer
edit survives. Duplicate HTTP IDs only observe the original copy.

In the approved browser, `/char-duplicate` and `/dupe` use the separate data-
approved copy operation, never native fallback authority. A successful copy
retires approval. Only a fresh receipt can notify `CHARACTER_DUPLICATED` locally;
the client allows up to one second for listeners before teardown and blocks
all further bridge calls. Do not rely on a returned pipe or chained commands
after publication. `select=true` requests the copy as the next review target.

`/char-delete` accepts the selected character or `char=<name/avatar>` and returns
`"true"` after deletion, `"false"` for a missing target or declined confirmation.
Unless `silent=true`, an explicitly connected native display must acknowledge the
literal character-name dialog; only choice `1` approves. Cancel/Escape returns
`"false"` without writes or deletion events. A lost reply, disconnected display,
changed selection/owner or cancelled command cannot authorize deletion. The inspected
PNG revision is rechecked after confirmation. Source `deleteChats=false` is retained, including
when omitted: the card is deleted but its chat directory survives. Only explicit
`deleteChats=true` deletes chats. Owner, selection, cancellation, inspected PNG
revision and active/unresolved generation admissions fence deletion. Queued Helper
settings drain first; account tag assignments for the deleted avatar are removed
without changing other tags or provider settings. After persistence, deleted chat
names emit `chat_deleted` in reverse locale filename order, followed by
`characterDeleted` with `{id,character}` (`id` is the numeric pre-delete catalog
index, `character` the inspected source-shaped snapshot). Chat events are omitted
when chats were retained. Every awaited event rechecks ownership/cancellation;
listener failures retain committed deletions and stop remaining events/pipeline
commands. Partial filesystem deletion or failed tag cleanup reports an uncertain
execution error, never success or automatic replay. Repeated HTTP command IDs observe the original
outcome even if a card with the same avatar has since been recreated. This native
command does not clear client selection, close chats, remove browser accountStorage
alerts or fabricate `chat_id_changed`; source UI retirement/refresh
remain unbound. After deleting the selected card, operations that need that card
require a new valid runtime selection. Isolated-browser native fallback rejects
before mutation.

Browser `/char-delete` instead uses data approval, an exact inspection before
the source confirmation dialog, and a one-use revision check. A missing target
or decline returns `false`. `silent=true` skips only the dialog; `deleteChats`
defaults to false even though Helper `deleteCharacter` defaults to true. Only
a successful fresh deletion permits local `chat_deleted` notifications followed
by `characterDeleted` with the source snapshot. The client blocks further bridge
calls and allows at most one second for those listeners before teardown. Do not
rely on a pipe after deletion; inspect the new catalog before restarting.

`/char-find` (alias `/findchar`) returns the matching avatar key or an empty
string. `preferCurrent=false` skips selected-character/group-member preference.
Repeated `tag` arguments require all exact tag names; `quiet` is accepted, with
native diagnostics instead of browser toasts. Empty input prefers the selected
character or matching group members in descriptor order, then the global catalog.
Explicit avatar lookup and case/accent-insensitive name matching retain their
source precedence. Lookup does not write settings/cards or create a chat.

`/tag-list [name=<character/avatar/group>]` returns assigned tag names joined by
`, `, including literal commas inside names and duplicate assignments. It uses
the saved manual/alphabetical/by-entries ordering; without a counts map the
by-entries mode falls back to alphabetical ordering. `/tag-exists` accepts the
same `name` argument and a required tag name, returning `true` or `false` using
the first case/accent-insensitive tag-name match, without trimming. Both retain
the source's declared `{{char}}` default; omitted or empty names select the current
group or character. Explicit names prefer character lookup before matching a
group name. Missing entities, definitions or assignments return an empty list or
`false`. These commands never initialize absent tag mappings or write settings.
Defined malformed or oversized tag catalogs/maps reject instead of becoming an
empty successful result; browser and native reads retain bounded storage checks.
Approved browser execution uses the reviewed local snapshots, requires account
data approval and rejects calls from retired realms; it does not grant tag edits.

`/tag-add [name=<character/avatar/group>] <tag name>` and `/tag-remove` use
the same entity and first case/accent-insensitive tag-name lookup. Names remain
literal, including whitespace and commas. Add creates a missing definition with
a fresh UUID and source tag defaults, then appends its ID. Adding an already
assigned tag returns `false` without rewriting settings; a new append also
deduplicates the entity's existing assignment IDs, as in source. Remove deletes
only the first occurrence of the matched ID and retains its definition. A changed
assignment returns `true`; missing entities, empty names, unknown removal tags and
unassigned tags return `false` without publishing settings.

Two deliberate safety deviations apply: an unassigned removal never reproduces
the source `splice(-1, 1)` deletion of an unrelated final tag, and new tag order
ignores absent legacy `sort_order` values rather than saving nonfinite JSON-null
order. Defined malformed/nonfinite orders still reject. Both existing and
proposed catalogs retain the bounded tag checks. Settings must be readable strict
JSON/UTF-8; corruption is not replaced by defaults. Publication drains pending
Helper settings, rechecks owner/cancellation, selection and inspected tag/entity
state, and merges the latest unrelated settings. Provider/private fields, cards,
transcripts and unrelated assignments remain unchanged.

With account `data` approval, source-browser callbacks use `tags.mutate` with
`{invocationId,action,name?,tagName}`, where `action` is `add` or `remove` and
`invocationId` is a UUID in the durable Slash namespace. Polling/cancellation use
the existing Slash transport. An actual settings publication returns
`{state:"done",result:"true",requiresReview:true}`; the trusted client destroys
the old realm before callback acknowledgement or subsequent pipeline commands.
Fresh inspection/approval loads the changed tags. No-op `false` results keep the
realm live. Duplicate IDs observe the original receipt; interrupted, uncertain
or restarted admissions never authorize replay. A storage/receipt failure may
require state inspection and fresh review rather than reporting a safe retry.
This operation grants no arbitrary settings edits, source filter/folder UI or
post-write source rendering events.

`/tag-import [name=<character/avatar>] [mode=all|existing|none|ask]` imports
embedded card tags into the account tag catalog and assignments. Group contexts,
missing characters and invalid modes return `false`. Omitted mode uses numeric
`power_user.tag_import_setting` (Ask=1, None=2, All=3, Existing=4), otherwise Ask.
Card names are trimmed; empty names, exact `ROOT`/`TAVERN` and already-assigned
first accent-insensitive matches are excluded before the fifty-tag source cap.
Existing candidates precede new candidates, retaining duplicates. New grouping
uses lowercase equality rather than accent folding; publication still reuses
the first accent-insensitive definition. Comma-containing names remain one tag.

All and Existing run without a dialog; None never imports. Ask uses the attached
native display or approved source-browser popup. Deselecting candidates affects
Import All too; Existing includes selected existing/folder entries, not new ones.
Remember stores Ask for Import, All for Import All, Existing for Import Existing
and None for Import None. Cancel never remembers or imports. Headless has no
active character-list folder navigation, so open-folder candidates are empty;
this does not implement the source filter/folder panel.

Browser `tags.import.preview` takes `{name?,mode?}` with account-data approval
and returns the read-only preview or `null`. Durable `tags.import` takes
`{invocationId,name?,mode?,revision,decision}` in the existing Slash namespace.
The lowercase SHA-256 revision binds the inspected card, tag state, saved import
preference and effective mode. Stale review, owner cancellation, changed selection
or corrupt/oversized state rejects without partial publication. One atomic write
drains pending saves and merges unrelated settings; cards, transcripts and
provider settings remain unchanged. Real publication always requires fresh
browser review, including a `false` tag result that only remembers Import None.
An unchanged `false` keeps the realm live. Duplicate IDs are observation only;
interrupted or uncertain commits are never replayed.


`/member-get` (aliases `/getmember`, `/memberget`) reads the explicitly selected
group by member index, fuzzy name or avatar. `field` accepts `name` (default),
`avatar`, `id` or `index`. `id` is the global character-catalog index; the source
numeric lookup returns the descriptor's member index under `index`, while fuzzy
lookup returns the global index there too. Numeric prefixes retain source
`parseInt` behavior. Missing cards/targets or invalid fields return an empty pipe
with a diagnostic. `/member-count` (aliases `/countmember`, `/membercount`)
includes disabled members and missing cards. Both are read-only, need no selected
chat and remain available during a generation admission. Outside a group they
return an empty pipe; no character is inferred.

Native `/member-enable` (`/enable`, `/enablemember`, `/memberenable`) and
`/member-disable` (`/disable`, `/disablemember`, `/memberdisable`) change only the
selected group's disabled-member list. `/member-up` (`/upmember`, `/memberup`)
and `/member-down` (`/downmember`, `/memberdown`) swap the first occurrence of
the resolved avatar with its immediate neighbor without wrapping, retaining
missing-card neighbors even when a numeric lookup selected a later duplicate.
Target lookup uses the same numeric-prefix/fuzzy source policy as `/member-get`.
All four return an empty pipe. Missing targets or non-group selections report a
diagnostic without writes or events; valid no-ops do not rewrite the descriptor
and still await the source `group_updated` event with no arguments.
Publication rechecks owner/cancellation, descriptor revision and active/unresolved
admissions for the group and every attached shared chat. Settings, opaque group
fields and all transcripts remain unchanged. Listener failure/cancellation after
publication does not undo a completed edit; observing an existing HTTP command
ID never repeats it. These are durable native adaptations of source UI actions,
not group-panel/paginator/avatar rendering. Isolated browser native fallback
still rejects these writes; approved source callbacks use `groups.member` instead.

`/member-add` (`/addmember`, `/memberadd`) resolves an exact avatar or a
case-insensitive character name from the catalog, without preferring the current
character or fuzzy-matching a group member. It appends that avatar and returns
the character name. An existing member is a diagnostic empty result without a
write or event. `/member-remove` (`/removemember`, `/memberremove`) uses the
numeric-prefix/fuzzy group lookup above, removes the first matching avatar and
returns an empty pipe. Removed avatars remain in `disabled_members`, as in source;
removing the last member is allowed. Add updates the group's last-chat time but
does not rewrite its transcript or fabricate the source panel-reload event.
The lookup captures the matched catalog character's stable id and revision with
the avatar; publication revalidates that card rather than converting a catalog
position back into a file path. Remove awaits `group_updated` after native
publication. Both use the same revision, owner/cancellation and attached/shared-
chat fences as the four actions above, preserving unrelated descriptor fields,
settings and character cards.

With `data` approval, browser member-action commands and all the aliases above
use `{invocationId,action,member}` on `groups.member`. `action` is `enable`,
`disable`, `up`, `down`, `add` or `remove`; `member` is bounded text using the
action's lookup policy. The UUID shares the durable Slash invocation namespace,
admission, polling and cancellation transport. A real descriptor edit returns
`{state:"done",result:"",requiresReview:true}`, with the character name instead of
an empty result for add. Non-add edits first await one argument-free `GROUP_UPDATED`
callback with `afterPublication:true`. Before listeners run, the browser retires
macro evaluation and variable writes; it does not refresh the obsolete plan or
flush stale effects afterward. Add emits no update event. The trusted client then
destroys the old realm before the enclosing command callback can be acknowledged
or its pipeline continued. Group-panel rendering is not fabricated. Inspect and
approve the changed group context before running source again. Listener failure
or cancellation retains the saved edit; observation never replays the event.
Valid unchanged actions keep the realm live and await `GROUP_UPDATED` without
arguments, except duplicate adds, which return a diagnostic empty string without
an event. Missing targets and non-group selections remain diagnostic empty results.
Owner/revision/shared-chat admission fences also apply to no-ops. Repeated
observations and uncertain/restarted admissions never authorize another edit.

Approved-browser `/member-peek` (`/peek`, `/memberpeek`, `/peekmember`) opens a
nonblocking, read-only character-definition view in that realm. It resolves the
same numeric-prefix/fuzzy group member through the existing read-only Slash
bridge, then uses the inspected complete card catalog. Fields, alternate
greetings and opaque raw card data are literal text: opening the view does not
execute card HTML or macros, edit storage, switch the group/chat or request a
new approval. Its ephemeral source `this_chid`/`name2` bindings follow the viewed
card. Successful viewing schedules `group_updated` without arguments; a missing
group/member or active group reply returns an empty string without opening it.
Generation and conversation identity are checked again after asynchronous
lookup. Closing the view removes only the definition panel. These ephemeral
source character bindings are browser-only; the native path below never selects
the viewed character. Neither path is the upstream editable character/tag/token-
count panel.

Native `/member-peek` and aliases `/peek`, `/memberpeek` and `/peekmember` use
the same numeric-prefix/fuzzy group-member lookup as `/member-get`, then await
the selected conversation's explicitly connected native display. Success opens
a real nonblocking, read-only definition panel, returns an empty pipe and awaits
`group_updated` without arguments only after confirmed mounting. Missing groups
or members and active group replies remain diagnostic empty results without
dispatch. Opening and closing never select a character, switch group/chat,
change storage or request generation. Operational failures stop the pipeline;
no fabricated success or automatic replay substitutes for a disconnected view.

Approved-browser `/setinput` sets the actual `#send_textarea` to its literal text
and synchronously dispatches a bubbling `input` event after the value changes.
It returns the original text through the pipe, without rendering markup, sending
a message, persisting a draft or changing chat selection. Native-only execution
and frames without the approved same-realm input reject instead of inventing an
input field. Realm destruction discards the draft.

Approved-browser `/pick-icon` opens a real modal with the packaged source Font
Awesome inventory and solid glyphs, without outbound networking or upstream
static routes. Search matches lowercase class aliases; selecting an alias
returns that rule's first class name. **No Icon** returns an empty pipe and
**Cancel** or Escape returns the string `false`. The utility
`showFontAwesomePicker(customList?)` retains `null` for cancellation and accepts
bounded custom alias lists. Neither path changes saved data or dispatches a
provider request. Native-only execution does not fabricate a picker result.
Known packaged library URLs also resolve locally when the source panel inserts
dynamic scripts, not only inside its child-frame HTML. Unknown URLs retain the
explicit browser-networking policy; this is not a general offline browser mode.

Source `commonEnumProviders.variables(...types)` merges scope → local → global
keys with first-occurrence precedence. `numbersAndVariables` retains dynamic
variable-name and numeric matching/value providers. `messages` enumerates the
complete authorized chat, not only mounted DOM rows, preserving exact-case
speaker-prefix filtering, optional after-last IDs and variable suggestions.
`messageNames` deduplicates name/icon pairs with stable case/accent-insensitive
sorting; system speakers use the source assistant icon here. `messageMedia`
returns existing media indexes/titles, not file access or playback authority.
`injects` describes saved chat injections literally without evaluating macros.
All six use existing approved snapshots; no new data grants or persistence.
`personas({allowPersonaKey})` preserves the approved source Persona mapping's
order and exact duplicate names. Only duplicate names use avatar keys (with the
name as description) when requested; case variants remain distinct. `worlds()`
lists every approved World Info name in catalog order without loading books.
Both require the corresponding loaded source snapshot, not a new data grant.
`characters(mode)` lists source-ordered characters and groups with distinct name/qr
types; the neutral Assistant entry is appended under the source name2 condition
even for an unknown mode. `groupMembers(groupId)` uses the explicit group or the
current group at invocation, preserving duplicate members and zero-based indexes.
A missing card fails rather than being dropped and renumbering later members.
Importing the common-enum module requires account-data approval; startup loads
the complete bounded group name/member catalog without switching conversations.
`tags(mode)` retains definition order and source all/assigned filtering, including
assignments to entities outside the selected conversation. `tagsForChar(mode)`
rejects closure-valued names, expands the query through the authorized source macro
facade, then applies current-character/group-member preference, avatar/name lookup
and group fallback. Existing/not-existing filtering follows source first-definition
identity even when imported IDs repeat. Stored names are literal; missing mappings
are never persisted by autocomplete. Query macros retain their existing authorized
variable semantics; this is not a macro-free query API.
`connectionProfiles({includeNone})` preserves profile order and duplicate names,
optionally prepending `<None>`, without selecting or exposing a connection.
The shared `enums.snapshot` read projects tag IDs/names/optional finite `sort_order`
and the bounded display fields above, normalized tag sort mode, assignment IDs
and profile names only. It requires
data approval, accepts no arguments, caches failures, and
discards replies after abort/replacement. Bounds are 4096 tags, 10000 assignment
keys, 4096 IDs per assignment, 512 profiles and 4 MiB aggregate source fields.
Absent definitions use the source six default tag names with ephemeral UUIDs;
explicit empty definitions remain empty. Unknown tag metadata, executable actions,
profile URLs, credentials and unrelated settings are not sent to the realm.

Approved-browser `/trigger` waits up to ten seconds for source generation controls
to unlock, clears the actual script textarea with a bubbling input event, then
schedules ordinary `Generate('normal')`. The default returns an empty pipe before
generation; `await=true` waits for completion. Group arguments use source member
lookup, but do not enable an unsupported group ordinary-generation path. Data and
managed-generation approval, per-call provider consent and durable journal fences
remain required. Busy timeout preserves the draft and warns. Cancellation,
document replacement and realm retirement prevent delayed dispatch; detached
failures are observed once, never retried. No native composer authority is borrowed.

Approved-browser `/gen` and `/genraw` require the independent managed-generation
approval as well as data access. Both clear the real script input with its
bubbling event before dispatch. `/gen` uses source contextual quiet preparation,
optional sentence trimming, role, response length and source-ordered character
name/avatar lookup. `/genraw` excludes chat/card context and accepts system,
prefill, length and one-time stop variables; empty raw input does not clear the
draft. Variable lookup is chat-local before global, without the command's local
scope. Raw instruct and name trimming follow the source switches; unsupported
provider or formatting modes still reject through the existing generation path.
`lock=on` shows the actual source stop control and hides reply alternatives;
completion/failure restores controls and flushes temporary stops. Output returns
through the pipe, not an automatic transcript row. Definite terminal provider
errors show the source API-error notification and return an empty pipe. A
cancelled, unknown, unconfirmed or authority-rejected operation instead stops
the pipeline; scripts cannot use the error handler to continue old callbacks or
automatically replay a billable request. Journals remain available for inspection.
Native `/gen` and `/genraw` now use those distinct source quiet/raw backends,
not aliases to Helper generation. They require the account's approved connected
native composer, clear its actual input before dispatch, and use the real native
send/Stop controls. Each call owns its stop list, control lock and durable journal;
the Stop target is its exact generation ID, with matching account and selected
character/group. Raw empty input returns before accessing the composer or provider.
Raw prompt macros evaluate prefill, prompt, then system in the bounded text worker;
source cleanup and quiet lifecycle hooks remain separate from Helper events.
Active-member group quiet journals use `targetKind: group` and `characterId: groupId`,
without switching the idle selection. Empty groups and unresolved member branches
still reject before lifecycle/admission: this native surface does not authorize
the source empty system row or empty-activation user-input publication.
Cancellation, owner replacement and uncertain dispatch stop the pipeline without
replaying. Controls may use the current epoch of the same connected surface after
local macro publication; a disconnected or replaced surface is never rebound.
Only a durable terminal provider rejection returns an empty native pipe after an
acknowledged literal `API Error` notification on that same connected surface.
Provider details remain credential-redacted. Malformed/interrupted responses,
cancelled work, lost notifications and owner/view replacement still stop the pipe;
no catch handler replays a request or publishes a transcript row.

Native `/sysgen` uses that same contextual quiet backend, not Helper generation.
It clears the connected composer; an empty prompt acknowledges a warning without
admission or a transcript write. A nonempty prompt waits for the literal
`Generating...` / `Please wait` notification before dispatch. Completion removes
that owned notice, applies Slash-command regex in the bounded worker, then applies
narrator macros and saves the message through the fenced manual-message path.
`trim`, narrator `name`, `compact`, insertion `at` (including negative depth) and
the normal `return` sinks are supported. The narrator name does not change the
generation speaker. The actual connected transcript is refreshed before returning;
no synthetic `USER_MESSAGE_RENDERED` event is emitted. A lost refresh keeps the
saved row and stops the pipe, without replay. A definite provider rejection still
acknowledges the redacted API error and then follows the source empty-narrator
path. Unknown output, cancellation and owner loss never publish that fallback.

Native `/trigger [member]` schedules source ordinary `Generate('normal')`, not
Helper quiet generation or the native `sendInput` admission receipt. Its default
empty pipe returns before deferred work; `await=true` waits for the actual
generation outcome and acknowledged transcript refresh. The owned operation waits
up to ten seconds for the selected chat to unlock, warns without clearing on
timeout, clears the real composer, then observes the source dispatch delay.
Group member indices refer to group order; names/avatar keys use source member
lookup and the selected member maps to the canonical character catalog.
Each provider call requires a fresh connected-client confirmation after prompt
preparation; connecting the display does not grant provider or tool execution
authority. Registered native tools retain their separate revision-bound explicit
execution lifecycle. Cancellation, runtime/selection replacement and uncertain
receipts stop deferred work without replay, including nested Slash commands.

Native `/continue [prompt]` (alias `/cont`) uses the same connected-client and
durable ordinary-generation lifecycle with `type:continue`. It clears the actual
composer after unlock, passes a nonempty trimmed prompt as the source quiet
instruction, and replaces the selected historical reply instead of appending a
user or assistant row. Default invocation returns an empty pipe while its owned
operation continues; `await=true` waits through fresh per-call consent, provider
completion and acknowledged refresh. Busy timeout mounts a warning and rejects
the awaited pipe without clearing input or dispatch. Cancellation, lost receipts
and owner replacement never replay. Attached groups continue the historical
speaker; this does not export unrestricted native `Generate` or group tools.

The separately approved browser realm also supports `/continue` and `/cont`.
It waits for source unlock, clears the source textarea with a bubbling input
event, and passes a trimmed optional `quiet_prompt` with `quietToLoud:true` to
ordinary continuation. Default execution returns an empty pipe before completion;
`await=true` waits for the owned operation. Busy timeout warns and rejects the
awaited operation. Cancellation and realm retirement abort the owned handoff;
each provider dispatch still requires the trusted parent's fresh confirmation.


Native `/regenerate` (alias `/regen`) schedules source ordinary regeneration
with the same default detached and `await=true` completion rules. It preserves
the pending composer for character chats. Attached groups project removal of the
trailing source generation batch before speaker selection, and replace that
batch atomically only when the first new reply commits. A declined/failed first
call retains the old batch; later failures retain completed replacement replies.
An empty activation retains the saved batch rather than erasing it without a
replacement. This persistence boundary deliberately differs from upstream's
eager pre-dispatch deletion. Every provider call still needs fresh confirmation.

Native and approved-browser `/impersonate` (alias `/imp`) wait for source unlock,
clear the actual composer with a bubbling input event, then defer ordinary
impersonation by another millisecond. An optional trimmed argument becomes
`quiet_prompt` with `quietToLoud:true`. Default returns an empty pipe before
completion; `await=true` waits for the owned operation. Busy timeout warns without
dispatch. Fresh provider consent, account/chat ownership and cancellation fences
remain mandatory; completion populates the composer rather than a transcript row.



The display's `takeSourceInput(surface)` action atomically captures and clears
the actual text composer and returns `{input,files?}` without sending a provider
request. The current text-only client returns no files; unexpected selected file
inputs reject before clearing rather than dropping attachments. The separate
`showEmptyGroup(surface)` action mounts the fixed source empty-group hint locally,
without publishing a transcript row or granting message mutation. These actions
remain scoped to the approved account, selected chat, surface epoch and owner.
They are not unattended send permission. Native `/trigger` uses bounded provider
output and final native refresh; it does not claim live source DOM streaming or
complete source send compatibility.

Approved-browser `/sysgen` also uses contextual quiet generation, under separate
data and managed-generation approval. It clears the real script input, warns on
an empty prompt without dispatch, and owns the source `Generating...` notice
until quiet generation settles. Narrator `name`, insertion `at`, `compact` and
`return` options do not alter generation speaker or provider parameters; `trim`
retains its quiet-generation meaning. The source callback applies Slash-command
regex to confirmed output before calling the narrow `messages.narrator` boundary
above. A definite provider rejection follows the source empty-narrator path;
unknown output, cancellation, disconnected input and owner loss stop without
publishing a fallback or replaying generation. Without `live-chat`, the durable
narrator write retires the approved browser plan after the sent event. The old
`/sysgen` root is not acknowledged; a freshly reviewed realm renders the row.
With `live-chat`, the saved and rendered callbacks above must both settle before
the command returns. Neither path repeats generation on a publication failure.
Provider dispatch remains exclusively in the existing trusted-parent generation
service; narrator persistence exposes no arbitrary RPC, provider URL, headers or
credentials.

Character connection locks also work with a selected card and no open chat.
An empty chat lock is left untouched on unlock.
`/persona-lock` (aliases `/lock`, `/bind`) queries or changes the selected native
Persona's `chat`, `character` or `default` lock. `on`, `off`, `toggle`/`t` and the
source true/false spellings are accepted. Chat writes preserve all rows and opaque
header metadata, reject active/unresolved generations and recheck the inspected
transcript and Persona state. Character-context locks use the actual avatar key;
in a group, the same source `character` lock stores `{type:"group",id:groupId}`.
Unless multi-connections are enabled, the same connection is removed from other
Personas without changing their unrelated bindings. The pinned source toggles the
default marker for either explicit `on` or `off`; this quirk is retained, including
its requested-state pipe result. Default locks change only the global marker;
they require no loaded conversation and do not read, fence or mutate an ambient
character/group transcript. A duplicate HTTP command ID never toggles twice.
When locking an unregistered current avatar, a valid owned image is required.
The command saves the current name and a fresh, empty descriptor, then awaits
`PERSONA_CREATED` before applying the lock. Queries, unlocks and toggles to off
never register. Interrupted listeners or changed state can leave a registered
Persona without a new lock. Inspect both before acting; do not retry automatically.
Character/group chat locks use the complete inspected transcript;
group descriptor revisions and shared-chat admissions fence group writes.
Browser notifications and group reload are not implied. Failed publication is
unknown, not success or an automatic retry.

The request-bound extension adapter exposes `isAdmin`, `packageManagementEnabled`,
`getExtensionStatus`, `getExtensionInstallationInfo`, `installExtension`,
`uninstallExtension`, `updateExtension`, `reinstallExtension`, `updateTavernHelper`,
and `updateFrontendVersion`. Status reads return an inspected managed-package
snapshot; mutations require an authenticated request, operator enablement, an
inventory revision and explicit trust. `installExtension` installs session-local
packages only. `updateTavernHelper` and `updateFrontendVersion` both target the
managed JS-Slash-Runner package; neither updates the ST frontend.

`getFrontendVersion()` is exposed by the native Headless Helper and returns the
same value as `getTavernHelperVersion()`; `getTavernVersion()` returns the
literal Headless runtime identifier. These are synchronous observation helpers.

These helpers use the same public routes: `GET /api/v1/package-management` to
inspect, `POST /api/v1/package-management/install` to install, and `POST
/api/v1/package-management/bulk` for upgrade, reinstall or removal. They are
unavailable when the runtime has no authenticated request and do not grant
management access to isolated extension frames. See the
[package-management contract](extensions.md#privileged-package-management).


### Native script surface

- Persistent script execution; ordered event listeners; owned timers and macro-like registrations; script metadata, data, buttons and trees; registered variable schemas.
  Macro-like registration is first-wins by `regex.source`, ignoring flags.
  Explicit `unregisterMacroLike(regex)` and the returned `unregister()` handle
  remove the first matching source even if another live script registered it;
  a handle from an ignored duplicate registration has the same behavior.
  An inactive script cannot unregister, and automatic script retirement removes
  only that script's own registrations, never another script's matching rule.
- Global, preset, character, chat, message, script and extension variables. Async updates reject a changed variable document.
  For message variables, omitted or `latest` IDs read the last non-system message but write the final row, even if hidden. Explicit IDs count every row. Native scripts accept a stored swipe index such as `"1"` as well as `1`. Malformed indices never redirect writes to swipe zero. The 7 MiB variable document and 8 MiB transcript limits both apply.
- Character/persona, named Chat Completion preset, World Info/lorebook and regex adapters backed by native revision-checked management services. Native `deleteCharacter` captures its `delete_chats` option before asynchronous lookup: explicit `false` removes only the card and retains every chat file; only explicit `true` permits chat deletion. Omission still rejects a card with chats instead of inheriting the source's destructive default. Non-boolean options reject before mutation. Owner, current-selection, card revision and generation fences remain enforced; filesystem deletion failures report an unknown outcome and must not be replayed automatically. Source UI cleanup and uninterrupted selected-character handoff are not implied.
- Character-chat message projection, swipe updates, creation, deletion, rotation and history. Writes preserve metadata and opaque row fields and reject active admissions or changed transcripts.
- `RawCharacter.find({ name: 'current' })` synchronously returns a detached v1 card object or `null`, not a class instance. `RawCharacter.findIndex` synchronously returns a catalog index or `-1`. Only exact `current` is reserved; explicit empty names are literal misses, and non-text character edit targets reject rather than selecting the current card. Use `new RawCharacter(card)` for wrapper methods. Lookups retain ownership/selection checks; modifying a snapshot never saves the card or grants regex execution. History loading remains asynchronous.
  Wrappers retain the supplied object: `getCardData()` returns that same card,
  and Regex/book getters return its nested values without cloning. Edits and
  replacement of fields on this caller-owned object remain visible to the wrapper,
  but do not change native storage or grant rule execution. Wrapper reads still
  reject an inactive owner.
  `getCharData` is also synchronous and shares the raw lookup, with falsey
  names meaning `current`. Name and full-avatar matches are case-insensitive
  and use the first matching catalog row, without avatar-ID priority, duplicate
  name rejection or implicit bare-ID aliases. These read-only rules do not
  change character-edit or authenticated avatar-resource lookup policies.
  `getCharAvatarPath` synchronously returns `/characters/<encoded avatar filename>`
  or null using that same lookup. It grants no pixel access and does not restore
  static backend routes; the browser's approved asset map and authenticated
  `getCharacterAvatar`/avatar endpoints retain their separate validation.
- `generate` uses the saved native provider connection or an explicit per-call Chat Completions URL/key snapshot; saved vault credentials are never reused at an alternate URL. It maps source `tools`, `tool_choice`, `json_schema` and `max_chat_history` (`"all"` or a bounded integer) options to bounded Chat Completions requests; history clipping excludes the newly submitted input. A managed named Chat Completion `preset_name` is read without activation and converted to its enabled ordered prompts, supported in-chat injections, raw field overrides and mapped sampling fields; its provider connection is ignored. Named preset role-prompt macros use the script macro evaluator, while direct `generateRaw` role-prompt content remains literal. This is a bounded subset, not full source preset parity. Tool calls are returned as credential-redacted proposals by default. Setting `client_tool_execution: true` requires a nonempty validated `tools` catalog and pauses the Helper generation until the external caller obtains fresh catalog-revision-bound batch ownership and individual call attempts, then persists every call's result through the client tool batch API; only then does it resume the provider conversation. Native scripts do not run source `ToolManager` callbacks; the separately approved browser registry participates in Helper execution and eligible ordinary source rounds as described above. The source `image` option is rejected. The connection snapshot remains private; Helper results do not append transcript rows. Cancellation/disposal never replays a provider request; uncertain outcomes retain their journal observation details.

  Helper's source tool-call provider allowlist also gates `json_schema`. On a
  saved Perplexity connection, `tools`, `tool_choice` and `json_schema` are ignored
  with a diagnostic, and ordinary text generation continues. Eligibility uses
  the final admitted source: an explicit OpenAI source or URL-only custom
  connection retains these options. For other supported Chat Completion sources,
  the default remains proposal-only; client execution is available through the
  explicit Helper opt-in below, eligible ordinary/source `Generate` rounds and
  the source `/tools-*` Slash commands. Registrations do not change ordinary or
  quiet source schema APIs or complete source ToolManager methods/lifecycle;
  approved-browser notifications are separate.

  Named generation uses the first matching order row's enabled state, falling
  back to the prompt and then true. Every enabled occurrence keeps its position.
  A marker outside the eight recognized placeholders supplies neither content
  nor an injection. Its stored text and macros are not evaluated.

  Named-preset conversion replaces the caller's six mapped sampling values before
  validating the final `custom_api` options, matching the source conversion order.
  An invalid caller value that the named preset replaces is not sent or rejected
  on its own. Values absent from that preset, unknown parameters, connection fields
  and the resulting effective values still pass native validation before admission.
  This does not activate the named preset or change the saved account connection.

- `injectPrompts` and `uninjectPrompts` contribute data-only prompts to preview and normal native generation. Ownership replacement/disposal removes registrations; `once` prompts expire on terminal generation, not preview. Cancelling an ordinary native generation interrupts a pending asynchronous filter without disposing its injection owner: the worker drains without a provider request, and terminal `once` cleanup still applies.

Character extension edits use the source top-level merge: a supplied extension
object replaces that object's nested content, while omitted extension namespaces
and private native card fields remain. A genuine native `Blob`/`File` at `avatar`
supplies PNG/APNG bytes (4 MiB maximum, including metadata after encoding) to the
same atomic publication as the card edits. The image's embedded card fields do
not replace destination metadata. Blob MIME/filename do not select the format;
actual PNG structure must validate. Size/bytes use intrinsic Blob methods rather
than caller overrides. Strings retain the source unchanged-image behavior;
object impostors reject. Creation, replacement and updater recheck owner/current
selection, card revision and generation admissions after asynchronous conversion.
An updater returns its original result, including the Blob identity. Native APIs
do not fabricate browser redraws or regenerate greetings; the separate avatar
endpoint remains available for revision-checked HTTP image-only replacement.

Native and browser `getCharacter`/updater input use source nullish precedence:
top-level `creatorcomment`, `description` and `first_mes` precede nested values,
including empty-string overrides. Version and creator retain source value types;
alternate greetings are not filtered. Reads do not rewrite cards. Helper edits
save notes in `data.creator_notes` and synchronize existing aliases of edited
fields to prevent stale top-level values from masking saved changes.
Native character CRUD uses the same first case-insensitive name/full-avatar
match as `RawCharacter`; duplicate names do not reject and bare file IDs are not
implicit aliases. Writes remain bound to the inspected card revision, owner,
selection and generation fences. `getCurrentCharacterId` synchronously returns
the selected catalog row's avatar or null for missing/unselected characters.
Creation treats only exact lowercase `.png` as an avatar-ID suffix and removes
the first `.png` occurrence for a new display name. Reserved-current create is
false without writes; missing-current upsert is true without creating a card.
Both retain owner checks and do not inspect an unused supplied avatar.
Character Worldbook/Lorebook reads use that same first-match lookup and return
empty bindings for a missing current card. Primary fields retain source truthy
types or default to null; additional books preserve the first matching settings
row's array without filtering. Results are detached and reads never normalize
the card or settings. `getCharacter().worldbook` retains the same primary-field
types; this read projection grants no book-write or execution authority.
`rebindCharWorldbooks` accepts only `current`; `setCurrentCharLorebooks` shares
the same write path. Additional edits change/remove only the first matching
settings row, preserving duplicate rows and their order. Unlinking an existing
primary also removes its embedded character book; already unbound embedded
books remain intact. Revision and owner/selection fences apply before writes.
`deleteWorldbook`/`deleteLorebook` return false when the book is absent, including
repeat deletion. Bound books, corrupt/unsafe storage, invalid names and owner
loss still reject; deletion never silently detaches bindings. No settings write
is performed for an absent book.
`setLorebookSettings` ignores unknown/undefined fields and unchanged scalars;
an ineffective patch performs no settings write. Effective Helper edits retain
duplicate character binding rows and budget controls not supplied by the patch.
`context_percentage`, `budget_cap` and `overflow_alert` are writable and feed the
same real World Info scan budget as `/world-info-settings`; the public endpoint
keeps its stricter duplicate-binding validation. Owner checks still apply after
evaluating patch getters, including ignored fields.
`updatePersonaWith` rejects null/undefined updater results without publishing
detached input mutations. Valid synchronous, Promise and callable-thenable
results retain their original object identity; revision, selection and owner
fences still apply.
`updatePresetWith` passes its result through unchanged: null rejects without a
write, undefined resets to source defaults, and callable preset payloads retain
their fields and return identity.
`getWorldbook` and modern updater inputs use source-stable Lodash `sortBy` on
raw `displayIndex`, including missing indexes and equal-value ties. Legacy
Lorebook entry reads retain UID enumeration order; reads never rewrite indexes.
Chat Worldbook/Lorebook getters return null for a missing bound book without
rewriting chat metadata. Explicit get-or-create can then replace that dangling
binding. Corrupt/unsafe books still reject, and owner/selection checks apply
after inspection.
The same binding APIs support selected group chats, including headerless JSONL.
Explicit writes retain raw message rows and opaque metadata and add a header
only when required. Shared-chat generation admissions, descriptor/transcript
revisions and native publication ownership guard both modern and legacy edits.
Explicit `setChatLorebook(null)` removes the `world_info` metadata field instead
of storing an empty-string binding. A non-null name must identify an existing
book; an empty string rejects without changing the transcript.
Native `/getchatbook` and its `getchatlore`/`getchatwi` aliases use the same
group-aware binding preflight. Get-or-create rejects predictable chat admission
conflicts before creating a book and retains its transcript snapshot across
creation callbacks. Books created before a later failure remain on disk; the
operation never silently retries creation or overwrites newer chat state.
Native `/swipe` also waits for live generation in a selected shared group chat,
without bypassing unresolved outcomes or owner/cancellation checks.
`formatAsTavernRegexedString` is asynchronous in Headless and returns a
`Promise<string>`; callers must await it. It supports selected group history
and group macros, preserves headerless message indexes, and uses admitted
`nativeContext` facts.
It uses the drafted member during a native group turn and otherwise keeps
idle group scope. Formatting never persists macro variable effects. Owner,
member turn and full conversation selection are rechecked after evaluation.
Character Regex reads use source first-match name/full-avatar lookup. A missing
lookup retains the source `at(-1)` read fallback to the last catalog card (empty
catalog: empty rules). Explicit replacements still reject missing targets; this
fallback never grants writes or enables a Regex scope. Updaters pin both the
matched file identity and revision before invoking script code.
Scoped Regex and primary-worldbook writes preserve V1 top-level storage and
opaque card fields rather than synthesizing a versioned `data` object.
Character payload edits use source nullish fallback for description, version,
creator and notes. Null/omitted `first_messages` retains greetings; `[]` keeps the
old first greeting and clears alternatives. A null first item falls back, while
an explicit empty string clears it. Native and browser data edits preserve V1
storage and synchronize existing top-level aliases to the resulting payload.
`updateCharacterWith` returns the updater's original patch, not a normalized
readback. Null/undefined updater results reject before writing, including
asynchronous and callable-thenable results. Detached input mutations do not
persist after this failure.

For live native scripts, `replaceCharacter` and replacement through
`createOrReplaceCharacter` accept `render`. Use `immediate` to await greeting
publication and any connected display acknowledgement, `none` to save just
the card, or `debounced` (default) to coalesce the script's edits for one
second. `updateCharacterWith` uses that default. A successful debounced edit
to a different existing card supersedes the pending greeting without switching
chats. Caught edit failures, creation and edits to other cards with `immediate`
or `none` leave it queued. Aborting the owning Slash command blocks refresh.
Reload, navigation and script
disposal cancel pending work. Changed card or chat bytes prevent a delayed
refresh from overwriting newer edits. Only the selected non-group character
can refresh an empty or single-assistant, untainted transcript. The new
greeting is stored before `MESSAGE_RECEIVED(0, 'first_message')` so listener
edits survive; `CHARACTER_MESSAGE_RENDERED` follows a successful redraw.
Inspect saved state after failure rather than replaying the card edit.
`isCharacterTavernRegexesEnabled` matches grants by exact full avatar, not bare
ID or case-folded names. Without a selected character it observes the first
catalog card, retaining source index coercion; a missing selected card or empty
catalog matches only an empty avatar. Absent/null grant arrays return `undefined`
as in source. The bounded read never changes grants or grants execution authority.
Character history names use first-match lookup without bare-ID aliases. Briefs
rematch the original card's avatar before listing chats, retaining the original
identity in each row. Details treat a supplied avatar as a literal directory
selector, including retained chats after card deletion, and use name lookup only
without that avatar. Filename conversion removes the first `.jsonl` occurrence.
Missing files are omitted; unsafe paths and corrupt or oversized storage reject.

Native `formatAsTavernRegexedString` also applies source `get_*_variable`,
`format_*_variable` and `format_*_variable_quoted` macros for message/chat/character/
preset/global scopes after native regex and standard macros, before registered
Helper macro-like callbacks. Paths use source HTML-unescaping; missing values
render as `null`; nested `$` keys are omitted from output without changing stored
variables. YAML quoting and prefix indentation follow the source formatter.
Without an explicit depth, message macros choose the last row whose selected
swipe has object variables, including system rows; explicit depth uses that
message ID. These macros do not extend the separate `substitudeMacros` export.
Expansion is bounded to 4096 substitutions and 8 Mi UTF-16 expansion characters;
values also have 65536-node/128-level traversal limits. Over-budget formatting
rejects rather than truncating output.

Native `getChatMessages` expands string ranges through the current runtime's
macro engine, then rechecks ownership and the complete selection, including the
group ID, before reading the chat. It, `getLastMessageId` and `/messages` observe
one bounded snapshot without requiring an idle generation or writing metadata.
Character and attached group histories retain message zero in headerless files;
group reads neither select a speaker nor permit access to unattached chat files.
With no conversation, `getChatMessages` returns no rows and `getLastMessageId`
returns zero. The Helper export converts `{{lastMessageId}}` to a number; its
default macro skips in-progress swipes. The Helper takes no options and ignores
arguments. `filter` and `exclude_swipe_in_propress` belong to the separate ST
macro module. Source negative bounds are relative to the end; invalid ranges
return no rows and numeric out-of-bounds requests clamp to existing rows. This
includes `{{lastMessageId}}` and variable-derived ranges; it is not a DOM refresh.

Read projections retain the source's raw `name` and `is_hidden` fields, truthy
`is_user` role selection, and nullish defaults rather than coercing stored values.
In particular, `hide_state: 'unhidden'` selects only explicit `is_system: false`;
missing or null flags do not match either hidden-state filter. Stored swipe arrays
retain non-null entries and pad missing/null text and numeric-keyed `variables`
or `swipe_info` metadata with `''` and `{}` respectively. The selected swipe
uses `swipe_id ?? 0`; empty arrays or a selected index outside the arrays leave
`data`/`extra` undefined. These reads neither repair legacy transcripts nor
relax the separate message-write validation.


Native Helper message editing, creation, deletion and rotation also accept an
attached group chat. Mutations retain opaque headers/rows and headerless message
zero, recheck the group descriptor and entire transcript after awaited work,
and fence active or unresolved admissions across every group sharing the file.
An idle group supplies its own history and group macros without selecting a
speaker. Bulk edits keep source literal text; the deprecated single-message
setter expands macros and publishes local variables with its edited swipe.
Headerless files acquire a metadata header only when an operation produces
metadata; no rendered events or provider generation are fabricated.

Regex replacement is visible to the next formatting call in the same runtime;
formatting snapshots current managed settings instead of replaying stale rules.
`getTavernRegexes` returns a detached array synchronously, including named
character and preset reads. Without `type`, it follows the legacy global-then-
current-character view, adds each rule's `scope`, and supports `scope` and
`enable_state` filters. Legacy replacements partition by each rule's `scope`;
an async updater checks both selected resource revisions before writing results.
Multi-resource replacement is not a cross-file transaction. Native formatting
still requires `await` because its evaluator runs in the bounded worker.
The native character-name/avatar catalogs, current character name, and
`getCharWorldbookNames`/`getCharLorebooks({ name })`/`getCurrentCharPrimaryLorebook`
queries return detached source values synchronously. String character selectors
resolve the requested character; legacy aliases retain their current-character
defaults. Chat worldbook get/create/bind requires the explicit `current` target
and rejects every other selector before reading or writing a chat. Legacy
`getChatLorebook` and `getOrCreateChatLorebook(name?)` supply that target internally.
Chat-book creation and binding remain asynchronous: creation retains an existing
binding, otherwise creates and binds one book, with source-normalized defaults.
Helper worldbook/lorebook creates and entry writes await
`WORLDINFO_UPDATED(name, nativeBook)` after the validated document is durable;
the payload is detached from storage. Rejected saves and existing-book creation
no-ops publish no update. Ownership is rechecked after listeners: a lost owner
cannot continue into chat binding, while an already committed book remains for
inspection rather than being rolled back or automatically replayed.

During native generation, `WORLDINFO_ENTRIES_LOADED` receives
`{ globalLore, characterLore, chatLore, personaLore }` after loading and before
sorting/activation. Awaited listeners can change entry objects and splice/push
the arrays; shared references are retained. Assigning a different array to a
payload property does not replace the scanner's local array. Changes are
prompt-local, not book writes. Read-only previews and approved source-browser
generation do not invoke native listeners. Cancellation, runtime replacement and
selection changes invalidate the captured listener execution before dispatch.
Errors abort preparation. Existing worker deadline/size/queue limits apply, plus
32 callbacks per job and 262144 graph objects; recursively awaiting another
worker evaluation from a callback rejects rather than suspending both jobs.

`WORLDINFO_SCAN_DONE` is awaited after each scan loop. Its source-shaped payload
contains `state`, `new`, `activated`, `sortedEntries`, `recursionDelay`, `budget`
and `timedEffects`. Activated entries are a real mutable `Map`; entry identities
are shared with the arrays and timed-effects manager within that callback.
Mutating retained arrays/Maps changes the scanner; replacing those properties
does not replace its local collections. Source writeback honors `state.next`,
`activated.text`, `recursionDelay.currentLevel`, `budget.current` and
`budget.overflowed`. Changing `state.current` or `loopCount` does not rewrite
the scanner's own counters.

The timed-effects manager exposes synchronous source `checkTimedEffects`,
`getEffectMetadata`, `setTimedEffects`, `setTimedEffect`, `isValidEffectType`,
`isEffectActive` and `cleanUp` methods over this scan's isolated state. Metadata
returned by these methods remains mutable. Replacing the payload's manager
does not replace the scanner's manager. Changed timed metadata follows the
existing pre-dispatch effects boundary, not a book save or transcript-row commit.
Cancellation and ownership fences apply to all three scan events, sharing the
32-callback limit. Callback objects are bounded snapshots for that invocation,
not persistent cross-worker object handles.

After a non-preview scan with at least one activated entry, native generation
awaits `WORLD_INFO_ACTIVATED(entries)` before settings-ready. Entries use the
scanner's source-shaped fields. The event receives an independent array of the
activated Set's entry objects: push/splice do not alter Set membership, and entry
edits do not rebuild already assembled World Info strings, examples or depth
injections. Approved native QuickReply world-info automation receives this actual
event through the same execution/selection and cancellation fences. Empty scans,
previews and source-browser generation do not invoke native activation listeners.
Ordinary HTTP group generation awaits a fresh final settings callback for each
speaker, using the same bounded public mutation validation as character turns.
Cancellation or invalid settings before dispatch do not commit staged user rows;
callback cleanup permits subsequent speakers and fresh admissions.
Character and ordinary group turns also share native macro-like substitution and
the awaited mutable `CHAT_COMPLETION_PROMPT_READY({ chat, dryRun: false })` before
final settings; both in-place edits and replacing `chat` are honored, as in source.
Group speakers each receive that lifecycle. Cancelled preparation
never dispatches or commits a staged user row; listener errors retain the source
event bus's reporting-and-continuation behavior.

Native `eventEmit` and `eventEmitAndWait` handle `WORLDINFO_FORCE_ACTIVATE(entries)`
before public listeners. Entries need own `world` and `uid` properties; entries
without them are ignored. The source `${world}.${uid}` key overwrites earlier
entries; the full replacement is used, not a merged patch. Force acts only on
selected scanner entries, after source disable, trigger, character-filter,
timing, recursion and decorator gates. It does not authorize new books or UIDs.

Each native execution owns a 20000-entry/32 MiB pending queue with atomic bounded
batch admission. Entry references remain mutable until a worker snapshot; cyclic
transferable metadata is supported. Nonarrays, nonobjects and oversized batches
reject with validation errors. Emissions inside loaded/scan callbacks update
that scan's shared external-activation Map. Other emissions are snapshotted at
the next loaded callback, not injected into a running worker. A newer same-key
emission outside a suspended callback remains queued for the following scan.

A private bounded acknowledgement consumes only matching claimed tokens after
the scanner's actual external-effects reset, before `WORLD_INFO_ACTIVATED`.
An all-disabled scan still resets; an empty early return, preview or failure/
cancellation before reset does not consume pending entries. Final-activation
listeners enqueue for the next scan. Stopped/replaced script owners lose their
pending entries; stopping the execution clears the queue. Late callback emissions
and changed execution/selection/claimed owners reject before they can reach a
later scan. Nothing in this event saves books or commits transcript rows.

World Info percentage/cap budgeting now uses the packaged real tokenizers and
source string-count overhead, including ignore-budget and overflow behavior.
OpenRouter uses admitted fresh inspected architecture metadata when available,
otherwise the source name fallback. Counting never downloads a model, requests
a provider or reports local counts as usage. This does not add full prompt/history
token fitting, browser synchronous tokenization or full scanner event parity.

File-enabled native scripts can run `/list-gallery` or `/lg`. Explicit `char=`
selects a sanitized folder directly, ahead of `group=` (exact group name to ID).
Without arguments the selected group ID or current character's avatar folder
override is used, falling back to the card name. The JSON array contains
`user/images/<folder>/<filename>` paths, without URL encoding. Only direct
regular image and video files are included. Gallery sort supports `nameAsc`,
`nameDesc`, `dateAsc` (default, oldest first) and `dateDesc`. Missing or unsafe
folders yield `[]` without creating directories. More than 10,000 directory
entries fails the command rather than returning a truncated list.
Browser `/list-gallery` and `/lg` use the same order and selection. Review
`browser-v144` with both data and file approval. `gallery.list` takes only
optional `char` and `group` strings up to 512 UTF-8 bytes each. `/show-gallery`
or `/sg` returns an empty pipe and opens the current gallery, six previews per
page. Select a preview to enlarge it. The viewer uses approved media reads;
unsupported files remain listed. Reopening, switching chat or stopping the
browser closes the prior view. Browsing does not change the transcript.

Native and data-approved browser Slash use `/extension-exists` (alias
`/extension-installed`) and `/extension-state`. Supply a system name or a
third-party directory name with or without `third-party/`. Matching ignores
case and accents, not arbitrary prefixes. Display names are not identifiers.
An installed but disabled or restart-pending extension returns `true` for
existence and `false` for state. Missing state returns empty with a diagnostic.
An enabled state does not mean the runtime can or may execute that extension.
With fresh `browser-v188` data approval and the extensions module loaded,
browser suggestions and lookups use the same startup snapshot. Only state
queries mark their suggestions as required and warn about missing entries.
Both queries reject arrays and closures.

`SillyTavern.getExtensionManifest(name)` and its context counterpart return a
detached public manifest, including for disabled extensions. Short names and
`third-party/name` match without case or accents, in system, local, then global
order. Display names, suffixes and storage scope prefixes do not match. Missing
names and malformed JSON return `null`. The 512 KiB manifest limit applies.
Public fields cover identity, version, loading order, dependencies, script,
style and locale declarations, interceptor name and update preference. No
package hooks, backend entry, settings or installation permission are returned.

`getExtensionType` and `isInstalledExtension` take the first case-sensitive
suffix match on source names, including `third-party/JS-Slash-Runner` and
the bare `getTavernHelperExtensionId()`. Exact native `local/` and `global/`
IDs also work. Partial storage prefixes do not match. This is
read-only discovery; it does not broaden authenticated resource IDs, execute an
extension or grant installation authority.

This is not full Tavern Helper compatibility. `generateRaw` accepts a bounded,
data-only `rawPrompt` plan for transient character or attached-group requests.
It accepts isolated per-call connection fields, bounded Helper image references,
`tools`/`tool_choice` proposals and `json_schema`, but does not execute tools,
provide arbitrary provider formats or token fitting. Image references follow the
limits and source ordering documented above; they do not enable arbitrary remote
fetches or unsupported provider media formats.
`max_chat_history` accepts `"all"` or a bounded integer and clips stored rows
without counting the current input. Custom-body root fields that inject messages,
tools, response schemas or media reject before admission. Raw input uses
prompt-only regex at depth zero; staged transcript text retains its separate
storage transformation. Full Slash/DOM command coverage, automatic Persona
connection selection and full source preset parity remain incomplete. Supported
browser-dependent source behavior runs in the managed browser realm, not a
restored backend SPA. Audio playback uses the explicit client transport below,
not backend or provider audio; `audioEnable` retains its deprecated empty-string
no-op. See the [source inventory](../../../js-slash-runner-native-compatibility.md)
for the pinned baseline and remaining limits.

Raw and named history-only plans whose `ordered_prompts` includes `chat_history`
but omits `user_input` still count the temporary user row when placing depth
injections, even if both input and `send_if_empty` are empty. The empty row itself
is omitted from serialized provider messages. Thus a depth-1 system injection
follows the final assistant row rather than preceding it. Ordinary generation's
independent input-skipping rules are unchanged.

The raw builtin overrides `world_info_before`, `persona_description`,
`char_description`, `char_personality`, `scenario` and `world_info_after` are
literal content: their macro-looking text is sent unchanged and causes no macro
assignments. This also applies when a named preset maps them to raw fields.
Default source fields are still prepared normally; history and dialogue examples
retain their separate macro/parsing behavior.

Both generation helpers default `should_stream` to `false`. The flag controls the
provider request's `stream` field and Helper token events, without changing saved
provider settings. Non-streaming calls read a bounded Chat Completions JSON reply,
including reasoning, usage and tool proposals; streaming calls request SSE.
Custom body merge/exclusion rules still apply. Malformed or unterminated replies
remain unknown and never trigger a second provider request or transcript commit.
Ordinary HTTP generation retains its existing SSE default. The source's exact
`o1` and `o1-2024-12-17` model IDs disable public streaming for OpenAI, Azure
OpenAI and OpenRouter before Helper model overrides and settings-ready callbacks,
even when Helper `should_stream` is true. `o1-mini`, prefixed OpenRouter IDs such
as `openai/o1`, case variants and custom sources do not inherit this exception.
A later model override retains the active-model decision. Managed settings-ready
callbacks may inspect but cannot change the admitted stream/result lifecycle;
such edits fail before dispatch. OpenAI's final backend gate separately forces
these exact o1 models non-streaming. No path retries a request in another mode.
Both Helper methods derive provider `stop` values from configured custom stopping
strings in the bounded macro worker after prompt preparation. Non-string and
empty entries are ignored, and all remaining macros evaluate before source
filtering: Claude retains all values; Google inspects the first five and retains
only strings of 1..16 characters; OpenAI and compatible custom dispatch retain the
first four. Existing reasoning-model restrictions still apply. An explicitly
disabled macro setting preserves literal strings. Cancellation after worker admission discards late effects;
successful preparation commits variable effects before dispatch, and duplicate
caller keys never evaluate them again.
Managed browser prompt, stopping-string and output macro writes share the browser
state queue. Only their own variable and native preparation-metadata writes can
advance the live plan, with identical approved code, message rows, remaining chat
metadata and rendered HTML. A changed display or source fences the realm without
replay, even when the write already succeeded; the journal remains observable.

Non-streaming Helper text bypasses ordinary transcript storage regex. Helper
reasoning is not run through reasoning-storage rules in either mode. Streamed
increments and completion-event messages use the source's five-positional-argument
`cleanUpMessage` behavior in the bounded native worker: AI-output regex, stopping
suffixes, newline/whitespace, character-name and Markdown/sentence settings. The
legacy call leaves prompt-bias, optional wrong-name trimming and optional initial
name trimming unset, rather than applying the object signature's defaults.
Source streaming Promise results and the durable journal retain raw, credential-
redacted provider text; completion events can intentionally contain different,
cleaned text. Recovery observes the raw result and does not replay those events
or their macro effects. Ordinary HTTP generation keeps its existing formatting.
Callbacks sample cumulative provider frames using `power_user.streaming_fps`
(source default 30; invalid intervals fall back to 1 ms). Each selected frame
emits text fully, cleaned text incrementally, reasoning fully and reasoning
incrementally, in that order, including empty fields. Empty/usage-only packets
can trigger a sample without importing alternate-choice output. Non-final text
increments balance odd counts of `*`, `"` and triple backticks in that order;
fence occurrences overlap as in source. The synthetic suffix affects only the
incremental notification, never cumulative text, reasoning, return or journal.
Successful completion emits one final four-item frame, including any unsampled
remainder without synthetic balancing, before cleaning the full completion text.
Cancellation, malformed replies and unterminated streams do not emit this final
frame. Frame sampling never truncates provider output retained in the journal.
Cleanup and macro jobs drain under the chat lock; variable effects are published
only after rechecking cancellation and execution ownership. Callback budgets
remain bounded; exceeding one cancels rather than replaying or silently dropping
already received provider output.

Indexed alternatives remain isolated: only choice `0` supplies output, reasoning,
tool proposals and completion reasons. Other indexed choices do not contaminate
the result; response-level usage is retained. A legacy leading reply without an
index remains accepted. This does not add multi-swipe transcript persistence.

Tool proposals retain an optional `thought_signature`, normalized from the
supported provider aliases and credential-redacted with the rest of the
proposal. It is bounded observation metadata, not permission to execute a tool.

Cancelling a Helper request through the native generation cancel endpoint also
notifies its still-live script with one `GENERATION_STOPPED` event carrying the
Helper `generation_id`, just as bridge-owned cancellation does. It does not emit
`js_generation_ended`, repeat the provider request or revive a disposed owner.

Cancellation and owner disposal also interrupt an awaited generation event
listener without waiting for user code to settle. Pre-admission cancellation
does not reserve a journal or contact the provider; external durable cancellation
interrupts a pending stream listener too. If the provider has already completed
but a completion listener is still pending, stopping the Helper call rejects
that call while preserving the journal's `done` result and observation IDs.
It does not turn a known completion into an unknown provider outcome or repeat
the request. Still-live owners receive at most one source-ID stop event;
disposed owners receive no later generation events.

The HTTP character generation and preview endpoints additionally accept `rawPrompt`
for `normal`, `quiet`, `regenerate` and `continue`, advertised by
`resources.rawPromptLifecycle`. This does not add a turn-type option to helper
`generateRaw`, which retains its source-shaped normal/transient invocation.
Quiet results do not commit rows; regeneration preserves swipe alternatives;
continuation retains the actual selected reply beyond history overrides/clipping
and appends only to its selected swipe. See the
[raw lifecycle contract](generations.md#ep-post-api-v1-generations).
HTTP group generation and member preview also accept `rawPrompt` for `normal`,
`regenerate` and `continue`, under the separate `resources.groupChatRawPrompt`
capability. Member selection, input-once handling, partial commits and caller-key
recovery follow the [group contract](groups.md#ep-post-api-v1-groups-groupid-chats-chatid-generations).
This batch contract is separate from the group-selected transient Helper
`generate`/`generateRaw` and source raw/quiet bridges above. None establishes group
tool execution or full browser displayed-message behavior.


### Active-preset text overrides

`generate({ overrides: { scenario: "Temporary scenario", ... } })`, with no `preset_name` or with `"in_use"`, maps seven optional strings to the native `promptOverrides` contract: `world_info_before`, `persona_description`, `char_description`, `char_personality`, `scenario`, `world_info_after`, and `dialogue_examples`. It retains active Prompt Manager order, roles, enablement and character main/PHI overrides instead of converting the request to raw assembly. Empty strings suppress their fields; empty `dialogue_examples` also suppresses World Info examples. Existing Persona placement rules still apply. No card, Persona or preset document is edited.

Each string is limited to 262144 UTF-8 bytes and the complete serialized object to 1 MiB. The HTTP character generation and preview endpoints accept these seven text fields for normal, quiet, regenerate and continue; `chat_history` below requires normal generation. Overrides are part of admission identity and cannot be combined with `rawPrompt`. Group endpoints reject them. `resources.promptFieldOverrides` advertises text fields, and `resources.promptHistoryOverrides` advertises history controls; neither implies full preset compatibility.

### Active-preset history overrides

`generate({ overrides: { chat_history: { prompts, author_note, with_depth_entries } } })` retains active-preset assembly. Optional `prompts` are chronological `{ role: "system" | "user" | "assistant", content: string }` rows, bounded to 10000 and sharing the enclosing 1 MiB UTF-8 JSON budget. Replacement contents expand macros without saved-message regex; explicit history is not clipped by `max_chat_history`. The current user input remains additional and keeps its separate storage/prompt regex transformations. World Info scans replacement conversation rows plus that input, excluding system rows.

Omitting `prompts` keeps automatic history. An empty array suppresses saved history and automatic character-depth, author-note and Persona-depth injections. `with_depth_entries: false` suppresses World Info depth injections only. `author_note` supplies temporary text using native placement; empty suppresses the stored note text. Macro variable effects retain existing admission semantics, but neither replacement rows nor temporary note text replace stored transcript or note metadata. The HTTP equivalent is `promptOverrides.chat_history` on normal character generation/preview; other turn types and groups reject before admission.

Helper preset activation migrates the detached incoming preset before the
before-change callbacks, matching the source production order. Callback deltas
are not migrated again. The adapter's fixed legacy image/video metadata mapping
does not implicitly alter `media_inlining`; named preset bytes remain unchanged.

### Named preset generation

`generate({ preset_name: "Name", ... })` reads the same managed Chat Completion preset catalog as `getPreset`. Omitting the name, using `"in_use"`, or supplying a falsy value (including `""`, `null`, `false` or `0`) retains active-preset assembly and its text/history overrides. Truthy names remain bounded strings. `generateRaw` uses its explicit raw plan and ignores `preset_name`, including a missing preset name; it never resolves or activates that preset.

The named path uses enabled entries in the preset's global prompt order. Relative source placeholders map to raw fields; other supported prompts retain their roles and content. In-chat normal prompts are ordered by depth and injection order after caller injections, even when their identifier also names a source placeholder. Actual source placeholders have no projected content: when marked in-chat, their empty conversion is filtered, not expanded into dynamic depth content. Unknown markers, invalid roles/depths and over-budget plans reject before admission. Named presets may use the raw field `overrides` contract; active-preset generation uses the ordinary text/history contract above.

Browser named conversion evaluates ordered prompt macros in one invocation-scoped
frame, including the source's two passes for in-chat content. Later entries see
earlier local/global assignments. Successful substitutions publish before lifecycle
callbacks and actual generation preparation under the same owner, cancellation,
selection and state-revision fences; subsequent observation never repeats them.
Effects from earlier successful substitutions remain if a later conversion fails.

Numeric preset values replace matching per-call sampling options: `openai_max_tokens` maps to positive integer `max_tokens`; `temperature` clamps to 0..2, frequency/presence penalties to -2..2, `top_p` to 0..1 and `top_k` to 0..100. Other settings, including model, endpoint, credentials and context-budget behavior, remain those of the admitted native connection. No preset activation, preset-file write, transcript append or local token fitting occurs. Macro variable side effects retain the existing script macro evaluator's persistence and admission checks.

For existing native preset files, these six values first use the source
`Number(...)` projection, so finite numeric strings are accepted by generation
before the sampling clamps. Non-finite projections and token limits outside
positive safe integers reject before admission or provider dispatch.
Preset create/save/activate APIs also require `n` (reply count) and `seed`
to be finite numbers; source preset boolean controls (`stream_openai`,
`squash_system_messages`, `show_thoughts`, `request_images`, `function_calling`,
`enable_web_search`, `wrap_in_quotes`, `image_inlining` and `video_inlining`)
must be booleans. Existing reads continue to use
source `Number(...)` and `Boolean(...)` projection.

`getPreset` also projects existing numeric values with source `Number(...)` and
flags with `Boolean(...)`, for named and active views. Finite numeric strings,
explicit nulls and current active-setting aliases retain those source semantics;
for example, a nonempty string `"false"` is truthy. Name-prefix enum codes are
numerically projected too. Missing numeric fields keep native defaults, while
non-finite projections reject reads/updates before invoking an updater instead
of silently substituting defaults. Reads never rewrite files. Helper updaters
receive the projected values, but native create/save/activate validation remains
unchanged; this is not automatic activation or input-media support.
Source Helper/PresetManager selection separately accepts finite Number-coercible
legacy sampling values, including numeric strings and explicit null. The
activation validator projects only for validation: active settings retain raw
values until request preparation. Load, delete/rename fallback, transient list
selection and BEFORE settings patches share this rule. Named files remain
unchanged; nonfinite values and invalid prompt depths reject before publication.
Native preset create/save/activate retain their strict numeric schema.

After named-preset conversion and clamping, the source custom API default-removal
rules also apply: temperature `1`, zero penalties, `top_p: 1` and `top_k: 0`
delete those provider fields. They do not fall back to active or caller sampling
values. Other mapped values, including the positive token limit, are forwarded.
This matches the complete source send path without adopting unmapped settings
from the named file.

Both helpers use the active connection's saved nonnegative safe-integer `seed`,
including zero, only for seed-supporting sources. Claude, DeepSeek and Perplexity
omit it; invalid values also omit the provider field. A named preset's seed does
not override that active value, and `custom_api.seed` is not an additional
supported per-call field.

Both helpers also capture the active positive-safe-integer `reply_count` (`n`)
with the admitted provider connection. Values above one request that many
provider choices for `openai`, `azure_openai`, `custom` and `xai`, even for
named-preset generation; the named file's count is not adopted. Other supported
sources omit `n` from both settings-ready and dispatch. OpenAI o1-family calls
also omit `n`, matching the source's single-choice rule; a `custom` source with
the same model name retains the count. This uses
the active model and the final public model. Only choice `0` is returned, while the provider may
bill every choice. An absent count defaults to one; invalid active counts reject
before admission. Ordinary HTTP generation does not opt into this Helper behavior.

Source ordinary `Generate` requests of type `impersonate` or `continue` omit
the active reply count and retained alternatives. Impersonation updates only
the owned composer, without publishing a transcript reply or changing settings.

Saved active temperature and top-p distinguish explicit `null` from an absent
setting: source numeric coercion makes `null`, zero, an empty string and `false`
zero; an absent setting defaults to one. Explicit per-call sampling still takes
precedence, and these projections do not save active settings.

Active `enable_web_search` is a public boolean settings-ready control for ordinary,
Helper and source-browser generation. Edits and deletion take effect once without
writing settings or restoring saved values. OpenRouter maps it to `{id:"web"}` in
`plugins`; supported Claude models prepend `web_search_20250305`; supported AI
Studio/Vertex AI models add `google_search` only without function declarations,
retaining source model exclusions. JSON Schema retains its own source ordering.
These are provider-hosted operations within the admitted generation and may incur
search charges, not executable client-tool grants. Hosted Claude search blocks
do not become local tool proposals. The existing text/usage/terminal lifecycle
remains authoritative; incomplete or paused responses are unknown and never
resumed automatically. Text results do not add native citation presentation;
source raw-data envelopes retain their actual redacted provider metadata.

The active source model selects the retained base sampling rules and token-limit
field before `custom_api.model` replaces the public model. OpenAI, Azure and
OpenRouter OpenAI o-series models omit unsupported base sampling and use
`max_completion_tokens`; GPT-5 uses source version/effort exceptions (the original
`gpt-5-chat-latest` keeps sampling, unlike versioned chat-latest models), and
GPT-6-Astra omits temperature and top-p. Custom Claude Fable/Opus-5/Sonnet-5
exclusions also use the active model. Per-call sampling then applies literal
fields, without rerunning conversion: `max_tokens: "unset"` deletes only
`max_tokens`, preserving an active-model `max_completion_tokens`; a numeric
override may therefore coexist with that converted limit. An admitted final
model can replace an empty active model, without adopting its conversion rules.
Active exact o1 models disable public streaming on OpenAI/Azure/OpenRouter before
the override; OpenAI additionally suppresses multiple choices for its o1 family.
Final-model backend restrictions still apply afterward. OpenAI o1 dispatch
projects system messages to user roles without mutating saved history.
Reasoning/verbosity likewise convert before the model override; the final public
model selects the backend gates.
Helper requests initialize `include_reasoning:true` independently of the
`show_thoughts` display setting; settings-ready callbacks retain their control.
For Vertex AI, a numeric thinking budget of zero forces outgoing
`includeThoughts:false`; AI Studio keeps the final public reasoning toggle.
This provider projection does not change saved reasoning preferences.
Public settings-ready callbacks run before private custom body inclusion and root
exclusion. Mapped nonempty `reasoning_effort`/`verbosity` and nonempty stopping
strings apply over inclusion, before exclusions. Omitted controls or empty stops
leave explicitly included custom values intact. A custom body `model` override
does not remap those controls or change the backend gates.

Saved custom body, exclusion and header YAML expand source macros in that order
before settings-ready, using the selected native character/chat and the active
source model before a per-call model override. Variable effects publish once
through the admitted generation's owner/cancellation fence. Per-call YAML then
replaces the saved fields and its literal strings are not macro-expanded. An
alternate endpoint never inherits or evaluates saved private connection YAML.
The private strings remain on the parent thread, outside prompt-worker payloads,
public callbacks and journals; evaluator errors omit their contents. Existing
macro operation/output limits apply. Awaited publication rechecks cancellation
before writing or dispatching. Tool follow-ups reuse the prepared values rather
than repeating macros. Preview and restored observation do not evaluate them.

Raw and named-preset stored history keeps source narrator `system` roles and the
saved naming mode: DEFAULT prefixes group/forced-avatar speakers, CONTENT omits
the narrator prefix, and COMPLETION carries sanitized message names. Explicit
replacement history keeps its supplied roles/content instead of being renamed.
These projections do not rewrite the transcript, preset or saved settings.

Raw and named-preset assembly also honor the active `squash_system_messages`
setting after ordering and injections. Only consecutive unnamed system messages
merge; named examples and source chat boundaries stay separate. Preview and
dispatch share the final messages, with no saved-setting or transcript rewrite.

All five browser generation methods publish pending macro effects before native
generation admission, including source `generateRawData`/`generateRaw` prompt
construction effects. Flush failure, cancellation and realm retirement prevent
admission even when flushing finishes later. Already published effects remain
inspectable and are not rolled back or automatically replayed.

### Model discovery

`getModelList({ apiurl, key? })` performs one bounded GET to the explicit base URL plus `/models`; omitting `key` sends no Authorization header and never loads a saved credential. The URL/key pair is captured before awaiting the response, without changing saved settings or admitting a generation. URLs must be absolute HTTP(S), without embedded credentials, query or fragment. Explicit URLs and keys are limited to 8192 characters; keys must be single-line. Redirects and replay are forbidden. Responses share the native 10-second deadline and 2 MiB bound, without a row-count cutoff; source-style IDs or names are trimmed, deduplicated and sorted, with credential redaction. Oversized responses fail rather than returning partial IDs. Owner disposal invalidates a pending result.

Calling `getModelList()` or `getModelList({})` retains the saved native connection path and requires its matching stored key. The separate HTTP `POST /api/v1/provider-models` contract remains saved-connection-only and still rejects caller-selected connection fields.

### Proxy preset selection

`getProxyPresetNames()` reads the authenticated profile's managed native catalog
in catalog order. The revision-checked metadata and write-only key routes
are documented under [managed proxy presets](provider-credentials.md#managed-proxy-presets).
An initially empty native catalog is real managed state, not a browser-catalog fallback.

`generate` and `generateRaw` accept `custom_api.proxy_preset` as a string within
200 characters. A trimmed, case-sensitive name selects both the preset URL and
its key, overriding explicit `apiurl`/`key`; an unauthenticated preset sends no
saved key. Unknown names warn and retain the original explicit or saved
connection, as in source resolution before dispatch. Corrupt catalogs fail
closed, not as missing names. URL/key resolution feeds the existing private
admission snapshot before async filters: later catalog edits or deletion do not
change a captured connection, and the stored key never enters helper events or
generation journals. Browser proxy arrays are not automatically imported.

### Prompt editor operations

`POST /api/v1/prompt-manager/operations` takes exactly `{expectedRevision, operations}` for the active Prompt Manager document and applies a bounded nonempty array (at most 256) of `edit`, `add`, `remove`, `reorder` or `toggle` operations through the same revision-checked write as `PUT /api/v1/prompt-manager`. Unknown operations or fields, unknown identifiers, marker removal, duplicate identifiers and out-of-range values reject with `400`/`409` before any write; prompt identity classification fields (`marker`, `system_prompt`, `forbid_overrides`) and opaque prompt/order fields are preserved, and provider settings are untouched. `POST /api/v1/presets/chat-completion/{name}/prompts` takes the same body for the active (`in_use`, revision from the active Helper preset) or a named Chat Completion preset (file revision) and routes through the existing active-patch / source-preset save path so private leaves, unknown fields, aliases, other character prompt orders and connection consent rules stay enforced; the response stays redacted. These replace only prompt fields; full Prompt Manager preset UI and `features.promptManagerPresets` remain unchanged.

### Active preset updates

`replacePreset`, `createOrReplacePreset`, `updatePresetWith` and `setPreset` accept `"in_use"` through the revision-checked active Chat Completion patch service. `createOrReplacePreset("in_use", ...)` returns `false`, because active settings already exist. Asynchronous updaters retain their inspected active revision and fail if another edit wins or the script owner is disposed. Prompt edits retain other character orders and opaque native prompt fields. The selected file and its bytes, provider connection, credentials and unrelated settings are unchanged. No browser rendering is performed.

Even a sampling-only Helper save reapplies source prompt normalization:
`forbid_overrides` becomes `false` so card main/jailbreak overrides can apply,
and system prompts lose inapplicable injection fields. This does not discard
opaque prompt fields or change the named preset file.

Active edits retain existing private leaves server-side while permitting public prompt content and extension-object edits. Private prompts are matched by unique native identifiers, so reordering or moving between used/unused lists cannot transfer credentials. Explicitly omitting a whole prompt from both complete `prompts` and `prompts_unused` arrays deletes it, including its private leaves; missing or non-array prompt lists reject before writing. Retained prompts keep their private leaves. Rebinding masked credentials to another identifier, modifying private values, or replacing a private array without stable identities rejects. Source media edits affect metadata only, as described below. The corresponding native HTTP API is `PUT /api/v1/preset-settings/chat-completion`; its patch contract is described in [Prompts and presets](prompts-and-presets.md#ep-put-api-v1-preset-settings-kind).

For named and active presets, full replacement and updater operations replace
public `extensions` data: omitted public keys are deleted rather than merged
back from the old document. `setPreset` alone fills omitted or `undefined` fields
from the inspected preset using source deep defaults, including extension-array
items by index. An empty extension array therefore retains old items; use a full
replacement or updater to clear it. Explicit `null` remains `null`. The supplied
partial settings and extensions receive those defaults as in the source API.
`setPreset` returns only `settings`, `prompts`, `prompts_unused` and `extensions`,
in that source order. Extra top-level input fields are ignored without deleting
them from the caller's partial object.
Stored private leaves retain the protection rules below.

An explicit `undefined` preset value uses a detached `default_preset`, just like
an omitted value. For an existing named preset or `"in_use"`, both
`replacePreset(name, undefined)` and an `updatePresetWith` callback returning
`undefined` therefore reset public preset fields to their source defaults.
The updater still returns its original `undefined`, not the saved preset.
Missing named targets are not implicitly created by replace/update operations;
the existing revision, private-field and connection-consent rules still apply.

The legacy `settings.wrap_user_messages_in_quotes` flag round-trips through
all active update operations and the revision-checked HTTP `wrap_in_quotes`
boolean field. This preserves stored Helper metadata; it does not claim an
additional quotation-formatting pass during generation.

Source-shaped named and active preset edits accept
`settings.allow_sending_images` as `"disabled"`, `"auto"`, `"low"` or `"high"`,
and `settings.allow_sending_videos` as a boolean. They save revision-checked
metadata only. Disabling images resets the stored quality to `"auto"`; omitting the
image setting preserves its existing state. Invalid values and stale updater
revisions reject before writing. The raw HTTP `/preset-settings` media whitelist
is not expanded; Helper `image` input still rejects and provider media capability
flags remain false. Pure-text requests acquire no media payload from these flags.

Named and active source preset edits ignore `in_chat` placement of the
`chatHistory` and `dialogueExamples` placeholders, matching source writes.
Their read-back position is relative; normal in-chat prompts retain depth and
injection order. Named generation filters empty in-chat placeholder conversions
as in source; it does not materialize dynamic fields at their requested depths.

Preset writes share one prompt-ID namespace across used and unused lists.
Copied normal prompts receive fresh IDs, including in updater return values;
duplicate system or placeholder IDs reject before persistence, matching source
collision handling. Named and active source edits can change public fields around
stored private values; existing private leaves remain only in server storage,
never returned to scripts. A matching redaction marker or omitted private leaf
retains its stored value. Private prompt ownership follows its unique native ID,
not its list position. Removing that prompt or its containing private object,
modifying a private value, changing a private URL, or replacing an unidentified
private array rejects before writing. New credentials still require a dedicated
surface; asynchronous edits retain revision and live-owner checks.

Preset `extensions.regex_scripts` accepts native stored rules as well as Helper
rules. As in the source implementation, only a first rule with its own `source`
field selects Helper-to-native conversion; a native array is retained unchanged,
including its match/replacement expressions, substitution mode and opaque fields.
An empty array removes the rules. Saving either format does not grant preset
regex execution approval.
Source reads project an omitted or null `regex_scripts` to `[]`, so an updater
can append its first rule directly without initializing the array.

Renaming an inactive named preset preserves its original file bytes, including
private and unknown data. User files move; shared built-ins are copied into the
user directory. Source rename/delete hides an underlying built-in only for that
user, so removing an override does not resurrect a deleted source name. A hidden
name may be recreated or renamed back to. Other users and shared defaults remain
unchanged. The revision, safe path and unoccupied logical destination are checked
before mutation. A corrupt visibility index rejects rather than silently restoring
templates. Inactive mutations never activate provider settings; active mutations
use the runtime lifecycle queue and compatible source-ordered fallback selection.
Active fallback selection runs the same detached, redacted before-change callbacks
as `loadPreset`, outside the lifecycle mutation queue. The queued commit checks
source/active/fallback revisions and actual sorted target before any write, and
rechecks after an asynchronous handoff. An explicit callback selection supersedes
the pending mutation; invalid overrides reject before publishing a rename copy.
The ordinary HTTP preset delete endpoint retains its separate override-removal
semantics: removing a user override there reveals an unhidden shared template.

Native `TavernHelper.loadPreset` returns `Promise<boolean>`; await it because
activation drains the lifecycle queue and can reject on stale ownership or
storage conflicts. `loadPreset`, `renamePreset` and `deletePreset` return `false` for a missing source name without
changing the selected preset or creating a destination. Corrupt JSON, unsafe
paths and a stopped script owner still reject; a storage error is not a miss.
`/preset` reports the actual selected name after loading, so a preset removed
between catalog inspection and selection cannot produce a false success name.
Named and active source reads report `allow_sending_images: "disabled"` when
`image_inlining` is absent or false, even if an old image quality remains stored.
This projection does not enable provider media input.
Helper `loadPreset` applies user-message quote settings and detached public
before-change callback edits. Before those callbacks, activation migrates legacy
names, provider/model identifiers, post-processing, media and system-prompt flags,
and OpenRouter catalog preferences. HTTP activation shares the same migration.
`names_in_completion:true` becomes `names_behavior:1`; callbacks may override the
modern field without rewriting the named file. Rules run in source order and
remove renamed old keys even on a value mismatch, including repeated old keys:
`image_inlining:true` alone does not set `media_inlining`; legacy non-alphabetical
OpenRouter sorting is removed without replacing the current sort preference.
Existing active legacy image/video metadata is not cleared by activation.
Connection fields remain governed by the source binding switch and explicit
connection/credential consent; migration grants no additional authority.

Source prompt writes classify structural prompts by reserved IDs. Placeholders
ignore supplied text, and system/history/example prompts do not receive depth
injection settings. Normal relative prompts keep the source depth/order
defaults. Replacing a prompt without its public `extra` removes that value;
opaque native fields and private identity/value guards are preserved.

### Persona default marker

Persona create/replace/updater methods map source `is_default` to the native Persona service's `isDefault` field, with the same revision and owner checks as metadata writes. `true` replaces the configured default; `false` clears only the target Persona's own marker. Default and selected Persona are separate: no automatic selection or history rewrite occurs. Native catalogs expose `defaultId`, while source-shaped `getPersona` continues to return `is_default`.

`getPersona('current')` and `getPersona('')` can read the selected avatar even
when it is absent from the Persona name catalog; missing descriptor fields use
source defaults. This read does not register a Persona or authorize metadata
writes. Helper reads and partial updates retain a descriptor's original legacy
`position: 1`, while active prompt placement and native catalog views still map
it to `0`. Persona details and authenticated avatar URLs use locale-independent
case matching, with exact registered IDs taking precedence over names.
`createPersona` starts from defaults even when a descriptor remains under the
same ID. In contrast, `replacePersona` and `updatePersonaWith`
can register the selected PNG through `current` or
an empty selector. They preserve that ID's descriptor, use the ID when the
name is omitted, and synchronize active fields. An updater sees the unbound
name as an empty string; supply a nonblank name or omit the field in its
returned patch. A changed selection, catalog or target image invalidates an
awaited update. `createOrReplacePersona` requires a registered ID for an
existing target; it rejects an unregistered current image instead of resolving
its filename as someone else's display name. `deletePersona` can remove this
image by current selector only. It validates owned image data before clearing
that ID's descriptor, default and active-chat lock and selecting a successor.
Ordinary HTTP deletion still requires a registered Persona.

Helper creation preserves the exact bounded, nonblank source name, including
surrounding spaces; only exact `current` is reserved. Case-insensitive duplicate
checks do not trim. Ordinary native HTTP saves still trim names. Persona
replacement and updater `avatar_id` values are ignored rather than retargeting
the write: the originally resolved Persona remains the mutation target, including
across awaited updaters.

Native Helper Persona create/replace/updater methods accept `avatar` as a real
`Blob` or a safe owned Persona PNG filename, including an unregistered avatar
file. They never fetch a URL. Omitted/falsy input reuses the target image when
present, otherwise creates the packaged default; an explicit missing filename
rejects. The native script realm exposes `Blob` for this input. New image inputs
retain their supplied PNG/APNG bytes, with 4 MiB/16-megapixel bounds, structural
PNG validation and no-follow directory/file checks. Reusing an unchanged target
does not re-decode its historical bytes. No other upload image format is claimed.
Preparation is read-only; publication rechecks the original target and copy-source
images, Persona revision and script owner. Metadata validation precedes image
publication. A settings failure after image publication is `unknown`: the saved
image remains for inspection, and the operation is not automatically retried.
The separate HTTP avatar endpoint still requires registered Personas and explicit
image/catalog revisions. This does not enable Persona editing in the approved
source browser or upstream Persona-list rendering.

The same methods accept source-shaped `connections` metadata with character/group
types and opaque IDs. Lists are revision-fenced, bounded to 512 records with
non-blank, control-free IDs of at most 1024 characters, and returned as detached
data. Omission preserves the list; `[]` clears it. Order, duplicates and additional
JSON fields survive round-trips. References do not resolve or authorize resources
and do not automatically select a Persona. Deleting the selected Persona does
activate the first remaining descriptor in catalog order, independently of the
default marker; when no registered successor remains, the source keeps the current
name/avatar identity without successor events or greeting refresh.
`deletePersona` also reads the runtime's selected character or attached group chat
and clears only its matching legacy `chat_metadata.persona` lock. Deleting the
selected Persona may rebind that same inspected chat to its source-ordered successor
when auto-lock is enabled. Full-transcript/group revisions, ownership and shared
generation admission fences apply; unreadable selected chats reject before catalog
changes. Headerless group rows and opaque data survive. No selected chat means no
history is inspected or changed; group deletion never rebuilds character greetings.
HTTP callers opt in with explicit context and the separate lock-read revision;
see [Persona deletion and lock cleanup](characters-and-personas.md#ep-get-api-v1-personas-chat-lock).
Catalog/avatar/chat cleanup spans multiple files: a late failure reports `unknown`
and requires inspection rather than returning success or automatically replaying.
Deleting the selected Persona also rebuilds the selected character chat's
pristine single greeting, when eligible, before `persona_changed`. It uses the
newly saved successor identity, rebuilds main/alternate swipes, preserves the
metadata header and publishes native macro/regex diagnostics. Message events
are ordered `character_edited`, `message_received` and
`character_message_rendered`; they do not establish browser form/card POST or
staged in-memory chat visibility for listeners reading the disk.
The separate `resources.personaContext` contract resolves character/group context
bindings and explicitly applies an inspected choice, including configured new
chat locks and eligible character greeting refresh. Native chat entry remains
read-only; browser automatic selection, notifications and group reload are not
implied. See
[Persona context resolution](characters-and-personas.md#ep-post-api-v1-personas-context-resolve).

The catalog permits up to 128 registered Persona names, independently up to 128
descriptors including orphans, and 4 MiB of descriptor JSON. These limits also
apply to connection metadata and additional fields. Creation, selection and
World Info binding validate the planned catalog before publishing avatars,
settings, locks or a new book. Oversized writes reject without pruning orphans
or silently truncating records or fields.

## Native client audio

`resources.tavernHelperAudio` advertises revision-checked audio metadata;
`resources.tavernHelperAudioTransport` additionally advertises a real client
player. Neither enables provider audio input/output, TTS or transcription.
The browser-v43 source bridge is separate: its optional `audio` capability is
off by default, requires `data`, and still requires an explicit player
connection. All routes below are authenticated and return `Cache-Control: no-store`.

Browser-v43 source Helper audio methods use the same native metadata and
player transport through `audio.snapshot`, `audio.settings.save`,
`audio.playlist.save` and `audio.command`; they do not expose provider audio
or make the iframe's own media elements into the native player. The initial
snapshot is observation only. Playlist mutations are review-retiring writes,
while settings saves remain revision-checked without that realm retirement.

| Route | Contract |
| --- | --- |
| `GET /api/v1/tavern-helper/audio/settings` | `{ revision, enabled, bgm, ambient }`; each channel has `enabled`, `mode`, `muted`, `volume`. |
| `PUT /api/v1/tavern-helper/audio/settings` | `{ expectedRevision, enabled?, bgm?, ambient? }`; channel patches preserve other helper/provider settings. Volume edits clamp to 0..100; a changed volume sets mute according to whether it is zero. |
| `GET /api/v1/tavern-helper/audio/playlist?characterId=...&chatId=...` or `?groupId=...&chatId=...` | Exactly one target ID; returns `{ revision, characterId, chatId, bgm, ambient }` or `{ revision, groupId, chatId, bgm, ambient }`. Entries are `{ title, url }`. |
| `PUT` on the playlist route | Same exclusive query selection, with `{ expectedRevision, channel, playlist, operation? }`; `replace` is default, `append` preserves duplicates/order. Requires an idle chat and the inspected full-transcript revision; group revisions also bind the selected group descriptor and target kind. Preserves message rows and unrelated metadata. |
| `GET /api/v1/tavern-helper/audio/player` | `{ connected, selection?, expiresAt? }`; never reveals the player ID. |
| `POST /api/v1/tavern-helper/audio/player` | `{ characterId, chatId, replaceDisconnected? }` or `{ groupId, chatId, replaceDisconnected? }`; returns `{ playerId, selection, expiresAt, pollIntervalMs: 500, configurationVersion: 1, configuration }`. Requires native or browser mode and an owned character chat or exact attached group chat. This device connection is independent of browser code/network/account-data approval. A live player cannot be taken over; replacing an expired/disconnected registration requires explicit consent. |
| `POST /api/v1/tavern-helper/audio/player/poll` | `{ playerId, configurationVersion, telemetry: { bgm, ambient } }`; returns `{ playerId, expiresAt, configurationVersion, commands, configuration? }`. |
| `POST /api/v1/tavern-helper/audio/player/ack` | `{ playerId, commandId, ok, current, error? }`; returns `{ acknowledged: true }`. For channel commands, `current` describes that channel. Message-sound receipts use `{ src: "", title: "", playing: false, progress: 0 }`, which never replaces channel state. `error` is at most 512 characters and must not contain credentials/whole URLs. |
| `DELETE /api/v1/tavern-helper/audio/player` | `{ playerId }`; returns `{ closed: true }`. Stop and clear local media before closing. |

Playlist GET/PUT queries and player registrations require exactly one **present**
`characterId` or `groupId` plus `chatId`. Supplying both is invalid even when one
is null or empty; neither, unsafe IDs, non-string JSON fields and repeated,
array or object query values reject before playlist access/registration. The
existing character-only shape is unchanged; do not add a `kind` field or send
the other target ID as a placeholder.

Group selection resolves the exact attached chat ID in the authenticated data
root; a `.jsonl` filename is not an alias. Reads inspect the current transcript.
Revision conflicts include descriptor edits, any transcript change and use of
a revision from another group or target kind. Group playlist writes preserve
headerless message zero as well as unrelated header metadata and all message
rows. Accepted or unresolved generation admissions fence mutations across all
groups sharing that group chat ID, not just the selected group descriptor.
Character and group IDs with identical strings still denote different targets.
These contracts cover source chat-settings audio metadata and the bounded real
client player, not provider audio input/output, media generation or full group
lifecycle parity.

One account owns at most one player, scoped by both handle and data root and
bound to either a character/chat or a group/chat (including its target kind).
Changing a selection never connects a device automatically; explicit enable and
connection are still required. The lease lasts ten seconds. Poll serially every
500 ms with the last successfully applied configuration version. Configuration
snapshots are idempotent and resent until that version is acknowledged; they
never authorize playback. A snapshot has `enabled`, channel settings and
`bgmPlaylist`/`ambientPlaylist`, is at most 1 MiB UTF-8 JSON and has at most 256
tracks per channel. Transport volumes must be finite and within 0..100. Track
titles have at most 4096 characters; URLs have at most 8192. Media URLs must be
HTTP(S) or relative, without userinfo, controls or backslashes. The client
resolves relative paths against the captured server origin and validates again.
The backend never fetches media or puts bearer capabilities in URLs; a media
resource must be reachable by the real client without embedding a capability.
The transport does not add public/static frontend or owned-file download routes.
Network-approved source browser realms also resolve relative resource URLs
against the connection origin captured at start, not their opaque `data:` URL
or a later selected server. Both isolation layers constrain `base-uri` to that
origin; networking-denied realms keep it disabled. This grants no authenticated
media route and never adds credentials, capabilities or API request headers.

Channel commands are `{ id, action, channel, track?, progress? }`. `play` selects its supplied
track and resets progress; `pause` retains source/progress; `resume` retains the
selection/progress or chooses the first available track. `seek` requires finite
`progress` in 0..100 and forbids track; all other actions forbid progress. It
positions the loaded finite-duration media and waits for `seeked` (an already
settled exact position is a no-op), without calling play or changing the selected
track. Natural end-of-media behavior still applies at 100%. Missing duration,
failed positioning or a five-second timeout yields a negative receipt; a newer
command/disconnect supersedes the pending seek. Seek does not persist metadata.
`load` requires a track and selects it paused, resetting progress, then waits for
finite loaded metadata. It never starts playback or writes the playlist. Missing
metadata after five seconds, media errors and superseding actions fail the receipt.
`browser-v84` binds the inspected source Controller to these native receipts and
read-only telemetry, replacing its local media synchronization. Source playback,
pause, selection and progress gestures never fall back to its hidden iframe
audio element. Missing approval or a matching connected player fails visibly;
failed gestures restore confirmed state. Mounted views of the same source model
share one binding and discard late updates after unmount. Source settings retain
their existing revision-bound watcher; audio-approved saves also publish device
configuration without starting playback. Native end-of-track handling owns the
configured repeat-one, repeat-all, shuffle and one-and-stop modes.
A notification is
`{ id, action: "message-sound", sound }`, with no channel or track. `sound` is
only the packaged upstream `public/sounds/message.mp3`, carried as nonempty,
canonical `data:audio/mpeg;base64,...` of at most 16384 characters. This fixed
asset adds no public download route, arbitrary data-URL track or guest-selected
media source. Regular tracks still permit only the HTTP(S)/relative URLs above.
All command kinds share a limit of 16 pending commands. Commands are marked
delivered before returning a poll response and are never resent, even if that
response is lost. Each queue/delivery stage has an eight-second deadline; a lost
delivered outcome is `unknown` with `retryable: false`. Exact repeated receipts
are idempotent in a bounded 64-receipt history; conflicting receipts return `409`.

The client must execute real media actions in source order and report success
only after completion. A rejected `play()` reports failure, never simulated
playback. An older pending play cannot undo a later pause or track change.
`current` and each telemetry channel are `{ src, title, playing, progress }`,
where progress is an observed percentage from 0..100, not elapsed seconds.
Telemetry is bounded to 32 KiB. The strict device observation reader requires a
confirmed observation at most three seconds old and otherwise returns a conflict.
Helper `getCurrentAudio` instead reads source logical state: an accepted play or
pause is visible synchronously before its receipt, and titles come from the current
playlist, not stale device titles. This state is not proof of playback. Pending
commands prevent older poll state from overwriting the requested state; an older
receipt cannot undo a newer command. The latest receipt and later unblocked polls
update the logical observation. Without a connected matching player/selection,
the logical state is empty; disconnect/lease expiry resets it. Script lifecycle
and selection are rechecked before dispatch and
acknowledgement. Play-related metadata changes commit only after queue/owner
validation; a later media failure does not pretend those writes were rolled back.

`playAudio`, `pauseAudio`, `audioPlay`, `audioImport` and `audioSelect` return
promises tied to real client receipts. Missing players reject before playback
metadata changes; `audioImport({ play: false, ... }, ...)` remains a metadata-only
operation. Rejections also reach runtime diagnostics when source code does not
await these originally browser-local calls. `audioMode` persists the source mode
mapping; `audioEnable` remains the deprecated no-op. List/settings reads and edits
do not require an attached player.
Settings edits keep the connected player and outstanding playback receipts.
Native `playAudio` updates the first matching URL without dropping unrelated
stored track metadata. An empty append does not change the playlist.

`playAudio` synchronously assigns the supplied track object's `title`, preserving
a nonempty title or deriving it from the URL's last path component before its
first dot. This caller mutation remains visible if a later device receipt fails;
it does not indicate successful physical playback. Playlist replace/append
operations still project detached tracks without mutating their input objects.

Native STScript also registers `/audioenable`, `/audioplay`, `/audiomode`,
`/audioimport` and `/audioselect`. Playback commands await the connected player's
receipt before later pipeline commands run; rejected receipts stop the pipeline.
The source uses `Boolean(play)`: the Slash string `play=false` is truthy and
requests playback, unlike the literal boolean `false` passed to the Helper API.
Mode values `single`, `repeat`, `random` and `stop` map to the four native modes.

`/beep` and its source alias `/ding` play the fixed message notification and
return an empty pipe. Like source `playMessageSound({ force: true })`, each call
pauses, resets and starts its own real audio element at volume 0.8, unmuted,
regardless of message-sound preferences, focus or disabled/muted background
channels. It never edits a playlist, settings, transcript or Music/Ambient state.
Unlike the source fire-and-forget call, managed execution awaits a successful
device `play()` receipt before continuing; missing players and failed receipts
stop the pipeline. Native and data-approved browser Slash use the same selected
conversation lease. Browser networking/account-data approval alone never
connects a device or authorizes autoplay; the user must connect **Script audio**
separately. Runtime/selection changes retire that lease. Cancellation and owner
checks still apply before delivery and acknowledgement; uncertain outcomes
must not be retried to discover whether a sound played.

The client keeps a collapsible **Script audio** player mounted across workspace
navigation with two native media controls, **Music** and **Ambient**, plus a
separate noninteractive message-sound element. A user must explicitly connect
each device; there is no automatic playback/reconnection.
The four end modes are `repeat_one`, `repeat_all`, `shuffle` and
`play_one_and_stop`. All three local media elements stop and clear on disconnect,
pagehide, server/selection/mode changes, lease expiry or uncertain poll/receipt outcomes.
Changing UI language does not reconnect. Inspect server status and explicitly
reconnect after uncertainty; never replay an audio command to discover whether
it happened.

## Native displayed-node capabilities

`resources.tavernHelperDisplayTransport` advertises an explicitly connected
native presentation protocol. It does **not** implement source jQuery, arbitrary
DOM access or synchronous HTML formatting. `retrieveDisplayedMessage` remains
browser-only.

Native `await TavernHelper.formatAsDisplayedMessage(text, { message_id })`
returns the fixed-policy safe HTML of the supplied text in a saved row's
display context. Text is limited to 1 MiB UTF-8. Use a zero-based ID, a negative
offset from the end, `last` (default), `last_user` or `last_char`. The latter
two skip system rows; last selectors skip in-progress swipes. Missing matches,
invalid IDs, unpublished greetings and stale transcripts reject. No display
connection is needed. The role, speaker, depth and authorized display regex
come from the selected chat. Variable effects are discarded with diagnostics;
no message event fires. Unlike the synchronous browser formatter this does not
run browser hooks, highlight code or access DOM nodes.
At least one completed row is required, even for numeric selectors. Negative
offsets count all rows. Assistant row zero expands greeting macros; bias and
name display use the saved role. SillyTavern System HTML bypasses Markdown
and display regex but is still sanitized.

`await ctx.messageFormatting(text, name, isSystem, isUser, id, {}, isReasoning)`
formats a supplied role in the same saved chat. Pass a zero-based ID for a row's
speaker permissions, narrator placement and depth, or omit it (default `-1`)
for an unindexed preview. The name cannot grant another character's regexes.
Reasoning takes precedence over user and narrator placement. Assistant row zero
expands greeting macros without rewriting it. True SillyTavern System HTML is
sanitized without Markdown. Native sanitizer overrides are not supported.

Native scripts can await `SillyTavern.printMessages()` or the same method on
`getContext()`. It redraws the latest saved page, not unsaved script edits,
and neither saves nor emits chat or message events. The saved `chat_truncation`
defaults to 100; zero requests all messages. Requests exceeding 500 rows fail.
`await SillyTavern.scrollChatToBottom({ waitForFrame: true })` waits one client
frame before scrolling the last mounted row. It never pages or highlights.
Both use the connected native display and honor auto-scroll and waifu alignment.
With auto-scroll off, scrolling alone returns without contacting the display.
These methods await presentation, not subsequent media loads.

`await TavernHelper.refreshOneMessage(id)` requests a redraw of the latest
page without saving. Use a nonnegative, zero-based message ID, not a JSONL
index. The call requires a connected native display and a committed row.
It rejects a supplied DOM/jQuery object, invalid ID, disconnected display or
different transcript revision. A matching receipt emits and awaits only
`USER_MESSAGE_RENDERED(id)` or `CHARACTER_MESSAGE_RENDERED(id)` for the target.
If the target is off-page, the redraw completes without an event. The separate
`nativeDisplay.refresh` operation never emits these events.
Both formatting and single-row refresh respect cancellation of the invoking
Slash command. Other scripts and the display connection remain active.

In a selected conversation, enable **Display projection**, then choose
**Connect native display**. Mounted, non-editor message-text elements are exposed;
connected scripts can also read or replace the actual composer draft, focus its
input, write literal text to this client's clipboard and show a native dialog.
Composer writes do not submit it; dialogs neither send messages nor grant generation.
There is no automatic grant or reconnect. A connection is bound to its captured
authenticated server/account, character or group chat, and actual mounted nodes;
changing selection, leaving the rendered messages view, entering editing or
disconnecting revokes it. This does not start a native helper runtime.

All routes below are authenticated and `Cache-Control: no-store`:

| Route | Contract |
| --- | --- |
| `GET /api/v1/tavern-helper/display/surface` | `{ connected: false }` or `{ connected: true, handle, selection, expiresAt, view }`. |
| `POST` on the surface route | Explicit registration `{ selection, view }`; returns `{ surfaceId, selection, expiresAt, pollIntervalMs: 500 }`. A live account lease cannot be taken over. |
| `POST /api/v1/tavern-helper/display/surface/poll` | `{ surfaceId, view, dialogCommandId?, stopLoaderId? }`; renews the ten-second lease and returns `{ surfaceId, expiresAt, commands, dialogCommandId?, retiredCommandIds? }` with at most one new command. A delivered pending popup with a live owner returns `dialogCommandId`. Sending it makes this a heartbeat that never consumes another command. A Stop click is the acknowledged stoppable loader's display command ID, never the script handle. Only the first click on the current view runs the callback. |
| `POST /api/v1/tavern-helper/display/surface/ack` | `{ surfaceId, commandId, ok, view, result?, error? }`; returns `{ acknowledged: true }`. Success requires the real operation to finish; failure never implies rollback. |
| `DELETE` on the surface route | `{ surfaceId }`; returns `{ closed: true }`. A stale or foreign ID cannot release another surface. |
| `POST /api/v1/tavern-helper/display/commands` | `{ requestId, selection, surfaceId, epoch, action, characterId?, messageId?, nodeId?, text?, focus?, format? }`; waits for a receipt and returns `{ surfaceId, commandId, view, result }`. Action-specific options are described below. |

Successful acknowledgements require `result` and forbid `error`; failures require
a safe `error` of at most 512 characters and forbid `result`.

`selection` is `{ kind: "character" | "group", id, chatId }`. `view` is
`{ epoch, revision, headerPresent, nodes }`, where each node is
`{ nodeId, index, messageId }`. IDs and epochs are UUIDs; `revision` is the exact
whole-transcript byte SHA-256 from its rendered page. `index` remains the physical
row index, while `messageId = index - (headerPresent ? 1 : 0)`. Headerless groups
never gain an offset from the evaluator's synthetic metadata row. At most 500
actual nodes can be published. This new capability path validates against the
complete snapshot limits of 8 MiB and 10000 messages; existing paged reads keep
their own limits.

Actions are `query` (optional `messageId`, result `{ nodes }`), `readText`
(required `nodeId`, result `{ text }`), `writeText` (required `nodeId` and `text`,
result `{ written: true }`), `copyText` (required `text`, no node/message ID,
result `{ copied: true }`), `readClipboard` (no node/text/options, result exactly
`{ read: false }` or `{ read: true, text }` after individual confirmation),
`readInput` (no node/text arguments, result `{ text }`),
`writeInput` (required `text`, optional boolean `focus`, no node/message ID, result `{ written: true }`),
`sendInput` (required literal `text`, no node/message ID, result exactly `{ sent: false }` or `{ sent: true, requestId }` with a lowercase UUID),
`showPopup` (required `text` and `format: "text" | "markdown"`, no node/message ID or `focus`, result `{ closed: true }`),
`showToast` (the same input fields plus optional literal `title` up to 8192 UTF-16 code units and `severity: "info" | "success" | "warning" | "error"`, result exactly `{ shown: true }` after mounting),
`revealMessage` (required `messageId`, optional `history` or `scroll: { align, waitForFrame }` for the last mounted row, result exactly `{ revealed: true }`),
`showCharacter` (required safe `characterId` only, result exactly `{ shown: true }` after mounting a read-only definition),
and `refresh` (optional `print: { limit, scroll }` for an exact latest page, result `{ refreshed: true }`). Only
`showPopup` and `showToast` accept `format`. Text is limited to 65536 UTF-16 code
units, including empty popup, toast, clipboard and composer text. Display writes use `textContent` on the captured real
element. Clipboard writes await the client's actual Clipboard API result;
permission rejection never invokes a fallback or retry. Only when that API is
absent may the client use a temporary selected textarea and `execCommand('copy')`,
with cleanup and explicit failure if copying is not confirmed. Unattended clipboard reads,
caller-provided HTML, selectors, CSS, callbacks and storage writes are not accepted. `sendInput` can request
an individually user-confirmed managed admission; it never accepts provider URLs, credentials or generation settings.

Markdown popup and toast commands carry server-generated `html`, bounded to
262144 UTF-16 code units, alongside the original `text` and `format`. The server
uses the fixed `native-safe-showdown-v1` policy and the client enforces the same
tag-only boundary; active HTML, all attributes and media are excluded. This is
not source DOMPurify parity. Text output remains literal. A native `<dialog>` is acknowledged only after
actual dismissal, never merely after opening it. While open, independent 500 ms
polls renew the lease without consuming another command. A missing or changed
`dialogCommandId` closes the dialog and disconnects instead of replaying it.
Toasts are independent non-modal notifications, normally expiring after five
seconds. Optional boolean `persistent:true` disables automatic expiry; owned
progress closes through `retiredCommandIds`, view invalidation or disconnect.
All retain explicit dismiss buttons, no focus movement and no transcript writes. Up to three may be mounted;
capacity exhaustion rejects without displacing an existing notification. Optional
title/severity are forbidden on all other actions and participate in request
identity. Explicit metadata adds a literal severity/title heading; warning/error
are assertive alerts and info/success polite status notifications.
Optional `details: {title, text}` adds an accessible **Show details** button;
title/text are literal, bounded to 8192/65536 UTF-16 code units and forbidden on
other actions. Detail dialogs are local client presentation, not script callbacks
or new backend commands. Polls optionally carry `retiredCommandIds` (at most 256
unique command UUIDs) to close matching details after owner/selection/view loss
or their five-minute lifetime, including after toast expiry. This list is
idempotent and repeated; it never requests redisplay.
A `{ shown: true }` receipt confirms mounting, not dismissal. The exception is a
script toast with `echo.awaitDismissal`: send `dialogCommandId` heartbeats and
acknowledge `{ closed: true }` only on dismissal, adding required `clicked: boolean`
when `echo.clickable` is true. For a non-awaited clickable toast, after mount
report `echoDismissal: { commandId, clicked }` once on the next poll following
closure. True means explicit action activation, never the Dismiss button,
timeout or a suppressed duplicate. Never retry an uncertain click. Other toasts do not use
heartbeats. All disappear on selection/view change or disconnect. Ordinary
toasts use the eight-second deadline and the same uncertain
delivered-outcome/no-replay contract as other display mutations.

`showCharacter` takes only `characterId` alongside request identity: a stable
safe character ID, not a name, catalog position or caller-supplied card. The
server applies its safe-ID validation (at most 240 UTF-8 bytes; no paths or `..`).
Text, format, HTML, node/message IDs, focus and generic dialog options reject.
The delivered command is exactly `{ id, action, epoch, revision, characterId,
character: { avatar, name, card } }`. `card` is `JSON.stringify` of the complete
raw stored card, including opaque fields, embedded definitions and alternate
greetings, not the normalized Helper projection. Invalid/missing cards reject;
the serialized card must be a JSON object and at most 4 MiB in UTF-8, with hard
failure rather than truncation. Existing character-image bounds also apply.

The client independently checks the ID, avatar/name and object-only card shape
and UTF-8 byte bound. Fields, alternate greetings and raw details are literal
read-only textarea values, never HTML, Markdown, macros or executable source.
One nonmodal definition panel replaces the previous one; its Close button can
receive focus without trapping focus or persistently taking it from the composer.
Success is exactly `{ shown: true }` only after actual mounting, not after
closing. There is no `dialogCommandId`, modal heartbeat or extended modal
deadline: the ordinary eight-second deadline, owner/transcript guards, exact
duplicate receipts and at-most-once/no-replay rules apply. View publication,
selection change, disconnect or invalidation retires the panel. Viewing never
writes card/chat/settings storage, selects a character or calls a provider.

Each page publication rotates the epoch and node handles, including refreshes
that reuse the same indexes. Same-epoch publications must be identical. A
refresh reloads the latest native page and waits for its exact React DOM commit
and scrolling before acknowledging the new view. It is not the upstream
single-message highlight/participant/rendered-event lifecycle. An ordinary
query/read/write/copy rejects a changed transcript. Refresh may reload a stale
transcript but still requires the current selected lease and epoch.

Pending commands are bounded to 16, with eight-second pre-dispatch and ordinary
delivery deadlines. A delivered popup or `sendInput` confirmation instead has a five-minute transport deadline;
the ten-second connection lease is unchanged and must still be renewed while open.
Owner cancellation can end it sooner, including native Slash's 30-second
execution deadline (reviewed generation callbacks have their separate bounded
external-wait allowance). Ordinary dialog display never extends that limit.
Delivery is at most once; a lost poll never causes redelivery. A lease retains
at most 256 request IDs without eviction: identical repeats observe the same
outcome, conflicting reuse rejects, and exhaustion requires explicit reconnect.
Exact repeated receipts are idempotent within a 64-receipt history. Delivered
mutation failures and lost delivered outcomes return `409` with code `unknown`
and `retryable: false`; inspect and reconnect explicitly instead of replaying.

Native scripts additionally receive `nativeDisplay.getSurface()`,
`query(surfaceHandle, messageId?)`, `readText(nodeHandle)`,
`writeText(nodeHandle, text)`, `copyText(surfaceHandle, text)`,
`readClipboard(surfaceHandle)`, `readInput(surfaceHandle)`, `writeInput(surfaceHandle, text, focus?)`,
`showPopup(surfaceHandle, text, format = 'text')`, `showToast(surfaceHandle, text, format = 'text', title?, severity?, details?, persistent?)`,
`showDialog(surfaceHandle, text, dialog)`, `showButtons(surfaceHandle, text, buttons)`,
`togglePanels(surfaceHandle)`, `showChatManager(surfaceHandle)`,
`renderPromptManager(surfaceHandle)`, `previewPromptManager(surfaceHandle)`,
`showIconPicker(surfaceHandle)`,
`showInput(surfaceHandle, text, input)`, `showTagImport(surfaceHandle, preview)`,
`showCharacter(surfaceHandle, characterId)`,
`sendInput(surfaceHandle, text)` and `refresh(surfaceHandle)`.
`SillyTavern.deactivateSendButtons()` and `activateSendButtons()` (also on
`getContext()`) return `void` and queue a disable or release for this script
on the connected display. They do not create a Stop action or alter generation
state. Disconnection and script disposal release the lock. Delivery failures
are reported to the script. To await confirmation use the following method.

`setSendButtonsEnabled(surfaceHandle, enabled, generationId?)` awaits the actual
owner-scoped send/swipe UI change (`{written:true}` on the transport). A disabled
lock may identify an existing generation in the exact selected conversation to
show its native Stop action. Enabling releases only this adapter's lock; disposal,
disconnect and epoch replacement retire it. An old retirement cannot release a
newer replacement. This does not admit or replay a generation or modify drafts
and transcripts.
`revealMessage(surfaceHandle, messageId)` returns the confirmed surface handle.
`showToast` and `showCharacter` return `Promise<void>` after confirmed mounting.
A surface handle is
`{ surfaceId, epoch }`; a node handle adds `nodeId`. Query returns
`{ handle, messageId, index }[]`; refresh returns the newly committed surface
handle. The adapter derives the selected character or exact attached group/chat
from its running script owner, not caller input, and disposal aborts pending
work. Group contexts support headered and legacy headerless transcripts without
selecting a speaker. A same-ID character and another group sharing the chat do
not inherit the connected surface or its node handles.

Native `/echo` returns empty text before inspecting options or requiring a
connected display. With nonempty text, invalid severity first mounts a literal
warning, then mounts the original text as info; it returns only after both
receipts. Cancellation, failed mounting or disconnection during the warning
prevents the original notification and later Slash effects. Native actions and
dismissal follow the rules above. Arbitrary styling remains source-browser-only.

Native `builtin.copyText(text)` uses the running script's connected surface;
it rejects when that selected conversation has no display connection. Its
Promise resolves without a value only after a validated successful copy receipt.
This is a native confirmed-result contract, not the source browser helper's
fire-and-forget Clipboard API Promise. Owner/account/selection changes and
disposal invalidate pending work. A clipboard write may already have happened
when its receipt is lost: the result is unknown and must not be replayed.
Connecting native display does not grant clipboard reads or provider access.

Native `/clipboard-set` uses that same confirmed write path and returns an empty
pipe only after success. Literal/empty text and the 65536 UTF-16-unit limit are
unchanged. Cancellation, owner loss, refusal and uncertain delivered outcomes
prevent later pipeline effects; repeating an HTTP command ID observes its prior
outcome without another copy. Isolated browser Slash cannot borrow this native
display permission and retains its separate reviewed source callback.

Native `/clipboard-get` and `nativeDisplay.readClipboard(surfaceHandle)` use a
fresh confirmation dialog for every operation. Cancel is initially focused;
clipboard text is not read or previewed before the user clicks **Read clipboard**.
The client invokes its Clipboard API in that click's user gesture, then rechecks
the original surface, transcript view, selected account/chat and operation owner.
Success is exactly `{ read: true, text }`, bounded to 65536 UTF-16 code units;
literal HTML, macro-looking text, whitespace and empty text remain data.
Explicit Cancel/Escape is exactly `{ read: false }`, without a Clipboard API read;
the native method returns `null` and the Slash command returns an empty pipe.
Permission/API failure and oversized reads reject rather than manufacture empty
success, truncate, fall back or retry. Existing modal heartbeats and deadlines
apply. Cancellation after the read gesture discards any pending text and leaves
an uncertain delivered outcome, never a false claim that no read was invoked.
Late results after abort/disconnect/owner or view changes are discarded,
and duplicate command IDs observe the original outcome without another prompt
or read. Connecting display or approving one read grants no future read access.

Native `/chat-render [count]` expands the connected view backwards. An
omitted count loads all earlier rows, zero uses the saved chat truncation
setting, and `scroll=true` scrolls to the first row without highlighting.
The current and earlier rows must fit a single 500-message view. The
command awaits confirmation before emitting `MORE_MESSAGES_LOADED` and
returns an empty pipe. Cancelled commands do not retry.

Native `/chat-jump` and source aliases `/chat-scrollto` and `/floor-teleport`
accept a zero-based message ID, not a raw JSONL row index. They await the real
client's `revealMessage` operation and return an empty pipe. Invalid indices
produce a diagnostic and no dispatch. Operational failures stop the pipeline.
The HTTP action requires only `messageId` (integer 0..10000) plus request
identity; text, selectors, formatting, callbacks and provider options reject.
Admission checks the canonical selected transcript range. A currently mounted
target retains the exact view; an absent target loads one bounded page and
awaits a new committed epoch. Both paths smoothly scroll the actual target row
and highlight it for two seconds before confirming `{ revealed: true }`.
The receipt view must contain the target and retain the admitted revision and
header offset. A new epoch replaces the surface view and invalidates old handles
and queued old-view work, as refresh does. Unrelated transcript changes, stale
selection/owner, cancellation and missing targets reject without a fabricated
success or replay. Navigation never writes transcript, settings or draft text.
The isolated browser keeps its reviewed source navigation callback and cannot
borrow the native display grant.

Native `builtin.reloadChatWithoutEvents()` is a connected-client equivalent:
flush queued script settings, then refresh the selected character conversation
through `nativeDisplay.refresh`. It resolves without a value after a validated
receipt for the actual committed view. No selected character/chat, including an
idle group, also resolves without a value. Missing or mismatched display connections, pending-write
failure and owner/account/selection changes reject without retry. Native chat
mutations already persist through managed APIs; this operation never publishes
a mutable browser chat array or transcript rows. It emits no rendered events.
Native `builtin.reloadAndRenderChatWithoutEvents()` performs the same refresh,
then emits only for nodes in that exact confirmed client view, in reported view
order, never all disk rows. It resolves without a value, including when no
character chat is selected. Bus IDs are the source string `mesid` values, not
JSONL row indices; Helper `eventOn` applies the source integer coercion before
calling its listener. Source `invokeMessageRenders` tests `attr('is_user')` truthiness:
both `"true"` and `"false"` are truthy, so normalized rows, including assistant
and system rows, emit `USER_MESSAGE_RENDERED`. This quirk is preserved rather
than normalized into role-based routing. Native callbacks are awaited serially
(unlike source fire-and-forget emission), with owner and confirmed surface/epoch
checks before and after each listener/automation callback. A changed/disconnected
view or failed callback rejects and stops the remaining events; earlier effects
may already exist and are never replayed or rolled back. The method itself does
not write a transcript or dispatch generation; listeners retain their existing
authority. This is a native committed-view bridge, not arbitrary source DOM
access or full message-template/render lifecycle parity. Browser Helper reload
is unchanged.

### Connected native composer input

The explicit native display connection also permits bounded reads and replacement
of that conversation's actual client draft. `readInput` returns the mounted
textarea's current value; `writeInput` updates both the real textarea and its React
draft state. Its optional `focus` boolean defaults to false; true additionally
focuses that textarea and confirms it remains the current active element before
acknowledging. Every other action rejects `focus`. Empty and HTML-looking text
remain literal. An absent, disabled, detached or stale composer rejects; no
hidden/fallback input is created. Focus failure after the draft write is unknown,
not proof that the draft was unchanged, and never causes automatic replay.
Writes are acknowledged only after the client applies them, and duplicate request
IDs never replace a later draft again. Delivered lost receipts remain unknown.
Neither operation saves a transcript, submits a message nor dispatches generation.

Native `/setinput text` uses that same explicit connection, returns the supplied
text as its pipe only after the write receipt, leaves focus unchanged, and propagates cancellation and
owner/selection loss before later commands. Without a connection it fails rather
than simulating a composer. Approved source-browser `/setinput` still requires its
reviewed realm callback and cannot fall through to the separate native composer.

### Individually confirmed native composer sending

`nativeDisplay.sendInput(surface, text)` requests consent for the exact current draft, not blanket send
authority. The client renders a fixed-title, fixed-button confirmation with a literal preview, a provider
cost warning and Cancel focused by default. Script-provided HTML and captions are forbidden. Escape,
closing or declining returns exactly `{ sent: false }`; no generation is admitted. Text is at most 65536
UTF-16 code units. Text whose trimmed value starts with `/` rejects: QuickReply must execute that command
path rather than posting it as a provider message.

Every delivered `sendInput` includes read-only `generationType: "normal" | "continue"`;
callers cannot supply it. The server captures `continue` at admission only when the
literal text is exactly empty, `power_user.continue_on_send` is truthy, the selected
chat is a character chat, and its validated canonical transcript has a final message
that is neither user nor system. Metadata-only headers do not count as messages;
headerless transcripts use their actual rows. Nonempty text (including whitespace),
groups, disabled or absent settings, empty chats and final user/system messages
always capture `normal`. A `continue` command with nonempty text is invalid.
The captured intent is fixed for the command's lifetime, including settings changes,
confirmation, duplicate requests and receipts.

Continue confirmation uses the fixed title `Continue script response?`, button
`Continue response`, and warning “This continues the last character response in the
selected chat using the configured provider and may incur charges. Confirm only if
you want to continue this response.” Cancel remains first and focused by default.
Normal sends retain their ordinary fixed confirmation wording. No script controls
these captions or warnings.

Confirming invokes the selected client's existing managed normal/continue-generation
admission according to the captured intent, including Persona and
extension-send guards, extension prompt capture, pending-work checks and a durable local caller key
persisted before POST. The same mounted enabled textarea and exact text must remain valid through all
preparation awaits and immediately before POST. The selected manual generation mode is not inherited.
The result `{ sent: true, requestId }` confirms admission only, not provider completion or transcript commit.
The input may be cleared/disabled after admission as for a manual send. Both consent and pending admission
use modal heartbeats without extending the owner's execution deadline.

Delivered failure, lost admission responses and lost receipts are unknown and never automatically replayed.
Inspect the durable caller key and managed generation record. A validated `sent: true` acknowledgement
may follow a fast transcript commit, so only that receipt skips the receipt-time transcript snapshot read;
issued view/epoch, lease and owner checks still apply. Decline receipts retain the snapshot check. A view
republished before acknowledgement is conservatively unknown. A new invocation always needs fresh consent.
Approved source-browser callbacks cannot inherit this separate native permission.

Native QuickReply ordinary sends perform source macro substitution and draft replacement first. Indexed
replies optionally inject the existing input in source order; named replies ignore it. A whitespace-prefixed
or macro-expanded slash command clears the input and runs an unscoped script instead of generation, with
its result discarded. `disableSend` remains literal draft-only replacement and never asks to send.

### Native message formatting

`resources.nativeMessageFormatting` is independent of the node-access grant.
Rendered character/group pages expose the `native-safe-showdown-v1` fixed native
HTML policy alongside their raw rows, unchanged display text, byte revision and
actual header offset. Markdown produces real paragraphs, emphasis, lists, tables
and code blocks; all HTML attributes and active/embed subtrees are removed.
The client enforces that same tag-only boundary before mounting the content.
Display text writes affect only the captured content island, survive unrelated
control/locale rerenders, and are replaced by the next committed page publication.
Neither formatting nor display writes persist transcript or variable effects.
The source synchronous formatter and DOM/jQuery lifecycle remain unsupported.

Approved source-browser `.mes_bookmark` flags on canonical saved messages can open
an existing linked character/group conversation with mouse or keyboard. The action
uses the existing `chats.select` receipt and fresh-review handoff; it does not copy,
create or modify transcript rows. Detached/projection-only and stale message flags
remain inert. A submitted navigation is never automatically retried. Shift-click
checkpoint creation/replacement is not implemented by this control.

## Source Text Completion generation

Source `SillyTavern.getContext().generate` / `Generate` and `generateQuietPrompt`
accept saved `kobold`, `koboldhorde`, `novel`, and `textgenerationwebui` connections,
including selected group members. This is separate from Helper `generate` /
`generateRaw`, whose source contract remains Chat Completion, and does not claim
full HTTP text-completion or complete Instruct compatibility.

Prompt assembly uses actual strings: context templates, Instruct sequences,
history/example budgeting, World Info, Persona, continuation and supported CFG.
Offline tokenizers stay inside the bounded worker. Explicit API tokenizers use
the admitted parent's bounded token endpoint; no credential/URL enters the worker.
Novel model limits apply before packing (8192 for Clio/Kayra, 8182 for Erato;
Kayra tier 1 caps at 4096 when the current subscription was explicitly observed).
An unobserved subscription is not inferred. Novel output caps are 150 tokens,
or 250 only for an observed current tier 3 subscription.

Text paths await `generate_before_combine_prompts(data)` then
`generate_after_combine_prompts({prompt,dryRun})`, not
`chat_completion_prompt_ready`. Before-combine retains source closure semantics:
truthy `combinedPrompt` overrides; original `finalMesSend` in-place edits apply,
but replacing that property or unrelated summary fields does not rebind captured
pieces. CFG negative assembly has its own before-combine event. Final
`generate_after_data(body,false)` exposes the mutable public text-provider body,
followed by fresh ordinary dispatch consent. Text paths do not emit
`chat_completion_settings_ready`; the internal dispatch/stream-start lifecycle
still runs. Connection identity cannot change inside hooks. Dry-run publishes
neither journals nor transcript.

Provider adapters use captured settings/vault pairs, no redirects or replay,
explicit bounded terminal decoding and partial journal checkpoints. Horde submits
once, then polls only its returned job ID. A Novel streaming EOF without a proven
terminal marker is `unknown`; nonstreaming calls are supported. Explicit
`/provider-status/check` observes the saved backend; status reads never network,
and settings/key changes or expiry invalidate earlier online observations.

Text Completion character and group turns do not apply Chat Completion's saved
`send_if_empty` fallback. Historical images, audio and video do not prevent string
assembly: message text and enabled captions remain in the prompt, but binary URLs
are neither fetched nor sent. Source `quietImage` is ignored on text backends,
including malformed values and dry-runs, as in source. Helper image inputs still
require a Chat Completion backend.

Source Chat Completion ordinary/quiet media uses the selected list/gallery entries only. Account
audio/video containers are bounded to 16 MiB each, 24 MiB encoded aggregate and
128 entries; remote URLs, unsafe paths, invalid containers or unsupported adapters
fail before provider dispatch. OpenAI/custom accept supported audio, OpenRouter
adds catalog-gated video, and Google uses its source model/media mapping. This
does not grant transcription or TTS. Exact supported Gemini image models honor
`request_images`, resolution and aspect ratio. Validated output images appear as
`generatedImages`; only successful ordinary transcript publication stores and
attaches them. Quiet, interrupted and cancelled calls never publish attachments.

`browser-v200` also removes the separate `/tavern-helper/browser/send/*` API:
QuickReply plain sends reuse source Generate and its post-hook consent/input
commit. The independent data/generation/send/files/live-chat approvals keep their
own scopes. Source message iframe lifecycle tests use the actual installed JSR
package, not a synthetic compatibility entry.

Approved-browser `getMaxContextTokens`, `getMaxResponseTokens`,
`getMaxPromptTokens` and the deprecated `getMaxContextSize` alias also support
Kobold, Horde, Text Generation WebUI and NovelAI. Text queries share the approved
macro budget snapshot and its explicit refresh/retirement lifecycle, not the
unrelated Chat Completion preset. NovelAI uses the source model cap and Erato's
ten-token reservation; Kayra's 4096 subscription cap applies only to a current,
explicitly observed tier 1 connection. Missing, expired or changed observations
never trigger a subscription request. Positive fractional/Infinity response
overrides and negative remaining budgets retain source query behavior. Unknown
backends return the source 1487/0 context/response values. These reads neither
count tokens nor authorize generation. `browser-v209` requires fresh review.
`ctx.maxContext` is separately the source's raw context slider in native and
approved-browser scripts, including NovelAI. It is not capped by a model,
subscription, Erato reservation or Chat Completion preset. Native reads follow
current settings; browser reads follow the approved/refreshed snapshot and reject
after retirement.

