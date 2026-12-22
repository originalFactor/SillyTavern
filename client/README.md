# V1-only client

This separate Next.js client uses the existing `/api/v1` backend contract. It
does not restore or serve the upstream SPA. Upstream files in
`compat-source/upstream/` are behavior references, not runtime imports.

Install and run with pnpm:

```sh
pnpm --dir client install
pnpm --dir client dev
```

`dev` starts the backend watcher, receives its loopback capability and starts
Next on loopback. `/api/v1/client-connection` is a **Next host bootstrap route**,
not a new SillyTavern backend endpoint. It exposes only that host's managed
companion handshake with `no-store`. A separately hosted client can connect
manually to a bearer companion; the capability remains in memory and must be
reentered after a full reload. Cookie sessions requiring a legacy CSRF bootstrap
are explicitly rejected. Only the server origin and UI language preference are
remembered (alongside the generation recovery IDs described below).

## Interface languages

The workspace supports **English (en-US)** and **简体中文 (zh-CN)**. Use the language
selector in the top bar or the initial connection dialog. The first server render
negotiates `Accept-Language` (English fallback); an explicit choice is remembered
in `st-v1-locale` localStorage and a same-site cookie, so reloads render the selected
language immediately. If browser storage is blocked, switching still works for
the current session. The document's `lang` attribute follows the selected locale.

Switching languages does not navigate, reconnect, refetch resources, clear drafts,
change protocol values, or replay generations. Character names, prompt content,
raw JSON keys/values and backend diagnostic payloads are not translated. Native
macro facts continue to use the browser's locale independently of UI preference.

UI messages live in `lib/locales/{workspace,settings,conversation}.ts`. English
source messages are stable catalog keys; each entry supplies its Chinese value.
`lib/i18n-core.ts` derives the matching en-US catalog and handles `{name}`
interpolation/fallback. Components use `useI18n()` from `lib/i18n.tsx`. Keep translated
labels separate from option values and avoid adding locale dependencies to
network/lifecycle effects.

## Implemented frontend surfaces

Navigation uses explicitly advertised `/capabilities` resource flags. Complete
group, scoped-regex, preset/Instruct and tool compatibility flags remain false
where reported by the backend; individual supported resources are presented as
a subset.

| Surface | Available operations | Upstream reference |
| --- | --- | --- |
| Character cards | Inspect, create/edit, delete with a separate associated-chat option, JSON/PNG/APNG/CHARX import, JSON/PNG/CHARX export, revision-checked avatar replacement | `script.js`, `scripts/char-data.js` |
| Personas | Create/edit descriptor, title, description, placement/depth/role/lorebook, select, delete; capability-gated character/group context resolution and explicit revision-bound selection/auto-lock | `scripts/personas.js` |
| Prompt Manager | Enable, reorder, add/remove prompts, roles, content, depth/priority; advanced JSON retains triggers and all opaque properties | `scripts/PromptManager.js` |
| Presets | Four preset types, import/edit/copy active settings/save-as, export/delete, separate revision-checked activation and connection consent | `scripts/preset-manager.js`, `scripts/openai.js` |
| Tavern Helper data/runtime | Script/folder editor, enablement, metadata/data/buttons/export fields; revision-checked scoped JSON and migration; import/export; mode/context selection, lifecycle controls, schemas and diagnostics; separate revisioned global variables | `JS-Slash-Runner 4.12.2` compatibility inventory |
| Script audio | Explicitly connected Music/Ambient controls and independent fixed source message sound across workspace navigation; optional browser-v43 `audio` plus `data` approval, snapshot-only startup, revision/selected-chat fencing and review-retiring playlist writes; real player acknowledgements, duplicate observation without replay, four background end modes and fail-closed cleanup; no automatic playback/reconnect | Native Tavern Helper audio transport; neither provider audio I/O nor source iframe-local media |
| World Info | Native book CRUD/import/export, entry editing, advanced entry properties, independent scan/global/extra-character bindings, chat binding and Persona lorebook | `scripts/world-info.js`, `scripts/personas.js` |
| Macro variables | Separate global variables/engine and chat-local JSON documents; explicit reload on conflict; reads/saves do not execute macros | `scripts/variables.js`, macro engine modules |
| Regex | Global scripts/settings and explicit character/preset scope authorization; importing never confirms grants | `scripts/extensions/regex/engine.js`, `index.js` |
| Chats | Create with server greeting, bounded older/newer/latest pages, raw/display toggle, native fixed-policy semantic Markdown/HTML, raw message editing/deletion/swipe selection; character rename/delete | `script.js`, `scripts/chats.js`; native-safe-showdown-v1 is not source formatter parity |
| Native displayed nodes | Explicit rendered-view connection, account/chat/epoch-bound real text-node query/read/write, literal clipboard writes, separately confirmed clipboard reads, committed native page refresh and bounded target-message paging/scroll/highlight; no unattended clipboard reads, HTML, storage writes, automatic reconnect or source jQuery claim | Native Tavern Helper display transport |
| Groups | Descriptor CRUD/member selection, attached chats/create/delete, raw/display pages, edits/deletes/swipes, per-chat sampling, member-specific preview and advertised generation kinds | `scripts/group-chats.js` |
| Generation | Read-only previews, normal/regenerate/continue/quiet where advertised, periodic snapshot observation, cancellation, backend usage, scoped history, caller-key recovery/abandonment and exact-sequence acknowledgement | `script.js`, `scripts/openai.js` |
| Provider | Settings, write-only key presence/write/delete, model IDs through V1 only; no external metadata catalog or direct provider request | `scripts/openai.js`, `scripts/secrets.js` |
| Extensions | Inventory/runtime diagnostics, scoped settings and explicitly loaded isolated extension interfaces | `scripts/extensions.js` |
| Plugin management | Operator-enabled Git install, upgrade, remove and selected bulk actions for local extensions and trusted server plugins; revision/trust checks and per-item results, no arbitrary routes or hot loading | Dedicated privileged V1 package-management contract |

Native **Import scripts** assigns fresh IDs to every imported script/folder and
folder child, disables the top-level imported entries, and retains child enablement.
Multiple files can be selected together. Valid files append in selection order;
invalid JSON/UTF-8/tree files and files over 7 MiB report filenames without dropping
valid siblings. An entirely rejected selection leaves the draft unchanged.
Repeated imports are separate copies, not replacement or execution. Legacy top-level
`buttons` files convert to the current button structure. Imports enter only the
current inspected draft; saving is explicit and still revision-checked. The
**Import full data JSON** path remains a whole-document draft replacement and
preserves supplied IDs and enablement for backup/restore.

Script content, information and data have separate expanded editors. Edits stay
inside the dialog until confirmation; Cancel and Escape leave the original draft
unchanged. Data requires a JSON object, including when repairing an invalid inline
draft. Confirmation updates only the inspected draft; Save changes is still the
separate revision-checked persistence action and editing does not run scripts.

The **Built-in script library** retains the source catalog's 15 examples and seven
categories. Reading notes or adding a script explicitly contacts the external
jsDelivr CDN without account credentials (1 MiB UTF-8, 10-second bound). Merely
opening the catalog makes no request. Imports create fresh, disabled drafts in
the inspected library; remote code is neither fetched nor executed. Save changes
is separate. Network failures retain the original draft; closing cancels pending
notes. DOM-dependent examples require the approved browser runtime, not native VM
DOM emulation. Notes are displayed as literal text in the native client.

The Tavern Helper page has a separate **QuickReply account configuration** editor.
It edits enablement/presentation flags and ordered global/character set links,
including duplicates, against a QuickReply-only revision. Loading and saving do
not execute replies or authorize automation. Chat-local links are unchanged.
Failed saves retain the JSON draft; conflicts and uncertain outcomes require an
explicit reload. The editor never displays provider settings, vault keys or
unrecognized stored fields, which the server preserves.

QuickReply startup controls also review seven optional native automatic-event
buckets, all off by default. Approval binds exact code/order and the runtime's
selected context. Selected events remain listening until explicitly stopped or
the runtime context changes; changing a checkbox clears code confirmation.
Startup-only approval still completes after one batch. Duplicate admissions and
lost responses never replay a batch. Plain sends still require independent
exact-message confirmation. Native event handling does not install the upstream
QuickReply browser UI or infer rendered events from stored transcript writes.
Successful locally admitted normal/regenerate/continue generations report their
affected visible rendered rows only after the DOM commit, bound to the runtime
execution and conversation captured before admission. Initial history, raw view,
paging/reload, recovery, quiet and failed generations do not emit these events.
Duplicate event IDs never dispatch again. Native atomic transcript publication
delays the user-render callback until provider completion; it is not upstream's
pre-provider user-render phase.


Advanced JSON editors preserve original fields instead of reconstructing partial
documents. Settings envelopes/revisions are not editable. A failed write keeps
its draft; no mutation is automatically retried. A different resource name
creates a copy and never inherits the source file's revision. Persona saves use
the inspected persona catalog revision and preserve unknown descriptors on the
server. Reconnecting invalidates old editor clients.

When advertised by the server, every character/group message row offers
**Message variables** for that message's currently selected reply. The editor
shows the exact stored-row server index and returned `swipeId`, separately from
chat-local variables. It never edits message text or selects another reply.
Saving validates the active native runtime's message-variable schema first.
Any transcript change, reply switch or group-context change can cause a revision
conflict; reload explicitly to inspect the current reply. Failed validation or
saves keep the JSON draft and never retry automatically. Unsaved drafts are
guarded when changing rows, tabs or chats, and generation work makes the editor
read-only.

With `resources.personaContext`, entering a character/group chat reads the
Persona decision without changing settings or history. Apply the proposed
binding explicitly; multiple connected Personas require a choice (or None to
use the default/current fallback). Selection, cleanup and configured auto-lock
share a combined scoped revision. Applying blocks conflicting chat actions and
reloads the transcript without clearing its draft. Failed/ambiguous activation
is never retried automatically: inspect and explicitly reload the context. A
successful choice without auto-lock is remembered only for the current view,
not persisted as a lease. Locale changes do not resolve or apply again.

Generation caller metadata is stored before the POST, scoped by origin, account,
target kind and chat. It contains IDs only, not prompts, transcript text or
credentials. A lost response is recovered by GET-by-client, never by POSTing
again. The recovery panel can permanently abandon a not-found key; unknown
outcomes require inspection, stopped local observation, a drained backend worker
and exact sequence acknowledgement. Shared group chats retain the original group
identity. Corrupt scoped pending metadata blocks new admissions.
Legacy unscoped caller records also block new admissions: look up the caller on
its original server from Generation recovery, verify the returned target, then
explicitly migrate that identity into the current scope. No payload is replayed.

## Plugin management

The **Plugin management** navigation entry appears only when the backend advertises
`resources.packageManagement`. The server operator must explicitly set
`enablePluginManagement: true` in their backend configuration; the default is false.
For `pnpm --dir client dev` and `pnpm start`, this is `data/config.yaml`
(or `<SILLYTAVERN_DATA_ROOT>/config.yaml` when that environment variable is set),
not the repository-root `config.yaml`.
The legacy `enablePackageManagement` key is used only when the new key is absent.
Restart the backend after changing config, then reconnect the client to refresh capabilities.
This is a privileged package-file API, not an extension bridge or arbitrary plugin
route. Both extension and server-plugin rows are identified by kind and folder
name, so identical names in different scopes remain distinct.

Install from a trusted HTTPS Git repository with a safe folder name. Review the
exact target and confirm trust before installing/upgrading; removal requires a
separate exact-target confirmation. New extensions start disabled. Installation
does not run dependency scripts, install packages, authorize extension execution,
or hot-load server code. Server plugins can execute with backend permissions after
a restart when server-plugin execution is enabled: install only code you trust.
Existing unmanaged installations may be inventory-only and explain why.

Select individual rows or all visible manageable rows for bulk upgrade/remove
(up to 32 per action). Filtering does not silently clear hidden selections; the
selection count and review list show the full set. Bulk results report each item
independently; successful items are not rolled back when another fails. Settings
are retained on removal. Restart the backend when the result requires it; this
page does not restart the server.

Management writes use a bounded 120-second client timeout to accommodate Git
preparation. A timeout, conflict or lost response never causes mutation replay:
further writes are blocked until an explicit inventory reload. Inspect backend
state before deciding whether to submit another action. A failed install keeps
its form draft, and navigating away from a draft or running operation warns first.
No real repository is installed by client tests; browser workflows use V1 fixtures.

## Source browser script execution

The Tavern Helper runtime selector includes `browser` alongside `native` and
`legacy`. Browser mode alone does not execute code. Inspect the exact package
and scripts, approve their plan and declared `requiredCapabilities`, then start
once. The client persists only the admission caller key, never a bearer or
executable document. A lost start reply requires caller inspection/permanent
abandonment, not replay. Other interfaces cannot claim the old realm was stopped.

Inspection always requires dom/network. The installed source package also needs
explicit data approval for its account-backed startup modules; lightweight
DOM-only entries can omit data. Required permissions are displayed before
approval and are never added automatically. Managed generation remains a separate
optional approval.

DOM approval includes the selected chat's latest 500 committed rows and the
extension's initial redacted settings, including script variables. Disabling
data blocks additional native bridge access, not that initial snapshot.
Inspect the rendered chat HTML as well as saved scripts: the source renderer can
execute message code blocks. The approved plan binds the transcript revision
and the exact rendered snapshot. Changed messages or display rules require
fresh inspection and approval before another realm can be admitted.
The `browser-v18` account-data approval names raw character, preset and Worldbook
imports and create-only raw JSONL imports for an explicitly selected character.
Raw character imports can replace cards, extract embedded sprites, refresh a
pristine current nongroup greeting and save a source-gated embedded Worldbook.
Raw preset imports save native JSON then select it through the guarded lifecycle.
These ordered effects may leave partial changes after interruption: inspect
saved state, never automatically retry. Earlier approvals, including v13, need
review. Imports retain native validation and permanent receipts; actual
publication destroys the old realm before successful source continuation,
including under live-chat. Neither file nor provider permission is inferred.
Raw global Regex imports additionally use `regex.import-raw`: synchronous `true`
accepts a local draft, and same-turn imports publish as one revision-bound batch.
A later bridge call first drains that batch. Native publication retires the realm
before unmanaged refresh; character/preset Regex permissions are unchanged.
The `browser-v18` data approval also names replacing global, character or preset
Regex rules. Source getters stay synchronous; managed inspect/replace revisions
fence asynchronous updaters. Rule writes preserve execution grants and private
native settings, retire the realm and require review, even under live-chat.
Multiple target writes are ordered rather than transactional; uncertainty is
retained without automatically rerunning the updater or publication.
The DOM snapshot also carries selected character and current/default Persona
avatar pixels with embedded metadata removed. Source thumbnail reads, initial
message-frame avatar CSS and read-only row avatars use these actual PNGs, not
authenticated legacy URLs. Initial display, source refresh and redraw expose real
name, floor, token and avatar targets; forced owned filenames resolve only while
included in the approved context. External forced images still require the existing
network policy. The source truncation query reflects the actual 500-row window.
With data approval, source-browser `printMessages` rebuilds that window from the
admitted read-only transcript using the source formatter, display overrides and
real highlighting. It restores swipe state without fade and scrolls to the bottom;
formatting, highlighting or macro-commit failure preserves the old page. It
returns `undefined` without emitting rendered events, fetching newer messages or
saving the transcript. This is separate from the native Extensions-panel redraw
described below and does not provide media-load scrolling or the full SPA template.
The installed renderer's DOM-recovery observers can recreate message iframes and
run approved message code again after a successful redraw; this is not a replay
of an existing native generation admission.
Source-browser `clearChat()` clears only its displayed chat and character zoom
avatars, replaces the local extension prompt registry with updated live bindings,
and invalidates any pending redraw. Explicit `printMessages()` can then restore
the admitted snapshot. Truthy `clearData` rejects before changes: this does not
delete transcript rows, clear independent managed `injectPrompts` registrations,
persist itemized prompts or implement the upstream editor lifecycle.

The host uses real browser DOM and source child frames with a named native
data/settings bridge. It destroys its entire realm before acknowledging stop,
on selection change/unmount, or after startup/lease failure. An expired or
restarted owner is still an unresolved barrier until actual destruction is
confirmed. Outbound browser networking requires explicit consent, off by default:
arbitrary browser DOM/JavaScript is not a network firewall and may send permitted
account data to external services. Such requests are not credential-injected or
journaled native provider calls. The separate managed-generation approval is
also off by default, requires data approval, and permits billable native
Chat Completions/custom requests without exposing the saved connection key.
Source generate/generateRaw, requested-event changes, per-request filters,
stream callbacks and synchronous stop IDs use the journaled no-replay bridge.
Helper `generate`/`generateRaw` keep the invoking runtime's ownership through
awaited callbacks for active/named presets and raw plans. The sequence is
requested → `GENERATION_AFTER_COMMANDS('normal', {}, false)` → prompt-ready →
after-data → started → settings-ready → existing completion events.
After-commands follows input macro/regex preprocessing, before World Info/card/
prompt assembly; acknowledged variable edits affect later assembly. Prompt-ready
chat edits reach after-data, and after-data prompt edits reach the provider.
Preexisting tool history stays verbatim: tool-containing prompt acknowledgements
are observational and exactly unchanged, not permission to rewrite tool history
or execute tools. Awaited Helper events are not duplicated to unrelated native
runtimes; lifecycle ownership is not a caller-settable field.
Polling/chunking observes one admitted invocation; lost replies never justify
resubmission. Cancellation/disposal and external terminal observations interrupt
suspended callbacks and preserve already completed results. Persistent browser
prompts share the native registry and its ordinary HTTP consumers through durable
serial writes, collection watermarks and cancellable browser filters. A committed
chat change still invalidates the approved browser snapshot. Full ordinary group
generation, provider media/audio and persistent browser storage remain incomplete;
source iframe-local media and the explicitly connected native client player are
separate bounded paths. Transient attached-group Helper calls do not establish
full API parity. See
`docs/api/v1/reference/tavern-helper.md` for the protocol.

The source-browser bridge does not implement grantable clipboard or persistent
browser storage capabilities. This does not remove the separate native displayed-
node transport's explicit literal clipboard-write operation. Browser permission
or local source API availability is not a native clipboard/storage grant.

Browser `Message.getImageTokenCost` and `Message.compressImage` operate locally:
the former estimates source tile cost, the latter uses the safe source-settings
snapshot and local canvas JPEG conversion. `utils.createThumbnail` also supports
local data/raw-base64 images and explicit output formats. These two methods do
not fetch remote images, mutate messages or add a native image-processing grant.

Browser `Message.addImage`, `addVideo` and `addAudio` separately assemble local
caller-owned message parts and source token estimates. Remote inputs use the
already network-gated browser fetch, not provider credentials or a new grant;
failed loads are skipped without retry. Local data/blob duration utilities decode
metadata without playback and reject remote URLs. These methods do not publish
chat rows, start generation or enable unsupported managed video/audio dispatch.

Browser-v43 source Helper audio is separately opt-in: `audio` is off by default
and requires `data`. Initialization reads `audio.snapshot` only and does not start
playback. Settings/playlist edits carry native revisions; playlist writes bind the
approved owner and selected character/group chat, return `requiresReview:true`
and retire the realm. Commands require the matching **Script audio** player to
be connected explicitly and await its real acknowledgement. Source `audioImport`
sends all ordered new tracks in one `importTracks` batch: the bridge filters
duplicates/already-listed URLs, appends all remaining entries in one revisioned
write, then plays the first. A play that changes playlist metadata returns
`requiresReview:true` and retires the realm; duplicate request IDs/player
receipts never reissue playback. Granting browser audio never clicks **Connect
player**, reconnects a lost lease, enables provider audio input/output,
TTS/transcription or controls the iframe's local media nodes.

Browser `tryParseStreamingError` provides source toasts, moderation notices and
the bundled quota popup; `quiet` suppresses them. It neither consumes a response
nor throws for an error payload, matching the source. Callers still own HTTP and
stream completion checks; managed generation validation remains independent.

Source-browser preset selection and writes use the same explicit owner boundary.
Await `loadPreset(name)`; unlike the source's synchronous signature, this bridge
returns `Promise<boolean>`. Missing names return `false` without consuming approval.
Successful selection or mutation destroys the old realm for fresh review; it
does not run replacement scripts or fabricate after-change events in that realm.

The focused Chrome workflow can run the installed JS-Slash-Runner package rather
than its default instrumented entry. After building the backend and client, run
from the repository root (set `CHROME_BIN` if Chrome is not auto-detected):

```sh
CLIENT_BROWSER_TEST=1 JS_SLASH_RUNNER_DIR=data/default-user/extensions/JS-Slash-Runner NODE_OPTIONS=--experimental-vm-modules pnpm exec jest --config tests/jest.config.json --runInBand --runTestsByPath tests/client-browser.test.js -t 'approves exact browser code'
```

This verifies source-created script and message iframes, real jQuery layout/click
handling, actual message-iframe identity and parent DOM access, opaque-origin
separation from the relay and host, native settings persistence,
destruction-before-stop, and late/lost admission recovery without replay. It is
not a complete package behavior or formatter compatibility test.

## Deliberate limits

- Snapshot polling uses the advertised polling fallback; there is no separate
  frontend SSE event cursor implementation.
- Tavern Helper has revision-checked storage, a native script/folder editor, explicit legacy migration and a runtime panel. Native scripts use events/macros, variables, chat/resource adapters, saved or isolated per-call Chat Completions generation, bounded `generateRaw` `rawPrompt` plans on normal character turns, and prompt injection. `generate` can snapshot supported prompt and sampling fields from a managed named Chat Completion preset without activating it or changing its provider connection. The panel exposes script status/reload/buttons/schemas/diagnostics and ephemeral per-script logs. Native and legacy ownership are mutually exclusive. Explicit client audio connection enables real playback and observed state through an account/selection-bound lease, at-most-once commands and actual media receipts. Script tools, provider media I/O, browser-only APIs and full slash dispatch remain unsupported. Editing helper data never executes scripts; apply the execution context by mode change or reload.
- Character message mutation lacks an atomic external expected-row/revision
  field in V1. The client checks the displayed row before dispatch and the
  backend fences admissions, but an intervening external writer can still race
  between that check and the mutation. Group mutations also send expectedMessage
  for the backend's atomic row check.
- Extension scripts run on explicit loading in a server QuickJS WASM VM with
  upstream virtual module paths. The opaque client iframe runs only the trusted
  DOM projection, input events and browser measurement bridge. Before vendor libraries or extension modules run,
  the server VM installs isolated in-memory `localStorage` and `sessionStorage`
  adapters, including string coercion, key enumeration and property access. Each
  has a 1 MiB UTF-16 key/value budget and a 4096-key limit; exceeded writes throw
  `QuotaExceededError` without changing existing values. These stores are separate
  and belong only to that frame: reload/close clears them, they cannot read the
  parent's storage, and they do not emit cross-frame storage events. Explicit
  same-frame `StorageEvent` construction accepts these adapters for VueUse-backed
  dialogs while retaining native event fields and rejecting foreign adapters.
  The reviewed opaque document provides the source extension-tools menu and mobile
  dialog mount targets; these remain inside the frame, not in the native parent.
  Persistent settings must use the revision-checked extension settings API. IndexedDB and
  other browser persistence are not emulated. The runtime provides scoped settings saves,
  templates, frame-local ordered events with late ready listeners, common utility
  functions, local image helpers, i18n, jQuery/Handlebars/DOMPurify/lodash/Moment,
  and Highlight.js with all installed languages. The highlighter is loaded before
  extension modules and shared as global `hljs` and the `/lib.js` named/default
  `hljs` export, without CDN requests. Language registration is frame-local.
  The runtime also provides
  dialogs with custom buttons/inputs and lifecycle callbacks, Prompt collections,
  slash command descriptors/alias registration and byte-stream SSE decoding.
  `tokenizers.js` retains synchronous UTF-8 byte estimates and `guesstimate`
  (`Math.ceil(UTF8 byte length / 3.35)`), also used for legacy/no-data async calls.
  Data-approved browser `getTokenCountAsync` uses the native `tokens.count`
  bridge and offline model tokenizer, including source content-message overhead.
  Optional padding is ignored except when equal to configured `token_padding`
  (default 64), which selects byte estimation plus padding. Inputs are bounded
  to 1 MiB UTF-8; failures reject without falling back. No provider dispatch or
  provider-reported usage is implied.
  The actual installed Prompt Viewer reaches ordinary source `Generate('normal')`
  and stops inside final settings before any provider request or transcript write.
  Other ordinary character normal/regenerate/continue/swipe calls pause for a separate
  trusted-parent, per-request charge confirmation. The parent alone receives the
  expiring token and saves generation recovery before authorizing; code-plan or
  network approval is never message consent. Source cancellation can still win.
  Without `live-chat`, transcript commits destroy the realm for fresh review.
  Live chat also lets `/reasoning-set` render edited reasoning without a new
  per-message review. A verified save updates the current row before continuing;
  changing the reasoning template still requires review.
  `/hide` and `/unhide` and the row buttons can also update prompt visibility
  in place after live-chat approval. Without it, changes require fresh review.
  Use `/messages` (`/message`), `/message-name` and `/message-role` to read the
  selected conversation. Name and role changes continue in the same script
  only with live chat enabled; other saved changes need fresh review.
  Use `/cut` for a range, `/del 2` for the last two messages, or `/delname` for
  an exact sender. These delete without confirmation. Plain `/del` instead
  opens selection mode: choose the first message, then **Delete** or **Cancel**.
  Associated tool rows are included by default for assistant cuts.
  `/persona-sync` (alias `/sync`) updates selected user names and avatars without
  prompting by default. Use `/sync quiet=false from=Guest 1-5` to confirm first.
  Live chat reloads before the next command, even if no name matched.
  Account data allows scripts to create, copy, edit and delete Personas and their
  avatars. /persona-delete silent=true skips the individual confirmation.
  With account data, /persona-set selects a registered Persona by name or ID.
  Use /name mode=temp for a display alias that leaves the Persona unchanged.
  With account data, /persona-lock changes chat, character/group or default
  locks on a registered Persona. Use toggle to invert a lock. For default
  locks both on and off toggle the marker, as in the source.
  With account data and explicit `live-chat`, `/send`, `/sendas`, `/sys`, `/nar`
  and `/comment` can render saved messages and continue script callbacks without
  enabling file changes, generation or automatic Persona selection. With separate
  file approval, `/lg` lists images and videos and `/sg` opens the current gallery.
  Selecting a preview enlarges it without changing the chat. With the same
  file approval, `/send` uploads pending text and media to the user row before
  message events. Wait for upload to finish: resetting the picker or selecting
  more files during upload cancels that send. Ordinary generation accepts text only. Check
  account files before retrying a cancelled or failed upload. `/sysname`
  updates the narrator name without a redraw. `/reroll-pick` changes the seed for
  subsequent experimental `{{pick}}` macros. `/sysgen` still needs managed generation.
  Live chat also allows `/addswipe`, `/delswipe` and `/swipe` to update the last
  message and continue callbacks. Switching branches can execute their HTML.
  List and message commands can append a generic system row for `chat-html` and
  `chat-text`. With live chat the row renders immediately, without send events.
  The original message and its optional return save separately; cancellation
  or failure of the second write does not undo the first.
  Removing account-data approval clears live chat.
  Explicit `browser-v19` live-chat approval also permits verified ordinary character
  normal/regenerate/continue/swipe commits to publish their exact saved suffix and
  frozen metadata before post-commit source callbacks; later generations can use
  that same realm, still requiring fresh parent confirmation for every request.
  Failed or cancelled drafts restore the old DOM without saving rows. A failed
  post-save callback preserves the committed result and never replays it.
  Ordinary group turns sample tools per eligible speaker and follow-up. A stealth
  action stops that turn, not the next member. Without live chat the saved
  intermediate response requires review before any action.
  Non-dry ordinary group generation and other non-inert options remain incomplete.
  Explicit source Persona selection uses `personas.select.start {id,expectedRevision}`
  with `expectedRevision` taken directly from `personas.read.revision`, then
  `personas.select.poll`, `personas.select.ack` and `personas.select.cancel`.
  It requires account-data approval, not `persona-auto`, and allows no-chat
  selection without inferring a conversation (`chat` is omitted from the result).
  Durable pending/terminal observations never replay a selection or its hooks.
  Both explicit and automatic selection await observation-only `character_edited`
  and bounded group first-message `{input,output,character?}` acknowledgements.
  The invocation-local character retains opaque fields, `first_mes` and `data`,
  with validated mutable name/avatar; avatar must be from the pre-hook reviewed
  catalog or `none`. Repeated members share local edits, never card-file writes.
  Invalid acknowledgements leave the callback pending. Both lifecycles share eight
  invocation slots, serial hooks bounded to 64 per invocation and 30-second expiration.
  Optional `browser-v20` automatic source Persona selection is off by default and
  requires separate `persona-auto` and account-data approval. It handles missing
  avatars, connected Persona choices in the actual source Popup, automatic chat
  locks and pristine greetings. It never changes read-only native navigation.
  Explicit and automatic group reload stay on the approved attachment even when
  the descriptor names another chat. Historical, tainted, headerless and header-only
  transcripts are preserved, not reconstructed as fake fresh chats. Group-hook macro
  reads see staged variables with durable CAS revisions; saves persist only the
  hook's changed keys and return the visible staged map. Independently approved live
  chat may continue canonical greeting rendering without fresh review; automatic
  selection still requires `persona-auto`. Native greeting state publishes before
  post-publication callbacks. Each group row separately awaits receive before DOM
  insertion and rendered after insertion, before proceeding to the next row.
  Without live publication permission, changed greeting HTML retires the realm.
  No provider/file approval is implied, and stale, cancelled or uncertain decisions
  are never automatically replayed.
  `openai.js` also exposes source `Message.getImageTokenCost(image, quality)`:
  low quality returns the class's base cost without decoding, auto uses it for
  images no larger than 512×512, and other images use the source's successive
  shortest-side scaling and tile estimate. Decoding accepts only local data/blob
  images; failures reject without changing message content or token totals.
  This estimate neither enables media dispatch nor reports provider usage.
  `utils.js` sanitizes filenames locally with upstream filename rules and a
  255-byte UTF-8 limit, and extracts character filenames when `manualAvatarKey`
  is supplied. Character-catalog lookup remains unbound. Its Font Awesome picker
  accepts explicit lists of alias arrays (up to 4096 icons, 32 aliases per icon,
  128 characters per alias), filters aliases and returns the selected primary
  name, an empty string for No Icon, or null on cancellation. The approved
  browser and the native display both offer `/pick-icon` with the packaged
  Font Awesome catalog. Native search covers all aliases across pages; only
  the primary class is returned. Source browser `utils.download` instead requires the independent,
  default-off `downloads` approval; account `files` writes do not grant device
  downloads. The browser may still block delivery. Native/server execution has
  no device-download fallback.
  With the native display connected, `/panels` toggles the workspace toolbar;
  Show toolbar or disconnect restores it. `/chat-manager` refreshes and focuses
  the current chat in the list, leaving selection and the draft unchanged.
  Native action loaders show a stack of progress notices. Stop invokes the
  script's stop handler, not its hide handler. A blocking loader pauses only
  transcript interactions; disconnect and generation decisions stay available.
  Changing the displayed page clears those loaders.
  A data-approved browser script uses its own loader stack instead. Its modal
  blocks only that browser realm. Stop uses the script's callback or the
  browser generation controller; it never targets a native generation.
  `/reasoning-expand`, `/reasoning-collapse` and `/reasoning-toggle` act on
  Display reasoning only, never Stored reasoning. Use a message ID or a range
  such as `0-5`. The default is the last message; no older pages are loaded.
  `/pm-render` refreshes saved prompt order in place, including a normal preview
  without the draft unless `refresh=false`. The preview reports message count,
  not tokens. The standalone editor and the user's own preview are untouched.
  With the display connected, `builtin.addOneMessage` can insert temporary rows
  or replace displayed message bodies. Disconnecting removes these projections.
  They do not edit stored messages, create reply alternatives or trigger generation.
  Native Helper scripts can refresh the conversation's World Info editor or
  open an existing book. Unsaved edits block script refreshes and survive
  display disconnect. Save checks the book revision. Close book discards a
  draft only after confirmation. The World book tab manages bindings separately.
  `/script.js` also exports prompt type/role and system-message constants,
  case-sensitive role lookup, shared occurrence/parity helpers and memoized lazy
  fields. Avatar constants are upstream identifiers, not served asset URLs.
  Its `user_avatar` re-export follows Persona selections before `PERSONA_CHANGED`
  listeners run; `main_api` and `getContext().mainApi` share the captured API kind.
  `name1` and `getContext().name1` use the Persona catalog's revision-bound
  `username`, independently of its selected descriptor name or account identity.
  Successful native Persona reads/selections update the live name binding before
  listeners run; failed or stale responses cannot publish a new name. The parent
  rejects missing/non-string names or names over 65536 UTF-16 code units.
  `name2` and `getContext().name2` use the selected card name, or the source's idle
  group name (`''`) / initial no-selection name (`SillyTavern System`). This is
  frame selection state, not native group-generation speaker tracking. Card names
  remain fixed until extension reload. Generation activity and the prompt
  injection registry remain unbound.
  `is_send_press` is a live read-only export of the selected character
  conversation's native submission and observed worker activity. `isGenerating()`
  (also in context) includes group-batch activity; per-member group phases are
  not inferred. Frames receive an initial state before module execution and live
  parent updates. A terminal worker remains active until drained; a drained
  unknown outcome remains subject to recovery controls without appearing active.
  Newer sequence observations override stale history. Preview and send-button
  locks do not change these values. Settings-only hosts begin idle, and this is
  not a process-wide or cross-tab activity query. No synthetic lifecycle events,
  generation/cancellation authorization or extra provider requests are added.
  `online_status` and context `onlineStatus` read a validated native
  `/provider-status` observation. They return `Valid` only after an explicit
  **Check provider connection** action in API settings successfully reads the
  saved provider's model catalog. Initial, pending, failed, expired or invalidated
  observations use `no_connection`; configured keys, unrelated model discovery
  and previous generations never imply connectivity. Checks send no generation.
  The parent polls local observations sequentially every five seconds after frame
  startup, without invoking provider checks. Binding updates precede source-style
  `ONLINE_STATUS_CHANGED` notifications; duplicate values produce no event.
  Backend read failures clear a previous connected observation. Reload, unmount,
  abort and session replacement dispose observation timers and discard pending
  replies. Checks/results are user/connection-bound and expire after five minutes;
  settings/key changes invalidate them. Status does not verify model generation.
  Importing `/script.js`, `st-context.js` or `extensions.js` initializes their
  Persona/reasoning/OpenAI dependencies once per startup, even without direct imports
  of those modules. `/script.js` and context imports also initialize a complete,
  detached native character catalog (up to 512 cards, 4 MiB per response and
  16 MiB aggregate), rechecking catalog identities/revisions before publication.
  `characters` and `getContext().characters` share the deeply frozen snapshot;
  `this_chid`/`getContext().characterId` is its selected array index, never a
  native character slug. Conversation hosts capture their selected character or
  group/chat identity; settings hosts select none. `getCurrentChatId()` and
  context `chatId` return that bound chat ID or `undefined` without a selection.
  Group hosts expose `getContext().groupId` and no selected character index.
  Only the selected character's `chat` is overridden with the actual open chat.
  No default filename, statistics or transcript is fabricated. Snapshots stay
  fixed until extension reload; changes require reload, not silent refresh.
  `chat` / `chat_metadata` and context `chat` / `chatMetadata` share a separate
  deeply frozen complete snapshot of the selected native conversation. Its
  parent-only `chat.snapshot` operation accepts `{}` and cannot be retargeted.
  Character and group snapshot GETs validate one no-follow file with strict
  UTF-8/JSONL, at most 8 MiB / 10000 messages. Failures reject without empty
  fallbacks or clipping. Metadata and raw messages come from the same read;
  the header is excluded, without adding native paging indexes. Legacy
  headerless groups supply empty metadata in memory only. Settings hosts expose
  the initial empty no-selection state and issue no transcript request.
  These snapshots stay fixed until extension reload, including after a native
  redraw. This implements read compatibility only; transcript/metadata saves
  remain guarded and raw stored reasoning/text is never macro-evaluated here.
  `/script.js` provides `getMaxContextTokens()`, `getMaxResponseTokens()` and
  `getMaxPromptTokens(overrideResponseLength)`, using the captured Chat Completion
  limits. The deprecated `getMaxContextSize` is the same function as
  `getMaxPromptTokens`, returning context minus reserved response tokens.
  Positive response overrides follow upstream behavior, including fractional
  values and unclamped negative remaining budgets. Missing limits and other APIs
  reject; no generation is dispatched and native prompt packing is unchanged.
  These local helpers do not create a native chat or character binding.
  `loadWorldInfo` reads native book data through a named parent operation backed
  by V1; it cannot mutate books or select arbitrary API paths. The parent bounds
  concurrent reads, retains authentication and discards stale session replies.
  `world-info.js` also captures the book catalog, selected books, supported scan
  settings and global/extra-character bindings with bounds and revision checks.
  Its exported arrays/objects are detached; opaque settings and unsupported
  budget controls are omitted. Entry definitions/templates and character-book
  conversion follow upstream and operate only on caller-owned data. Book writes,
  native settings, scanning and editor UI remain unavailable.
  `extensions.js` reads installed names/types (with local-over-global precedence),
  excluding manifests, settings and connection data. This does not execute or
  grant access to other extensions. `saveMetadataDebounced` rejects immediately
  without a bound chat lifecycle. Reload the frame to refresh these snapshots.
  In the separately approved Tavern Helper browser, `getUserAvatars(true)`
  initializes missing avatar entries and displays a searchable, paged list.
  Helper Persona writes stop the realm. Once the stop is confirmed the trusted
  client reads the saved list at that revision, immediately or after a one-second
  debounce. `none` skips the refresh. To run scripts again inspect the new plan.
  In ordinary extension frames,
  `personas.js` exposes the live `user_avatar`, registered Persona IDs through
  `getUserAvatars(false)` and revision-checked `setUserAvatar`, emitting the local
  `PERSONA_CHANGED` event after success. Selection is unavailable in read-only
  hosts and stops after a failed/uncertain write until reload. This catalog is a
  subset of upstream avatar files; upstream rendering/navigation, media URLs and
  greeting retriggering are unsupported. `reasoning.js` parses upstream response
  reasoning shapes using explicit overrides or four scalar settings captured at
  initialization (identifier strings are bounded to 256 characters); it does not
  enable additional provider dispatch. Persona, settings and identity replies
  are discarded if the bound session changes or aborts while awaiting the API.
  `user.js` initializes account mode/admin/handle from the authenticated session
  before extension imports. `isAdmin()` and `getCurrentUserHandle()` preserve
  upstream single-user defaults. These helpers grant no backend authority;
  malformed or older session responses fail instead of guessing privileges.
  Account UI and `currentUser` are unsupported; `setUserControls()` rejects.
  `macros.js` provides a frame-local legacy `MacrosParser` registry with value
  conversion, iteration and environment population; it never evaluates callbacks
  on registration. `getLastMessageId()` reads the complete snapshot, preserving
  upstream zero-based positions, the `exclude_swipe_in_propress` option spelling,
  unfinished-swipe skipping and caller filters. No selection/no match returns
  `null`; filter errors propagate without persistence or generation.
  Global prompt integration, the experimental registry, `evaluateMacros()` and
  `initMacros()` remain unsupported; no native generation macro is installed.
  `openai.js` exposes local text message/collection/completion models, caller-owned
  token handlers, model selection, provider constants and stream text/reasoning
  parsing. Default message counts estimate serialized JSON string length, never
  provider usage. Its read-only settings snapshot includes only source, model IDs,
  the thoughts switch and configured context/response token limits (safe integers,
  context positive and response nonnegative). Missing limits are not filled in.
  Native generation, prompt/chat setters, proxy settings,
  upstream error UI and media mutation remain unavailable. Stream parsing does
  not validate completion or authorize tools; media support checks return false.
  `preset-manager.js` reads OpenAI/Context/Instruct/System Prompt catalogs and
  active snapshots, with upstream name/value lookup, detached preset lists and
  selected-vs-file extension-field reads. Private connection/credential fields
  are excluded recursively. Loads are bounded and revision-checked, use at most
  four concurrent GETs and do not silently retry failed snapshots. Preset writes,
  selection, live UI/settings serialization and unsupported API managers remain
  unavailable. Reload the frame to observe native changes.
  `extensions/regex/engine.js` supplies the upstream constants, regex compiler/LRU
  cache, literal text replacement and placement/depth/edit/display filtering.
  Detached global/current-preset scripts and explicit scope grants are captured
  through bounded, revision-checked V1 reads; preset rules run only when granted.
  Known script fields are projected without opaque settings or connection data.
  Character rules are empty in this settings-only frame. Macro-dependent
  execution, script saves and scope changes reject explicitly; no native rules
  or transcripts are changed. Reload to observe native regex/preset edits.
  `authors-note.js` exposes metadata keys/module name, the upstream no-chat branch
  (`shouldWIAddPrompt:false`) and chat-bound injection. `initAuthorsNote` uses a
  deduplicated, authenticated WebSocket request to mount an owner-bound client
  editor for the selected chat's note, depth, frequency, position and role.
  Revision-checked chat/group APIs preserve other metadata and fence active or
  unresolved generation; replacement or retirement tears the editor down. Account
  default and per-character Author's Note UI controls remain unsupported.
  `constants.js` supplies shared debounce/injection/media/swipe
  constants. `power-user.js` exposes pure enums (including the shared Persona
  position object), with live state and stopping-string writes rejected.
  `RossAscends-mods.js` provides Bowser-based device classification and upstream
  time helpers. Bowser is packaged in the UI snapshot and exposed by `lib.js`;
  upstream navigation, observers and hotkeys are not installed.
  See `../src/headless/extension-runtime/` and
  `../src/headless/extension-host.ts` for implemented exports. The client retains
  `lib/extension-projection.ts` and the authenticated socket transport; it has no
  upstream API adapters or extension script loader.
  Backend module snapshots preserve JavaScript literal boundaries when rewriting
  single/double-quoted static imports/reexports and literal dynamic imports,
  including template literals without substitutions.
  Unknown literal dynamic host imports reject only when invoked. Unknown static
  imports and missing named exports fail visibly. Chat state, generation,
  STscript execution, model tokenizer services, host-owned templates, World Info
  scanning/mutations and preset writes are not implemented in this frame.
  Registering a slash command does not expose it in the conversation UI.
  In particular, this does not yet
  run all of Tavern Helper (JS-Slash-Runner). The reference checkout used for
  this runtime is `../STOriginal/public`, not a runtime dependency. No legacy
  frontend routes are served by the backend.

  `/script.js` also exports `cleanUpMessage` with object and legacy positional
  signatures. Its supported Chat Completion settings-frame path requires an
  explicit `stoppingStrings` array and settings that do not require unbound
  character/user-name stripping. It removes complete/partial stop suffixes,
  applies the detached authorized regex rules, and follows upstream newline,
  invisible-whitespace, end-marker, Markdown and sentence/space cleanup order.
  It rejects native chat/group context, other APIs, default generation stop
  state, required name stripping and active prompt-bias macro expansion.
  Missing settings are errors, not guessed defaults. `/script.js` imports preload
  the cleanup switches and regex snapshot within the four-operation startup
  batches. The named `script.cleanupSettings` parent operation uses only the
  existing `/settings` GET, memoizes success/failure, checks abort/session identity,
  and projects the API kind, six booleans, a prompt-bias presence flag and the
  optional context example separator. Bias and separator inputs are each bounded
  to 64 KiB UTF-8; bias text, context story templates and surrounding configuration
  never cross into the frame. There is no prompt-reasoning instance in this
  settings frame, so space trimming uses the upstream no-instance branch.
  `power-user.js` exports pure `collapseNewlines` and `fixMarkdown` helpers;
  `utils.js` exports `trimToEndSentence`. These helpers need no native state.
  `/script.js:baseChatReplace` handles literal card fields, collapsing newlines
  before removing CR characters and preserving non-string/empty inputs. Curly
  macros and legacy angle-bracket name aliases reject without a native macro
  context. `/script.js:parseMesExamples` follows upstream block splitting,
  whitespace, empty-block and heading rules using the captured context separator;
  macros in example bodies remain literal, while macro-bearing separators reject.
  OpenAI and explicit Instruct headings are supported as local formatting only.
  `/script.js:printMessages` and `getContext().printMessages` redraw the selected
  native conversation when the extension is loaded using the **Extensions**
  button inside that conversation. The parent reads the most recent 100 stored
  rows through the existing V1 paging/render resource, preserves the display
  projection setting, waits for React's exact DOM commit and scrolls to the last
  message before acknowledging completion. The call returns `undefined` and
  never transmits transcript data to the frame or writes messages. Older rows
  remain accessible through native paging; the upstream SPA DOM, media hooks,
  mutable `chat` array and configurable `chat_truncation` are not recreated.
  The settings-only host rejects this call because no conversation is bound.
  Aborts, replaced sessions, native reloads, overlapping requests and active raw
  editors reject rather than report a successful render. Composer drafts stay
  intact. These adapters still do not establish complete Tavern Helper startup.
  `saveChatConditional`, `saveMetadata` and `saveChat` are importable async
  `/script.js` functions. As in upstream, `getContext().saveChat` aliases
  `saveChatConditional`; the other save aliases retain their function identity. They currently
  reject with an explicit unbound chat persistence error: the frame has no
  complete mutable transcript snapshot or save lifecycle. No backend request
  is issued and no successful save is claimed; native paging, settings saves
  and redraws are not substitutes for transcript persistence.
  `deactivateSendButtons` and `activateSendButtons` (also in `getContext()`)
  asynchronously disable native sending/reply-alternative selection and release
  the calling frame's lock. Other sessions' locks, busy state and unresolved
  generation fences remain effective. Frame close/reload/session abort releases
  its lock. Settings-only hosts reject; these adapters do not implement upstream
  stop-button events or DOM globals, authorize generation or cancel backend work.
  Further native-dependent function imports (including `saveCharacterDebounced`,
  character/catalog/navigation operations and message DOM formatting) link as explicit guards. They fail before queuing timers, reading
  supplied options or issuing requests. No complete mutable chat/catalog or
  character-editor draft is fabricated. `substituteParams` and deprecated
  `substituteParamsExtended` support literal-only coercion/passthrough and reject
  curly or legacy name macros; option callbacks never execute on this path.
  `extractMessageBias` follows upstream's isolated Handlebars helper semantics;
  `getBiasStrings` supports only continue/impersonate bias suppression.
  `unshallowCharacter(undefined)` preserves the upstream early return; loaded
  cards and unknown indices also resolve without fetching, as upstream does for
  a fully loaded catalog. Pre-initialization explicit IDs reject. Catalog
  refresh/edit/navigation operations remain guarded. `stopGeneration` notifies only
  frame-local listeners and returns `false` (no active host-owned processor or
  controller). It never cancels native work or claims a successful stop.
- No chat import/export/search/backups, character filename rename/duplicate,
  Persona image uploads, media, slash commands, arbitrary
  plugin execution or client tool execution is exposed. These require additional
  versioned contracts/lifecycles. Selecting templates does not enable unsupported
  text-completion or Instruct modes.
- The upstream-copy port in `compat-source/v1-client/` remains separate and is
  not rewritten by this client implementation.

## Verification

```sh
pnpm --dir client build
NODE_OPTIONS=--experimental-vm-modules pnpm exec jest --config tests/jest.config.json --runInBand client-i18n.test.js client-presets.test.js client-workspace.test.js client-package-management.test.js api-v1-presets.test.js api-v1-package-management.test.js
CLIENT_BROWSER_TEST=1 NODE_OPTIONS=--experimental-vm-modules pnpm exec jest --config tests/jest.config.json --runInBand client-browser.test.js
```

The opt-in browser test uses installed headless Chrome (override with
`CHROME_BIN`) and the existing `ws` package. It starts a local production Next
server and intercepts V1 requests with explicit fixtures; it makes no billable
provider calls. Set `CLIENT_SCREENSHOT_DIR` to retain its mobile screenshot.
API suites independently verify backend behavior. Neither proves execution on an
Android device.

The browser suite also simulates Grammarly-style attributes injected into `body`
before hydration and checks the client-owned `/favicon.ico`. Set
`CLIENT_BROWSER_DEV=1` alongside `CLIENT_BROWSER_TEST=1` to run against a separate
Next development build (`.next-browser-dev`) and check development hydration
warnings. Only expected attribute differences on `body` are suppressed;
descendant hydration diagnostics remain enabled. The browser suite also loads a
module graph produced by the backend snapshotter, rather than only handwritten
virtual URLs. Build the backend with `pnpm build` before running it.

For extension loading failures, inspect the target module/frame stack before
attributing the error to browser add-ons. The frame has an opaque origin:
`location.origin` is `"null"` and cannot be passed as a `postMessage` target origin.
The extension UI bridge uses `"*"` and checks the message source and per-frame
channel. Keep the iframe sandbox intact; do not suppress extension runtime errors.

Conversation extension hosts on servers advertising `resources.clientExtensionPrompts`
provide a mutable frame-local `extension_prompts` registry, context
`extensionPrompts` alias and `setExtensionPrompt()` with upstream scalar
coercions. Direct edits and deletion are supported within limits. Before a user-initiated
Preview/Generate request is sent, the parent captures each active source,
resolves synchronous/async predicates inside its frame and forwards validated
injections to native prompt assembly. Filters execute once per capture. Errors,
timeouts, duplicate keys or replaced sessions stop submission before admission;
no automatic retry occurs. Settings-only hosts reject registry writes. Reloading
or closing the frame clears injections. No generation completion events are
synthesized; one-shot lifecycle cleanup remains incomplete. Native server
injections are not mirrored into this frame-local registry. See the API extension
reference for bounds and persistence semantics.
