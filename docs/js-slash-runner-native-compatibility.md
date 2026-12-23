# JS-Slash-Runner native compatibility inventory

## Authority

- Package: JS-Slash-Runner 4.12.2 (`data/default-user/extensions/JS-Slash-Runner/package.json`)
- Inspected source pin: `39b13a5e797303cb0fc352553988b60be1208653` (`.st-managed-package.json`)
- Public API inventory source: `src/function/index.ts` and its family modules. Native adapters and the explicitly documented source-derived runtimes are maintained in this repository; the export inventory alone is not implementation evidence.
- Supplemental Slash presentation authority: `compat-source/upstream/scripts/slash-commands/SlashCommandReturnHelper.js`, preserved from the same documented sibling upstream checkout with LF-normalized SHA-256 `fa1f733d000f9774dc7f84c5e372c9e5aca84fdb7b86c0dc90f634ff108c5b24`. It is reference-only and is not imported or served by the backend.
- Supplemental hosted-search backend authority: `../SillyTavern-upstream-release/src/endpoints/backends/chat-completions.js`, inspected with LF-normalized SHA-256 `53f429859efcfb29dd8becfebf7ff0ae49256ea795a0c81c320930fab5a407e7`. Claude model/tool ordering, Google exact exclusions/declaration ordering and OpenRouter plugin mapping are maintained manually; this sibling file is not imported or served by Headless.

This is a behavioral inventory, not a full compatibility claim. The native Headless implementation exposes revision-checked data persistence and a lifecycle-aware runtime, with source-ordered scripts, events, variables, macros, script/button management, native chat/resource adapters, saved-provider generation and prompt injection. Legacy execution remains client-owned and mutually exclusive with native mode. Browser-only exports and the unsupported contracts below are not native capabilities. Extension status and lifecycle mutation are now available only through the request-bound, managed-package adapter described below; they do not bypass package-management authorization or trust confirmation. The completion criteria and implementation handoff are maintained separately in the [port specification](js-slash-runner-port-spec.md) and [implementation plan](js-slash-runner-port-plan.md).

`browser-v194` adds source `setFloatingPrompt()` and the shared `authorsNote`,
`charAuthorsNote` and `defaultAuthorsNote` macros to approved realms. Both native
macro engines and the browser engine read raw chat metadata and account/selected
speaker notes, independent of note injection scheduling and `useChara`. Missing
chat note metadata does not inherit the account default in `authorsNote`.
Browser metadata follows the live chat; account note settings follow snapshot refresh.
Source `setFloatingPrompt()` is available to data and managed-generation approved realms. User
message intervals, numeric interval-one handling, disabled injection, account
defaults and selected-character note replacement/before/after composition feed
the existing shared prompt table. `shouldWIAddPrompt` is live across module
imports. A caller-provided source textarea/counter is honored without restoring
the upstream editor; metadata is not saved and no provider request is admitted.
Settings snapshots include only known note fields (512 character entries within
the existing 1 MiB context bound). Retired owners cannot mutate the injection.
`initAuthorsNote()` sends one owner-bound request over the authenticated extension
WebSocket to mount the client Author's Note editor for the selected character or
group chat. The editor revision-checks text, frequency, depth, position and role;
owner replacement or retirement removes it. Chat writes preserve unrelated
metadata and remain fenced during active or unresolved generation. No selection
means no chat editor, and account-default/character-specific note controls remain
outside this contract. This is not complete Tavern Helper compatibility.

Native scripts use Node's actual ES module engine, matching the source iframe's
module execution model rather than an async-function wrapper. Static imports,
exports/reexports, live bindings, dependency cycles, dynamic imports and top-level
await share the script's native helper context. Each script instance owns its
module graph; reload creates a fresh graph and removes retired subscriptions.
An enclosing Markdown code fence is removed as in the source script iframe.
Module scope is strict: top-level `this` is undefined, `var` is not a window
property, and top-level `return` or undeclared assignment fails visibly. The
isolated QuickJS browser realm also exposes realm-local `AbortController`,
`AbortSignal` and `StorageEvent` constructors on both `globalThis` and `window`;
abort reasons, one-time listeners and StorageEvent values stay inside that realm.

HTTP(S), JavaScript data-URL and live native Blob-URL dependencies require JavaScript MIME types and
reject JSON/CSS import attributes. Limits: 128 modules including the root,
2 MiB/module, 16 MiB/graph, five redirects and a 10-second whole-load deadline.
Relative dependencies resolve
against their remote parent's final URL, exposed through `import.meta.url`.
No provider key, API bearer capability or account cookie is attached. Bare
packages, Node/filesystem schemes and relative imports from an inline native
script have no browser host mapping and reject explicitly; native execution
does not restore `/scripts` or other upstream SPA assets. Scripts requiring a
browser module/DOM still need the separately approved browser runtime.
Stopping or replacing an owner aborts outstanding module loads and fences later
helper effects; startup does not hold the lifecycle lock while fetching modules
or wait for arbitrary user top-level await to finish. The ordinary companion and
standalone entries automatically bootstrap module support without launcher flags.

Native `URL` and `URLSearchParams` support URL construction and query parameters.
Real Blob object URLs can be imported or shared within the same account runtime;
an owner retains at most 128 live URLs and 16 MiB of Blob data. Explicit revocation
or script retirement removes the resource. Already evaluated modules remain
cached; uncached imports cannot read revoked or foreign-runtime URLs. URL
fragments retain separate module identities. This supplies no browser DOM or
authenticated fetch capability.

Native scripts and their imported modules also expose Node's Web data APIs:
`TextEncoder`, `TextDecoder`, `atob`, `btoa`, `structuredClone`, `DOMException`
and Web Crypto (`crypto.getRandomValues`, `crypto.randomUUID`, `crypto.subtle`).
These retain native UTF-8 streaming/fatal decoding, Base64 validation, cyclic
cloning and ArrayBuffer transfer behavior. Returned platform objects use the
host realm; this is not browser-realm prototype equivalence. `crypto` is the
Web Crypto object, not the Node crypto module. These APIs neither load provider
credentials nor authorize network, browser storage or DOM operations.

The source predefine globals `YAML` and `showdown` are the actual installed
library objects in native scripts, alongside Lodash and Zod. YAML document/AST
editing, anchors, serialization and parse diagnostics retain library behavior;
Showdown converters accept caller options and extensions. Converter output is
plain script data, not sanitized native display HTML, source message formatting
or permission to mount DOM. Native rendered transcripts retain their independent
fixed `native-safe-showdown-v1` policy.

Native text-variable editors validate before saving against the current native
runtime's original registered Zod schema, including refinements not represented
in its displayed JSON Schema. This applies to Helper global/preset/character
variables, the separate global-variable page, conversation-local variables and
the selected reply's per-message variables. Message edits bind the full inspected
transcript revision and current swipe, preserving other replies and rows; group
headerless transcripts keep their original index layout.
Invalid documents remain drafts with path diagnostics; successful validation
preserves the original input rather than applying coercions, defaults or
transforms. Validation is scoped to the inspected execution and selected target,
is not persistence or authorization, and does not impose schemas on script API
writes. The most recent live registration for a scope wins; disposing its owner
removes that registration without restoring a superseded schema.

The native script manager confirms script data and button inclusion before device
export. Individual scripts default to including each nonempty field; folder
children start from their own saved export flags. Cancel and Escape download
nothing. Confirmed options apply only to the downloaded JSON, not the saved
settings or current editor draft. Scripts without data/buttons and empty folders
export directly. Invalid object-field drafts block script export until repaired.
Script and folder names must be nonempty, including unselected folder children;
changing selection or enablement does not bypass save/export validation. Whitespace
names remain valid, matching the source form's nonempty-string rule.
The native manager also reorders root scripts/folders and folder children with
Move up/Move down, and moves scripts into, between or out of folders. These are
draft-only operations until Save changes; IDs, enablement and opaque fields stay
unchanged. Folders cannot be nested. The source drag-and-drop interface is not
provided by this native editor.
The native editor's Transfer to another scope action copies saved scripts or moves
saved scripts/folders between global, named Chat Completion preset and character
libraries. Save or discard drafts first. Inspect the destination, then confirm;
both complete library revisions are checked again before publication. Copies get
a fresh disabled identity; moves retain all identities and enabled states. Cancel
before confirmation writes nothing. After success or a failed/uncertain write,
reload both libraries explicitly and review changed executable code; the client
never automatically retries a transfer. Partial preset publication needs inspection
of both active settings and the named file.
Native Import scripts accepts multiple files in one selection. Valid script,
folder and legacy-button files append in selection order in one draft update;
invalid JSON, UTF-8, tree structure or files over 7 MiB report their filenames
without discarding valid siblings. An entirely rejected selection leaves the
draft unchanged. Repeated selection creates independent disabled root identities;
folder children retain their enabled states with fresh IDs. Nothing persists or
runs before Save changes. Cancelling the existing-draft confirmation, leaving the
panel or replacing its inspected scope discards pending file results.
Native expanded content, information and data editors use detached text drafts,
matching the source MaximizeEditor confirmation boundary. Cancel or Escape discards
the dialog only. Data uses the native JSON text editor and must be an object before
confirmation; invalid inline text stays editable without losing the last valid
script data. Confirming changes only that field in the inspected library draft;
persistence still requires Save changes and never executes imported/edited code.
The native built-in catalog exposes all 15 source examples in seven categories.
Reading notes/importing is an explicit credential-free CDN request, bounded to
1 MiB UTF-8 and ten seconds; opening the dialog is offline. Notes remain literal
text. As in source, an HTTP error becomes the script information error text;
network/decoding/size failures do not append a script. Each import receives a fresh
UUID and disabled state in the inspected library, with the source remote import
statement, empty data and enabled empty buttons. Repeated imports remain separate.
Closing/unmounting aborts pending reads and cannot publish late imports. Saving
remains explicit and revision-checked; browser-dependent examples do not thereby
become executable inside the native VM.
Copy script in this scope appends an independent root script with a fresh UUID
and disabled state, including when copied from a folder; content, data, buttons,
export flags and opaque fields are preserved. Copying does not execute a script
or save until the existing revision-checked save action is used.
Button rows support the same draft-only up/down ordering, retaining duplicate
names, visibility and opaque fields; the resulting saved order is the execution
button order. First/last controls are disabled instead of wrapping.

The native conversation composer exposes the selected running runtime's visible script buttons, preserving their order, literal names and pointer focus behavior. Clicks use the inspected execution/script instance plus exact character/group conversation; stale or mismatched owners reject without automatic replay. Runtime status observation never starts scripts or switches the selected context. This native button strip does not claim the source Vue button-bar destination or approved-browser script button UI.

The approved browser also runs the installed package's actual Vue script-button
strip. The focused Chrome workflow `clicks actual source Vue script buttons with
literal labels, preserved composer focus and per-script event isolation` exercises
source tree order, hidden/disabled exclusion, literal labels and real pointer
clicks. Equal button names in different script instances dispatch only to the
matching instance, once; pointer-down prevention retains the unsent source
composer draft and focus. `browser-v73` supplies the isolated document's source
theme tokens and base control/button primitives in a lower-priority CSS layer;
package and caller styles remain authoritative, without serving upstream CSS or
SPA routes. `browser-v75` also hash-pins and adapts the inspected 4.12.2 destination
function so a script strip cannot become its own combined Teleport target.
The actual-source Chrome workflow covers ordinary/combined transitions and
caller-owned bar/combined-target replacement, retaining Vue nodes, event ownership
and the unsent draft without restarting scripts or importing account QuickReply
settings. Unknown compiled destination bodies fail inspection; installed package
files are unchanged. The complete script editor and account QuickReply UI remain open.

The actual-source global script editor additionally covers cancelling a detached
edit, confirming name/code/notes/button edits, persisted storage, fresh code review
and explicit enabling of the edited script. Global name/content/info or membership
changes return a durable `requiresReview` settings receipt and retire the realm;
exact duplicates only observe the receipt. Malformed source replacements reject
before publication. Button/data-only edits retain their reviewed code identity.
The same real source workflow covers empty-folder creation and cancellation,
offline icon selection, literal names, renaming and cancelled/confirmed deletion.
These metadata-only changes preserve the owner, running script and provider
settings. Packaged glyphs load before source controls mount; the lower-priority
shell includes the upstream icon-button sizing primitive. Real Chrome file-chooser
and completed-download receipts additionally cover global script JSON round trips,
legacy top-level `buttons` conversion, and empty/populated folder import/export.
Imports assign fresh script/folder IDs and disable the top-level item; enabled
children retain their flags inside a disabled folder. New executable identities
retire the realm and require fresh review; empty-folder imports retain its owner.
Script and per-child folder export options exclude variables/buttons from the
download without mutating saved settings. Empty folder children retain their
stored per-field export flags, matching the source exporter when a field has no
content to offer. Export cancellation produces no file.
Downloads require their independent device-download approval and never write the account file directory.
Cross-library transfer behavior is scoped and documented below; complete
script-editor parity remains unverified. The batch/error workflow below covers
the inspected importer.

`browser-v76` connects the inspected source character-script editor to a selected-
character, Helper-only transaction. Real source cancellation leaves the card
unchanged; confirmation saves edited code/notes/buttons, retires the realm and
requires fresh review. Character script enable changes also require fresh review;
only the newly approved code runs after restart. Raw card schema, opaque fields,
other extensions, PNG ancillary chunks and provider settings remain intact.
The exact 4.12.2 writer is hash-pinned in the served bundle; installed files are
unchanged and no legacy character-edit HTTP route is served. The bridge accepts
only the reviewed selected avatar and validated Helper settings, uses whole-plan,
owner, card revision and generation fences, and journals observation-only duplicate
receipts. This is not a general character-field writer.

`browser-v77` also routes the hash-pinned source preset-script writer through the
existing revision-checked preset extension transaction. Real source cancellation
does not save; confirmation and enabling require a new reviewed realm before the
edited script runs. Only `extensions.tavern_helper` changes in active settings and
the named file; their separate sampling/provider values, opaque fields and private
leaves remain intact. Failed partial publication stays unknown without replay.
The synchronous source watcher edits a detached realm-local extension draft,
not account state. Ordinary settings saves do not persist that draft; provider,
sampling and prompt snapshots remain read-only.
Real source file choosers and completed device downloads also cover script JSON,
legacy top-level buttons and empty/populated script-folder round trips in the
selected-character and selected-preset libraries. Folder create/cancel, icon choice,
rename and confirmed/cancelled deletion use those same scoped transactions.
Every scoped save, including empty folders, requires fresh review; global
metadata-only saves retain their existing code identity. Imported top-level items
stay disabled with fresh IDs. Unrelated card, active and named-file fields remain
intact, and imports never spill into the global library. This is source script
management, not full character/preset import/export.

`browser-v78` collects a complete source file selection before one library append.
This prevents the first character-settings save from retiring the realm before
later files persist. Valid script/folder files publish in selection order with
fresh disabled top-level identities; invalid JSON/schema files retain source error
toasts and are skipped. Entirely rejected batches leave storage and the owner
unchanged. The exact 4.12.2 importer is hash-pinned; installed files are unchanged.

Real Chrome pointer gestures additionally verify root ordering, folder-child
ordering and moving scripts into and out of a folder within each global,
selected-character and selected-preset library. Every script and ID survives with
its data/buttons, while unrelated card, active/named-preset and provider fields
remain intact. Reordering the flattened script sequence requires fresh review;
regrouping disabled global scripts without changing that sequence retains its
owner. All scoped publications require fresh review. Disabled scripts do not run,
and these gestures create neither account files nor generation admissions.

`browser-v79` routes the inspected source root/folder Move and Copy handlers
through one serialized native transfer. Move preserves the script ID and removes
the source; Copy allocates a fresh disabled ID and leaves the source unchanged.
Success retires the old realm and requires fresh review. Source and target
documents remain independently revisioned; incomplete publication is reported as
unknown for inspection, never silently replayed. Real Chrome menus verify root
script moves and copies and folder-child moves and copies from selected-character
and selected-preset libraries to the global library. Reverse root-script moves
and copies from the global library to either selected library, and direct
root-script moves and copies between selected-character and selected-preset
libraries, preserve existing destination scripts and unrelated character,
active/named-preset and provider fields. Direct scoped transfers leave the global
library unchanged. Folder-child workflows preserve folder siblings and unrelated root
scripts; copies receive fresh disabled IDs, while moves retain their IDs. Every
successful transfer requires fresh review. These actions create neither account
files nor generation admissions. Complete script-editor parity remains unverified.

The same inspected root Move handler also accepts complete folders. Real Chrome
folder menus cover all six directions between the global, selected-character
and selected-preset libraries. Folder IDs, child IDs/order/enabled states, icon,
color and opaque data survive; existing target rows and unrelated documents remain
intact. Empty and populated folders, duplicate/missing child IDs, ambiguous source
IDs and root/nested target collisions have focused backend coverage. The source
folder menu has no Copy action; the bridge rejects folder-copy requests.
Real source Copy menus also accept the original library. Root scripts and folder
children copy into that library's root with fresh disabled IDs in all three
libraries, leaving source folders/siblings, unrelated metadata and provider fields
intact. These copies require fresh review and do not execute the enabled child of
a disabled folder. Same-library moves still reject at the native boundary.

Real Chrome also covers the source variable-list maximized JSON text editor in
global, selected-character and selected-preset script libraries. Cancelling the
nested editor discards its draft; confirming it updates only the detached parent
draft until the outer editor confirms. Unicode, nested arrays/nulls and literal
HTML survive persistence and reopening. Scoped export-variable/button switches
persist without dropping the corresponding stored data or buttons. Global data-only
saves retain the running owner; scoped saves require fresh review. These edits
neither enable disabled scripts nor create files or generation admissions.
Long scripts above the source's 3000-character collapsed-preview threshold also
round-trip through its actual Expand and maximized code controls in all three
libraries. Nested code/note cancellation and outer cancellation leave storage
unchanged; confirmed long code and literal notes survive reopening after a fresh
review. The preview never replaces stored code, and disabled edited scripts do
not execute merely because an editor confirms or a new realm starts.

Actual-source Chrome creation/deletion workflows also cover all three libraries:
cancelled target selection and detached new-script drafts leave storage unchanged;
an empty name reports the source validation error without closing or saving.
Confirmed scripts get fresh disabled IDs and preserve literal names, Markdown
notes and hidden button definitions. Adding/removing buttons affects only the
detached draft until confirmation. Viewing notes and cancelling deletion do not
write; confirmed deletion removes only that script and requires a fresh review.
Neither creation nor restarting the reviewed realm enables the new code, and
these actions create no account files, downloads or generation admissions.


## Export inventory

The pinned `TavernHelper` object groups its public spellings as follows. Underscored members in `_bind` and `_th_impl` are also exposed by the source object and are included for auditing; they are not a recommendation to expose internal helpers in the native API.

| Family | Exported spellings |
| --- | --- |
| `_th_impl` | `_init`, `_log`, `_clearLog`, `writeExtensionField` |
| `_bind` event | `_eventOn`, `_eventOnButton`, `_eventMakeLast`, `_eventMakeFirst`, `_eventOnce`, `_eventEmit`, `_eventEmitAndWait`, `_eventRemoveListener`, `_eventClearEvent`, `_eventClearListener`, `_eventClearAll` |
| `_bind` global | `_initializeGlobal`, `_waitGlobalInitialized` |
| `_bind` macro-like | `_registerMacroLike` |
| `_bind` script | `_getButtonEvent`, `_getScriptButtons`, `_replaceScriptButtons`, `_updateScriptButtonsWith`, `_appendInexistentScriptButtons`, `_getScriptName`, `_getScriptInfo`, `_replaceScriptInfo` |
| `_bind` variables | `_getVariables`, `_getAllVariables`, `_replaceVariables`, `_updateVariablesWith`, `_insertOrAssignVariables`, `_insertVariables`, `_deleteVariable` |
| `_bind` utility | `_reloadIframe`, `_errorCatched`, `_getIframeName`, `_getScriptId`, `_getCurrentMessageId` |
| audio | `audioEnable`, `audioImport`, `audioMode`, `audioPlay`, `audioSelect`, `playAudio`, `pauseAudio`, `getAudioList`, `replaceAudioList`, `appendAudioList`, `getAudioSettings`, `setAudioSettings`, `getCurrentAudio` |
| builtin | `builtin` |
| character | `getCharacterNames`, `getCharacterIds`, `getCurrentCharacterName`, `getCurrentCharacterId`, `createCharacter`, `createOrReplaceCharacter`, `deleteCharacter`, `getCharacter`, `replaceCharacter`, `updateCharacterWith` |
| chat message | `getChatMessages`, `setChatMessages`, `setChatMessage`, `createChatMessages`, `deleteChatMessages`, `rotateChatMessages` |
| displayed message | `formatAsDisplayedMessage`, `retrieveDisplayedMessage`, `refreshOneMessage` |
| events | `tavern_events`, `iframe_events` |
| extension | `isAdmin`, `getTavernHelperExtensionId`, `getExtensionType`, `getExtensionStatus`, `isInstalledExtension`, `installExtension`, `uninstallExtension`, `reinstallExtension`, `updateExtension` |
| files and raw import | `getTavernFile`, `uploadTavernFile`, `deleteTavernFile`, `importRawCharacter`, `importRawPreset`, `importRawChat`, `importRawWorldbook`, `importRawTavernRegex` |
| generation and prompt injection | `builtin_prompt_default_order`, `getModelList`, `getProxyPresetNames`, `generate`, `generateRaw`, `stopGenerationById`, `stopAllGeneration`, `injectPrompts`, `uninjectPrompts` |
| global lifecycle | `initializeGlobal`, `waitGlobalInitialized` |
| lorebook entries | `getLorebookEntries`, `replaceLorebookEntries`, `updateLorebookEntriesWith`, `setLorebookEntries`, `createLorebookEntries`, `createLorebookEntry`, `deleteLorebookEntries`, `deleteLorebookEntry` |
| lorebooks | `getLorebookSettings`, `setLorebookSettings`, `getCharLorebooks`, `setCurrentCharLorebooks`, `getLorebooks`, `deleteLorebook`, `createLorebook`, `getCurrentCharPrimaryLorebook`, `getChatLorebook`, `setChatLorebook`, `getOrCreateChatLorebook` |
| macro-like | `registerMacroLike`, `unregisterMacroLike` |
| personas | `getPersonaNames`, `getPersonaIds`, `getCurrentPersonaName`, `getCurrentPersonaId`, `getPersonaAvatarPath`, `createPersona`, `createOrReplacePersona`, `deletePersona`, `getPersona`, `replacePersona`, `updatePersonaWith` |
| presets | `isPresetNormalPrompt`, `isPresetSystemPrompt`, `isPresetPlaceholderPrompt`, `default_preset`, `getPresetNames`, `getLoadedPresetName`, `loadPreset`, `createPreset`, `createOrReplacePreset`, `deletePreset`, `renamePreset`, `getPreset`, `replacePreset`, `updatePresetWith`, `setPreset` |
| raw character and history | `RawCharacter`, `getCharData`, `getCharAvatarPath`, `getChatHistoryBrief`, `getChatHistoryDetail` |
| scripts and buttons | `getAllEnabledScriptButtons`, `getScriptTrees`, `replaceScriptTrees`, `updateScriptTreesWith` |
| slash commands | `triggerSlash`, `triggerSlashWithResult` |
| Tavern Regex | `formatAsTavernRegexedString`, `isCharacterTavernRegexesEnabled`, `getTavernRegexes`, `replaceTavernRegexes`, `updateTavernRegexesWith` |
| utility | `substitudeMacros`, `getLastMessageId`, `errorCatched`, `getMessageId` |
| variables | `registerVariableSchema`, `getVariables`, `replaceVariables`, `updateVariablesWith`, `insertOrAssignVariables`, `deleteVariable`, `insertVariables` |
| version | `getTavernHelperVersion`, `getFrontendVersion`, `updateTavernHelper`, `updateFrontendVersion`, `getTavernVersion` |
| worldbooks | `getWorldbookNames`, `getGlobalWorldbookNames`, `rebindGlobalWorldbooks`, `getCharWorldbookNames`, `rebindCharWorldbooks`, `getChatWorldbookName`, `rebindChatWorldbook`, `getOrCreateChatWorldbook`, `createWorldbook`, `createOrReplaceWorldbook`, `deleteWorldbook`, `getWorldbook`, `replaceWorldbook`, `updateWorldbookWith`, `createWorldbookEntries`, `deleteWorldbookEntries` |

## Per-export status snapshot

Status is about the native helper object actually assembled by `NativeTavernHelperRuntime`; it is not a claim of source parity. “Bounded” means the spelling is callable in its supported native context, with the contract limits below. “Explicitly unsupported” means the spelling fails instead of pretending to succeed. “Not exposed” means no native helper property is installed. Lists below enumerate the source spellings; family test files cover behavior in aggregate and do not imply one assertion per spelling.

The static inventory accounts for all 196 spellings in the pinned source object,
including nested `_bind` and `_th_impl` members and aliases. This verifies naming
coverage only, not behavior or full native compatibility.

| Status | Exported spellings | Boundary / evidence |
| --- | --- | --- |
| Bounded native adapter | `_th_impl._init`, `_th_impl._log`, `_th_impl._clearLog`, `_th_impl.writeExtensionField`; `_bind._eventOn`, `_eventOnButton`, `_eventMakeLast`, `_eventMakeFirst`, `_eventOnce`, `_eventEmit`, `_eventEmitAndWait`, `_eventRemoveListener`, `_eventClearEvent`, `_eventClearListener`, `_eventClearAll`; `_bind._initializeGlobal`, `_waitGlobalInitialized`, `_registerMacroLike`; `_bind._getButtonEvent`, `_getScriptButtons`, `_replaceScriptButtons`, `_updateScriptButtonsWith`, `_appendInexistentScriptButtons`, `_getScriptName`, `_getScriptInfo`, `_replaceScriptInfo`; `_bind._getVariables`, `_getAllVariables`, `_replaceVariables`, `_updateVariablesWith`, `_insertOrAssignVariables`, `_insertVariables`, `_deleteVariable`; `_bind._reloadIframe`, `_errorCatched`, `_getIframeName`, `_getScriptId` | Native runtime lifecycle, owner-scoped events, state and bounded ephemeral iframe logs. `_getIframeName` and console logs use source identity `TH-script--<script name>--<script id>`. `_init`, `_log`, `_clearLog` map to the current script's in-memory log store and owner-bound GET/DELETE API; logs reset on script replacement. The shared 1 MiB character budget includes iframe names; caller-defined names remain limited to 128 characters, except for the script's exact native identity. Extension-field writes use revision-checked card persistence. Iframe reload maps to native script restart. See `api-v1-tavern-helper.test.js` and the client browser workflow. |
| Bounded native adapter | `getCharacterNames`, `getCharacterIds`, `getCurrentCharacterName`, `getCurrentCharacterId`, `createCharacter`, `createOrReplaceCharacter`, `deleteCharacter`, `getCharacter`, `replaceCharacter`, `updateCharacterWith`; `getChatMessages`, `setChatMessages`, `setChatMessage`, `createChatMessages`, `deleteChatMessages`, `rotateChatMessages`; `getChatHistoryBrief`, `getChatHistoryDetail`, `getPastCharacterChats`, `getCharacters`, `getLastMessageId`, `getMessageId`; `RawCharacter` | Character and chat operations are Headless-scoped; preserve revision, admission, selection and transcript checks. Message reads and mutations accept character and attached group conversations, preserve headerless group message zero and fence shared-chat admissions; idle group macros do not infer a speaker. Local single-message macro effects and the edited swipe publish together. `RawCharacter` returns detached card snapshots and strict history projections. History briefs expose source summary fields, last-message dates and formatted file size; details sort by descending filename, accept arrays, object maps and empty input, and cap each detail request at 512 files and 32 MiB total transcript bytes. See `api-v1-tavern-helper-chat.test.js`, `api-v1-tavern-helper-raw-character.test.js` and `api-v1-tavern-helper-resources.test.js`. |
| Bounded native adapter | `tavern_events`, `iframe_events`; `initializeGlobal`, `waitGlobalInitialized`; `getAllEnabledScriptButtons`, `getScriptTrees`, `replaceScriptTrees`, `updateScriptTreesWith`; `registerMacroLike`, `unregisterMacroLike`; `getVariables`, `replaceVariables`, `updateVariablesWith`, `insertOrAssignVariables`, `deleteVariable`, `insertVariables`, `registerVariableSchema`; `substitudeMacros`, `errorCatched` | Native event catalog and script callbacks, supported variable scopes, schemas and macro effects; listeners coerce source message-index events to integers and skip invalid indexes. `eventSource.once()` retains the caller listener identity, so matching `eventSource.removeListener()` or `eventSource.off()` cancels the pending once wrapper before it fires. No browser iframe execution. See `api-v1-tavern-helper.test.js`. |
| Bounded native adapter | `builtin` | Native UUID/regex parsing, bounded local image/video estimates, safe Markdown rendering, live-generation observation, source `promptManager.getPromptCollection()` and detached native `getSnapshot()`, plus flush-only settings persistence. `promptManager.tokenUsage` sums the actual captured packed message collection; it is `undefined` until prompt-ready capture and after selection changes. `promptManager.overriddenPrompts` is a detached copy of the captured source override IDs and resets with the prompt snapshot. Prepared prompt collections are draft observations, not the last captured prompt. `copyText` writes literal text through the selected connected native client's display transport and awaits a confirmed result. `reloadChatWithoutEvents` flushes queued settings and awaits a committed connected character-chat refresh; `reloadAndRenderChatWithoutEvents` additionally invokes guarded source rendered callbacks for that confirmed mounted view. Connected `renderPromptManager` and `renderPromptManagerDebounced` (also `promptManager.render` and `renderDebounced`) schedule order or draft-free preview on the original display after live generation. This is not the upstream DOM editor. `reloadEditor` and `reloadEditorDebounced` refresh the connected conversation’s World Info editor without replacing a draft or changing bindings. `addOneMessage` projects transient safe Markdown rows or replaces displayed message bodies on a connected display, without jQuery, media or synthetic swipe alternatives. Its `showSwipes: true` requests a source-style swipe refresh after applying the row; `false` leaves existing swipe visibility untouched. Neither creates stored alternatives. See `api-v1-tavern-helper-builtin.test.js`, `api-v1-tavern-helper-display-http.test.js` and `api-v1-tavern-helper-prompt-collection.test.js`. |
| Bounded native adapter | `getPersonaNames`, `getPersonaIds`, `getCurrentPersonaName`, `getCurrentPersonaId`, `createPersona`, `createOrReplacePersona`, `deletePersona`, `getPersona`, `replacePersona`, `updatePersonaWith`; `getPersonaAvatarPath`, `getCharacterAvatar`, `getPersonaAvatar`, `savePersonaAvatar`; `getPresetNames`, `getLoadedPresetName`, `loadPreset`, `createPreset`, `createOrReplacePreset`, `deletePreset`, `renamePreset`, `getPreset`, `replacePreset`, `updatePresetWith`, `setPreset`, `isPresetNormalPrompt`, `isPresetSystemPrompt`, `isPresetPlaceholderPrompt`, `default_preset` | Persona defaults and source connection metadata edits are revision-checked. Deletion activates the source-ordered successor and clears/rebinds only the inspected character or attached group chat lock, behind complete-transcript/group, owner and shared admission fences. Late multi-file failures report uncertainty. Explicit native/browser selection applies configured auto-lock; automatic browser selection separately requires the optional Persona capability described below. Avatar reads/replacement are authenticated, registered, PNG-validated and revision-fenced. Named templates and bounded active Chat Completion edits retain provider/private state; source image/video flags round-trip as revision-checked metadata without independently authorizing media input or generation. Protected-subtree replacement and full source preset parity remain unsupported. See `api-v1-active-preset.test.js`, `api-v1-persona-identity.test.js`, the resource and avatar suites. |
| Bounded native adapter | `getWorldbookNames`, `getGlobalWorldbookNames`, `rebindGlobalWorldbooks`, `getCharWorldbookNames`, `rebindCharWorldbooks`, `getChatWorldbookName`, `rebindChatWorldbook`, `getOrCreateChatWorldbook`, `createWorldbook`, `createOrReplaceWorldbook`, `deleteWorldbook`, `getWorldbook`, `replaceWorldbook`, `updateWorldbookWith`, `createWorldbookEntries`, `deleteWorldbookEntries`; `getLorebookSettings`, `setLorebookSettings`, `getCharLorebooks`, `setCurrentCharLorebooks`, `getLorebooks`, `deleteLorebook`, `createLorebook`, `getCurrentCharPrimaryLorebook`, `getChatLorebook`, `setChatLorebook`, `getOrCreateChatLorebook`; `getLorebookEntries`, `replaceLorebookEntries`, `updateLorebookEntriesWith`, `setLorebookEntries`, `createLorebookEntries`, `createLorebookEntry`, `deleteLorebookEntries`, `deleteLorebookEntry` | Backed by managed World Info books and bindings; reference checks, revisions, strict book validation and source-compatibility limits remain in force. See `api-v1-tavern-helper-resources.test.js`. |
| Bounded native adapter | `getTavernRegexes`, `replaceTavernRegexes`, `updateTavernRegexesWith`, `isCharacterTavernRegexesEnabled`, `formatAsTavernRegexedString`; `getCharData`; `importRawPreset`, `importRawWorldbook`, `importRawTavernRegex`; `getTavernFile`, `uploadTavernFile`, `deleteTavernFile`, `importRawCharacter`, `importRawChat`; `getModelList`, `getProxyPresetNames`, `generate`, `generateRaw`, `stopGenerationById`, `stopAllGeneration`, `injectPrompts`, `uninjectPrompts`; `getCharAvatarPath`, `getCharacterAvatar`, `getPersonaAvatarPath`, `getPersonaAvatar`, `savePersonaAvatar`; `getTavernHelperExtensionId`, `getExtensionType`, `isInstalledExtension`; `builtin_prompt_default_order`; `getTavernHelperVersion`, `getFrontendVersion`, `getTavernVersion` | Regex formatting runs asynchronously in the bounded native evaluator. Source file helpers use Response/string/bool signatures and bounded flat account files with atomic publication, ownership and filesystem identity fences; `getTavernFile` reads only account-owned local files and does not fetch arbitrary URLs. Raw imports validate bounded JSON/PNG/CHARX/JSONL bytes without executing scripts/macros. Generation requires an authenticated native request, uses durable admission, and accepts an isolated per-call Chat Completions URL/key snapshot; saved vault credentials are not sent to an alternate URL, and connection secrets never enter serializable state. Custom-body root replacements for messages, tools, response schemas or media are rejected before admission. Source custom root exclusions run after Helper tool/schema assembly and can remove those wire fields; separately authorized native client-tool rounds retain their exact approved tools and conversation. `generateRaw` uses only the bounded `rawPrompt` plan without token fitting, accepting the bounded Helper images described below; input regex uses prompt context at depth zero, separately from staged transcript storage. |
| Bounded native client and approved browser adapter | `audioEnable`, `audioImport`, `audioMode`, `audioPlay`, `audioSelect`, `playAudio`, `pauseAudio`, `getAudioList`, `replaceAudioList`, `appendAudioList`, `getAudioSettings`, `setAudioSettings`, `getCurrentAudio` | Revision-checked settings/playlists retain opaque surrounding state and source order/duplicates/title semantics. Playlist-only edits never select a track; playback requests or device telemetry establish current audio. Playback is an account/selection-bound real client action with at-most-once delivery, real acknowledgements, lease expiry and observed percentage telemetry. Browser-v43 requires separate optional `audio` plus `data` approval and initializes by snapshot observation only; explicit client player connection is still required. Browser playlist mutations retire the realm for fresh review; duplicate request IDs/receipts do not replay. Missing players reject before play-related metadata changes; metadata-only imports remain available. `audioEnable` retains its source deprecated empty-string no-op. Neither this player nor source iframe-local media provides provider audio input/output, TTS, transcription or arbitrary authenticated media downloads. See the [audio contract](api/v1/reference/tavern-helper.md#native-client-audio). |
| Native display boundary | `formatAsDisplayedMessage`, `refreshOneMessage(id)`; `_bind._getCurrentMessageId` (script identity throws); browser-only `retrieveDisplayedMessage` and jQuery targets | Native formatting is an asynchronous read-only safe HTML projection with bounded code highlighting. A connected display can redraw and await a rendered event for a mounted ID. The approved browser adapter separately covers source message iframes, DOM, jQuery, source formatting, DOM retrieval and explicit refresh. |
| Bounded native executor | `triggerSlash`, `triggerSlashWithResult` | Source-derived STScript parser, per-instance native command registry, scopes, pipelines, closures, cancellation and propagated errors. The inspected catalog is authoritative; UI/guest/provider commands outside it reject. HTTP admission/read/cancel is instance-bound and never replays across owner replacement. See `api-v1-slash-runtime.test.js`, `api-v1-slash-native-commands.test.js`, `api-v1-tavern-helper-slash.test.js`, `client-tavern-helper-slash.test.js` and the focused browser workflow. |
| Request-bound managed adapter | `isAdmin`, `getExtensionStatus`, `getExtensionInstallationInfo`, `installExtension`, `uninstallExtension`, `reinstallExtension`, `updateExtension`, `updateTavernHelper`, `updateFrontendVersion`, `packageManagementEnabled` | Status is a detached managed-package snapshot. Known HTTPS repositories and recorded branches are checked read-only with isolated, credential-free `git ls-remote`; `is_up_to_date` is `true` or `false` only after an exact branch/commit match and otherwise remains `null`. The probe rechecks owner and administrator authorization after waiting and after Git failure, so a revoked lifecycle never degrades to an anonymous unknown result. Mutations require an authenticated request, an explicit inventory `expectedRevision`, `confirmTrust:true`, and operator-enabled package management; only session-local managed extensions are installable from this adapter. Results report restart-required filesystem changes and never execute package code in the current process. |
 

The native Slash catalog includes the five source audio commands (`audioenable`,
`audioplay`, `audiomode`, `audioimport`, `audioselect`). They reuse the selected
client audio transport and await playback receipts before continuing a pipeline.
Source string coercion is preserved: Slash `play=false` remains truthy; the
literal Helper API boolean `false` is metadata-only for `audioImport`.

`/beep` (`/ding`) separately uses the original packaged upstream message MP3 on a
third real client audio element. Each call resets playback, uses volume 0.8 and
bypasses message preferences, focus and background-channel mute/disable without
changing music, playlists or transcript. Native and data-approved browser Slash
both require an independently connected matching device. Managed execution awaits
the real play receipt, rather than the source fire-and-forget result; refusal,
cancellation or owner loss cannot silently continue the pipeline. This adds no
arbitrary source-realm media permission or authenticated media route.


Native `RawCharacter.find` and `findIndex` match the first catalog row whose
name or complete avatar filename matches case-insensitively. Duplicate names
 do not reject, avatar matches have no separate priority, and bare file IDs are
not implicit aliases. Only exact `current` selects the admitted character;
an idle group has no current character. `getCharData` shares this lookup and
returns a detached card synchronously, with falsey names selecting `current`
and wrapping lookup failures in the source Helper error message. Wrapper fields
retain source falsey defaults and truthy value types. A wrapper
retains the supplied card object: `getCardData`, Regex and embedded-book reads
share its references, so local edits and field replacement remain visible.
The lookup result remains detached from native storage, and owner/selection
checks still apply. Native character CRUD
uses that same first-match lookup; authenticated pixel-resource lookups retain
their separate ambiguity policy. `getCurrentCharacterId` is synchronous and
returns null when the selected card is absent or no character is selected.
Native creation, like browser creation, treats only lowercase `.png` as an ID
suffix; its display name removes the first occurrence of `.png`. Reserved
`createCharacter('current')` returns false without writing, even with no current
card. Missing-current upsert returns true without creating a card, matching the
source create-then-return contract. Owner validation still applies to no-ops.
`getCharAvatarPath` synchronously returns `/characters/<encoded avatar filename>`
or null through that same source catalog lookup. It does not fetch/validate
avatar pixels or substitute an authenticated API URL. This is a source path
string, not a newly served static route: rendering still needs the approved
browser asset map. `getCharacterAvatar` and authenticated avatar endpoints keep
their separate no-follow, bounded PNG and ownership checks.

Native and browser character reads use source field precedence: top-level
`creatorcomment`, `description` and `first_mes` override nested card fields unless
nullish; empty strings remain overrides. Version/creator retain source nullish
defaults and existing value types, and alternate greetings are not silently
filtered. Updaters receive that same detached projection. Helper edits publish
creator notes in `data.creator_notes` and synchronize existing top-level aliases
for edited fields, so those aliases cannot hide a successfully saved change.
Character edits retain source nullish fallback for description, version, creator
and notes. Null/omitted `first_messages` retains both greetings; an empty array
retains the old first greeting but clears alternatives, while an explicit empty
first string clears it. Existing aliases synchronize to the resulting payload.
The shared native/browser converter preserves V1 storage and opaque fields.
Character updaters retain their exact returned patch. A null/undefined result
fails before card publication instead of being replaced by an empty patch,
including asynchronous and callable-thenable results; local mutations of the
detached input are not saved after failure.

Character Worldbook/Lorebook reads share the first name/full-avatar lookup,
including current-missing defaults. Their primary binding retains source truthy
types and falsey-to-null behavior; additional books retain the first matching
settings row without filtering its array. Both are detached read-only values.
`getCharacter().worldbook` uses the same primary-field projection. Worldbook
binding writes accept only `current`, matching the source function. Additional
binding edits update/remove only the first matching settings row without
reordering unrelated or duplicate rows. Clearing an existing primary binding
also removes its embedded character book; an already unbound embedded book is
retained. Existing revision, owner, selection and book-validation checks remain.
Duplicate preservation applies to source Helper binding edits; public World Info
management writes still require unique character binding names.
`deleteWorldbook` and `deleteLorebook` return false for an absent book, including
repeat deletion. Bound books, corrupt/unsafe storage, invalid names and owner
loss still reject; absence does not bypass the revisioned deletion safeguards
or silently detach bindings. Missing-result reads never rewrite settings.
`setLorebookSettings` ignores unknown/undefined fields and unchanged scalar
values as in source. An ineffective patch does not rewrite settings. Effective
Helper edits preserve duplicate character binding rows and unrelated metadata.
Budget percentage/cap accept finite numbers from zero through MAX_SAFE_INTEGER,
including decimals; a zero cap is unlimited. Overflow alert is boolean.
Public World Info management retains its stricter binding validation. Getter evaluation does
not bypass owner checks, even for an otherwise ignored field.
`updatePersonaWith` rejects null/undefined updater results instead of publishing
an implicit empty patch. Synchronous, Promise and callable-thenable updaters
return the original valid patch; detached input mutations are not persisted
after a failed updater. Existing revision, selection and owner fences apply.
Preset updater results also reach source conversion unchanged: null rejects,
undefined retains the source default-preset reset, and valid callable payloads
retain their fields and identity rather than becoming empty objects.
Modern Worldbook reads and updater inputs use source Lodash `sortBy` on raw
`displayIndex`, retaining stable ties and placing missing indexes after defined
ones. Legacy Lorebook reads retain UID enumeration order. Read-only projection
does not normalize or rewrite stored indexes.
Chat Worldbook/Lorebook getters return null for a missing bound book, allowing
explicit get-or-create to replace a dangling binding. Reads do not clear stored
metadata; corrupt or unsafe books still reject instead of being treated as
absent. Owner and selection fences apply after inspecting the bound book.
These bindings also support selected group chats without inferring a member.
Reads retain headerless storage. Explicit edits preserve raw message rows and
opaque metadata, adding a metadata header only when needed. Shared-chat
generation admissions, group revisions and native publication ownership fence
binding writes through both modern and legacy entry points.
Explicit `setChatLorebook(null)` deletes the binding's `world_info` field, as in
the source. Empty-string names reject without a write; unbinding preserves the
remaining metadata and raw transcript rows for both conversation kinds.
Native `/getchatbook`, `/getchatlore` and `/getchatwi` share these group-aware
binding snapshots. Both Slash and Helper get-or-create preflight the target
before creating a book; Helper creation callbacks cannot replace a newer chat
snapshot. A book already created before a later callback failure remains on
disk, matching source create-before-bind ordering without an automatic retry.
Native `/swipe` waits for active generation in the selected character or shared
group chat. Cancellation, owner loss, the source ten-second timeout and unknown
generation outcomes retain their existing publication fences.
`formatAsTavernRegexedString` uses the shared selected-conversation macro frame,
including group history, headerless message zero, group members and admitted
native device facts. Unlike the synchronous source function, the native adapter
returns a Promise because evaluation runs in the bounded isolated worker; callers
must `await` it. Immediate string consumers are not source-compatible. An
explicitly empty `character_name` remains an empty character override rather than
falling back to the selected card. Idle groups do not infer a current member or
authorize its Regex scope. Formatting discards macro effects; owner and complete
selection checks run after worker evaluation.

Character Regex reads/writes share source first-match name/full-avatar lookup.
The source reader's negative-index behavior is retained: a missing name/current
reads the last catalog card's rules, or an empty array for an empty catalog.
This is observation only; missing explicit replacement targets still reject,
and no execution scope is enabled. Updater fences bind the matched file ID as
well as its revision, preventing a duplicate-name successor with identical card
bytes from becoming a different write target.
Scoped Regex and primary-worldbook edits retain V1 top-level card storage;
they do not synthesize a versioned `data` object or discard opaque fields.
`isCharacterTavernRegexesEnabled` observes exact full-avatar grants, not bare
IDs or case-folded names. Source unselected-index coercion observes the first
catalog card; missing selected cards and empty catalogs match only an empty
avatar. An absent/null grant array returns `undefined`, as in source. This
bounded settings read does not alter grants or authorize execution.

Character history names use source first-match lookup without bare-ID aliases.
Briefs preserve the source's second avatar lookup and attach the original card's
identity, even when a name/avatar collision selects another card's chat directory.
Detail reads instead use a supplied avatar literally (including retained chats
after card deletion); name fallback uses the shared lookup. The first `.jsonl`
occurrence is removed from a requested filename, matching source requests.
Missing files are omitted; invalid paths and corrupt/bounded storage still fail.


Native variable updaters retain the source callback result's object identity for
synchronous, Promise and callable-thenable returns. Persistence validates and
copies bounded JSON separately; post-return object edits cannot mutate storage.
Existing owner, target, revision and pending-update fences are unchanged.

Native `getAllEnabledScriptButtons` includes only active scripts with button
display enabled and at least one visible button. Empty and hidden-only scripts
have no catalog key. Entries retain source button order and stable IDs; each read
is detached and reflects current script-owned button replacements.
Equal replacements skip persistence. Append compares names only with the
pre-append list. The legacy `eventOnButton` registration returns `undefined`.
Native HTTP button clicks bind the inspected runtime `executionId` and script
`instanceId` from runtime status. Single-script reload changes the latter without
changing the former; a stale click cannot execute the replacement. The script
identity is shared with its Slash instance and log owner. Ownership is rechecked
after awaited callbacks and saves; earlier effects are not rolled back, and a
failed/lost response must not be automatically retried. Source button visibility
uses any visible same-name entry, retaining hidden/visible duplicate names.

Native `importRawWorldbook` follows the Helper's entries-only projection: both
creation and replacement save only `entries`, preserving opaque entry fields but
discarding the imported document's other top-level metadata. Ordinary native book
CRUD still preserves that metadata. Strict bounded book validation, revision and
owner checks remain required; invalid imports return `false` without replacing
existing data, and owner loss rejects instead of reporting success. Failures in
the post-publication `WORLDINFO_UPDATED` notification propagate after the book
is saved; inspect the committed book rather than replaying the import.

Native Worldbook writes assign missing UIDs randomly in `0..999999` and resolve
collisions by source cumulative square steps modulo one million, across the
complete ordered replacement. Appends return the persisted suffix. Serialization
merges implicit defaults and partial character filters; legacy reads preserve
missing implicit keys and omit falsey `extra`, as does serialization. Updaters
yield before callbacks, recheck ownership, and treat an `undefined` result as the
source empty replacement. Delete predicates receive the entry, original index
and shared mutable input array through the source removal semantics. Native
size, revision and owner fences still apply.
Worldbook primary and secondary keys use the same source World Info regex parser
as scanning and the native builtin: escaped slash delimiters and multiline
patterns work; empty patterns, unescaped internal slashes, invalid patterns and
flags outside `gimsuy` remain literal strings. Serialization follows source
Lodash string coercion, including null/undefined keys becoming empty strings.
Rewrites use source entry fields and implicit defaults, not hidden raw-entry
snapshots or inherited old strategy flags.

Native `setAudioSettings` selects only `enabled`, `mode`, `muted` and `volume`;
unrelated channel fields are ignored rather than rejected or persisted. The
revision-checked management HTTP settings document remains strict.

Native character-history details follow the source's unconditional first-row
removal, including loss of the first message in a headerless legacy character
file. This read-only rule is shared by `getChatHistoryDetail` and
`RawCharacter.getChatsFromFiles`; it does not alter normal message reads or files.
Each supplied character is independent of the selected group. Group history
retains every file row and still requires attachment to a managed group. Strict
bounded snapshots and owner/selection checks reject unsafe or corrupt reads.
Group history IDs are exact source identifiers; a terminal `.jsonl` is not
stripped or treated as an alias for a different attached chat.

Native `getPastCharacterChats(index)` uses the source character catalog index, resolves that index against the immutable native snapshot, and requests bounded source-format summaries by character ID. Results retain filename-descending order; invalid indexes return an empty list. The lookup never reads the active group as a character and does not write chat data. See `GET /api/v1/characters/{characterId}/chats/history-brief` and its VM/resource/API integration tests.
Native `getCharacters()` refreshes the bounded catalog through the parent-owned `characters.refresh` resource. The resource preserves the inspected character/group and chat identity; publication rejects a changed selection, malformed catalog, or a reordered catalog that would retarget the selected avatar. It returns no mutable draft and does not navigate or write data. Browser `getCharacters()` retains its separate admitted catalog/display workflow.

Native history briefs now expose source `file_id`, formatted `file_size`,
`chat_items`, final-message `mes` and `match`, rather than a numeric `size`.
`last_mes` uses a truthy final `send_date`, rounded modification-time ISO fallback
for a recognized final row, and numeric modification time for empty/degraded
summaries. Blank lines retain source line-count behavior. Falsey character names
mean `current`. Reads reject corrupt UTF-8/JSONL instead of degraded partial
history and are bounded to 512 files, 8 MiB/file, 10001 lines/file and 32 MiB total.

Approved data-enabled source browser realms now bind these history functions as
well. `history.brief` returns source summaries without Helper identity additions;
`history.read` returns complete raw rows so the actual installed Helper performs
its own character first-row removal. Exact legacy source fetch URLs are mapped
to these named reads, not served as backend routes. Attached group history keeps
all rows. No selection change, storage write, mutation receipt or additional
files/generation grant follows from reading. `browser-v6` requires fresh review.

With browser data approval, `/chat-manager` (`/chat-history`, `/manage-chats`)
opens a searchable list for the selected character or group and returns an
empty pipe. Closing it leaves the conversation unchanged. Choosing another
chat requires fresh review. The optional `history.brief` string `query` (256
UTF-16 units, 16 whitespace-separated terms) returns only existing matches,
with `mes` shortened to the last 400 characters prefixed by `...` if longer.
All terms must occur in the file ID or all in message bodies after the first
physical line, ignoring case. Empty search includes every existing file.


`browser-v68` additionally binds source `getCurrentChatDetails()` to the approved
owning browser snapshots. It returns the source-shaped session, group, name and
avatar metadata without fetching pixels, refreshing, switching selection or
writing. The native selected chat ID is authoritative over descriptor history;
the returned group retains its frozen catalog identity and stored `chat_id`.
Group selection wins over a temporary speaker. Empty selections and unavailable
group fields retain their source shapes; retired/unapproved owners reject.

Helper Persona creation preserves the exact bounded, nonblank source name,
including surrounding spaces; only exact `current` is reserved. Duplicate names
and lookups use source locale-independent `toLowerCase()` matching without trim.
Ordinary native HTTP saves retain their separate trimmed-name policy.
`createOrReplacePersona('current', ...)` updates the selected Persona when one
exists and otherwise returns `false`. Replace/updater `avatar_id` values do not
retarget writes: metadata remains bound to the originally resolved Persona.
Creation starts from defaults. Explicit replacement of an unregistered
current avatar instead retains its exact descriptor and uses the avatar ID
when no name is supplied. The empty selector is equivalent to current. Deleting
by a non-unique name returns `false` without writes; read, replace, update and
create-or-replace still reject ambiguity.
Upsert resolves replacements by registered ID. It rejects an unbound current
avatar rather than writing to an unrelated Persona named after that file.
`deletePersona` with the current selector can remove the selected owned image
without a name entry. It clears that descriptor, default and selected chat lock
and selects the first remaining registered Persona, if any.

Native `getPersona` and updater inputs project the source descriptor defaults
before spreading stored fields. Explicit `null`, legacy position `1` and stored
field types survive reads; they are not normalized through the native UI catalog.
An unregistered current selection can still read its orphan descriptor, and
returned connections are detached. Reads perform no settings or avatar writes;
mutation validation remains a separate native persistence boundary.
`getCurrentPersonaName` returns the selected mapping's raw value (or null), unlike
`getPersonaNames` and `getPersona().name`, which use source string conversion.
Browser snapshots retain the raw mapping separately from their string catalog;
neither read changes settings or authorizes writes.

The approved source browser `getUserAvatars(false)` now returns actual image
filenames through the data-approved `personas.avatars {}` resource, not the keys
of `power_user.personas`. Source MIME filtering, locale-collator ordering,
unregistered files and missing-file exclusion are preserved. Checked account
directory parents and a 512-image/10000-entry budget fail visibly without
truncation; no pixels are decoded, descriptors initialized or identities changed.
In contrast, rendering calls in the approved browser silently register missing
avatars against the inspected catalog before opening the target page in the
isolated Persona list. Paging, name/description search, selected/default/lock
states and selection are available there. This is not an upstream SPA mount.
With fresh `browser-v190` data approval the drawer reads and writes
`persona_sort_order` and account storage keys `Personas_PerPage` and
`Personas_GridView`. Search relevance does not overwrite name order.
Under `browser-v186`, confirmed Slash creation, registration, changes, copies and
deletions update the mounted list without another scan or silent registration.
Closing the drawer or replacing its rows makes stale clicks inert.
With `browser-v187` approval the drawer toggles the selected Persona’s locks
through the same managed command as the source module. A chat lock takes
precedence over a different default in the temporary Persona notice.
With `browser-v189` data approval the drawer lists known connected characters
and groups. The inverse chooser (`showCharConnections`) supports selection,
Shift-click removal and clearing the current target. It matches both type
and ID for writes, even if a character avatar and group ID coincide. Manual
removal never runs automatic fallback selection. Missing Persona images have
no replacement pixels. The chooser accepts up to 24 MiB of inline previews.

The source `{{userAvatarPath}}` and `{{charAvatarPath}}` macros are now available
in both native macro engines. They synchronously resolve to `./User Avatars/<id>`
and `/characters/<encoded-avatar>` from the active Persona and character frame,
respectively. The character filename is URI-encoded like the source thumbnail
query extraction; neither macro reads image bytes or grants avatar access.

Edits to the current Persona's name immediately affect `{{user}}` in the same
running script; editing another Persona does not change that identity.
`getPersonaAvatarPath` synchronously returns the source literal
`./User Avatars/<id>` or `null`. It resolves exact IDs before case-insensitive
unique names; ambiguous names return `null`. Current selection does not require
registration, and path reads neither inspect image files nor trim/encode IDs.
This string grants no pixel authority: `getPersonaAvatar` and the authenticated
avatar HTTP API retain registered, owned, bounded PNG and no-follow checks.
Approved browser rendering still requires the inspected avatar map.

The approved browser `personas.js` module also provides source `autoSelectPersona`:
current identity first, explicit avatar keys next, then accent/case-insensitive
names in source order with a duplicate-name warning. Missing names return false.
It reads the raw, authorized name mapping and delegates to the existing inspected
`setUserAvatar` lifecycle; a saved selection requiring fresh review cannot report
success or replay. This explicit helper does not install automatic chat-change
selection or upstream management-list rendering.
Before explicit or approved automatic selection, pending extension settings and
macro writes are drained together. A failed or uncertain drain prevents admission
and fences further selection in that realm; it is never automatically replayed.
Debounced namespace saves requested during awaited Persona hooks remain dirty and
unsent until the complete acknowledged publication and rendered events finish.
They are coalesced into the existing save queue on success; failure or uncertain
publication does not schedule them. This does not authorize synchronous settings
writes from hooks or weaken the native mutation fence.
The same authorized module exports `getConnectedPersonas`,
`getCurrentConnectionObj`, `isPersonaConnectionLocked` and `isPersonaLocked`.
Connection lists follow raw descriptor enumeration order, include descriptors
without a registered name and compare IDs without coercion or type filtering,
as Source does. Lock matching separately checks character/group type; groups
take precedence over a selected character. Queries observe the current approved
identity and chat metadata, perform no writes and never install automatic selection.
Authorized snapshots keep up to 128 descriptors independently of registered
names, retaining source order, field whitelisting, redaction and the browser's
4 MiB bound. Orphan descriptors grant no avatar or selection authority.
Creation, selection and Persona World Info binding enforce those descriptor-count
and byte limits on the planned state before any settings, avatar, chat-lock or
new-book publication. Registered identities missing a descriptor cannot push a
full orphan inventory beyond its readable capacity; orphans are not pruned.
Explicit selections also show the source Persona name-change, confirmed chat
auto-lock and temporary-identity notices after acknowledgement and before
`PERSONA_CHANGED`. Notification settings and `toastPersonaNameChange` are honored;
the latter does not suppress the independent temporary-identity warning. The
actual DOM's `isPersonaPanelOpen` suppresses name and temporary notices, while
auto-lock success remains visible. Clicking temporary warnings renders escaped
current/chat/default names, never executable name markup. Failed or fresh-review
selections do not claim success. No management-list navigation is fabricated.
`setUserAvatar` also accepts source event-handler binding: a nonempty string
selects that literal ID; otherwise the bound element's `data-avatar-id` supplies
the target. Both paths require the inspected registered catalog and the same
durable selection lifecycle. Same-identity calls return without writes, events
or management navigation, including `navigateToCurrent:true`. A real identity
change requesting that unsupported navigation still fails before dispatch;
an uncertain prior selection continues to fence even same-identity calls.

Explicit browser selection uses `personas.select.start {id,expectedRevision}`
with `expectedRevision` directly from `personas.read.revision`, followed by
`personas.select.poll`, `personas.select.ack` and `personas.select.cancel`.
It requires `data`, not `persona-auto`, and allows identity selection without a
conversation; its result then omits `chat`. Start/poll return durable
`{invocationId,state:pending|done,callback?,result?,error?}` observations, with done
result `{catalog,changed,identityChanged,autoLocked,reason,requiresReview,
chat?,groupReload?,greeting?}`. Pending and terminal receipts never authorize a
second selection, callback or greeting. Both explicit and automatic selections
await the same hooks and share eight invocation slots per realm, serial hooks
bounded to 96 per invocation and 30-second expiration.

Automatic source Persona selection is separately available under the default-off
`browser-v20` `persona-auto` + `data` grant. It uses one-use native inspection
bindings for missing-avatar repair, chat/connection/default precedence, actual
multi-Persona Popup choices, None/removing connections and automatic locks.
Browser-v191 uses locale filename order for repair and captures this chat's
default before clearing its stale marker. A registered default without pixels
can still be selected and locked; native context resolution remains separate.
Available candidate avatars are bounded, metadata-stripped pixels. Explicit and automatic
pristine character refresh await mutable `CHARACTER_EDITED` before native
macro preparation; fresh group greetings await mutable first-message hooks. Their
ACK is bounded `{input,output,character?}`; the invocation-local character retains
opaque fields, `first_mes` and `data`, with validated mutable name/avatar. Avatar
must be from the pre-hook reviewed catalog or `none`. Repeated members share local
mutations, not card-file writes; invalid results leave the hook pending.
Source group greeting thumbnail URLs resolve only to admitted avatar pixels;
rendered inline images retain the source filename identity. A hook's catalog-valid
avatar does not implicitly admit additional browser pixels outside the selected context.
Group hook macro reads expose staged maps with durable CAS revisions; saves persist only the
hook's changed keys and return visible staged variables. Existing/headerless/header-only
group transcripts are not rewritten or treated as fake fresh chats, and the approved
attachment never follows descriptor `chat_id`. Historical/tainted greetings remain
intact. Changed greeting HTML retires the realm unless `live-chat` is separately
approved. With permitted live publication, fresh groups await selection, receive
and render for each nonempty greeting before selecting the next member. Empty
greetings skip receive and render. Save follows all members. Group/identity events retain
source order. Same-identity locks do not manufacture identity-change events.
Stale/cancelled/unknown publication never replays. This does not enable automatic
native chat navigation, upstream Persona manager rendering, or complete group
generation. See the API explicit and automatic Persona protocols.

Character-edited ACKs may return exactly `{character}` from `args[0].detail.character`;
the bounded public snapshot drives name, first greeting and nested alternate-greeting
expansion without card writes. `browser-v87` requires fresh review. Group lookup
re-evaluates each member against the live invocation-local avatar/name after prior
hooks, rather than pinning the initial avatar index. Cancelling at either display
hook prevents the group row save but does not undo acknowledged variable writes.
Same-ID automatic default/character resolution now registers an unregistered
owned avatar with the retained alias and source-default descriptor, awaits
`PERSONA_CREATED` with the updated catalog and pre-lock metadata, then locks.
Active Persona fields remain unchanged. Acknowledged hook macro effects survive;
failure or ownership drift after registration preserves that publication but
prevents the lock and reports unknown without replay. Current-avatar fallback,
repair and explicit registered-only selection do not gain registration authority.
Automatic connections follow descriptor order even without usable avatar pixels.
The chooser retains missing identities without fetching or substituting images.
Explicit selection still requires usable pixels. Fresh group greeting lookup
uses full source catalog order, including nonmember name matches and shared
hook-mutated cards. Bounded no-follow snapshots fence catalog additions/removals,
card changes and active generation across awaited hooks and worker calls.
Unreadable or over-limit catalogs fail rather than silently changing first-match
lookup. Limits are 512 cards, 32 MiB owned image inventory and 16 MiB aggregate
public source input. Historical/nonfresh reload does not load unrelated cards.
Single untainted user/system rows now await the edit hook and
retain acknowledged variable effects without replacing history, evaluating greeting
effects or emitting greeting render events. Full compatibility stays false.



Native Helper Persona mutations accept a real `Blob` or a safe owned PNG filename
as `avatar`; the native realm now supplies `Blob`. Preparation does not write.
Bounded PNG/APNG validation, no-follow path checks, file/catalog revisions and
owner checks precede publication. Missing omitted images use the packaged default;
explicit missing filenames reject. A settings failure after publishing the image
is `unknown` and leaves that image for inspection, not replay. The registered-only
HTTP avatar API is unchanged. The source-browser editing bridge below additionally
transports real browser Blob/File inputs; neither path fabricates upstream list rendering.

Approved source-browser `createPersona`, `createOrReplacePersona`, `replacePersona`
and `updatePersonaWith` use durable `personas.inspect`/`personas.commit` bindings.
Callbacks remain in the approved realm; source child exports inherit the managed
functions. Reads bind the resolved identity and catalog revision, and prepared
avatar work rechecks plan/owner/cancellation before publication. Duplicate reads
cannot authorize another updater; mutation receipts never replay publication.
Inspection and updater inputs use source defaults only for absent descriptor
fields; explicit nulls, legacy positions, raw numeric/string types and legacy
connection records survive, with credentials redacted and nested data detached.
This read projection grants no persistence authority: returned writes still pass
the native schema, size and connection checks, so updaters can explicitly repair
stored legacy data instead of receiving silently coerced fields.
Native and approved-browser patches retain descriptor fields for nullish values.
An explicit empty array clears editable connections. The browser adapter omits
nullish descriptor fields before serialization and requires fresh `browser-v130`
approval; this does not relax avatar, default-flag or nested JSON validation.
Unchanged private descriptor and connection fields remain native. New Personas
omit redacted credential placeholders from copied public connections without
rebinding private values; real credential inputs still reject. Actual saves
return `requiresReview:true` and retire the old realm for fresh approval rather
than emitting source events or pretending to render a Persona management list.
Creating an existing Persona remains a non-retiring `false` no-op.
Creation uses a separate display-name existence guard, including ambiguous-name
no-ops and names equal to another avatar ID; creation-only bindings cannot be
reused to replace an existing Persona and do not require its avatar bytes.
Source-browser `deletePersona` uses fresh durable `personas.delete` admissions, preserving
missing/ambiguous `false`, exact-ID priority, native deletion, default cleanup,
successor selection and the explicitly selected chat's auto-lock/pristine
greeting effects. Actual deletion retires the old realm before browser listeners
can run. The trusted client refreshes names and IDs after confirmed shutdown,
using the saved Persona revision and requested timing. This does not resume
source callbacks in a retired realm.
Source-browser Persona no-ops, rejected inspected projections and local
updater/serialization failures release their unused verified bindings through
`personas.release` before settling. Unverified inspection envelopes do not grant
cleanup authority.
Repeated completed calls cannot exhaust the pending-read budget; genuinely live
reads keep the 128-entry cap. Release is owner-scoped and grants no new write.
Lost or unverified cleanup is not replayed and disables the Persona adapter.

The character and preset bridges apply the same owner-scoped release boundary.
Pure source `getCharacter` calls do not retain writable reads; local failed
updaters or serialization release unused reads in both families. Dispatched
commits, duplicate observations and stopped owners never gain new write authority
from cleanup. Genuine pending bindings keep their count and byte limits.

Native Helper deletion of the current Persona emits `persona_changed` with its registered
source-ordered successor after publication. Source auto-lock, when enabled,
rebinds only the inspected selected chat in one metadata write; noncurrent
deletion and ordinary native HTTP deletion do not acquire that source auto-lock.

For the selected character chat, the successor switch also reconstructs a
pristine single non-user/non-system greeting before `persona_changed`, using the
newly persisted identity and real native macro/regex worker. Main and alternate
greetings share staged variable effects; the entire old message is replaced and
the header/metadata survive. Explicit `personaContext` identity switches share
this path and return its revision/diagnostics. Tainted or multi-message chats,
unchanged identities and groups do not refresh. Awaited work rechecks owner,
Persona, card, transcript and generation fences; partial events/global writes
are uncertain, not retryable success. Browser form submission, group reload and
upstream staged in-memory listener visibility remain separate gaps.

Helper Persona deletion first requires its registered avatar to exist as a regular,
non-symlink file, including for an unselected default Persona. Missing avatars or
failed unlink publish no Persona/chat changes. Metadata failure after avatar
removal remains unknown and duplicate browser receipts never repeat deletion.
Without a successor, deletion retains the current avatar ID, display name and
active description, clears a matching chat lock without re-locking the deleted
identity, and emits no successor event or greeting refresh. Ordinary HTTP Persona
deletion retains its separate identity-reset and missing-avatar policies.

Approved source-browser Persona selection shares native chat auto-lock and
pristine-greeting reconstruction with source Slash selection. A rebuilt greeting
requires a fresh browser plan: its durable receipt reports the saved identity
and `requiresReview:true`, the old bridge is fenced, and the trusted client
immediately destroys the realm and clears its previous review. A source adapter
that receives the result rejects without emitting a changed event against stale
DOM. Unknown-operation receipts also destroy the realm before stop confirmation.
Inspect and reapprove rather than retry. This preserves exact executable-HTML
approval; it does not claim uninterrupted upstream greeting/DOM event parity.
Successful selection without a greeting rebuild refreshes only existing user
message images marked `force_avatar=false`, then removes character zoom views,
before `PERSONA_CHANGED`. Forced and character images, message bodies and existing
handlers are preserved; failed, uncertain and same-identity selections do not
perform this DOM lifecycle. This does not render the upstream Persona manager.
Successful retained-realm selection also refreshes the stable read-only chat
metadata view before the event, preserving imported/context aliases, prior
references and the controlled variables facade. Auto-lock disabled retains the
old lock; no metadata refresh is delivered to a review-required realm.

Native Helper preset names retain the live owner's initial catalog order and
append successful creations and renamed copies. All script instances and
`/preset` share that catalog; deleting/renaming the active item selects the first
remaining live entry, not a newly alphabetized list. Catalog drift remains fenced
through an awaited runtime handoff. `in_use` variable saves synchronize the real
preset scope while preserving running script-object references. Later script or
scope saves retain those variables; an async updater rejects after leaving and
returning to the same preset even when public settings match again.
`replacePreset` and `createOrReplacePreset` wait for earlier queued variable or
script saves before inspecting the target revision, as `updatePresetWith` does.
A later concurrent edit still conflicts rather than being overwritten.

Helper `renamePreset(A, B)` retains the source's create-if-missing then delete
sequence. An existing destination is not overwritten: the original is still
deleted and the result is `true`. A same-name call therefore deletes that preset
too. Active deletion uses the first remaining live catalog entry, not necessarily
the destination; provider, owner, scope and revision fences still apply. Ordinary
HTTP preset management retains its separate occupied-name rejection.
An absent rename destination is created from the original Helper projection,
captured before deletion callbacks, not from raw file bytes. Legacy top-level
prompt/name aliases and public fields outside that projection do not reappear
on loading the new preset. Prompt normalization and the same converted fallback
are used before activation; write-only leaves remain server-side. Later BEFORE
saves of the outgoing file do not change the detached renamed snapshot.


Named `getPreset` reads the named file, not the active runtime scope. The
`in_use` projection combines live scope variables with the active preset's
saved public fields. In particular, a saved script-array edit is visible there
without silently replacing the source store's independently executing tree;
`getScriptTrees` retains that separate execution-store view.

Native tree reads/replacements use the source schema's defaults, string coercions,
and undeclared-field stripping. Script data remains opaque. Native folder color
defaults to configured `power_user.quote_text_color`, or empty without that native
setting. Replacement is synchronous with a void return; a synchronous updater
returns a normalized isolated array and a Promise/thenable updater resolves to
that array. The revision-checked save and differential realm reconciliation are
queued; synchronous success is not a disk-commit receipt. Event/button HTTP calls
drain this work, and persistence failures are diagnosed and fence later writes.
Unchanged realms keep local state; code/name changes restart only their owners.
Scope replacement and intervening tree/data edits still fence deferred updaters.

Bound name/info/button reads and the enabled-button catalog resolve the current
enabled tree synchronously, not a stale realm list. A self-removed script reads
empty metadata, and its bound metadata setters are no-ops before realm teardown.
Button updaters also accept callable thenables while preserving synchronous
updater/append return values.

Current and explicitly named script variables also resolve live enabled trees,
including definitions not yet started in a realm. Removed destinations read `{}`
and ignore writes. Pending updaters pin the original definition identity, so tree
replacement cannot redirect them even when the data is identical. Callable
thenables are accepted alongside ordinary Promise results.
Native document size/depth/tree-count, JSON serialization and cloneability checks
precede tree publication; invalid replacements do not poison the live tree or
the later save queue.

Native `errorCatched` and its bound spelling retain synchronous values and the
actual return value of a thenable's `.then(undefined, onError)`, including callable
thenables and non-native chain objects. Synchronous throws and asynchronous
rejections are diagnosed and rethrown without replacing the original error.

Prompt projections include `extra` only when truthy, matching the source getter
and updater inputs for legacy `null`, `false`, zero and empty-string values.

All four `in_use` save exports also normalize native prompts when only sampling
changes: source conversion resets `forbid_overrides` to `false`, allowing card
main/jailbreak overrides, and removes inapplicable system-prompt injection fields.
Opaque native fields, other character orders and the named file remain intact.
Source preset activation also accepts finite `Number(...)`-coercible legacy
sampling values, including numeric strings and explicit null. Load, fallback
selection, transient catalogs and BEFORE settings patches retain the original
values; generation performs numeric conversion later. Named preset bytes,
connection consent and credential boundaries remain unchanged. Native preset
import/save validation stays number-only; nonfinite source values and invalid
prompt depths still reject before publication.

Approved source-browser `getPreset('in_use')` reads the active sampling aliases,
prompt order/content and public extensions, independently of the named file.
The backing provider/sampling/prompt snapshot is deeply read-only. Its public
`oai_settings.extensions` is a detached realm-local draft; editing it or a detached
Helper result does not authorize a native save. Provider connection fields and nested credential metadata stay
outside the frame. The active snapshot is bounded to 1 MiB and the same structural
limits as named preset snapshots. With explicit data approval, existing active
and named presets can be saved through owner-bound `replacePreset`,
`updatePresetWith` and `setPreset`. Each updater consumes one fresh read and its
native revision; duplicate or uncertain requests never repeat the callback or
save. The client destroys the old realm after saving and requires new inspection
and approval. Requested Prompt Manager rendering is not performed.
`createPreset` and `createOrReplacePreset` share this lifecycle: creation uses
absence CAS without selecting the new file; existing-target replacement uses a
fresh revision-bound read. Known-existing `createPreset` returns `false` without
requests or argument conversion. Stale creation never acquires overwrite
authority. Source-browser deletion and rename reuse native revision-checked
mutations and the owner-bound callback lifecycle. Active removal runs the
filtered before-change event and source-ordered fallback before the old realm
is destroyed; no replacement script execution or after-change UI is fabricated.
Browser `loadPreset` shares that owner-bound admission and filtered callback path,
selecting a named preset without editing its file. It returns `Promise<boolean>`
instead of the source synchronous boolean; callers must await it. Missing names
leave approval live. Successful selection, even of the current name, destroys
the old realm and requires a new plan approval. This does not establish complete
preset/generation compatibility.

The Helper default preset retains the source's complete bilingual placeholder
names. Omitting the preset argument in `createPreset` or `createOrReplacePreset`
uses the runtime's original mutable `default_preset` object. Nested settings,
prompt and extension edits affect later default saves; replacing the exported
helper property does not rebind the source module's default. Each native runtime
owns its default object, and the browser snapshots the installed module's object
at dispatch. Reads of saved presets remain detached, so editing a saved prompt
does not modify that default. Explicit `undefined` selects it through
`replacePreset` and `updatePresetWith`; an undefined updater result resets the
existing preset but still returns `undefined`. Missing replace/update targets
are not silently created.

Batch chat swipe replacement takes the maximum supplied array length, including
zero; only omitted arrays use old data, and missing supplied elements receive
source empty defaults. The selected index clamps to the replacement length.
`extra` alone does not select the current-message branch: it is applied only
alongside `message` or `data`, and never intercepts an explicit swipe selection.
The current-message branch follows source field presence rather than value checks: an own `message` or `data` property counts even when its value is explicit `undefined`. Such a row therefore does not enter swipe-only replacement; omitted fields remain eligible for the source swipe branch.
When current-message data or extra is applied to a row with swipe alternatives but no corresponding metadata array, native storage creates source-length placeholder slots before replacing the selected slot. This preserves later swipe positions instead of collapsing metadata to the selected index.
Numeric-keyed legacy swipe-variable objects remain visible in both read shapes;
reads do not write. Batch edits normalize them without discarding other swipes'
data, while legacy `setChatMessage` updates an in-range numeric key in place and
requires array-backed variables to expand an existing swipe array. Native and
owner-bound browser chat tests cover both.
Batch `extra` edits also update numeric-keyed legacy `swipe_info` entries in
place, preserving sibling entries.
Single-message `setChatMessage` expands the supplied or selected fallback text
in the bounded macro worker without edit/storage regex. Local macro variables
and the edited row publish in one JSONL write; global effects may precede a failed
transcript write and are never automatically retried. Owner, selection, Persona,
transcript, generation and global-variable drift reject before stale publication.
Batch `setChatMessages` still stores literal text. New user rows resolve the live
Persona name, retain explicit sender overrides and reject a late identity switch.
`createChatMessages` emits each inserted row's source `MESSAGE_SENT` or
`MESSAGE_RECEIVED` event after a requested full chat refresh; failed refreshes
emit no insertion event.
`getLastMessageId()` follows Helper `util.ts`: `Number(substitudeMacros('{{lastMessageId}}'))`. It takes no options, so JavaScript arguments are ignored and a supplied filter is never invoked. On an empty or unselected chat the built-in macro yields empty text, so the Helper returns zero. Only the separate ST macro module accepts filter and swipe-exclusion options.

`RawCharacter.find({ name: 'current' })` synchronously returns a detached v1
card object or `null`, as in the source, not a `RawCharacter` instance.
`RawCharacter.findIndex` synchronously returns an index or `-1`. Only exact
`current` denotes the selection; `CURRENT` is an ordinary case-insensitive name.
Empty names never redirect to the current card, and non-text edit targets reject.
Lookup snapshots mirror description, personality, scenario, first message and
example text at the V1 top level, including nested-only V2/V3 and Helper-created
cards. Nested values take precedence over stale V1 aliases; the nested card and
opaque fields remain intact, and lookup never rewrites the stored card.
Use `new RawCharacter(card)` for wrapper methods. They preserve the identity of
the supplied card and its nested rule/book values without cloning on reads.
Reads retain ownership checks; edits to this caller-owned object neither save
cards nor authorize regex execution. Lookup and history reads retain their
selection fences. History loading remains asynchronous. Both isolated and real
saved-script tests cover it.

 ## Current native surface


`GET` and `PUT /api/v1/tavern-helper` address global, user-owned Chat Completion preset, and character scopes. `POST /api/v1/tavern-helper/migrate` performs explicit, revision-checked, idempotent migration from the stored legacy subtree while retaining the source. These operations preserve opaque JSON and unrelated enclosing fields.

`GET /api/v1/tavern-helper/runtime` reports the persisted `native`/`legacy`/`browser` mode, revision, selection, active execution ID, script states and bounded diagnostics. `PUT /api/v1/tavern-helper/runtime/mode` is the exclusive owner switch. Native lifecycle endpoints start, stop, reload and restart script instances; event and button endpoints deliver native callbacks. Selecting legacy or browser stops native execution without automatically starting client code. Browser code requires separate exact-plan approval and durable fresh admission; an unknown/expired owner still blocks replacement until actual realm destruction is acknowledged.

| Native family | Implemented boundary | Behavior coverage |
| --- | --- | --- |
| Persistence, mode, events, buttons, variables, utility macros | Revision-checked scopes and migration; native/legacy exclusion; owned subscriptions/macros/timers; source-ordered listeners, once cleanup and synchronous `emitAndWait`; nested global initialization paths; script/button/tree APIs; global/preset/character/chat/message/script/extension variables and schemas; `_th_impl.writeExtensionField` resolves source character indices and saves through the revision-checked card path; `substitudeMacros` expands against the selected native character/chat context and persists variable effects behind chat admission fences | `api-v1-tavern-helper.test.js` |
| Chat | Character-chat message projections and swipes; mutation including message names, creation, deletion, rotation and history; source-compatible last-message index with role filters and in-progress swipe exclusion (zero for empty or unselected chat when called without options); message iframe ID parsing; history briefs sorted descending by filename; strict header preservation and admission/selection/transcript checks; character history details accept source-style object maps and empty inputs, resolve supplied character names independently of the selected group or legacy `character_name`/filename-prefix fields, unconditionally remove the first file row and reject malformed JSONL; group details read only attached chats, preserve every file row and reject invalid group catalogs or unattached files | `api-v1-tavern-helper-chat.test.js` |
| Resources | Character/persona descriptors and authenticated avatar resources; named Chat Completion presets; World Info/lorebook entries and bindings; regex adapters; character chat-history detail resolves avatar IDs or character names and unconditionally removes the first file row; supported raw JSON/PNG/CHARX/JSONL imports; bounded owned files | `api-v1-tavern-helper-resources.test.js`, `api-v1-tavern-helper-avatars.test.js` and `api-v1-tavern-helper-files.test.js` |
| Generation/injection | Per-call, named-proxy or saved Chat Completions `generate` and bounded raw-plan `generateRaw`, including source `max_chat_history` limits (`"all"` or bounded numeric value); `generate` also converts managed named Chat Completion prompt order, enablement, supported in-chat injections, raw field overrides and mapped sampling values without activation or connection changes; durable fresh admission, owner cancellation, stream/reasoning events and results; bounded function-call proposals and JSON Schema output options (proposals are returned in source shape, never executed); filtered injections shared with native preview/generation and terminal once cleanup | `api-v1-tavern-helper-generation.test.js`, `api-v1-proxy-presets.test.js` |
| Client audio | Real Music/Ambient media elements plus separate fixed-source `/beep`/`ding` notifications; explicit independent device connect for native/data-approved browser Slash; account/selection ownership and lease; once-only commands and actual receipts; fresh percentage telemetry; source end modes; settings/configuration versions; fail-closed disconnect with no automatic replay/reconnect | `api-v1-tavern-helper-audio.test.js`, `api-v1-tavern-helper-audio-transport.test.js`, `api-v1-tavern-helper-audio-http.test.js`, `api-v1-slash-native-commands.test.js`, `api-v1-tavern-helper-browser-slash.test.js`, `client-tavern-helper-audio.test.js`, actual installed Helper `client-browser.test.js` |
| Native message presentation | Same-snapshot source display regex/depth followed by native-safe-showdown-v1 sanitized semantic HTML; real client content islands, explicit node grants, literal text writes and exact committed latest-page refresh; no source DOM/jQuery equivalence | `api-v1-tavern-helper-display-http.test.js`, native formatting and client display behavior suites |
| Native management UI | Script/folder editor, enablement, data/buttons/export fields, import/export, revisioned variables, mode/context selection, script status/reload/buttons/schemas/diagnostics, bounded iframe log read/clear | Focused Tavern Helper workflow in `client-browser.test.js` |
| Source browser host | Explicit exact package/script plan approval; client-owned real DOM and source child frames; mandatory dom/network and optional data grants; independently approved managed transient generation and shared persistent prompt registrations require data plus generation; durable caller keys, serial collection watermarks, cancellable callback acknowledgements and mutation receipts; lease/restart/destruction fencing; named native resource bridge without an API bearer or saved provider keys in the realm. Generic browser networking may send permitted account data externally and is not journaled provider dispatch. Attached group Helper ordinary/named/raw calls remain transient with idle identity; source quiet selects one temporary character, including a reviewed global forced nonmember. Initial message HTML remains native-safe-showdown-v1; group tools, media, clipboard and storage remain unsupported. These paths do not establish full source compatibility | `api-v1-tavern-helper-browser.test.js`, managed browser-generation and browser owner/realm behavior suites |

Native `/inject filter={: ... :}` retains a live owning STScript closure and its
captured scope. Prompt collection copies it with a fresh bounded budget, honors
source boolean coercion and excludes failed filters with diagnostics. Generation
cancellation interrupts pending commands. Replacement, flush, ephemeral completion
and script retirement release the registration. Stored/imported filter strings
never grant execution authority and require a new owning command after restart
or external metadata changes; they are not automatically parsed on chat load.

Helper `generate`/`generateRaw` gates tool proposals and JSON schemas on the
source-defined provider allowlist. A saved Perplexity connection ignores these
options with diagnostics and continues ordinary text generation. Eligibility is
checked against the final captured source, so an explicit OpenAI or URL-only
connection still receives its tools/schema; ordinary source schema APIs and tool
history validation retain their independent contracts.

Browser inspection reports `requiredCapabilities` from the shared host startup
declarations. The installed source package imports account-backed modules and
therefore requires explicit `data` approval; lightweight DOM-only entries without
those imports can omit it. The UI never adds this approval automatically. Missing
startup approval rejects before grant persistence or durable execution admission,
instead of authorizing a realm that cannot finish initialization.

The approved browser document and its inherited relay policy permit CSP
`unsafe-eval` for the actual source Handlebars compiler, including message-bias
helpers and extension templates.
This permits dynamic code evaluation inside that already executable, isolated
realm; it does not relax sandboxing, network grants, resource authorization or
parent-owned credentials. The native VM/projection path is unchanged.

The installed-package Chrome workflow in `client-browser.test.js`, enabled with
`JS_SLASH_RUNNER_DIR`, verifies source-created script and rendered-message iframes,
real jQuery DOM, layout and click handlers, independent opaque relay/host origins,
native settings persistence and destruction/late/lost-admission fencing. Selected
avatar pixels come from native PNG resources with embedded metadata removed;
the browser API tests verify that private card chunks do not reach the document.
Approved Persona selection also returns metadata-stripped pixels in its durable
receipt. The browser replaces its current Persona image before identity bindings
and change listeners run. The installed-package workflow decodes images from real
source iframe HTML after switching away and back. Nonselected avatar retrieval
is not enabled by this bounded image map.
The four fixed upstream stock PNGs are also packaged offline and resolve only
their source `img/ai4.png`, `img/five.png`, `img/quill.png` and
`img/user-default.png` aliases. No SPA route or additional account-image access
is introduced. Companion bundle tests pin their original bytes; browser tests
decode actual rendered pixels.

Source message-avatar clicks now own real `.zoomed_avatar[forChar]` windows with
source same-identity toggling, character/Persona/system image selection,
moving-UI single/multiple windows, desktop position restore, header dragging,
aspect-ratio/viewport resize, close/image-drag cleanup and optional mouse/touch
magnification. Admitted inline thumbnail fragments retain their source filename
identity; no account image grant or legacy static route is added. Avatar setting
queries are read-only owner-bound snapshots. Final drag/resize geometry alone is
merged through revision-checked durable `avatar-ui.geometry` receipts, preserving
unrelated settings and opaque native panel fields. Failed queues never retry.
Persona/clear-chat/retirement cleanup removes bound zooms without removing
extension-owned unbound zoom elements. This does not claim the remaining
character-list/editor controls or full movable upstream page layout.

Source-browser initial rows and `printMessages` also render the localized source
`timestamp` attribute and `.timestamp` node, API/model tooltip, literal message
title/bookmark and `.mes_timer` generation tooltip (first token, reasoning and
token rate). The approved Moment bundle includes locales. Persisted numeric,
ISO, meridiem and legacy ST humanized timestamps retain source parsing; invalid
or missing dates do not become the current time. The realm-local utility cache
is bounded to 4096 entries. Initial preparation and redraw remain atomic on a
timestamp failure and never rewrite transcript rows. Unit cases and the installed
Chrome workflow cover startup events, refresh preservation and clear/redraw.

Raw transcript and display-only HTML changes both invalidate approval. The default
instrumented entry tests transport only. Neither variant proves complete source
behavior; see `client/README.md` for the focused installed-package command.


The independent browser `generation` grant is disabled by default and requires
`data`. Its named bridge delegates `generate`/`generateRaw`, per-request filters,
source generation events, model/proxy discovery and stops to the native managed
connection. Callback acknowledgements preserve requested-config mutations;
polling and large-result chunk reads never repeat listeners or provider work.
Completed callback acknowledgements immediately wake their own observation loop;
browser timer throttling no longer adds a polling delay after each acknowledgement.
Pending callbacks remain cancellable, and a failed acknowledgement is not retried.
Immediate cancel can tombstone a start that has not arrived. Lease/owner disposal
interrupts suspended callbacks while preserving completed journal results and
the unresolved realm-destruction barrier. Saved keys do not enter the document.
Persistent browser prompts use the native registry, including ordinary HTTP
previews and turns, with serial mutation receipts and collection watermarks.
Ordinary cancellation and preview disconnect interrupt suspended browser filters;
`once` expires only on terminal generation. Without `live-chat`, a committed chat
change invalidates the approved realm snapshot. Explicit `browser-v19` approval
also permits verified ordinary character generation suffixes to update the source
chat and continue callbacks and later generations in that realm. Each request
still requires parent-owned provider consent. Exact saved rows and metadata are
published frozen; unrelated plan drift or uncertain post-save presentation retires
the realm without replaying committed work. Ordinary source group `Generate` also
owns ordered member/auto-continue turns with fresh provider consent for every call,
source draft identity, per-turn sending controls and independent World Info force
snapshots. A member enters auto-continuation only after a nonempty initial cleaned
chunk; subsequent chunks, including empty ones, reach its decision callback.
Skipping continuation does not skip the next member. Later failures preserve
earlier commits. This does not establish full group/source or additional provider
wire-format compatibility. See the managed browser generation protocol in
`api/v1/reference/tavern-helper.md`.

Both Helper generation methods capture `should_stream` (default `false`) in the private per-call connection. The flag selects the actual provider request mode as well as Helper token events. Bounded one-shot JSON replies retain reasoning, usage and tool proposals; malformed or unterminated outcomes remain unknown without replay. Saved settings and ordinary HTTP generation's SSE default are unchanged.
Non-streaming Helper results bypass transcript storage regex. Helper reasoning
retains decoded provider text in both modes. Source streaming cleanup runs in the
bounded worker; its Promise return and durable journal retain raw text while
completion events receive cleaned text, as detailed below.
Both Helper methods expand configured custom stopping strings after prompt
preparation and before dispatch. All valid entries evaluate before the provider's
four-stop limit; source/model restrictions still remove unsupported stops.
Variable effects are fenced after the worker and committed before dispatch, never
repeated by duplicate admissions. Ordinary HTTP explicit-stop handling is unchanged.

Named-preset generation maps the source converter's six numeric settings, then
applies the source custom API default removal. Temperature `1`, zero penalties,
`top_p: 1` and `top_k: 0` omit those provider fields rather than inheriting active
or caller sampling values. Nondefault values and the positive token limit are
forwarded. Other preset fields are not newly inherited by this mapping.
Existing native-file values use the source `Number(...)` projection before the
sampling clamps, including finite numeric strings. Non-finite values and token
limits outside positive safe integers reject before admission/dispatch; preset
management write and activation schemas remain numeric.
The admitted `power_user.request_token_probabilities` switch requests five
alternatives through `logprobs:true`/`top_logprobs:5`, except for source-restricted
OpenAI vision, GPT-4.5, o1/o3/o4, GPT-5 and GPT-6 Astra models. Custom providers
retain their separate source behavior; custom YAML and validated settings-ready
edits keep their normal override ordering. On OpenAI, Azure and OpenRouter,
`gpt-5-chat-latest` retains the source-supported temperature, `top_p` and penalty
fields. Versioned `gpt-5.1-chat-latest` through `gpt-5.4-chat-latest` do not share
that exception. Non-chat 5.1–5.4 models retain temperature and `top_p` only without
reasoning effort. Source raw-data envelopes retain returned probabilities, without
adding token-probability UI or native accounting.
See `api-v1-tavern-helper-generation.test.js`.

Named and active `getPreset` views project existing values using source
`Number(...)`/`Boolean(...)`, including finite numeric strings, current active
aliases, explicit nulls and truthy nonempty strings. Numeric name-prefix codes
follow the same conversion: missing or unmapped codes produce `undefined`, not
`none`; saving a named preset omits that unmapped code rather than inventing `-1`.
Reasoning effort and enabled image quality use source `String(...)`, preserving
literal `undefined`, `null`, Boolean and numeric spellings on reads and in updater
callbacks. Disabled image input instead returns `disabled`. Writes still require
valid supported enum values; reading legacy data does not silently repair it.
Missing numeric fields retain native defaults;
non-finite values reject reads and updates before invoking an updater.
Helper reads and updater arithmetic verify that projected values reach callers
and persist without selecting the named preset. Active saves write every converted
public setting even when its projection is unchanged, so stored nulls and strings
normalize before generation consumes them. Source preset writes reset disabled
image quality to `auto`, normalize name-prefix codes and unlock maximum context.
`createOrReplacePreset`, `replacePreset`, `updatePresetWith` and `setPreset` accept
the source `{ render: 'debounced' | 'immediate' | 'none' }` option. It is validated
before mutation; committed `in_use` edits refresh a connected native Prompt Manager
immediately or through the script's trailing debounce, while `none` and named-preset
edits do not render. A disconnected Headless display has no render side effect.
Native preset write/activation validation and private connection fields are unchanged.
See `api-v1-tavern-helper-resources.test.js` and the actual Helper workflow in
`api-v1-tavern-helper-slash.test.js`.

Native message-variable API reads with omitted `message_id` or `latest` select
the last non-system row, returning `{}` for a nonempty all-system transcript.
Replacement and updater calls also preserve the source caller-visible normalization:
a supplied message option is changed in place to `message_id: -1` when its ID is
omitted or `'latest'`.
Source writes with those options instead target the actual final row, including
system rows; explicit positive/negative IDs also include system rows. Both paths
use the selected swipe, including canonical decimal string IDs on older rows.
Writing a numeric-keyed variables object converts it to an array in swipe order
and retains the other swipes' data. Non-finite message indices reject; finite fractional `message_id` values retain the source
range check before `Array.at()` truncation toward zero for both reads and writes, so a
negative fraction below `-chat.length` rejects instead of truncating into range. Malformed indices and writes exceeding the
8 MiB transcript limit reject without saving. Empty transcripts still reject. Native updater guards
check both the read variables and destination row before saving. Real saved-script
and concurrent-write cases are covered by `api-v1-tavern-helper.test.js`.
`replaceVariables` returns `undefined` as in the source. Updaters and merge helpers
still return their saved variable documents; deletion returns the document plus
`delete_occurred`, without exposing a replacement result through public bindings.

The source script-library search is exercised in global, selected-character and
active-preset libraries with root scripts and an expanded folder. Case-insensitive
literal names, regex names, child-only folder matches, no matches and clearing
are display-only: complete stored documents and the running approval owner remain
unchanged. Folder children retain their own name filter rather than inheriting a
folder-name match.

`browser-v81` hash-pins the source audio-store playlist watcher and routes confirmed
playlist replacements through the revision-checked native audio bridge. The
source package on disk is unchanged. Without that approved browser bridge, the
legacy source watcher is retained. Playlist publication requires fresh review;
it does not authorize playback or reconnect a native player.
The actual installed source BGM and ambient playlist editors are exercised in
headed Chrome: cancelling an item draft, cancelling the outer list after an
item confirmation, cancelling deletion, and confirming an edit plus deletion.
Only outer confirmation publishes. Reopening after fresh approval retains the
edited title and URL; the other channel, unrelated metadata, message rows,
swipes, character card and account settings remain unchanged.
The same workflows exercise cancelled imports, multi-row single imports with
blank-row filtering, and batch imports with whitespace, blank lines, omitted
titles and duplicate URLs. Source list imports retain duplicates and input
order, unlike the separate deduplicating audioImport helper. Real mouse dragging
is exercised both with outer cancellation and confirmed publication; reopening
after renewed approval retains the complete reordered list. Playback through the
native transport is described separately below.
`browser-v82` additionally hash-pins the source playlist renderer, binding its
otherwise unresolved VueDraggable to the already packaged component and using
the source script editor's fallback mouse-drag mode. Installed files are unchanged.

The actual source master switch and per-channel enable, mute, volume and mode
controls are exercised separately for BGM and ambient in headed Chrome, without
browser audio approval or a connected native device. These are account settings
edits through the source settings watcher, not playback commands. Volume zero
mutes; raising it to 100 unmutes; the four source modes cycle in source order.
Disabling the channel or master disables the corresponding controls. Fresh
review and reopening retain the saved master, volume and mode. The other channel,
provider settings, character and complete transcript remain unchanged; no player
connection or generation is created.

`browser-v84` hash-pins the source Controller, removes its iframe-local media
synchronization and delegates playback, pause, track selection and progress to
the separately connected native player. Controls observe native receipts and
read-only telemetry; mounted duplicate views share commands and discard late
results after unmount. Source range strings are converted only at the adapter
boundary; the public API still requires finite numeric percentages. `load`
selects paused and waits for finite loaded metadata without writing playlists;
superseding commands, media errors and timeout fail its receipt. Approved source
settings saves publish the matching device configuration without starting audio.
Headed Chrome verifies both channels through real source controls: explicit
native connection, play, pause, paused 0/100% seek, paused track loading, resume
and live volume configuration. It also verifies visible rejection before device
connection and without audio approval, with no iframe-local audio dispatch or
transcript mutation. Scope-specific unit tests cover metadata acknowledgements,
supersession, media errors, timeouts, duplicate views and late unmount receipts.
The same workflow selects all four modes through their source buttons and seeks
to just before the end. Real trusted `ended` events verify repeat-one retains
the track, repeat-all advances, shuffle remains within the playlist, and
one-and-stop retains the track paused at zero. Telemetry updates the source
selected option and playback icon. Source tab switching keeps its toolbox
mounted (`v-show`); hiding/reopening it neither pauses native playback nor
dispatches another command, and the next pause gesture dispatches once.
During actual BGM and ambient playback, both the channel and master source
switches stop native media and disable controls. Re-enabling retains the connected
lease but does not resume without a new play gesture.
Complete JS-Slash-Runner playback compatibility is not implied.

The actual source Vue VariableManager is exercised in headed Chrome for global,
selected-character, active-preset, chat and message variables. Invalid JSON and
array roots do not save; valid Unicode/nested object edits survive reopening.
Global/chat edits retain their owner; character/preset/message publications
require fresh review. Unrelated settings, private provider fields, scripts,
transcript rows and unselected-swipe variables remain intact. This is the
auto-saving manager, separate from the detached script-data modal above.
`browser-v80` hash-pins the source `replaceVariables` message branch and routes
it through the existing native `chat.set` data-only transaction instead of
attempting to mutate the frozen transcript. Range checks and its void return
remain; asynchronous failures use the host diagnostic channel without replay.
No source package file, account attachment or generation is created or changed
by this adaptation. Additional real-browser workflows toggle a tree-mode boolean
in all five scopes, then reopen in text mode to inspect the exact document.
The message workflow collapses/reopens its editor and clicks the source rerender
control, checking literal displayed text, unchanged transcript and a live owner.
Additional headed-Chrome workflows register a Zod schema from an enabled saved
script in each variable scope. Text-mode type/literal violations remain drafts;
another scope without that schema accepts its own document. The source tree-mode
boolean change still saves a schema-invalid object, and reopening text mode
shows the diagnostic, including after a fresh owner review. This distinction
preserves the inspected source behavior: schemas gate text-mode publication,
not tree-mode publication. Schemas remain realm-local and are not durable
authorization or backend variable validation. Additional headed-Chrome tree
workflows edit a number and rename its property in all five scopes. Escape
discards each draft; Enter commits the numeric value without string conversion
and preserves keys containing `/`, `~`, Unicode and emoji. Scoped publications
retire the realm and require fresh review before the next edit; reopening text
mode reads the exact persisted document. Unrelated documents and the unselected
swipe remain intact. Retained global/chat editors additionally exercise the
actual source context-menu Remove control and toolbar Undo/Redo, checking each
intermediate persisted document and unchanged owner before reopening. The source
VariableManager mounts scope editors with `v-if`; undo history belongs to that
editor instance, not a durable backend journal or a newly reviewed realm.
Retained global/chat editors also exercise the actual source context-menu
Insert after → Object/Array and Value controls. Nested objects preserve escaped
`/~` and Unicode keys and literal HTML-looking strings; nested arrays preserve
a null inserted before the existing string. Renaming the container and toolbar
Undo/Redo each publish the exact expected document without retiring the owner;
reopening text mode reads the same structure. The checks compare complete
settings/transcripts and preserve unrelated scopes and unselected swipes.
Nested movement and other unexercised tree gestures remain unestablished.

The actual source Logger is exercised with two enabled saved scripts and real
debug/info/warn/error console calls. Default severity exclusion, toggled levels,
regex search/clear, literal HTML text, friendly iframe names, selected-script
clearing and all-script clearing use the installed Vue controls. Clearing one
script leaves the other intact; reopening preserves the cleared runtime view.
These actions neither persist logs into settings/files nor restart scripts or
admit generations.

Public `TavernHelper` script-variable operations require `script_id` and address
that live, enabled script, not the caller. Missing targets read as `{}` and
replacement is a no-op. The iframe-style globals and `_bind` remain fixed to
their current script even if an ID is supplied. Async updaters retain their
original target and reject owner replacement, including identical data; queued
cross-script saves recheck both the target and requesting owner.

Ordinary `eventEmit` listeners are awaited in source order. A once listener is
removed before invocation, but its returned Promise does not block the emitter
or later listeners, matching the source `EventEmitter.once` wrapper. Async
rejection is observed in the owning script's diagnostics rather than becoming
an unhandled rejection. `emitAndWait` remains synchronous fire-and-forget.
Once subscriptions are consumed even when an invalid message ID causes their
callback to be skipped, in both dispatch modes. Ordinary listeners remain live.
`APP_INITIALIZED` precedes `APP_READY` on full native startup. Both source events
replay their last arguments synchronously to late ordinary, priority and once
listeners; ordinary events do not replay. A script-only reload retains that
execution's readiness, while full stop/restart clears it before notifying the
new scripts, so old cached readiness cannot duplicate startup callbacks.
Interrupted emissions cannot repopulate a later execution's readiness cache.
Wrapper identity is shared per script, event and original callback. Repeated
`eventOn` registrations remain duplicated; priority operations move only the
first matching subscription. The first registration determines the wrapper's
once policy, including re-registration after an invalid message notification or
a synchronous exception. All inert wrappers are reclaimed when their owner stops.
Extension variable IDs use source Lodash dot/bracket paths, including array
indices and the precedence of an existing literal dotted key. Reads remain
detached, writes preserve unrelated settings, and prototype path segments reject
before access. Native updaters bind their scope and path before invoking the
callback, so mutating a reused option cannot redirect the eventual write.

Shared global publication retains reference identity in a central root rather
than copying values into every script. Bound waits install configurable live
getters with the source's literal property-name semantics; public
`TavernHelper.waitGlobalInitialized` only waits. New scripts retain the existing
Mvu prebinding/empty-setter compatibility behavior. Bound Mvu waits use the
source's first/last-ten current-swipe `stat_data` check and installed
async-wait-until defaults (immediate, 50 ms interval, 5000 ms safeguard).
Native owner stop/reload rejects pending waits and removes listeners/timers.
Reserved globals and prototype paths reject. Strict bounded transcript reads
reject corrupt/unsafe storage instead of swallowing it as a source loading
timeout; unchanged files are not reparsed at each poll. Real saved-script
coverage is in `api-v1-tavern-helper.test.js`.


Native Tavern Regex formatting includes the source built-in variable macros for
all five source scopes, JSON and indented/quoted YAML output, HTML-unescaped
paths and non-mutating removal of nested `$` keys. The default message macro
selects the last row with variables on its selected swipe; explicit depth keeps
source message IDs. Standard macros run first and registered Helper rules last;
plain `substitudeMacros` does not gain these formatter-only macros. Bounded
expansion rejects visibly. Pure output cases and a real saved native script are
covered by `headless-tavern-helper-variable-macros.test.js` and
`api-v1-tavern-helper.test.js`.

Native preset-scoped Tavern Regex replacement now supports both `in_use` and
named presets with unrelated private fields. It uses the existing active or
named preset CAS writer, preserves private prompt/extension/provider leaves
server-side and never adds execution grants. Updaters bind target options before
awaiting callbacks. Missing named targets read as an empty array and replacement
is a source no-op, including an updater; creation during a pending updater
conflicts. Changing a private-bearing regex array
still rejects because that private array has no admitted item-identity contract.
Coverage includes real saved native scripts and pending owner/settings/file
conflicts in `api-v1-tavern-helper-resources.test.js`, not source DOM redraws.
Tavern Regex preset options preserve the source mutation contract: a supplied
`{ type: 'preset' }` option is materialized as `{ type: 'preset', name: 'in_use' }`
by lookup and replacement calls, matching the source helper's nullish default.

Character extension replacement uses the source shallow namespace merge, so
removed nested keys stay removed while omitted namespaces/native card metadata
survive. A genuine native `Blob`/`File` avatar now supplies a bounded PNG/APNG image
in the same atomic card publication as metadata. Intrinsic Blob size/byte reads
ignore caller method overrides; inputs and final encoded cards are bounded to
4 MiB. Image card metadata never replaces the destination card fields. Strings
retain source unchanged-image semantics rather than implicitly reading another
file; object impostors and malformed images reject before publication. Owner,
current-selection, inspected-card revision and generation fences are rechecked
after byte conversion. Native runtime rendering/selection remains separate; this
does not fabricate source DOM refresh or greeting regeneration. See
`api-v1-tavern-helper-resources.test.js`.

Worldbook adapters include the deprecated `getCharLorebooks` and
`getOrCreateChatLorebook` entry points. String character selectors resolve the
requested character rather than silently using the selected one. Character
catalogs, current character name and character-worldbook/legacy queries now
return source values synchronously. Chat-book get/create/bind rejects non-current
targets before accessing the selected chat; legacy aliases supply `current`.
Creation/binding remains asynchronous, keeps existing bindings and follows source
default name normalization. Global regex replacement also reaches the next
formatter call without restarting the same script runtime. See
`api-v1-tavern-helper-resources.test.js` and the saved-script HTTP workflow.
Regex reads now synchronously return detached source arrays, including the
legacy default global/current-character scope tags and enable-state filters.
Read projections retain source truthiness, strict numeric placements and missing
optional fields rather than inventing boolean/string defaults. Source-format
replacement serializes only recognized fields and resets `substituteRegex` to
zero, including read-then-write and identity-updater calls; no hidden raw snapshot
changes the behavior of copied versus original rules. Native-format preset rules
still retain their separate byte-preserving input path.
`importRawTavernRegex` returns a synchronous boolean: missing `findRegex` returns
false, malformed JSON throws, and successful imports immediately publish a fresh
ID and supplied script name. Native schema/size and owner checks still apply;
invalid raw field types reject before persistence instead of being coerced.
Successful native imports share the one-second replacement/updater redraw debounce:
after pending settings flush, an attached display must acknowledge redraw before
render events and `CHAT_CHANGED`. Failed imports and retired scripts do not notify.
The synchronous boolean does not wait for that deferred display lifecycle.
Legacy replacement partitions scoped rules; async updates fence both resources
before commit, without claiming an atomic multi-file transaction. Formatting
remains asynchronous through the bounded worker, not source-sync parity.
Worldbook and legacy lorebook writes publish the committed native book through
`WORLDINFO_UPDATED`; rejected/no-op writes do not, and ownership loss in a
listener prevents subsequent chat binding without erasing the committed book.
The actual saved-script consumer is covered by `api-v1-tavern-helper.test.js`.

Active native scripts receive `WORLDINFO_ENTRIES_LOADED` during ordinary, Helper
named/raw and group generation, after book loading and before scanner sorting.
Awaited listeners may edit entry objects or mutate the four lore arrays in place.
Shared object references survive the worker boundary. Replacing a payload array
property does not replace the scanner's retained local array, matching the source.
These edits affect only that prompt, never saved books; previews and source-browser
realms do not execute native listeners. Cancellation and native execution/selection
replacement fence callbacks before and after every listener and before dispatch.
Callback failures fail preparation rather than silently dropping all selected lore.
Callbacks retain the worker's deadline and payload/queue bounds, with at most 32
callbacks per job and 262144 retained/new objects. A listener cannot recursively
await another shared-worker evaluation; that rejects instead of deadlocking.
`WORLDINFO_SCAN_DONE` now retains mutable activated Maps and entry aliases,
source state/recursion/budget writeback and synchronous timed-effects methods.
Timed effects remain isolated until existing preparation-effect publication.
World Info percentage/cap checks use real packaged source tokenizers, including
the source ignore-budget/overflow ordering. After a nonempty final scan,
`WORLD_INFO_ACTIVATED` awaits the source-shaped entry array before settings-ready.
Its entry edits do not rebuild frozen prompt strings; array edits do not change
the scanner's activated Set membership. Native approved QuickReply world-info
automation uses this actual event, not a synthetic replay. All three events share
the callback limit; retained object identity is invocation-local, not a cross-worker
handle. Full prompt/history token fitting and browser synchronous tokenization remain open.
Native `WORLDINFO_FORCE_ACTIVATE` now uses a bounded execution-local queue and the
source full-entry replacement lookup, preserving selected-entry gate order.
Loaded/scan callback emissions update the current scan's shared Map; other
emissions target the next snapshot. Only the source scanner's actual reset
consumes matching claims, before final activation. Preview, empty early returns
and failure/cancellation before reset retain them; stopped/replaced owners do
not. New same-key tokens survive an older suspended snapshot's reset, and late
closed callbacks cannot enqueue. Queue entries are capped at 20000/32 MiB;
malformed or oversized batches fail atomically. No cross-worker persistent object
handles are claimed.

Approved source-browser Helper and source quiet generation now await loaded,
scan-done and final activation events in the actual source event bus. A data-only
reference graph preserves detached original collections, Maps/Sets, cycles and
entry aliases within each callback; the actual source timed-effects class runs
over transferred isolated metadata. Browser force activation uses a realm-owned
bounded queue and the same actual-reset/selected-entry rules. Preview, early-empty
scans and cancellation before reset retain pending entries. A still-pending
cancelled listener fences force emissions until it settles, as browser macro
effects already do; realm destruction clears queued work. The event bridge does
not route unrelated ordinary HTTP turns through a browser realm or claim object
identity across worker jobs.

Legacy `setLorebookEntries` uses the source deep merge: indexed array patches
retain unmentioned tail items, empty arrays do not clear existing keys/filters,
and `undefined` fields retain their saved values. Legacy reads enumerate UID keys
rather than modern display order. Replacement assigns missing UIDs randomly and
resolves duplicates with cumulative square steps modulo one million; creation
instead mutates supplied entries with the first unused UIDs from zero. Automatic
display indexes follow explicit maxima without adding `display_index` to caller
objects. Legacy `key`/`keys` and `filter`/`filters` share detached arrays on reads;
only `keys` and `filters` are serialized, so deprecated alias reassignment is
ignored. Serialization uses the legacy source defaults and drops fields outside
that projection, including modern-only opaque entry fields. Timer nulls clear to
stored zero and read back as null; negative timers and boolean recursion delays
are retained. Updaters yield before callbacks, recheck ownership and retain their
original revision fence. Unlike modern Worldbook updates, an undefined legacy
result rejects without changing the book. Source filtering requires array-valued
subsets for array fields rather than silently accepting malformed filters.
Adapter and actual saved-script tests verify returned entries and committed data.

In an approved browser realm, final-message swipe refresh updates source body,
swipe ID and a read-only counter before publishing its rendered event.
`showSwipeButtons` only updates that isolated DOM's swipe classes and existing
picker visibility, hiding controls during generation; it grants no generation
or native-UI actions. Formatter failure leaves the previous message DOM intact.
Native helpers still reject source display APIs. The installed-package Chrome
workflow is in `client-browser.test.js`; isolated DOM cases are in
`client-extension-script.test.js` and
`headless-tavern-helper-browser-bootstrap.test.js`.

The converted input, stream mode and reasoning-return choice are captured after
`js_generation_requested`; later asynchronous filters or start hooks cannot
change the admitted call's input or return shape. Stopping an unresolved request
filter cancels that invocation without waiting for the filter, reserving a journal
or stopping the script owner. Explicit pre-admission stops emit the original
source generation ID once; inactive/disposed owners receive no stop notification.
Awaited generation event listeners are also cancellation-aware. External durable
cancellation interrupts suspended stream listeners; stop/disposal does not wait
for a user callback to settle. Stopping a suspended completion listener rejects
the Helper promise without changing its already `done` provider journal, losing
the observation IDs or replaying the request. Disposed owners receive no later
generation events. See `api-v1-tavern-helper-generation.test.js`.

Helper user input is temporary prompt data, not a staged transcript row. It
expands macros and runs prompt-only input regex once, without storage-phase
rewrites; existing history keeps source depth zero for its latest reply. World
Info scans processed history within its normal depth window and current input as
separate scannable text, including history limits and replacement histories.
Active, named-preset and raw Helper calls exercise the real provider boundary;
ordinary native input retains storage regex, staged depth and transcript commits.
Stored Helper history runs prompt regex against the original text before CR
cleanup or message macro expansion. World Info therefore sees converted line
endings but still-literal message macros; final prompt assembly expands those
macros afterward. The active, named-preset and raw provider tests cover both
literal-macro regex matches and World Info matching across converted line breaks.
History regex, including its macro effects, evaluates the stored conversation
before a numeric history limit clips prompt rows. A caller replacement history
instead bypasses stored-history regex entirely, even when the numeric limit is
zero. Provider-bound tests verify the persisted variable effects and replacement
content for all three Helper generation paths without rewriting stored messages.
Stored narrator rows use the Helper source's AI-output prompt-regex placement
while retaining their system role in provider messages. Ordinary native narrator
processing keeps its separate Slash-command placement.

Active `reasoning_effort` and `verbosity` reach the actual OpenAI/custom request
through the retained source model tables, including min/max normalization,
fixed-effort models and custom `koboldcpp/<model>` handling. `auto` or a model
outside the relevant table omits the corresponding field. Named-preset generation
retains these active values rather than selecting the named file's values, and
per-call model overrides are resolved before mapping. Mapped nonempty controls
and nonempty stopping strings override custom body inclusion, followed by root
exclusions; omitted controls leave custom values intact. Changing only the custom
body's model does not remap active controls. Settings and transcripts remain
unchanged. Provider, Helper, HTTP-worker and tool-follow-up tests cover this order.

Named-preset and explicit `custom_api.max_tokens` limits retain the model-selected
native token field. Reasoning-model adaptation cannot be undone by replaying an
old `max_tokens` parameter at dispatch; ordinary compatible models retain their
normal field. Explicit `unset` removes both supported token-limit spellings.

The legacy Helper user-quote flag round-trips through active preset updates and
the revision-checked HTTP boolean `wrap_in_quotes`, without changing the upstream
preset alias table or enabling media edits. This is storage compatibility, not a
claim that native prompt assembly adds quotation marks.

Preset activation migrates legacy `names_in_completion: true` to
`names_behavior: 1` on a detached copy before Helper before-change callbacks.
Callbacks can still override the modern field; selection never rewrites the named
file. New Personas ignore orphan descriptors for unregistered avatar IDs instead
of inheriting stale placement or connections; registered partial updates retain
their existing descriptor data.

Native Helper preset rename/delete operations drain pending saves and serialize
with selection and script-tree reloads. An active deletion selects the first
remaining catalog entry; a rename preserves raw private/opaque fields in its new
copy before using that deletion lifecycle. This can select a different existing
preset rather than the renamed copy. Replacement connection changes still need
separate authorization, and duplicate script IDs fail before activation. Only
preset owners are replaced; global and character callbacks remain live. A
post-activation removal failure keeps the runtime on its replacement and reports
the error without replay. The separate native HTTP delete route remains
inactive-only; filesystem and settings updates are not a transaction.

Default provider and Helper decoding isolate indexed choice `0`, including text,
reasoning, tool proposals and terminal reason. Interleaved alternative choices
cannot contaminate the result; response-level usage remains available. Legacy
single unindexed replies are retained. Ordinary source generation opts into bounded
alternative decoding and atomic swipe persistence separately below.

Helper generation captures the active positive-safe-integer reply count with its
admitted connection, not the named preset's count. `n > 1` reaches the provider
only for the implemented source multi-choice providers: OpenAI, Azure OpenAI,
custom and xAI. Other sources omit it from settings-ready and dispatch. The
source's OpenAI o1-family single-choice rule is evaluated after per-call model
overrides; a `custom` source with the same model name retains `n`.
Only choice `0` is returned, and other choices may still be billed. Invalid active
counts fail before admission. Ordinary HTTP generation keeps its single-choice
default. Source ordinary continue also remains single-choice.

The native `/persona-lock` command and `/lock`/`/bind` aliases query and persist character/group-chat, source context-connection and default locks for the selected managed Persona. Group `type=character` binds `{type:'group',id:groupId}` rather than a member avatar. Chat writes retain opaque headers and every message behind complete transcript/group, owner and shared admission fences; connections retain source multi-connection cleanup semantics. Source default-lock on/off toggling is preserved; this global operation requires no loaded conversation and neither reads nor mutates the ambient transcript, including during generation. Duplicate command IDs do not repeat effects. An explicit lock can register the current owned avatar before firing `PERSONA_CREATED`; it does not upload an image or reload a group. See `api-v1-persona-lock.test.js` and the actual Slash HTTP workflow.

Native `/persona-get` (`/persona-data`), `/persona-create`, `/persona-update`,
`/persona-duplicate` and `/persona-delete` use source lookup, saved descriptor
fields and owned PNGs. Updates retain opaque metadata. Creation and duplication
have opposite selection defaults. Deletion uses the native dialog unless silent.
The isolated browser receives no new commands or picker/crop permissions.

Missing-current repair uses registered images in filename order and takes
precedence over the old lock when auto-lock applies. Native inspection stays
read-only. Character connection locks can target a selected card without a chat.
`/persona-set` and its `/persona`/`/name` aliases support source `all`, `lookup`
and `temp` modes. Lookup trims input and prefers a matching current Persona, then an exact
avatar ID, then source-ordered case/accent-insensitive names; ambiguous names
produce diagnostics rather than changing the CRUD ambiguity policy. A temporary
name changes only `username`, not the registered name, avatar, description or
chat lock. Explicit switches use the existing revision-fenced Persona context
publication, auto-lock and pristine-greeting reconstruction before
`persona_changed`. Missing registered avatar files reject before publication;
no avatar is imported or created. Cancellation and duplicate Slash IDs cannot
repeat the selection. Browser notifications and arbitrary avatar import remain
outside this native command.
Subsequent `/send` calls use the current display name/avatar, including temporary
aliases, in the same captured native input-macro context. An identity change
across awaited preparation rejects before message or variable publication.

`/persona-sync` (`/sync`) atomically updates only user-row names and forced
avatars in the selected chat, using the current display name/avatar.
It retains source inclusive range parsing, case/accent-insensitive `from`
filtering and default quiet behavior; hidden user rows are included. Text,
swipes, variables, opaque fields and the metadata header survive unchanged.
After saving, native `/chat-reload` behavior applies even for an empty match set.
Listeners see the new snapshot after the connected display confirms the redraw.
`quiet=false`/`off`/`0` requests a connected native confirmation dialog
with source all/range/from wording; only explicit OK updates history. Cancel or
dismissal returns an empty pipe without writes/events. Approval remains bound to
the captured owner, selection, Persona, transcript and idle generation state;
stale approval cannot overwrite newer data. Disconnected or isolated browser
execution cannot borrow native consent. Duplicate command IDs and display
receipts observe the admitted outcome without repeating the dialog or update.

`/cut` removes an inclusive message range; numeric `/del` (`/delete`, `/delmode`)
selects a tail range with the source Number/parseInt behavior. Both return raw
selected text with a newline after each row. Unless `toolcalls=false`, deleting
an ordinary assistant row also removes the contiguous preceding hidden tool
invocation rows; those extra rows are not added to the returned text.
Each selected deletion preserves the header/opaque data, marks the chat tainted
and awaits any connected display after committing and before `MESSAGE_DELETED`
with the resulting message count. Cancellation,
owner loss or a listener's newer transcript edit stops later writes without
rolling back earlier committed deletions; repeated HTTP IDs never resume them.
An argument-less `/del` rejects instead of fabricating browser deletion mode.

The native Slash catalog includes source `/messages` (`/message`) against the
actual selected transcript, including author names, hidden/narrator role
filters and strict inclusive bounds. As in the actual source callback, omitted
`names` includes authors and omitted `hidden` excludes hidden rows; the help
metadata does not inject runtime defaults. Explicit arguments retain their
source Boolean behavior. It returns stored text without display formatting and
preserves once-only HTTP observations.

The reader keeps raw row truthiness and source interpolation/join coercion rather
than normalizing through Helper DTOs: legacy numeric bodies remain visible,
truthy imported user/hidden flags retain their meaning, and a missing author is
not silently converted to an empty name. It neither emits events nor rewrites
the JSONL while querying those rows.

Non-DOM additions include `/fuzzy`, array/list wrap and unwrap, sentence trimming
and `/getchatname`; variable flush keys can come from closures. These commands
do not establish the missing UI, full QuickReply lifecycle, group/tag selection
or guest-extension lifecycle.
`/if`, `/while` and `/times` retain source quoted string and closure command bodies,
including quoted repeat counts, zero-based `timesIndex`, unary conditions and the
default 100-iteration guard. `guard=off` removes that guard, not native execution
limits. A command ID still observes its original loop result without repeating
completed variable writes.

Named `/run` (`/call`, `/exec`) now also reads the account's actual QuickReply
sets. Closure-variable precedence stays intact. Source resolution searches
global, chat and character links in order, then uses the first dot for an
explicit set/label lookup; group contexts do not inherit character links.
Hidden replies and disabled/invisible button settings do not block explicit
execution. Legacy sets/settings migrate only in memory. Replies run with fresh
argument macros and no caller-local variables or input pipe, while sharing the
native command's cancellation and resource bounds. The reader rejects unsafe,
corrupt or oversized snapshots rather than silently dropping them; limits are
512 files, 1 MiB per file, 8 MiB total, 4096 replies per set and 65536 UTF-16
code units per message. Duplicate HTTP IDs do not reload or replay changed code.
This implements explicit slash-script replies, connected `disableSend` draft
replacement, individually confirmed native sends and independently approved source-browser send handoff, not the upstream QuickReply UI or full automation. Native startup execution has the separate explicit approval described below. Draft replacement
uses source macro substitution and the trailing space, focuses the actual input, returns an empty pipe and
does not parse slash-looking text. Named execution ignores draft injection and
keeps argument macros out of composer substitution. Missing native connections
fail before macro effects. Approved browser QuickReplies instead capture the
source realm's actual `#send_textarea`, retaining its identity across reads,
macro publication and writes through owner-bound Slash callbacks. The callback
acknowledges focus only after the real textarea receives it. Browser policy may
require a fresh source UI gesture; no focus permission is silently granted.
Failed focus rejects the receipt without rolling back earlier macro effects or
the literal draft write. Removed, replaced, disabled or read-only inputs fail
visibly; duplicate observations do not replay the callback. Browser realms cannot
inherit native input authority. These explicit commands do not install automatic
triggers or arbitrary guest commands; native startup has its own authorization.

QuickReply closure libraries also support source `/import from=Set.Label` with
multiple names and `as` aliases. Only direct top-level `/let`/`/var` closure
declarations are selected, with first-definition precedence; parsing never runs
library statements, immediate closures or macros. Import searches global and chat
links but deliberately omits character links, unlike named `/run`; explicitly
qualified libraries remain readable even when `disableSend` is true. Native
reserved variable keys and the inspected command catalog still apply. Imported
closures share their caller's ownership, cancellation and execution limits, and
duplicate HTTP IDs observe the original outcome. `/qr-arg` supplies source
argument defaults without overriding existing exact arguments, including inherited
ones; wildcard defaults retain the source overwrite behavior. These operations
do not implement QuickReply management, composer sends or automatic triggers.

Read-only `/qr-set-list` (`all`, `global`, `chat`) and `/qr-list Set` expose source
JSON name/label arrays through the same inspected catalog. They preserve filename
or link order, repeated sets and labels, and hidden/empty labels. Missing links
are filtered; a missing named set produces a native diagnostic and empty pipe.
Directory reads do not execute replies, inspect character cards, alter sets or
bless management/automation compatibility. Previously admitted IDs retain their
original result after library changes; fresh IDs read the current bounded files.

Global `/qr-set`, `/qr-set-on`, `/qr-set-off` and selected-chat
`/qr-chat-set`, `/qr-chat-set-on`, `/qr-chat-set-off` persist source set links.
Add-existing is a no-op (including visibility); remove/toggle consumes only the
first repeated link. Opaque settings/config fields and raw transcript rows remain
intact. Global edits preserve private provider/vault data; chat edits use the
existing strict character/group metadata publisher and active/unresolved admission
fences. No-op chat commands do not create headers; real headerless metadata edits
do. Owner, selection, revision and cancellation are rechecked before publication,
and repeated HTTP IDs observe the original outcome rather than toggling again.
These settings mutations do not establish QuickReply button rendering, automatic
triggers or composer execution compatibility.

Account QuickReply V2 management is separately available through
`GET`/`PUT /api/v1/tavern-helper/quick-reply-settings`. It exposes only the four
typed account flags and ordered global/character set links, with an independent
revision over V2 and legacy fallback state. Duplicate links and visibility survive;
reads retain unknown sets with warnings, while saves require existing sets.
Latest unrelated settings, provider secrets and surviving opaque V2/config/link
fields are preserved but never exposed. Limits are 4096 aggregate links, 1024
character configs and 16 MiB account settings; see the [API contract](api/v1/README.md#account-quickreply-settings).
This management endpoint does not write chat metadata or set files, execute code,
grant automation/send approval or start generation. Caller-owned browser modules
still do not load account settings automatically; no browser bridge version or
source-browser behavior changes with this API.


`/qr-get` reads the source QuickReply JSON projection by exact set and label or
numeric ID, including source defaults, first-duplicate selection, ID precedence,
legacy in-memory slot migration and context-set resolution. It omits runtime hooks
and opaque storage fields. Missing targets return empty pipes; missing selectors
also emit the source diagnostic. Reads are link/visibility-independent and never
execute a reply or install automation. Helper, HTTP and approved-browser callers
share bounded reads, cancellation/owner fences and immutable duplicate receipts.

`/qr-create`, `/qr-update` and `/qr-delete` manage replies in existing sets through
the same native catalog, including approved browser Slash invocations. They retain
source duplicate selection, ID precedence, empty-label support, the plus-two ID
allocator and update body/flag defaults. Writes do not execute reply code or
install triggers. The inspected source file is replaced atomically after queued
saves and ownership/account/selection/library rechecks; unrelated files and opaque
stored fields remain intact. Legacy slots migrate only at successful publication.
Migration retains source defaults for V2-only icon/label-display/automatic-recursion
fields; ignored legacy fields cannot become active after an unrelated set or reply edit.
Limits apply to the final set and total library. Missing targets yield source
diagnostics/empty pipes; storage, cancellation and publication errors still fail.
Duplicate IDs never create twice, reapply an update or remove a later replacement.
Context-menu rendering, button rendering, automatic triggers and composer
execution remain separate compatibility requirements.

`/qr-contextadd`, `/qr-contextdel` and `/qr-contextclear` manage source context links
through the shared atomic reply publisher. Add keeps duplicates and explicit
chaining; delete removes only the first resolved match; clear removes all links.
Integer ID precedence and clear's unnamed-label fallback match the source.
Missing context sets and an earlier dangling link during deletion produce source
diagnostics, not silent repairs. Clearing dangling links is supported. Empty clear
and absent-link delete do not rewrite or migrate files. Context writes retain
automation fields and opaque data and never execute linked replies. Helper,
HTTP, approved-browser receipts and actual installed-JSR Chrome calls cover them.

`/qr-set-create`, `/qr-set-update`, `/qr-set-delete` and their source
`qr-presetadd/update/delete` aliases manage set files. Create replaces replies and
resets the ID counter, including an existing set; update retains replies and
resets omitted `nosend/before/inject` flags. Create/update honor `name` overrides.
Delete preserves stored links, which become dangling until independently edited.
New names use source filename sanitization with explicit collision/invalid JSON
filename rejection; existing sets keep their inspected file. Atomic writes,
directory synchronization, final inventory limits, queued-save/context fencing
and immutable duplicate receipts also apply to set management. Native Helper,
HTTP, approved-browser and installed-JSR Chrome workflows exercise these commands.

`/qr N` uses source zero-based global/chat link order, including repeated links,
hidden replies and invisible buttons but not character links. It starts a fresh
scope without named-argument macros and prevents reentrant indexed execution.
Invalid indices diagnose and return empty; `/qrset` only diagnoses deprecation.
Input injection reads the explicitly connected native draft, or the approved
source browser realm's captured textarea, and joins it in source
`placeBeforeInput` order. Native operations retain the surface handle; browser
operations retain the same source node without native composer authority.
Empty draft input keeps the source trailing space. Slash input runs as STScript
when sending is enabled; `disableSend` writes macro-expanded literal draft text
without sending and focuses the real textarea. Indexed empty replies write one space in this mode; named empty
replies remain no-ops. Native plain-text sending substitutes source macros, writes and focuses the actual
draft, then requests a fixed-caption confirmation for that exact literal text. Cancellation keeps the draft
and returns an empty pipe; confirmation uses the client's existing durable generation admission,
regardless of the manually selected generation type. The captured intent is `continue` only for an exactly
empty draft in a character chat with truthy `power_user.continue_on_send` and a final non-user/non-system
message; whitespace, groups and all other cases remain `normal`. The protocol has no pending attachment
path. This follows `sendTextareaMessage` in the inspected sibling `public/script.js:1732–1766`. The fixed
continue confirmation explicitly says it continues the last character response. Script callers cannot
supply the intent. The command waits for admission, not provider completion.
Whitespace-prefixed or macro-expanded slash text follows source `processCommands`: clear the composer,
run a fresh unscoped script, discard its pipe and do not dispatch a provider. Reentrant indexed chat-input
execution still suppresses sending. These paths share cancellation and execution limits.
Native, HTTP and actual Chrome checks cover native sending, explicit rejection and immutable receipts.

Source-browser plain QuickReply sending requires independent `send`, `data` and
`generation` approval and enters the source ordinary `Generate` lifecycle.
Started listeners run before reading the actual textarea for `processCommands`;
handled Slash input stops without provider dispatch, and after-commands listeners
precede ordinary input and attachment preparation. The trusted parent confirms
the final literal input and canonical target through the existing generation
consent routes, never through a detached send admission. Tokens remain parent-only;
cancel is the default and code-plan approval is not per-call consent.
Active source prompt/filter registrations and rendering callbacks remain part of
the ordinary pipeline. Pending text attachments use the shared approved picker:
preparation uploads once, rejection/cancellation retains the selection, and a
successful input-commit consumes only the exact captured selection. Newer drafts
and file selections are not erased by late completion. No lost reply authorizes
re-execution. Persistent outcomes use ordinary caller-key observation.
The composer runs source `substituteParams` once in the approved realm. Named
replies can read `{{input}}` without injecting the draft. QuickReply trailing
space remains significant: whitespace is normal input, and named empty replies
remain no-ops. Exactly empty character continuation additionally requires no
selected attachment. Newly generated HTML still requires `live-chat` or a new
review; this path does not grant automatic QuickReply execution.

The native parser intentionally fixes the source split-count cursor overrun after
a closing quote: EOF does not append `undefined`, and a following pipe or closure
delimiter remains a delimiter instead of becoming command-body text.

The catalog also supports `/char-get` (`/char-data`) for source-shaped character
and field reads, `/message-role` for sender-role queries and revision-fenced
message edits, and `/message-name` for sender names and matching Persona/character
avatar metadata. Name matching preserves current-identity, avatar and source-order
precedence, including case/accent folding and default-avatar fallback. Native
sender events follow persistence and do not overwrite newer listener edits.
Negative indexes follow the source callback, invalid roles only query, and every
valid role write clears non-narrator message types and publishes edited/updated
events even when the role is unchanged. Repeated HTTP IDs do not repeat mutations.
These adapters do not provide source toast/popup DOM equivalence, thumbnail routes
or message DOM replacement. The connected bounded native popup/toast sinks below
are a separate capability, not source UI parity. See
`api-v1-slash-native-commands.test.js`, `api-v1-tavern-helper-chat.test.js` and
`api-v1-tavern-helper-slash.test.js`.

Indexed `/getvar` and `/getglobalvar` preserve matched JSON `null` as the pipe
string `null`. The selected character's derived avatar filename is available
through `/char-get field=avatar` even when it is absent from the stored card.
The same favorite projection is used for full-object and `field=fav` reads,
including V2/V3 cards storing it only in `data.extensions.fav`.
The selected character's `field=chat` and full-object `chat` reads share the live
conversation ID; other-character reads retain the card's stored chat value.
`/upper`, `/lower` and `/substr`, including their aliases, return empty text for
non-string closure inputs without executing the closure or aborting the pipeline.

`/prompt-post-processing` (`/ppp`) queries without writing and selects the eight
source UI options: `none`, `merge_tools`, `semi_tools`, `strict_tools`, `merge`,
`semi`, `strict`, `single`. Selection trims/lowercases input; `none` stores/returns
empty text and queries as `none`. Invalid modes, including historical `claude`,
stop the pipe before later writes. The fixed setting adapter preserves generic
connection-edit restrictions and fences revision, ownership and cancellation.
Actual provider dispatch tests cover subsequent admissions using the selection
while earlier admissions retain their captured format.

`/getglobalbooks` and `/getentryfield`, with their source lore/wi aliases, use
the native selected global books and bounded raw World Info reader. Field reads
preserve exact UID matching, source defaults and macro/array/tag-name output;
unknown fields do not expose opaque entry extensions. Missing books return an
empty pipe, while unsafe paths, corrupt storage and oversized books reject
without running subsequent commands. Real Helper execution and HTTP observation
tests retain the original read across retries after book edits. No editor,
toast, token-budget or browser lifecycle parity is inferred from these reads.

`/findentry` (`/findlore`, `/findwi`) uses the source Fuse scoring over bounded
raw entries, including nested fields, boolean queries, source-order ties and
valid UID zero. Stored entry text is not macro-expanded before search. Actual
Helper pipelines can feed the UID into `/getentryfield`; repeated HTTP IDs
retain the original UID after a different entry becomes the best match.
Search CPU runs in the shared bounded Worker with a two-second deadline.
Pathological queries cannot occupy the HTTP event loop; timeout recovery and
instance-bound cancellation retain the no-later-effects/no-replay boundary.

The source `/getchatbook`, `/getpersonabook` and `/getcharbook` families also
support native empty-book creation and binding, with their lore/wi aliases,
source `create` defaults, explicit names and unique generated fallbacks.
Character queries preserve current/avatar/name precedence and source array
behavior, including `type=all` not creating from an empty primary slot.
Non-current primary creation rejects rather than reproducing the source's
wrong-current-character write; explicit additional creation uses its resolved
target. Existing Persona avatars, complete chat/card/settings preflight,
generation admissions and revisions fence writes. Cancellation guards survive
an early Slash result and prevent later asynchronous writes. Unexpected partial
multi-file outcomes remain inspectable and are never automatically replayed.
This does not add editor/toast or full source Slash compatibility.

World Info entry mutations include `/createentry` (`/createlore`, `/createwi`)
and `/setentryfield` (`/setlorefield`, `/setwifield`). Creation uses source
template defaults and the lowest free raw storage key; field writes retain
source type/array/filter conversion and strict-UID imported-data mappings.
Missing targets/unknown fields are non-writing diagnostics. Native path, book
size, revision and per-command cancellation checks remain authoritative.
Successful persistence emits `worldinfo_updated`; duplicate HTTP IDs never
repeat the write or its event. This is not the remaining upstream Slash catalog.

The source `/instruct-on`, `/instruct-off` and `/instruct-state` (alias
`/instruct-toggle`) use the existing active Instruct revision and change only its
enabled switch. Empty/non-string state arguments query; supplied strings use
source true-boolean parsing, not implicit inversion. Real Helper exports and
HTTP admission tests cover results, cancellation and duplicate observation while
preserving template data, private leaves, context and provider settings.
The switches do not select templates or synthesize browser input/change events;
full Instruct generation compatibility remains separate.

`/context` adds source default-Fuse context selection and a non-writing current
query/miss path. Selection synchronizes both native/source names and applies
source controls, defaults, global flags and legacy story migration while
preserving unrelated/private active fields. Exact same-name bound Instruct
selection requires an already enabled mode; implicit enabling rejects before
flush. Already selected paired templates retain their active edits. File,
active, binding and global-control drift after awaited saves reject before the
single settings write. Real Helper/HTTP tests cover cancellation and duplicate
command observation; ordinary HTTP template activation keeps its separate
semantics. This does not claim browser control events or complete Instruct.

`/instruct` also implements source default-Fuse template selection and explicit
mode enabling, plus the non-writing enabled-only query and `forceGet=true` query
while disabled. Migration/default/control conversion is shared with `/context`
binding. Current template edits survive re-enabling; an already current enabled
selection is a no-op. The resulting binding selects only an exact paired context
and publishes both template effects together after owner, file, active and global
revision checks. This explicit command may enable the existing switch; implicit
`/context` selection still rejects hidden enabling. HTTP duplicate/cancel rules
remain authoritative, and provider-format/full Instruct compatibility stays
separate.

The source `/sysprompt` (`/system-prompt`) and its on/off/state commands are
native. Disabled lookup and selection require `forceGet=true`; a forced query
never enables. A permitted named selection uses case-insensitive exact matching
before default Fuse, enables the switch, and reloads even the current name.
Only source system-prompt fields change; omitted/falsy content and post-history
reset to empty while other active private/opaque data stays server-side. File
and active revisions and the executing owner are checked after queued saves
drain. State aliases preserve source query/set semantics, not implicit toggling.
Real Helper exports and HTTP duplicate/cancel paths share this native lifecycle;
legacy migration dialogs and browser control events are not synthesized.
These settings are distinct from Chat Completion Prompt Manager entries and do
not add text-completion provider support.


The source `/getpromptentry` and `/setpromptentry` families, including their
plural aliases, expose active prompt enablement with exact names/identifiers,
repeated selectors, source simple/list/dict reads and deduplicated
toggles. Writes retain prompt content, unrelated orders, opaque fields and
provider state. Real Helper execution and HTTP preview tests verify that the
same active-order changes affect prompt assembly; cancellation prevents later
writes and duplicate command IDs do not toggle again. Token counters are not refreshed.
In an approved browser, a saved `/setpromptentry` or `/setpromptentries`
updates the read-only order before the next command. Captured rows stay frozen;
local extension drafts survive. The panel redraws asynchronously, with a dry run
only when generation is approved and a character is selected. Missing selectors
do not trigger a redraw. An unacknowledged save requires review, not replay.

`/listinjects` reads the selected character or attached group chat's saved
`script_injects` verbatim, including filter strings and opaque fields. Native object, pipe,
console and none returns do not expand macros, execute filters or persist
empty defaults. Missing metadata or no selected chat returns an empty object;
headerless groups remain headerless, and queries remain available during shared-chat
generation admissions. Detached group references and corrupt/oversized native
transcripts reject before output or later pipeline writes. Approved browser execution also
provides actual sanitized HTML/text popups and toasts over the frozen selected
chat snapshot. Browser list chat-output modes use data-approved `messages.system`
to publish one generic system row durably without regex, macro or filter execution.
With `live-chat` the saved row renders before pipeline continuation, without
message events or metadata changes. Otherwise publication retires the old plan
and fresh explicit approval renders the row. Uncertain operations never replay.
Native `chat-text` appends an escaped generic system row; `chat-html` converts
Markdown using the existing `native-safe-showdown-v1` policy before the same
durable append. Safe tags remain, all attributes and active/embed subtrees are
removed. This is deliberately stricter than browser Showdown/DOMPurify, not DOM
equivalence. Neither re-evaluates stored macros, regex or filters, nor requires
a connected display. Both use the same guarded native chat writer.
Both preserve headerless groups and reject active/shared or unresolved admissions;
full serialized publications above 8 MiB reject without truncation or partial rows.
Native `popup-html` and `popup-text` now await dismissal on an explicitly connected
native display surface; the omitted return still means `popup-html`. Text stays
literal. Markdown uses the separate fixed `native-safe-showdown-v1` tag-only
policy, not the source browser's DOMPurify/settings/hooks. Only a confirmed close
advances the pipe. A 500 ms owner heartbeat renews the display lease; cancellation,
selection/view changes, disconnect or the five-minute delivered deadline close or
invalidate the pending operation without replay. Slash additionally retains its
earlier 30-second whole-execution deadline. These outputs never append a
transcript row or grant generation, media or send authority. Native `toast-html`
and `toast-text` use the same explicit connection and fixed native-safe policy,
but await only `{ shown: true }` mounting confirmation, then return an empty pipe
immediately without awaiting dismissal. The parent client shows independent
non-modal notifications for five seconds with explicit dismiss buttons and no
focus movement; at most three may be onscreen, and capacity exhaustion rejects
rather than displacing a notification. Selection/view changes or disconnect
remove them. Toasts use the ordinary eight-second delivery timeout, never popup
heartbeats or `dialogCommandId`; uncertain delivered outcomes do not replay.
Upstream `SlashCommandReturnHelper.js` converts first, calls `toastr.info` and
returns an empty pipe without waiting for a timeout. Native confirmed mounting,
fixed duration/capacity and `native-safe-showdown-v1` are a distinct bounded
contract, not toastr or full source presentation parity. Isolated-browser
`nativeComposer: false` commands cannot inherit this native output capability.
Real Helper exports and HTTP tests cover durable HTML/text rows in character and
headerless group chats, duplicate command observation, and
text/Markdown toast mounting, continuation, cancellation, character/headerless-group
read-only output and duplicate observations without writes or replay;
actual-package Chrome tests cover separate approved-browser presentation.
Source text conversion precedes all native sinks, including object/console/none;
malformed injection entries and uncoercible included variable values reject
without output or later pipeline writes. Failed HTTP observations remain failed
after storage repair; only a new explicit command ID reads repaired state.
This is not the live Helper `injectPrompts` registry or source `/inject` and
`/flushinjects` execution compatibility.

Standalone native `/popup` now uses the source callback's original-value default
pipe, regardless of dismissal choice; `result=true` instead returns `1`, `0` or
an empty string for OK, Cancel or Escape/normal close. It requires an explicit
connected native surface and never sends or persists a chat row. Source boolean
parsing retains true-by-default `scroll`, false-by-default `large`, `wide`, `wider`,
`transparent` and `result`; `okButton` defaults to `OK`, and an absent/empty
`cancelButton` hides Cancel. Empty OK text leaves its button visible. Captions and
`tooltip` are plain text. The callback-only `header` option is accepted despite
its omission from upstream registration. Body/header are raw HTML, never Markdown;
server-generated sanitized output uses the fixed native tag-only policy, which is
deliberately narrower than source DOMPurify and arbitrary source DOM. Limits are
65,536 body characters, 8,192 header, 4,096 tooltip and 256 per button caption;
generated body/header HTML is capped at 262,144/32,768. The distinct `showDialog`
wire action and exact `{ closed: true, choice: 0 | 1 | null }` acknowledgement
leave `showPopup`/`showToast` unchanged. Cancellation and owner/account/selection/view
loss retain the popup heartbeat/deadline fences and no-replay behavior. This is
bounded native presentation, not full Slash/API or source UI parity; compatibility
flags remain false and isolated-browser callbacks cannot borrow native authority.

Native `/buttons` follows readable upstream registration/callback
(`slash-commands.js:2773–2819,4021–4131`) and variable resolution
(`variables.js:218–232`). Required labels resolve chat → global → literal with
existing variable conversion and `JSON.parse` coercion, never closure scope.
Invalid JSON/non-array/empty lists and missing/empty string captions return `''`
before display admission. String entries normalize to `{text}`; unrelated object
fields are ignored. Single mode returns a caption or `''` on dismissal. Multiple
mode returns a JSON caption array in toggle insertion order, retaining duplicate
captions; dismissal and empty confirmation return `'[]'`. `multiple` defaults
false with the source true predicate. Cancellation/owner loss throws and fences
later effects; isolated-browser callbacks cannot borrow native display authority.

The distinct `showButtons` action carries exact `{multiple,labels}` options and
raw HTML text. Server-only tag-sanitized HTML is rendered without Markdown or
DOMPurify/source DOM parity. Native `showButtons(surface,text,buttons)` returns
index arrays/null, with exact `{closed:true,selection:number[]|null}` receipts:
indexes are unique, zero-based, unsorted, in range; single mode requires one.
Limits in UTF-16 code units: 1–128 labels, 4,096 nonempty caption, 256 icon,
4,096 tooltip, 65,536 serialized options and raw body, 262,144 sanitized HTML.
Server/client independently enforce all bounds; otherwise-valid over-limit inputs
reject explicitly. Truthy primitive metadata stringifies; falsy non-string values
are absent; empty strings remain. Object/array metadata explicitly rejects.
Icon edge whitespace is trimmed. Icons permit only whitespace-separated `fa-[a-z0-9-]+` tokens from the native
bundled solid Font Awesome font, not arbitrary CSS/remote fonts or source theme
parity. Caller HTML, format/header/dialog/node/message/focus fields are forbidden.
Modal heartbeat, surface lease, deadlines and terminal no-replay fences match
`showDialog`. Full Slash/API compatibility flags remain false.

Native `/input` (alias `/prompt`) follows readable upstream registration and
callback (`slash-commands.js:2500–2577,4295–4331`) through a separate `showInput`
action, not the chat composer. The prompt may be omitted. Body HTML is raw,
never Markdown, and only server-generated fixed-policy tag-sanitized HTML is
rendered; this is narrower than source DOMPurify, not source DOM parity.
String-only `default`, `placeholder` and `tooltip` default to empty text;
`large`/`wide` use the source true predicate. The absent OK caption is `Ok`;
an explicitly empty caption uses source Popup INPUT's `Save` fallback.
`rows` defaults to 4, including string-to-number NaN; positive fractions truncate
as a textarea row assignment. The normalized integer must be 1–100; invalid or
out-of-range values reject before display admission rather than silently clamp.

`showInput(surface,text,input)` returns a string or null. Exact receipts are
`{closed:true,value:string|null}`: empty confirmed text is success, whereas
Cancel and Escape/normal dismissal are null. Only the selected truthy
`onSuccess`/`onCancel` handler is closure-checked after a confirmed receipt;
its pipe is discarded, its error propagates, and its execution shares the
caller's budget, abort and owner fences. The command returns entered text or
`''` for cancellation. Failed, cancelled, stale or uncertain display operations
run neither handler and never replay. It shares `showDialog` modal heartbeat,
lease and pending/delivered deadlines. Isolated browser callbacks remain
source-owned and cannot borrow this native display connection.

All eight input option fields are required canonical data properties:
`{defaultValue,rows,wide,large,okButton,placeholder,tooltip,submitOnEnter}`.
Limits in UTF-16 code units are 65,536 default/result/raw body, 256 OK caption,
4,096 each placeholder/tooltip, 131,072 serialized options and 262,144 generated
HTML. Caller-generated HTML and format/header/dialog/buttons/node/message/focus
fields are forbidden; server/client enforce bounded options and exact receipts.
At call time, `submitOnEnter` reads account `power_user.send_on_enter`: numeric
1 enables it, numeric 0 enables it only for a nonmobile admitted native device,
and other values disable it. Missing native device facts retain desktop behavior;
no server user-agent or browser-global guess is used. The client admits mobile
at width ≤620. When enabled, unmodified Enter confirms a single-row input;
Ctrl+Enter also confirms multiline input, whose plain Enter remains a newline.
Alt/Shift/composition never confirm; disabling this option also disables
Ctrl+Enter confirmation. Buttons remain usable. This is bounded native
presentation, not full Slash/API compatibility; compatibility flags stay false.

Native `/hide` and `/unhide` await a connected display without message events.
`/hide` and `/unhide` persist source-compatible visibility flags with inclusive
nonnegative ranges, last-message defaults and exact trimmed name filters. They
preserve transcript metadata and native admission/ownership fences; duplicate
HTTP IDs do not repeat changes. `/message-name` also rechecks command-level
cancellation after asynchronous avatar lookup and before later message events.
Native `/message-name` and `/message-role` writes await a connected display
between `message_edited` and `message_updated`, including for unmounted rows.
Already committed effects are not rolled back. Source DOM refresh remains a
separate unsupported native contract.

`/addswipe` (`/swipeadd`) and `/delswipe` (`/swipedel`) use source manual-swipe
metadata, optional selection, one-based deletion arguments and zero-based
results. Native writes atomically retain the transcript/header and opaque fields,
align existing swipe variables and metadata, and recheck owner, selection,
transcript snapshot and generation fences. Native deletion shifts both arrays
and legacy numeric-keyed objects before emitting events, preserving sparse
slots and unrelated fields. Navigation, deletion and legacy single-message edits
accept canonical decimal-string selections. Default deletion never guesses a
missing selection or clamps an invalid one to another branch.
Deletion/selection events follow publication; listener edits
are never written back over. A connected native display confirms the saved revision
after deletion events and before selection events, including for `/swipe`.
Counter-only changes refresh without a selection event. Actual Helper exports and HTTP admission tests cover
mutations, cancellation and duplicate observation. `/swipe` additionally navigates
saved alternatives, captures ad-hoc current-branch metadata, restores selected
metadata and follows source left wrapping/right loop/none behavior. Pristine
greeting text templates remain intact. Default/false `await` returns the pipeline
before the scheduled navigation; `await=true` waits for publication and selection
events. Background operations retain the script owner, original deadline and
cancellation; HTTP admissions stay running through event delivery and never replay
duplicate IDs. Stopping or aborting the owner cancels queued navigation. Live
generation work is polled every 100 ms for up to 10 seconds; timeout emits a
diagnostic and skips navigation. Cancellation and owner loss interrupt the wait,
and uncertain outcomes still block history mutation after worker drain. Animation,
rendered/token-counter events and overswipe generation or branch editing remain
explicitly unsupported. Unsupported overswipes fail before writes or provider
dispatch. See
`api-v1-tavern-helper-chat.test.js`, `api-v1-slash-native-commands.test.js` and
`api-v1-tavern-helper-slash.test.js`.

Native `SillyTavern.swipe` and `getContext().swipe` expose `left`, `right`,
`to`, `state` and `isAllowed`. Direct navigation shares the execution's
in-progress state with `/swipe`, preserves per-branch edits and waits for a
connected display before selection hooks. Picker navigation can address a
non-final mounted message without rewriting sibling rows. Stale message
references do not select another row. This does not expand the reviewed
browser grant or implement animations or overswipe generation.
On a connected native display `swipe.hide`, `show` and `refresh` control
reply selectors independently of sending. Hiding retains read-only counts
unless `hideCounters: true` suppresses the last count. Each script can only
release its own lock. Counts track the mounted rows, not unsaved edits.

The native `/delname` and `/cancel` commands share source character lookup,
delete every exact resolved sender in one revision-fenced write and preserve
the header and retained opaque rows. Ownership, cancellation, transcript and
generation changes during lookup prevent late deletion; duplicate HTTP IDs
cannot delete newer rows. A match awaits native `/chat-reload` behavior,
including greeting creation for eligible empty chats. A miss never reloads.
Coverage lives in the chat adapter,
native Slash and actual Helper/HTTP Slash tests listed above.

The native `/sys` and `/nar` commands persist source-shaped system-narrator rows,
with source names, quoted-literal options, bias-only hiding, compact/manual
metadata, macro substitution and negative-depth insertion. Return modes are
`none`, `pipe`, JSON `object`, native-log `console`, escaped durable `chat-text`,
fixed-policy durable `chat-html` and the connected native `popup-text`/`popup-html`
and `toast-text`/`toast-html` sinks above.
The shared native return adapter also covers `/comment`, `/send`, `/sendas` and
`/char-get` (`/char-data`). A message command's chat return adds one generic system
row after the original message event, without another macro/regex pass or event;
only `chat-html` performs the additional fixed-policy Markdown conversion.
Popup/toast sinks add no further row, but message commands still commit
their original row before the sink. They then use the existing explicit native
display refresh, awaiting its new committed view before popup/toast dispatch;
read-only callers do not refresh. Ownership, selection and view fences remain
strict throughout both operations. Cancellation, owner loss or refresh/output
failure retains the original message and prevents later pipeline effects without
replaying publication or output. Native return names remain exact-case.
Publication preserves macro-written metadata and emits `message_sent`. A
connected display confirms the saved revision before `user_message_rendered`
for mounted narration, comment and user rows, even for non-UI returns.
Detached and off-page rows have no rendered callback. Ownership, selection, transcript and generation
fences remain in force; cancellation and duplicate HTTP IDs cannot append again.
Real Helper execution and HTTP observation cover the command, not browser reload
or rendering parity.

`/sysname` persists only the selected chat's future narrator display name and
resets an empty argument to `System`. It preserves existing messages and unrelated
metadata, emits no message/rendered events and does not simulate a toast.
Actual Helper execution, cancellation and duplicate HTTP observation are covered.

`/comment` shares the fenced manual-message path, return modes and insertion
semantics. It persists a hidden `Note` row with the source comment avatar and
type, without narrator-name inheritance or a bias field. Real Helper and HTTP
tests cover its macro text, events, cancellation and non-replaying receipts.

`/send` persists source user-message metadata, literal names and Persona avatar
priority without dispatching a provider. Storage input regex and native macros
run in the bounded worker; Helper macro-like rules follow. Async ownership,
cancellation, transcript and generation fences precede variable publication.
Enabled user token counting uses the existing offline source tokenizer with
padding `0`, after input and Helper macro processing and before bias removes
remaining macros. It preserves the captured model and source padding semantics,
stores zero for empty text and never fabricates provider usage. Count failure
cannot append a row; source preparation variable effects may already be durable
and are not replayed. Cancellation aborts counting; owner, conversation, Persona,
transcript and generation changes fence publication after the await. Browser
attachments remain outside this native command.

`/extension-exists` (`/extension-installed`), `/extension-state` and
`{{hasExtension::name}}` match source names, not storage IDs or display names.
Local packages take precedence over global packages of the same name. The
macro reports false for both missing and disabled entries. State reports
empty for missing and false for disabled. These queries do not enable code.
With fresh `browser-v188` data approval the source extensions module provides
catalog-backed suggestions and a literal missing-state warning in the browser.
The native command reads the current catalog and reports missing state as a diagnostic.
Direct Helper discovery uses case-sensitive suffix matching on the public
catalog keys, including `third-party/`, and additionally accepts exact native IDs.

`/count` uses the same tokenizer on the complete nonempty, non-system chat
message bodies joined with spaces. It counts unexpanded text once. The
matching native display receives a success notification; the approved
browser callback emits a diagnostic instead of opening a native toast.

`/tokens` is independently available through native Slash, the actual Helper
export and the data-approved source-browser callback. It returns a string count
from the existing bounded offline model tokenizer, with source full-message
overhead and no padding parameter. Each new invocation captures saved model
settings; duplicate HTTP IDs retain the original count. No selected chat is
required. Closures/lists reject without execution; errors never turn into byte
estimates. Native cancellation aborts the count job, and async owner/selection
changes fence later pipeline effects. Browser execution retains the approved
data/plan/owner bridge and checks command cancellation after awaiting it.
`/trimtokens` is independently available through those same three paths, with
the same saved-model resolution, 1 MiB UTF-8 bound and cancellation/ownership
fences. It counts before trimming and leaves text within the limit unchanged.
`direction=start` keeps the first token IDs; `end` (the callback's default) keeps
the last. Limits resolve chat variables before globals, then numeric literals.
Empty text/nonpositive limits return empty, NaN returns the original, and
Infinity preserves text. Fractional limits retain JavaScript slice truncation:
at 0.5, `start` returns empty while the default keeps all tokens. Empty encoded
IDs retain the source proportional UTF-16 substring fallback, including its
opposite prefix/suffix removal; load/count errors propagate. SentencePiece,
web-tokenizer and tiktoken decoding follow the source family behavior. Browser
`tokens.trim` is read-only and data/owner-bound; its limit is a finite positive
number or the string `'Infinity'`. The current `browser-v28` plan requires fresh review.
Coverage includes actual installed-package Chrome Helper exports, both
directions, fractional limits and special-token fallback, not a minimal entry
standing in for the installed source. Neither command changes `/send` metadata.

`/tokenizer` reads the source dropdown key or selects a source Fuse match by key
and display name, retaining all 18 options and their DOM order. Internal OpenAI
and remote-tokenizer IDs are not selectable options. Reads of unknown stored IDs
return empty; missing searches warn without writing, and already-selected options
return their key without a save. Changes publish only `power_user.tokenizer` after
an own-field conflict check across queued settings saves, merging the newest
unrelated settings. Owner, selection, cancellation and strict settings-storage
checks apply without requiring a chat. The data-approved browser's durable
`tokenizer.select` operation shares Slash IDs, poll/cancel and observation-only
duplicates. Actual changes retire old approval before further source execution;
reads/no-ops retain it. An isolated realm cannot use native fallback for writes.
The actual installed Helper browser workflow selects by fuzzy display name,
requires fresh approval and then observes the saved selector while Chat Completion
`/tokens` still uses its model. This setting does not establish non-Chat-Completion
or remote tokenizer compatibility.

`/sendas` separately preserves source character-name/avatar priority, independent
avatar overrides, storage Slash regex, post-regex bias extraction, initial
swipe metadata and committed `message_received(index, "command")` events.
Confirmed mounted rows then emit `character_message_rendered(index, "command")`.
Missing explicit avatars append nothing. The actual Helper export and HTTP
admissions cover cancellation and duplicate observation; browser rendering is
not inferred from native persistence.

Both native generation helpers preserve explicitly completed empty-text and
reasoning-only results. The reasoning return option still controls the source
string/object shape; completed calls stay non-committing and no replay is
introduced. Provider protocol completion remains mandatory. Focused coverage
lives in `api-v1-provider.test.js` and `api-v1-tavern-helper-generation.test.js`.

Native and managed-browser Helper generation now emits `js_generation_started`
after prompt preparation and input macro publication. The final public
`chat_completion_settings_ready` event consumes validated listener edits after
per-call parameters but before private custom YAML body inclusion and root
exclusion; browser edits return through the exact callback ACK, not an
observation-only notification. Model, sampling, token limits, stop,
reasoning/verbosity and tool-free text messages are mutable. Connection,
stream/reply lifecycle and tool/Schema authority remain fixed; invalid or
unsupported changes reject before dispatch, without replay. Credentials and
connection headers/URLs stay private. JSON Schema defaults omitted `strict` to
`true`, preserving explicit `false`.
OpenRouter `min_p`, `top_a` and `repetition_penalty` are numeric public sampling
fields captured with the admitted settings, not private routing controls. Native
listeners and exact browser callback ACKs may edit or delete them; the wire adapter
does not reinsert saved values afterward. Invalid saved projections or nonnumeric/
nonfinite callback values reject before dispatch. Later account edits do not change
an admitted request, and callback edits do not save account settings.
OpenRouter routing preferences now use the same final public event: saved fallback,
provider order, quantizations, fallback permission and middle-out project as
`use_fallback`, `provider`, `quantizations`, `allow_fallbacks` and `middleout`.
Validated edits/deletion reach the source wire conversion without private-value
restoration. Empty/deleted lists omit routing fields, omitted fallback permission
defaults true only with a nonempty provider order, and quantizations can stand
alone. Middle-out on/off/auto maps to `['middle-out']`/`[]`/omission. These are
request preferences, not endpoint/key mutation or a new client tool grant;
OpenRouter may apply its own downstream routing while this backend dispatches once.
Saved active temperature and top-p use source numeric coercion: explicit `null`,
zero, an empty string or `false` project to zero, not the missing-setting default
of one. Helper overrides and model-specific exclusions retain their ordering;
callbacks and the final wire body see the converted values without saving them.
Ordinary generation and prompt preview use the captured active `stream_openai`
preference rather than an unconditional stream. Missing settings retain the
enabled default; explicit false-like settings disable it. Helper normal/named/raw
calls use their explicit `should_stream` conversion instead, defaulting to false,
while source raw/quiet helpers and model-specific forced non-streaming rules keep
their existing semantics. Later account writes cannot alter accepted calls and
callbacks cannot change stream/result lifecycle. Neither conversion saves settings.
Active `enable_web_search` likewise reaches final public callbacks as a boolean;
validated edits and deletion control the one admitted request without saving or
restoring settings. Source-compatible backend mapping uses OpenRouter's `web`
plugin, eligible Claude `web_search_20250305` tools and eligible AI Studio/Vertex
AI `google_search` without function declarations. Source model exclusions and
schema/tool ordering remain intact. This is provider-hosted search, not a client
executor grant, and provider search billing may apply. Claude hosted search
blocks are not client tool proposals; ordinary text and usage still require a
complete terminal response. Pauses and interruptions remain unknown, with no
automatic continuation or replay. Claude hosted-search citation metadata is retained with bounded credential redaction and displayed as safe source links in native generation observation. Inline transcript citation markers and citation formats from other providers remain incomplete; the source raw-data path retains its redacted provider metadata.
All five browser generation methods drain pending macro effects before native
admission. Raw prompt-construction effects remain ordinary effects, not
callback-authorized writes. Failed flushing, cancellation or realm retirement
prevents admission even when flushing completes later.
Source-specific active sampling is also applied before public callbacks:
DeepSeek replaces zero `top_p` with `Number.EPSILON`; xAI removes frequency and
presence penalties for Grok 3 mini, Grok 4 and Grok code. These xAI models omit
stop strings except for Grok 4 fast non-reasoning. Only Grok 3 mini retains active
xAI reasoning effort, with `min`/`max` mapped to `low`/`high`. Later validated
native/browser edits are consumed once, and deleting xAI reasoning effort does
not resurrect its saved private value. These conversions do not save settings.
Active seed/probability eligibility follows the source lists: Claude, DeepSeek and
Perplexity omit active seed; Claude, AI Studio, Vertex AI and Perplexity omit active
probabilities.
OpenAI/Azure/OpenRouter also apply source GPT vision, GPT 4.5 and reasoning-model
probability exclusions, without imposing those names on custom endpoints.
Callbacks see these defaults and may delete them without private restoration;
admitted Google seeds remain in the actual provider `generationConfig`.
Active top-k follows the source's Claude, AI Studio, Vertex AI and OpenRouter
branches: finite numeric strings become numbers, including zero. The other
implemented sources do not inherit saved top-k. Claude Fable/Opus 5/Sonnet 5
models omit active top-k even through compatible proxies. This conversion
precedes explicit Helper per-call/named-preset overrides and public callbacks;
validated callback changes/deletions are consumed without saved-value restoration.

DeepSeek Vision active-model preparation removes system/assistant image parts
and resulting empty array-content rows before Helper model overrides and public
settings callbacks, retaining user images and text. Matching is case-insensitive;
the caller's data is not mutated even when rows share a content array. The wire
adapter still rejects non-user images introduced by a later callback.

Claude/AI Studio/Vertex AI active `use_sysprompt` crosses public settings callbacks
as a boolean. Changes and deletion control final system extraction without a
private saved-value override; deletion keeps the prompt text as conversation data.
Invalid edits reject before dispatch, and the control itself never reaches the wire.

Claude `assistant_prefill` is prepared through the bounded macro context before
public callbacks. Quiet and continue-prefill omit it; normal/regenerate and Helper
normal/raw use the source normal-generation path. Public replacements are literal,
deletions stay deleted, and nonstring values reject before dispatch. Macro effects
publish at the existing pre-dispatch fence; trailing whitespace trims only in the
wire adapter. No captured private prefill bypasses this lifecycle.

Public effort/verbosity conversion now follows the Source frontend rather than
backend model eligibility. Native Claude keeps raw effort even for Claude 5;
Google keeps raw effort, DeepSeek uses low/high/max, and OpenRouter hidden min
becomes none. OpenAI/Azure and Kobold retain their special min/max conversions.
The public reasoning visibility flag is initialized before listeners (Helper
normal/raw force true). Listener deletion no longer restores private effort or
visibility; final wire model gates still follow the public converted values.
Azure's Source frontend `^gpt-[34]` gate removes public effort before Helper
custom-model overrides and settings-ready callbacks. A later reasoning-model
override cannot restore the saved value; a validated callback can add effort,
and invalid edits fail before dispatch. Other model IDs retain normal conversion.

Helper custom model overrides follow active-model sampling, token-limit and
reasoning/verbosity conversion before final public-model backend gates. Literal
per-call `max_tokens` never deletes or rewrites an already converted
`max_completion_tokens`, including when explicitly unset. Active exact `o1` and
`o1-2024-12-17` IDs disable public streaming for OpenAI/Azure/OpenRouter before
model overrides; `o1-mini`, prefixed OpenRouter IDs and custom sources remain
eligible. Managed settings-ready callbacks cannot change the admitted
stream/result lifecycle; such edits fail before dispatch. OpenAI's final o1
backend gate still applies afterward. OpenAI's active o1 choice restrictions
also survive a later model override. Custom included values remain when a
mapped control is absent or unsupported; YAML model replacement does not change
the public-model backend gates. Provider, native Helper and browser ACK tests
exercise exact IDs, excluded model forms, stream modes and override order.

Saved custom body/exclusion/header YAML use source-ordered native macro expansion
before settings-ready, retaining active-model context and one fenced publication
per provider chain. Per-call YAML replaces the expanded saved fields without
evaluating its own literals. Private YAML stays parent-only; failures reveal no
connection text. Tool continuations reuse the prepared values, group speakers use
independent frames, and preview/duplicate/restored observation never re-evaluate.

`/char-find` (`/findchar`) resolves source avatar keys with current-character
preference, exact avatar matching, case/accent-insensitive names and all-tag
filtering. `/char-get` shares that lookup for explicit names, including literal
`current` names and source first-match ambiguity behavior. Native warnings use
diagnostics, not toasts; group-member preference remains outside the native
character-only Helper selection.

Source browser approval also binds the selected transcript byte revision and
the exact mounted HTML snapshot. Inspection exposes that HTML because the source
renderer can execute message code blocks. Raw transcript or display-only regex
changes invalidate the approved plan before admission; the document reuses the
checked snapshot rather than rendering unreviewed message code afterward.

The owner-bound `macro.snapshot`/`macro.commit` browser bridge exposes native
global/selected-chat macro documents only with `data` approval. Commits use
namespace revisions and durable per-request receipts, preserve the selected
engine and generation fences, and never accept a caller-selected chat. Only
the commit's own chat-header variable change may advance the live plan while
all other transcript data, approved code and exact rendered HTML remain
unchanged. A successful save that cannot retain approval returns the saved
state with `requiresReview:true`, fences the bridge and blocks renewal until
the old realm is destroyed and a new plan is approved. Conflict, lost reply
or unknown receipt never triggers replay.
Managed Helper callbacks use the same exact invocation/callback binding for
request/filter, started/settings, stream/reasoning and successful completion
listeners. Native macro publications advance a per-invocation epoch; the browser
refreshes variable documents only when that watermark changes and drains effects
before ACK. Running chat saves update the worker's variable namespace without
copying/replacing transcript rows or other metadata. This prevents later streamed
cleanup from restoring variables captured before a listener's save. Preadmission
and completed callbacks retain ordinary chat admission fences; cancelled and
failed callbacks grant no late local/global authority.
Awaited World Info listeners also see native local/global variable effects already
computed in their scanner frame: actual preparation publishes them before the
listener, while preview remains read-only. Acknowledged callback saves carry exact
set/delete changes back to that same job. Later native evaluation retains those
changes without replacing transcript metadata or restoring a stale variable map;
only an acknowledged native save advances the worker's global CAS baseline.
Cancellation may retain preparation effects already saved, never a late callback
write or an automatically replayed provider request.
Cancelling a pending listener releases the scheduling lane, not its JavaScript
continuation. While any cancelled listener remains pending, browser macro
evaluation and variable replacement reject; pure callbacks and read-only variable
snapshots continue. A never-returning listener requires realm destruction and
fresh approval to restore macro writes. Late results cannot inherit a later
callback's write identity or send an ACK.


Source browser `getCharacter`, `replaceCharacter` and `updateCharacterWith` use
owner-bound durable read/commit resources rather than browser HTTP credentials.
Only a fresh read may execute an updater; its detached source result remains
bound to that role's exact card revision and approved selection. CAS and native
generation fences preserve newer cards and opaque card/PNG fields. Each owner
retains at most 128 unconsumed bindings and 32 MiB of raw/source snapshots.
The managed `createCharacter`/`createOrReplaceCharacter` bridge pins the source's
first case-insensitive name/avatar match or creation absence before awaiting the
current-plan check. It preserves source boolean results, including the
missing-current upsert's true result without mutation. New copied cards omit
credential-key redaction placeholders rather than inheriting private values;
existing-card replacements preserve private fields and original schema.
All three write paths accept genuine browser Blob/File avatars through bounded
base64 transport and native PNG/APNG validation; they never fetch URLs.
The managed `deleteCharacter` bridge requires an explicit wire-level chat flag;
the source default remains true, and false removes only the card while retaining
its chats. Ordinary native HTTP deletion defaults remain unchanged.
Successful mutations require immediate realm destruction and renewed inspection;
the response records render intent but never claims source rendering occurred.
Automatic greeting rendering and uninterrupted DOM handoff are not implied.
Duplicate or uncertain operations never execute again. Service, adapter and
actual installed-source Chrome cases cover lifecycle writes, cancellation,
private copying, image bytes, keep-chats deletion and lost/partial receipts.

Native Helper `deleteCharacter` separately honors explicit `delete_chats:false`
by removing only the inspected card and preserving chat bytes. The option is
captured before asynchronous lookup; later mutation cannot grant chat-deletion
authority. Explicit `true` permits deleting chats, while omission retains the
Headless conflict for a card with chats rather than the source's destructive
default. Non-boolean flags fail before writes; owner/current-selection, digest
and generation checks still fence publication. Filesystem failures are unknown,
including card-unlink failure after chat removal; inspect rather than replay.
This does not implement source UI cleanup or a selected-character handoff.
Missing cards, including an already deleted `current`, return false after owner
and current-selection checks rather than lending the next selection authority.
Direct resource and saved native Helper cases cover these boundaries.


The source-browser Slash binding retains the installed Helper's original
`triggerSlash` wrapper. Native STScript execution snapshots registered browser
commands; callbacks/events stay in that realm and synchronize revision-bound
scope/closure graphs without replacing synchronous scope methods with promises.
Durable invocation/call/ack receipts prevent replay. Plain variable saves may
retain exact approval; transcript or other approval-changing effects stop later
commands and require realm destruction and fresh review. Earlier saved effects
are not undone. This is not full browser-command or provider dispatch parity;
see the [source-browser Slash protocol](api/v1/reference/tavern-helper.md#source-browser-slash).
Source callback controllers now propagate `pause()`/`continue()` through strictly
sequenced, owner-bound native controls, preserving synchronous signal updates and
real source events. Callback ACKs and nested calls drain the control queue; lost
receipts cancel without replay. Pause does not extend the native deadline or undo
earlier writes. The source `executeSlashCommandsOnChatInput` binding now owns a
single run on the approved realm's actual chat input; reentrant calls return
`null` without another admission. `clearChatInput:true` clears the draft and emits
a bubbling `input` event. Real source pause/resume and stop controls operate that
run's sequenced native controller, with source success/error/aborted statuses,
source-shaped error results, monotonically advancing input progress and delayed
cleanup. Disposal or input replacement fences late updates; cancellation never
undoes already-published effects or authorizes replay. This is not provider UI
or generation parity. The source `SlashCommandScope` module now constructs
caller-owned initial scopes for the generic and chat-input executors. The initial
data-only graph joins the immutable admission fingerprint; root and parent
variables, macros, object identity and own/inherited pipe semantics round-trip
through native graph CAS. Completed scopes can be reused sequentially. Active
sharing, parent cycles, nonportable values, in-flight local mutations and native
closure/function movement between root invocations remain rejected; these scopes
do not authorize replay or bypass callback lifetimes. Handled browser parser and
execution errors now cross owner-bound diagnostic callbacks into real Source
error toasts. Positioned errors retain line/column and escaped literal source
excerpts; clicking opens scrollable details without delaying the toast ACK until
dismissal. Only a successful presentation ACK adapts handled parser errors to the
Source default non-error result; the no-UI native API keeps its error marker.
Handled execution errors retain their error flags and earlier effects. Diagnostic
text is credential-redacted and bounded without truncation. Duplicate observations,
UI failures, cancellation and lost ACKs never authorize replay or invent success.

Source-browser `SlashCommandBreakController` is a shared mutable object, not an
abort or generation-stop controller. The original module's `isBreak = false`
default and synchronous `break()` round-trip through closure bindings, copies,
scope variables and nested native execution. Native `/break` sets that shared
flag; bound closures skip until it is explicitly reset. Unbinding one closure
does not alter its siblings. Controller references use the same invocation-local,
bounded graph CAS and in-flight mutation fences as scopes; no replay authority
is created by observing a broken or reset controller.

Unhandled native parser/execution failures retain terminal error state and optional
bounded/redacted `error.diagnostic` source metadata, without a UI callback or ACK.
The generic Source execution API still rejects without displaying UI; chat input
catches positioned execution errors and shows the exact Source
`Slash Command Execution Error` toast with click-open details, then returns its
error result and cleans the live controls/controller. Completed preceding effects
remain saved; later commands cannot run. Missing or failed structured UI rejects
after cleanup. Cancellation, ownership/review loss and uncertain receipts do not
expose source diagnostic metadata. A standalone debugger UI is not supplied.
Pure `SlashCommandParserError` and `SlashCommandExecutionError` modules are available
at their original paths. Browser-created and native local exceptions use Source's
constructor argument order, mutable source fields, dynamic position/hint getters
and execution cause/command slice. Error instances retain the ordinary inherited
`name` of `Error`, as upstream does. Network terminal failures still carry only
redacted bounded diagnostics, not native prototypes, complete source or cause
chains; cross-process exception `instanceof` parity remains an explicit gap.
`SlashCommandClosureResult.js` is also available at its original path. Native
results and restored browser root/nested execution results use Source defaults:
five false flags and own undefined `pipe`, `abortReason`, `errorMessage` fields.
Successful runs set the pipe; handled execution failures set the error fields;
script aborts set the abort fields. HTTP JSON omits unassigned fields while the
browser graph codec preserves undefined. Browser returns retain the local result
prototype without moving native executable state. Managed cancellation/unknown
receipts remain failures to inspect, not successful Source results or replay grants.
The native in-process executor now exposes a Source-derived
`SlashCommandDebugController`, awaited `onBreakPoint`, resume/step/stepInto/stepOut,
closure/command/step stacks and resolved argument inspection. Native explicit
breakpoints stop the next command, with pre-resolution stops for immediate
closure arguments; nested closures and subcommands retain the controller and
shared budget. Headless failure/cancellation additionally unwinds frames and
clears argument references, rather than retaining stopped execution contexts.
Approved browser scripts now import the pure Source controller module and bind
an idle controller with `onBreakPoint` to the native invocation. Bounded debugger
snapshots share the closure/scope graph and preserve local frame/array identity.
Boolean continuations and complete step stacks accompany permanent `slash.ack`
receipts; ordinary callbacks and nested calls synchronize the same control state.
Native nested completion restores the parent frame view. Duplicate observations
or receipts never replay the callback or command. The original deadline and all
owner/cancellation/graph fences still apply. Invalid controllers fail before
admission. Command frames now use the realm's Source `SlashCommandExecutor` or
`SlashCommandBreakPoint` prototype and Source named/unnamed assignment objects.
Their `commandCount`, `source` setter and nested-closure progress propagation are
available locally; synchronized closures expose the native parsed-body count.
Imports retain frame identity without replaying source setters on child handles.

Closure default/provided arguments use the same Source assignment classes and
portable data codec. Local copies share those argument lists; graph import
retains existing list/assignment objects instead of replacing them. In-flight
assignment edits still fail the existing graph fingerprint fence. These classes
grant no function, closure-handle or command-registry authority.

Frames remain inspection projections, not editable native command catalogs.
The full debugger editor UI and executable cross-process executor identity remain
unsupported; empty no-ops and null defaults remain.
Execution `source` labels do cross the generic/chat-input admission and callback closure graph:
string labels (up to 4096 UTF-16 code units, without NUL), null, undefined and
empty text remain distinct. The source API's omitted label defaults to null;
literal named/unnamed bodies inherit it recursively. `getCopy()` retains its
own label and shares the parsed literal body; retagging the copy updates that
body without overwriting the original closure's own label. Labels are metadata,
not registry-command origins, executable text or debugger stepping support.
Named, indexed and automatic QuickReply scripts use the source `Set.Label`
execution label, including closures delivered to real browser callbacks. A script
produced later by composer macro substitution instead starts with the fresh
chat-input default label; it does not borrow the earlier QuickReply attribution.
With `browser-v185`, indexed scripts and commands promoted from a draft own the
same chat-input controls as direct calls. A busy input suppresses another such
script, the clear event and ordinary send clicks; it does not block named scripts.
The enclosing admission supplies the controller and cancellation boundary. A
successful nested script marks the bar complete; intermediate progress remains
root-only. No second execution or provider approval is created by these controls.
Root `slash.poll` observations optionally carry one bounded latest
`progress:{sequence,done,total}` snapshot, including on pending, callback, done and
error observations. Native callbacks increase a positive safe-integer sequence;
the browser validates finite nonnegative counters and delivers `onProgress` only
for a changed root sequence. Delivery is coalesced, not every native callback.
Nested task observations omit progress and cannot change the root snapshot,
including later retained-closure execution. Polling remains observation-only;
telemetry does not rewrite durable receipts, persist across reconstruction or
create any replay authority.
Literal named/unnamed closure bodies contribute recursively to the source command
total even when a branch is not executed. Their execution relays offset progress
through the active root, including scope-isolated argument copies. Immediate
arguments run before that command installs its relay. Repeated calls can repeat
or decrease raw `done`, and root `/break` offsets can exceed `total`; sequence is
monotonic, not an exactly-once effect count. The chat-input indicator still clamps
and advances monotonically. Separately admitted member/retained tasks remain
unable to change the root snapshot. Headless cancellation fences suppress the
source executor's parent progress report after an inner body aborts; the retained
snapshot freezes at the abort boundary.
Caller-owned source AbortController-shaped event emitters retain object identity
inside native callbacks. Their pause/continue events share the ordered control
queue; an initially paused signal is captured in the immutable admission and
fences the first native command. Pre-dispatch state changes require no extra
control admission. Completion, abort and disposal remove all host listeners;
later local events never resume the retired invocation. This does not make a
lost control receipt retryable or undo effects before a live transition arrives.
The generic source executor returns null for all falsy inputs before option or
permission checks, without admission; null options use defaults. Whitespace-only
pipelines are valid. Native Helper empty/whitespace-only string calls return empty
pipes. None of these no-ops weakens HTTP command type validation or grants replay.
The browser exports source `AbstractEventTarget` and
`SlashCommandAbortController`/`SlashCommandAbortSignal` at their original module
paths. Callback controllers inherit that same public controller class; fresh
signals have a null reason. Native and browser controllers use the source's
listener arrays, not DOM EventTarget dispatch: duplicate listeners remain,
listener options including `once` are ignored, removal deletes the first match,
dispatch always returns true, and listener exceptions propagate synchronously.
Removal during dispatch affects the live array; appended listeners wait until
the next dispatch. Managed invocation lifetime and transport bounds still apply.
Cancelling from a source abort event detaches the host's abort listener only after
the current dispatch, so cleanup does not skip the caller's later listeners.
Execution boundaries also recheck the aborted signal when a preceding caller
listener throws before the host listener; no subsequent admission or ACK proceeds.
Preset-before events expose a single callback-bound `preset.save` capability,
not arbitrary native function calls. Public snapshots and ACK edits exclude
provider/URL/header/key/connection fields. Nested protected fields cannot be
changed; native preset revisions and connection-consent checks remain enforced.


Browser realms with `data` approval now bind the installed Helper's actual
`substitudeMacros` export to the shared legacy/experimental source macro graph.
Canonical snapshots stay private/read-only; variable side effects use the native
CAS bridge and must flush before settings saves or managed generation. Conflicts,
unknown outcomes, required review and resource-limit failures fence the adapter.
The native DOM-free runtime retains its explicit macro/formatter guards. In an approved browser data realm, `SillyTavern.macros.evaluateMacros` now delegates to that same owner-scoped source legacy evaluator with its original arguments; without that approval and initialized macro frame it still fails explicitly.
The approved `/scripts/macros.js` now shares the actual source registry with
substitution instead of retaining a disconnected registration map. Its
`MacrosParser` facade activates the owning engine for every registry operation
and consumes iteration in that frame. Direct `evaluateMacros` always runs the
source legacy evaluator with the supplied environment, one evaluation nonce,
pre/env/post precedence and caught replacement errors, including while the
ordinary engine is experimental. The shared operation/output budgets and
variable CAS still apply; oversized output and uncertain saves fence further
registry/evaluation access. Browser callback registration does not register
native backend worker callbacks. Public `initMacros` remains guarded.
Deferred source builtin functions from `MacrosParser.get`/`populateEnv` activate
the owning frame at invocation, not only at retrieval. Both paths return the same
stable builtin wrapper with current device facts; registered consumer functions
retain their source identity. Nested calls restore the previous macro frame and
retained builtin callbacks reject after the adapter is fenced.

The original browser `getVariables`/`replaceVariables` global and chat paths use
the same revision-bound macro scopes: reads remain synchronous, returned public
snapshots cannot mutate the private engine, and whole-document replacements
flush through the serialized native CAS path. Native Slash writes refresh these
views before callbacks and completion. Other transcript metadata remains frozen;
this does not authorize message-variable edits or arbitrary metadata saves.

Approved source-browser Persona snapshots expose only the registered names,
standard descriptors/default and active Persona fields through a deeply read-only
`power_user` view. Actual Helper catalog/detail queries retain legacy descriptor
position `1`; this is not the native UI's normalized projection. Successful
selection publishes the new snapshot before `PERSONA_CHANGED`. Both macro engines
read the current description for `{{persona}}` without rebuilding the variable
frame or losing pending CAS effects. This does not authorize Persona editing,
avatar imports or browser automatic binding. The browser bridge is `browser-v4`.

The browser-only message formatter uses source Showdown extensions, ordered
display regex including explicitly approved character scope, MessageFormatter
hooks, DOMPurify message hooks, parsed/scoped CSS and external-media policy.
The installed 4.12.2 compiled refresh function is hash-pinned and adjusted only
to compute formatting before mutating DOM. Failure therefore preserves existing
message DOM and emits no rendered-success event; the installed package is not
modified. Reviewed HTML remains `native-safe-showdown-v1`. With `data` approval,
startup formats the mounted message bodies from their canonical source text or
`extra.display_text`, after extension initialization and before `APP_READY` and
the initial rendered events. Source greeting macros, regex, sanitizer and real
highlighting complete before DOM publication; source avatar/name/floor/token
targets, forced-avatar attributes, swipe counters and row flags precede the events.
The read-only `.mesAvatarWrapper`/`.mes_block` structure is shared by startup and
redraw. The inspected source refresh resolves avatars through the same retained
pixel projection. Forced owned filenames cannot read unapproved images; external
URLs remain CSP/network-gated. Fixed system/default/comment/user stock aliases
resolve to packaged source PNGs. Formatting/highlighting/avatar failure leaves
the prior page intact. Data-approved message publication also applies source
participant tag attributes from the bounded shared enum snapshot: displayed
avatar file identity, assignment order/duplicates, comma-safe list values and
accent/underscore normalization. Initial rows, redraw, Show More and add/swipe
publication clear stale tag attributes without replacing unrelated attributes.
Inline admitted thumbnail pixels retain their source file identity in `#file`;
ordinary avatar URLs use `?file`. The `/scripts/tags.js` export
`applyCharacterTagsToMessageDivs({ mesIds })` also supports synchronous selective
projection, source all-row defaults/zero and caught selector errors; it neither
retags nested/unselected rows nor grants tag writes. Data-less or retired realms
reject, and importing this module initializes the shared source snapshot before
extension startup. Other interactive template parity remains open.

The read-only tag module also implements source `getTagsList`, `sortTags` and
`compareTagsForSort` over the admitted ID/name/optional finite `sort_order` and
bounded source display-field projection. First-definition duplicate identity, assignment duplicates, manual
order, case-insensitive alphabetical order, count ordering/ties and shallow-copy
sorting follow source tags.js. Missing keys are observed without source's mutable
map initialization; returned settings objects stay frozen. Data approval and
owning-realm checks apply even when caller coercion retires the realm mid-call.
These read-only module exports grant no mutable tag settings, folder/filter UI or arbitrary tag metadata.

`getTagKeyForEntity` and `getTagKeyForEntityElement` additionally resolve admitted
character objects, source catalog indexes, exact avatar filenames and own mapped
group/entity keys. Source object `id` extraction retains its original-argument
numeric test; an object containing only `id: 0` is not a character index. Known
characters with missing mappings resolve as locally empty without saving settings.
The DOM export accepts a selector or jQuery collection, walks ancestors and gives
`data-grid` precedence over `data-chid`, including the source string-zero behavior;
an unmatched nearest entity stops lookup. Parentless nodes terminate; the attached
HTML element is still checked before traversal reaches the document.
Inherited Object prototype keys are not account tag mappings. Both exports require
data approval and the live owning root, including after caller coercion. Real
installed-package Chrome coverage imports these exports and exercises selectors
and real jQuery without changing settings or transcripts.

The browser `/script.js` additionally exposes source `characterToEntity`,
`groupToEntity` and `tagToEntity`. Character/group wrappers preserve their input
object identity and original IDs. Tag wrappers structurally clone the item,
retain cyclic/structured values and allocate an independent empty `entities`
array; uncloneable items fail rather than silently losing fields. These local
conversions do not load account data, authorize pixels or publish settings.
They do not implement the source entity-list/filter UI.

Source `buildAvatarList` and Persona `buildPersonaAvatarList` render local lists
from the loaded approved browser catalog. Source template classes, custom
templates, empty/append, favorite highlighting, character/group/Persona IDs and
interactable classes are retained. Group member collages use the first four
known source members, including duplicates, or the source missing-avatar marker.
Labels are assigned as attributes, never interpolated HTML. The host supplies
only the small avatar templates and compact list/collage styling, not the SPA.
Pixels remain scoped to the admitted character/member/selected-Persona images,
stock images and caller-supplied data images. Unadmitted custom group disk images
fail rather than fetching private routes or silently replacing the image. Lists
are prepared before publication; missing pixels or realm retirement preserves
the old list. These classes do not grant character/group navigation or mutation.
The approved `/scripts/group-chats.js` module exposes source `getGroupAvatar`
through that same renderer. It returns a detached jQuery element: source default
avatar for a falsy group, first-four-known-member collage, caller-provided inline
image, or the missing-member marker. Repeated members remain repeated; returned
collages are independent clones. It adds no list selection attributes, publishes
no DOM and grants no group navigation, mutation or private image authority.
The same module exposes frozen source-order `groups`, the admitted
`selected_group` (or `null`), and source `getGroupChatNames` with strict ID matching
and a fresh chat-ID array on each call. Group descriptor projection is an explicit
whitelist: identity/member/chat/disabled-member lists and source avatar, favorite,
activation, generation, self-response, sprite, delay and join settings. Unknown
fields and chat metadata never cross this account-data boundary. Source strategy
and mode constants and the default delay are also exported. Missing approval,
unloaded snapshots and retired/replaced owners fail rather than returning an
empty success. Previously returned frozen values cannot be revoked. These exports
do not implement group editing, source panel navigation, auto-mode or generation.
`is_group_generating` observes the same native/source-wrapper state as the
existing generation controls through a live module binding. Ordinary send
pressure alone does not set it. Quiet member callbacks see it set; successful
and failed wrapper completion clear it, while zero-member presentation does
not begin group work. Temporary member context keeps the admitted group ID.
This does not fabricate auto-mode, open-panel or batch-generation IDs.
Source `getGroupMembers` reads that same catalog with a strict explicit group ID,
defaulting only an omitted/undefined ID to the current selection. It returns a
fresh array of the existing authorized character objects, retaining duplicate
references and `undefined` slots for unavailable members. Source `getGroupNames`
uses the current selection, retains duplicate literal and disabled-member names,
and filters unavailable/empty names without macro expansion or whitespace
normalization. Both recheck owner authority after reading the context; neither
queries another account, publishes messages nor grants group navigation.
`findGroupMemberId` uses the installed offline Fuse library (also exported as
`/lib.js` `Fuse`), not a substring substitute. Numeric prefixes follow source
`parseInt` and index the selected group's member list; fuzzy avatar/name lookup
retains source ranking and missing-member failure. Full numeric results carry
the group position, while full fuzzy results carry the character-catalog index,
as upstream does. Disabled members remain queryable. Owner retirement rejects
results, and lookup never changes the selected member or dispatches generation.
`getGroupDepthPrompts` reuses that same frame's `baseChatReplace`, including
member-name overrides, macro effects, carriage-return removal and configured
newline collapse. It retains source member order and duplicates, skips missing
characters and disabled members except the strictly matching current character,
and returns no notes for SWAP groups. Empty notes are omitted; nullish depth/role
use source defaults (4/system), while zero depth and empty role stay unchanged.
Results are fresh projections of the approved catalog, not prompt persistence or
group generation. Unlike name queries, explicitly calling this function can
evaluate variable macros; their existing revision-bound flush boundary remains
unchanged. Owner retirement during evaluation rejects the result.
`getGroupCharacterCardsLazy` and eager `getGroupCharacterCards` delegate field
assembly to the shared source-derived macro runtime. Missing groups, SWAP mode,
and empty membership return `null`. Member order, `<FIELDNAME>` expansion, join
affixes, source scenario/example overrides and APPEND_DISABLED inclusion retain
the source rules. Queries may target any group in the approved catalog while
macros retain the current chat's context. Lazy fields evaluate once on first
access; eager fields resolve in source order. Variable effects use the owning
revision-bound frame's normal durable flush boundary. Each field read rechecks
the browser owner, including after macro evaluation; retained lazy objects cannot
evaluate after realm retirement. These queries do not authorize card writes.
`getGroupPastChats` reads only the approved group's referenced transcripts through
the named `history.brief` data operation. It keeps descriptor order, source
physical-line counts, complete last-message text and missing-file `{match:false}`
slots; it does not sort, expand macros or switch conversations. Missing catalog
IDs return `[]`. As with existing character briefs, strict no-follow UTF-8/JSONL
validation, per-file and aggregate limits reject corrupt/unsafe inventories
without partial success. Owner/plan checks surround the asynchronous read.
Source `getGroupBlock` returns a detached source-shaped list block with strict
literal labels, source avatar-or-name member counting (including duplicates),
favorite truthiness and the existing admitted avatar projection. Its inline tags
reuse the approved frozen definitions and source ordering, omit hidden tags and
missing IDs, retain source duplicate suppression and render configured colors,
icons and tooltips without HTML interpolation. The source 50-slot collapse keeps
folder/active-filter tags visible; the expander remembers the entity only within
the owning realm and supports pointer and keyboard activation. Rendering and
expansion reject after owner retirement. This adds no group navigation handlers,
tag-editor/filter actions, private image reads or upstream SPA routes.




The tags module's `searchCharByName` shares browser command/enum entity resolution:
source selected-character/group-member preference and exact avatar/name lookup
precede case/accent-insensitive group names. Empty/omitted names use the selected
entity. Literal names are not expanded or trimmed. Missing entities return `null`
and emit `Character … not found.` unless `suppressLogging` is set; source duplicate
character diagnostics remain independent. Data/enums must be loaded, and option
getters, matching callbacks and warnings cannot return a result after retirement.
Installed-package Chrome coverage calls the export before the real tag import
dialog; direct lookup does not request native mutation or change settings.

Native and approved-browser `/tag-list` and `/tag-exists` implement the source
read-only command callbacks. Character/avatar lookup precedes case/accent-insensitive
group-name lookup; an omitted or empty `name` uses the current entity, while the
declared default remains `{{char}}`. Lists preserve duplicate assignments, skip
missing definitions, sort by the selected source mode and join literal names
without escaping commas. Existence uses the first case/accent-insensitive tag
definition with no whitespace trimming. Missing mappings remain ephemeral empty
lists. Browser callbacks stay local to the data-approved snapshot and owner;
these commands neither authorize tag mutation nor emulate source filter UI.

Native and data-approved browser `/tag-add` and `/tag-remove` additionally use a
bounded durable settings adapter. Add reuses the first case/accent-insensitive
definition or creates source defaults with a fresh UUID; new assignment appends
deduplicate the existing ID list. Duplicate adds are unchanged `false` results.
Remove deletes the first assigned occurrence only, retaining the definition.
Missing entities/tags/assignments are unchanged `false` results. Names, commas,
whitespace, opaque metadata and unrelated settings remain literal/preserved.
The native adapter drains queued settings, fences owner/selection and inspected
tag/entity state, validates capacity before publication and rejects corrupt
settings instead of replacing them with defaults.

Source `removeTagFromMap` splices index `-1` for an unassigned existing tag,
silently deleting an unrelated final assignment while returning `false`. This
destructive bug is intentionally not ported. Missing legacy sort orders are
ignored when allocating a new finite order instead of producing source NaN
and persisted JSON null. These are explicit compatibility differences.
Browser `tags.mutate` has exact durable arguments/receipts and retires the old
realm on real publication before callback continuation; fresh approval observes
the new snapshots. No-ops retain approval, and duplicates/uncertainty never
authorize another write. This does not emulate source tag filter/folder UI or
live post-write panel events, and full compatibility remains false.

Native and approved-browser `/tag-import` support all source modes and the saved
numeric default. Embedded names are trimmed; empty/ROOT/TAVERN/already-assigned
tags are excluded before the fifty-tag cap. Existing/new ordering, duplicate
names and lowercase-versus-accent grouping are preserved. Ask exposes removable
candidates, Import/All/Existing/None/Cancel and Remember in one native or reviewed
browser dialog. All honors deselections; cancellation never remembers. Headless
has no active character-list folder navigation, so open-folder candidates are
empty rather than fabricated. Preview is read-only; commit fences its card, tags,
saved preference and effective mode. One atomic write preserves unrelated
settings, cards and transcripts. Native `showTagImport` uses existing modal
ownership, heartbeats and exact receipts. Browser `tags.import.preview` and
durable `tags.import` require data approval; any real write retires the realm
before continuation, even a false result only remembering a preference. No-op
and cancelled imports do not retire it. Corruption, stale review, cancellation
and uncertain outcomes never authorize replay. This is not the source tag filter
panel or full compatibility.


Source-browser `printMessages` separately rebuilds the admitted 500-row window
through that formatter/highlighter, restoring row and swipe state without fade,
including Show More and honoring the automatic bottom-scroll preference. Pending macro CAS completes before publication;
formatting/highlighting/commit failure leaves the old page intact, and overlapping
redraws or replaced containers reject. It returns `undefined` and emits `TH_REQUEST_RENDER_MESSAGE` for each rebuilt row so the source macro-like observer can restore rewrites; it emits no message-rendered lifecycle events and neither fetches newer transcript rows nor saves messages. Native
Extensions-panel redraw remains a separate path; source media-load scrolling is bound through `scrollOnMediaLoad`.
Installed source DOM-recovery observers can recreate message iframes after a
successful redraw and run their approved code again; existing native generation
admissions are not replayed.
Source-browser `addOneMessage` (also the installed `builtin` and context aliases)
synchronously returns actual jQuery for text/participant drawing. It preserves
source insertion and ID precedence, detached missing targets, last-row markers
and swipe roots/listeners. Caller-owned swipe defaults do not make the canonical
chat mutable. The installed-source Chrome workflow checks rendered stock pixels,
insertion/swipe behavior and atomic failure; no transcript row or rendered event
is published by drawing. Known unbound media still rejects before DOM changes.
Source-browser `clearChat()`/`clearData:false` clears that realm's chat children
and character zoom avatars and replaces its extension prompt registry, including
source module/context live bindings. It emits no chat/rendered events, leaves
canonical messages intact and prevents an awaited redraw from resurrecting the
cleared page. A later explicit redraw restores the admitted snapshot. Truthy
`clearData` rejects before changes. This does not bind transcript deletion,
upstream editor/itemized-prompt persistence or independent managed `injectPrompts`
registrations.
Focused coverage lives in `headless-tavern-helper-browser-{macros,display}.test.js`,
the owner-bound browser API tests and the actual installed-package Chrome flow
in `client-browser.test.js`.

Native `/forcesave` drains the runtime's existing Helper state-save queue and
returns the source empty pipe. Chat edits are committed eagerly, so it preserves
the transcript rather than rewriting a stale in-memory copy. After saving, its
literal source success toast requires an explicitly connected native display and
a mounted receipt. Failed saves, missing displays or failed receipts reject;
completed saves remain durable. Cancellation and owner/selection changes prevent
the notification and later pipeline writes. HTTP duplicate command IDs only
observe the first admission. Focused native and actual Helper tests cover gated
saves, receipt failures and no replay; Chrome verifies the actual success toast
appears only after saving without transcript changes or provider dispatch.
Browser `/forcesave` uses the approved Helper settings queue and the source
conditional save for a selected chat. Retirement, cancellation or failure
prevents the success toast and continuation. Earlier saves are not replayed.

Native Author's Note commands now include `/note`, `/note-depth` (`/depth`),
`/note-frequency` (`/freq`, `/note-freq`), `/note-position` (`/pos`, `/note-pos`)
and `/note-role`. Empty arguments read effective values/defaults without writes or
macro expansion. Selected character/group setters preserve opaque metadata and raw
message bytes, using revision/admission/owner fences and duplicate-ID no replay.
Numeric depth/frequency preserve absolute fractions and zero; nonfinite values fail
without persisting null. Positions and roles retain source aliases and return pipes.
Focused native/actual Helper tests cover saved-note prompt effects as well as reads,
headerless groups, invalid inputs, cancellation and unresolved shared-chat admissions.

Saved-rule Slash commands `/regex`, `/regex-state` and `/regex-toggle` now share
global → preset → selected-character priority with the source regex engine.
Execution uses source capture/trim and macro substitution in the bounded Worker,
without placement/depth gating or a second whole-output macro pass. State/toggle
lookup ignores case and accents; execution lookup ignores case only. Toggle saves
retain opaque rule data and provider fields, never grant scope authority, and
publish through owner/revision fences. Unapproved scoped execution/toggles reject
rather than reproducing upstream's implicit scope grant. Browser writes retire the
reviewed realm, and durable duplicate admissions never repeat effects.
Native `/regex-preset` selects saved lists by ID or name, preserves opaque fields
and reloads the current chat without granting new scopes. Browser selection and
the upstream debugger UI remain unavailable.

Native math commands use the source sequence/binary/unary argument declarations,
so later quoted variable names remain single operands rather than being split
on their internal spaces. JSON arrays and unary inputs retain their existing
numeric conversion. Native command tests and real Helper/HTTP pipelines cover
the result and duplicate-admission no-replay boundary.
Fallback operand lookup treats an unselected chat as absent rather than blocking
global variables; scoped variables retain precedence for arithmetic and conditions.
Fuzzy-list arguments follow source local → global → literal lookup without scoped
shadowing. Explicit local-variable operations still require a selected conversation;
selected-chat storage errors are not swallowed as missing variables or no fuzzy match.
Persistent `/getvar` and `/getglobalvar` preserve pure-whitespace strings, including
indexed array/object values. Helper aliases, downstream `/len` and HTTP duplicate
observation retain those exact pipes without changing or replaying stored values.
Scoped indexed `/var` writes use source boolean conversion: trimmed `on`, `true`
and `1` are true; `yes` is false. Array `length` updates preserve its existing
property attributes, so truncation works without weakening own-property and
prototype-isolation safeguards. Runtime, native command and real Helper tests
cover these consumers.

Preset `loadPreset`, `renamePreset` and `deletePreset` retain source `false` results for missing names without changing settings or files; corrupt storage and stale owners still reject. Named and active image settings project an absent/false `image_inlining` as `"disabled"`, not the retained quality value. See `api-v1-tavern-helper-resources.test.js`.
Source-browser `renamePreset` checks its synchronous source catalog before inspecting the destination. A missing source returns `false` even for an invalid unused destination, without a native request or realm retirement.
Helper preset numeric null patches retain null in named files and active sampling
aliases, rather than retaining the old alias or rejecting the write. The updater
result retains null; a later `getPreset` projects it to zero. Creation uses the same
conversion, including private-field-preserving named writes. Native preset saves
still reject nonnumeric values.

The approved source-browser OpenAI `PresetManager.selectPreset` now maps exact
`findPreset(name)` string options to the existing managed load lifecycle. Unknown
options and other API kinds reject before dispatch. Same-name application,
filtered awaited BEFORE callbacks, private-field exclusion and retirement before
caller continuation are retained; no selector DOM or after-change UI is faked.
Browser-v49 requires fresh review. Unit tests cover invalid options, awaited
receipts and errors; the real installed-source Chrome workflow covers selection
and a failing BEFORE listener.

Source `PresetManager.getDefaultPreset` reads the packaged original for the four
bound manager kinds and retains the `{isDefault,preset}` envelope. User overrides
and hidden names do not replace that original. Missing defaults return false
with an empty object; invalid files fail visibly. The browser-v50 data-approved
read projects private connection/credential fields and writes nothing. This is
inspection, not automatic restoration, selection or full preset UI compatibility.

Source `PresetManager.writePresetExtensionField` now has an owner-bound
`presets.extensions.write` lifecycle for the five bound manager kinds, under
current bridge data approval. Paths patch active settings and the named file
independently; root replacement and source undefined/deletion semantics remain.
Both revisions are checked before settings-first publication, builtins become
private overrides, and existing write-only leaves retain their native identity.
Unsafe paths, credentials and oversized graphs reject before writing. Partial
publication is unknown and duplicate receipts never authorize another write.
Dispatched writes retire the realm; source save events and UI are not fabricated.

Browser-v52 also binds source context, instruct and system-prompt manager
`selectPreset` to exact inspected option names, with target/companion file and
active revisions. Same-name selection reloads source fields, migrations and
defaults without changing named bytes or provider settings. Context/Instruct
bindings publish together; a binding that would implicitly enable unsupported
Instruct mode rejects before writing. Unbound Instruct selectors retain the
enabled switch, while system-prompt selection enables that prompt as in source.
Data authority and fresh review are required; dispatched selection retires the
realm and cannot replay. Staged callbacks reject before dispatch. This does not
bind arbitrary selector DOM, fabricate AFTER events or establish full Instruct
compatibility.

Browser-v53 provides source `PresetManager.getPresetSettings` from the inspected
active snapshot. Context exports source control fields and three boolean global
switches; Instruct/system-prompt export detached public fields with source
transient exclusions. Name fallback retains `active.preset`, including undefined
system-prompt names, rather than inventing a fallback. The generic OpenAI source
manager intentionally returns an empty object; it has no source serializer
branch. Dedicated Helper/OpenAI preset APIs are unchanged. Context globals are
rechecked after snapshot loading. Reads grant no persistence or activation.

Browser-v54 binds the fifth source preset manager, `reasoning`, to the same
bounded inspected catalog, detached public reads/exports, packaged-default
lookup and revision-bound extension writes. Exact-name selection reloads only
the source name/prefix/suffix/separator, preserving reasoning display, automatic
parsing and prompt switches plus opaque active fields. Empty template strings
are valid; invalid fields and stale file/active revisions reject before writing.
Named files and provider settings are unchanged. Data approval and fresh review
remain mandatory, and publication retires the realm without replay. Source
selector UI, reasoning events and full preset compatibility remain unbound.

Persistent native `loadPreset` and `/preset` drain queued state saves and preflight the replacement helper scope before activation. They dispose old preset instances while preserving global/character instances, switch preset variables to the new scope, and emit the after-change and generic preset events. Deferred variable updaters cannot cross that preset boundary even when values match. Duplicate enabled IDs reject before changing settings or owners. Active preset rename/delete use the same lifecycle queue, source-ordered fallback selection and raw private-data preservation. A removal error after activation still completes the runtime handoff and reports the error without replay. Built-in edits create user overrides; source rename/delete preserves shared templates and persistently hides their old names only for that user. Hidden names can be recreated; invalid visibility storage fails closed. Browser-specific before-change UI callback members remain unsupported. See `api-v1-tavern-helper.test.js` and `api-v1-tavern-helper-resources.test.js`.

Live preset-scope reads expose queued variable/script state through detached,
redacted snapshots. Successful persistence also synchronizes only that Helper
subtree into matching active settings, preserving other extensions and provider
configuration. A failed second publication reports an unknown outcome rather
than success or automatic replay.

Helper active/named preset replacement and active HTTP preset edits can explicitly
remove a whole non-credential extension namespace by omitting it from the supplied
`extensions` object. Removed private leaves are deleted, never copied into another
namespace. Kept namespaces retain their write-only leaves, and credential-named
fields, private URL edits and unidentified private-array edits remain protected.
Omitting the entire active `extensions` patch does not change existing extensions.
Source `setPreset` still deep-defaults omitted extensions rather than deleting them.


Native `loadPreset`, selecting `/preset` calls and active rename/delete fallbacks
emit `OAI_PRESET_CHANGED_BEFORE` with a detached redacted raw `preset`,
`presetName`, `presetNameBefore` and current `settings` snapshot before the
lifecycle handoff. Fallback listeners run outside the mutation queue; an explicit
listener selection invalidates the pending outer mutation instead of deadlocking.
Public non-connection edits and deletions in `settings` join the same atomic,
revision-checked activation as `preset`. Incoming preset keys then override the
current-setting edits, including interim values they replace. An omitted target
key retains the edited current value or its deletion. The final combined state
is validated before writing. Listener edits never rewrite the named file.
Private leaves retain their identities; credentials, connection changes, unknown
setting aliases and Helper script-scope edits reject. Explicit current-setting
deletions also survive packaged-default merging and unrelated settings saves; a
later explicit value from the incoming preset wins. Before publication and after
asynchronous handoff, fallback commits recheck the source, active settings,
sorted fallback target/revision and owner. Pending callbacks cannot overwrite newer state or
automatically replay a superseded mutation.
During BEFORE, selected-name reads expose the incoming name, including after an
await, without changing persisted settings or preset-script authority. Native
views are async-context-local and account-bound; unrelated pending callers keep
their actual selected name. Browser views last only for the owned source event.
An ordinary source listener exception stops later BEFORE listeners but still
applies validated edits and completes the native after-change handoff before
reporting the exception. Owner loss, cancellation, invalid callback data, failed
checkpoints and connection consent are not ordinary listener failures and cannot
authorize publication. The reviewed browser bridge transports the final arguments
with a dedicated listener-failure marker, never resumes the later Slash pipeline,
and retires macro authority and other pending Slash work before awaiting the source
`OAI_PRESET_CHANGED_AFTER` and `PRESET_CHANGED({apiId:'openai',name})` events in
order after successful managed-browser activation. These saved-event callbacks
retain only their exact ACK channel across plan lease checks, not permission to
save, evaluate macros or run incoming scripts. An AFTER listener failure stops
the generic event but retains saved settings; cancellation, duplicate observations
and restart never replay either event. The terminal receipt still destroys the old
realm and requires fresh review.
Before AFTER listeners, detached safe OpenAI/model and preset catalog snapshots
reflect the saved activation. This does not refresh the source plan, import
incoming scripts or grant further mutation authority. `browser-v94` requires
fresh review for this lifecycle.


The event's owner-bound `savePreset(name, settings?, triggerUi = true)` callback
persists the source raw-settings mapping, returns `void`, retains existing private
leaves server-side, and records newly created names in the runtime catalog.
Omitted or `undefined` settings capture the live source object synchronously,
including listener edits made before the call but not changes made while it awaits.
`triggerUi: false` saves only; it does not select a native preset or mutate the
detached active-settings snapshot. The default explicitly activates through the
same lifecycle queue and connection-consent checks as `loadPreset`. A committed
nested selection replaces the outer listener's selected-name view and invalidates
the pending outer selection instead of being overwritten by it.
If saving succeeded but activation cannot be confirmed, the result is unknown;
inspect both resources rather than retrying. Saves of files already inspected by
the outer operation advance only its own expected file revisions. After saving
its target, the detached application copy keeps its public non-connection edits
but rebases unchanged read-only metadata to the saved file. Explicit read-only
edits still reject. Concurrent file, selection or owner changes still reject.
A callback cannot outlive either
the emitting or receiving script instance, including when another live script
retains it. `settingsToUpdate` is one live execution-world control table of
`[selector, settingsKey, isCheckbox, isConnection]` tuples. Row deletion/reinsertion
and ordered collisions affect application and serialization; known public scalar
aliases can be redirected with an empty selector. Deleting `extensions` prevents
its application reset and omits it on save. Changes survive later emissions and
preset switches, but not a new native world or browser realm. Replacing the event
property alone does not replace the original table. Approved browser callbacks
share one public table, snapshot it before nested saves, and retain valid changes
even when the listener fails. Private identities, fixed whitelists and actual
connection-consent checks cannot be redirected by tuples. Changed nonempty
selectors and unknown fields reject visibly. Applied fixed public inputs project
receipt-bound values and source input metadata; connection/reconnect/model
handlers remain unavailable. These changes do not establish full preset parity.

Same-name selection preserves existing preset script instances while applying settings and after-change events. Switching away and back still invalidates a pending preset-variable updater, even with identical values. A cancelled queued Slash selection cannot activate later; preset changes alone do not invalidate the retained global/character Slash owners.

Named and active prompt writes classify system/placeholder prompts by the source
IDs, not supplied text. Placeholder text does not become an override; system,
history and example prompts do not acquire depth-injection fields. Ordinary
relative prompts retain source depth/order defaults. Replacing a prompt without
its public `extra` removes the old public value while opaque native fields and
private-leaf/identity guards remain intact.

Raw and named-preset assembly honor the active `squash_system_messages` setting
after ordering and history injection. Consecutive unnamed system messages merge
using the source container; named examples and source chat boundaries stay
separate. Preview, provider messages and final audit segments reflect the same
merged result without rewriting saved settings or transcript rows.
Raw assembly groups per-call injections (including named-preset in-chat prompts)
before the extension getter's sorted depth prompts at the same depth and role.
The role-prompts block keeps caller/named injection order followed by unknown
BEFORE_PROMPT/IN_PROMPT extension insertion order, preserving internal whitespace
and trimming only the combined block. The IN_CHAT getter sorts and individually
trims its own extension values. New-chat boundary macros run first, followed by
all depth/role getters, then stored, replacement and injected history messages
expand macros in final history order. Tool payloads and already-consumed group
input retain their native literal/no-replay boundary.
Raw/named history-only plans that include `chat_history` but omit `user_input`
count the temporary user row for depth placement even when input and
`send_if_empty` are empty. The row remains absent from serialized provider
messages: depth-1 injections follow the final assistant instead of preceding it.
Ordinary input-skipping semantics are unchanged.
Helper raw/named plans keep the source `send_if_empty` history quirk: inspect the
oldest selected row after clipping or replacement, not the newest one. If that
row is an assistant, insert the literal user filler after the new-chat boundary
and before all history/depth injections. The filler does not expand macros or
contribute to history depth. An absent/filtered history produces no filler.
Ordinary HTTP raw plans retain their separate newest-row replacement semantics.
Raw and named Helper generation emit each activated World Info depth entry once;
the scan-side `customDepthWI_*` extension markers are excluded from the later raw
injection pass, preventing duplicate depth World Info messages while preserving
`with_depth_entries: false` suppression.

Named generation resolves enabled from the first matching order row, then the
prompt, then true. Repeated IDs keep their slots. Markers other than recognized
placeholders project no text, so their stored macros are never evaluated.

Helper `generate`/`generateRaw` preserve the invoking runtime's lifecycle ownership
for active/named presets and raw calls. Awaited source events run in order:
`js_generation_requested` → `GENERATION_AFTER_COMMANDS('normal', {}, false)` →
`chat_completion_prompt_ready({chat,dryRun:false})` →
`generate_after_data({prompt}, false)` → `js_generation_started` →
`chat_completion_settings_ready` → existing completion events. After-commands
follows input macro/regex preprocessing but precedes World Info/card/prompt
assembly, which sees acknowledged variable edits. Prompt-ready chat mutations
reach final-data, and final-data prompt edits reach the provider. Preexisting tool
history remains verbatim; tool-containing prompt ACKs are observational and must
be exactly unchanged, without creating tool-execution authority. Events are not
duplicated to unrelated native runtimes, and ownership is not a public caller
field. Direct source raw and ordinary `Generate` keep their separate lifecycles;
this is not full parity.
Ordinary active-preset extension ordering is unchanged. Known optional text and
history override fields with explicit `undefined` use their normal defaults;
`null`, unknown fields and invalid values still reject before admission. Real
native VM tests cover active, named and raw provider requests without changing
saved prompt settings or transcript rows.
Per-call `injects` follow the source path distinction: raw generation and named
`generate` insert them at their requested depth even with `position: 'none'`.
Raw and named per-call injections do not run `filter` callbacks or activate World
Info through `should_scan`; source inserts them after the scan. Active-preset
`generate` retains per-call filters, scan flags and scan-only `none` positioning.
Registered `injectPrompts` treat both omitted and explicit `null` IDs as missing and
allocate a fresh ID, matching source `prompt.id ?? uuidv4()`; empty strings remain
invalid in the bounded native adapter.

Helper `generate` uses source JavaScript truthiness for `preset_name`: omitted,
`""`, `null`, `false` and `0` retain the active preset and its override pipeline;
`"in_use"` does too. `generateRaw` ignores this extra field and never looks up or
activates a named preset. Native and browser bridge tests assert outgoing prompts,
one dispatch and unchanged settings/transcript rows. `browser-v210` requires fresh
review for this behavior and the Persona Blob transport correction.
Persona writes resolve native Blob operations through the source navigation
wrapper's inherited prototype. Script iframe Blob/File values retain native brand
checks, the 4 MiB bound, cancellation and durable no-replay mutation receipts.
Preset activation migrates the detached source input before BEFORE listeners,
not their returned deltas again. Callback-added legacy image/video metadata
retains its fixed adapter mapping without implicitly changing `media_inlining`.
The source's ordered unconditional deletion of old keys during the initial
migration is intentional and retained.

Active-preset `generate` accepts seven temporary text `overrides` and bounded `chat_history` controls through the ordinary native `promptOverrides` pipeline rather than raw assembly. Active order, roles, enablement, card main/PHI overrides and Persona placement remain effective. Empty strings suppress fields; empty dialogue examples also suppress World Info examples. Replacement history retains chronological roles, macro expansion and the additional user input without stored-row clipping; conversation rows drive World Info scanning. History controls include empty-history suppression, World Info depth enablement and temporary author-note text without overwriting saved note metadata. Character HTTP generation and preview support text fields for all four turn types and history controls for normal turns only, with caller-key identity and bounded UTF-8 validation. This does not replace saved transcript rows or enable group overrides/full preset parity. See `api-v1-source-prompt.test.js`, `api-v1-tavern-helper-generation.test.js` and the ordinary override cases in `api-v1-integration.test.js`.

`generateRaw` custom ordered `RolePrompt` entries accept bounded image references and `File` values. Images are normalized before admission, retained in input order, and inlined only when the selected provider supports image input; empty-content entries are ignored.

Unsupported contracts: raw prompt features outside the bounded character `rawPrompt` plan; full `toolCalling` parity; image admission outside bounded Helper arrays/singles, raw ordered `RolePrompt.image`, and source quiet below; Slash commands outside the inspected native catalog; browser DOM/displayed-message surfaces; and full source preset parity. Active `generate` text overrides are capped at 1 MiB of serialized prompt data; separately bounded replacement-history images do not consume that text budget. `generate` and `generateRaw` apply source `max_chat_history` limits to stored conversation rows, retaining the current user input separately; raw mode also accepts `"all"`. Helper `getModelList` accepts isolated per-call `apiurl`/`key` or the saved native provider connection; an explicit URL never inherits a saved key. The HTTP `/provider-models` endpoint remains saved-only. No success-shaped fallback is provided for unsupported operations. Runtime API names and partial resource support do not establish full source parity or complete ST plugin compatibility.

Approved browser context `registerFunctionTool`/`unregisterFunctionTool` now
participates in Helper `generate`/`generateRaw` only through explicit
`client_tool_execution:true` without a manual `tools` catalog. Default Helper
calls do not execute or snapshot registered callbacks. Each opted-in invocation
snapshots entries and awaits each optional `shouldRegister()` once, using source
JavaScript truthiness (falsy excludes, truthy includes); rejection fails preparation.
Selection does not authorize execution. Fresh `browser-v105` approval is required;
selected callbacks and definitions remain bound to that generation. A nonempty
selection supplies the catalog and metadata; the execution opt-in cannot change
through requested-config callbacks. Explicit `tool_metadata` rejects; a manual
`tools` catalog bypasses registered callbacks. The registry accepts
at most 32 tools, with 256 KiB UTF-8 bounds on each parameter schema and the
serialized catalog. Optional opt-in Helper `tool_metadata` requires client tool
execution and every and only the exact catalog names, each mapped to only
`displayName` (string length 1–200) and `stealth` (boolean).

The private `toolBatch` callback carries `batch` and ACKs without `value`.
`generation.toolBatch.claim` binds `invocationId`, `batchId`, `expectedRevision`,
`catalogRevision` and `executionId`; `generation.toolCall.claim` binds the same
invocation/batch/revision/executor plus `callId` and `attemptId`. Only the fresh
individual attempt grants dispatch. `generation.toolCall.result` binds that
attempt to `result`, `isError` and optional `displayMessage` (4096 UTF-8 bytes).
Every tool's `formatMessage(args)`, including stealth tools, is awaited before `action(args)` and
must return a string or promised string within 4096 UTF-8 bytes. Thrown, invalid or
oversized formatter results fall back to `Invoking tool: <name>`. The freshly
authorized action still runs after cancellation/ownership rechecks; action failures become error receipts.
Formatter and action receive independently parsed parameters, preserving source
isolation: formatter mutations cannot alter action arguments, protocol history or journals.
Action results use source text-or-JSON serialization, synchronously or promised,
bounded to 1,000,000 UTF-8 bytes within the existing 1 MiB total batch receipt
bound. Undefined, unserializable or oversized results become error receipts
without replay. Stealth still formats and retains display receipts; it omits
visible invocation rows, not invocation metadata, protocol rows or journals.
Cancellation, retirement, uncertain claims/results and restarted workers never
authorize callback or provider replay; completed effects are not rolled back.

Approved-browser registered tools, including stealth tools, show nonempty, valid formatter text
as literal **Tool Calling** progress after a fresh durable per-call claim, before
the action. Only that call's progress clears on return, failure, cancellation or
realm retirement; an empty formatter omits progress. Fresh persisted error receipts
are aggregated per batch into a five-second error toast, with no error UI after
cancellation. A guarded click opens literal **Tool Calling Errors** details, even
after completion, only while the same approved realm survives. Presentation grants
no replay, provider approval or writes. Native HTTP/headless journal receipts are
unchanged and imply no notification UI. No API fields or flags are added; remaining
`ToolManager` methods and full `toolCalling` support are not claimed. Source
`ToolManager.isToolCallingSupported()` and `canPerformToolCalls()` still expose the
source provider capability vocabulary (including the compatible provider aliases),
while the Headless `features.toolCalling` flag remains false until every execution
flow is complete.

Ordinary invocation transcript `mes` now uses source collapsed `<details>` with a
`Tool calls: ` summary grouping `displayName || name` values in first-seen order
(repeats as `name (count)`), then `<pre><code class="language-json">` containing
two-space pretty JSON.
The display copy parses parameters/results as JSON when valid, otherwise keeping
strings; original metadata and parameter/result strings are preserved. All dynamic
data is escaped as literal text. Native fixed-policy rendering and the approved
browser independently sanitize `renderedHTML`. Visible tool rows use the canonical
`SillyTavern System` identity and stock system avatar so participant quote formatting
cannot alter literal JSON. Transient Helper execution uses the same display for
visible tool rows; stealth rows retain blank `mes`.
`formatMessage` receipts remain execution observations, not saved-row progress.
This changes no API fields, permissions or compatibility flags and does not
complete source `ToolManager` support.

Native and approved-browser `ToolManager.invokeFunctionTool(name, parameters)`
also supports explicit script-owned direct calls. Successful text/JSON results
and named Error values follow the source contract, within the existing JSON/input
and output bounds. Eligibility and formatters do not run. Native owner loss or
cancellation rejects instead of being converted to an observable success; direct
calls never claim a provider batch or inherit its generation write lease.
`/tools-invoke` keeps its rejecting error behavior and is distinct from the
source-facing direct and batch `ToolManager` APIs described below. Full
`toolCalling` compatibility remains unsupported.
Direct `ToolManager.invokeFunctionTool` and `formatToolCallMessage` preserve omitted (`undefined`) parameters as well as arrays, scalars, `null` and objects; an empty argument string still becomes `{}`. Each JSON value is detached under the existing 256 KiB and structural bounds. Standalone source batches preserve omitted arguments too. Schema registration, `/tools-invoke` and admitted provider execution retain their object-only validation. This grants no provider or execution lease.
Source direct calls preserve `undefined` when an action has no return value or
its result stringifies to `undefined` (including function/symbol results and
`toJSON()` returning `undefined`). Standalone batches keep that result without
adding an error, continue later calls and preserve stealth handling. Captured
ToolDefinition invocations still return the original raw value. Strict
`/tools-invoke` and managed provider execution require JSON/text results; a
missing result remains an error, with a durable error receipt after a claimed
provider action rather than a fabricated success or automatic retry.
Source `formatToolCallMessage` preserves `undefined`/`null` formatter results;
standalone batches then skip progress notifications but still invoke the action.
In native mode this does not require a connected display. Nonempty progress
still requires an acknowledged display, and managed execution keeps its bounded
text/fallback presentation contract.


`ToolManager.hasToolCalls(data)` observes streaming, OpenAI choice zero, Google,
Claude and Cohere response shapes using source precedence without invoking tools
or mutating caller data/signatures. An empty higher-priority format masks lower
formats. Detection is not terminal validation, provider support or execution authority.
Native and managed-browser `ToolManager.RECURSE_LIMIT` reads as the shared
five-round provider tool-call bound. Nested direct tool actions remain subject to
their existing runtime depth/owner limits and no batch authority is inferred.
Native and approved-browser `ToolManager.isToolCallingSupported` and
`canPerformToolCalls` now expose bounded settings/model queries; impersonate,
quiet and continue are excluded by the latter. All 25 source-supported provider
IDs, source function-calling/post-processing gates and Astra exclusion apply.
Known models use the source capability metadata for Pollinations, Fireworks,
OpenRouter, Mistral, AIMLAPI, Chutes, ElectronHub and Workers AI. Browser snapshots
retain only those public capability fields, not connection or credential metadata.
Multiple replies and round depth remain separate admission gates. These queries
neither execute callbacks nor authorize dispatch or expand the implemented wire
formats; native owner revocation still rejects.
`ToolManager.parseToolCalls` now provides source incremental projection for OpenAI,
Cohere, Claude and Google shapes, including repeated identity fragments and
reasoning signatures. Claude malformed input fragments remain observable until a
later valid block stop. The local projection mutates caller-owned arrays only;
indices (0..4095), nested deltas (64 levels), settings and native ownership are
bounded. It never runs callbacks, validates terminal completion or grants batch
execution/provider authority. Managed dispatch retains its independent decoder.
Array fragments replace prior arrays without sharing nested values or signature
objects with the input chunk. The browser requires fresh `browser-v132` approval.
`ToolManager.registerFunctionToolsOpenAI(data)` prepares detached bounded tool
definitions using awaited, registration-ordered predicates. Nonempty catalogs
replace `tools` and select `auto`; empty catalogs preserve existing fields and
failures do not partially replace them. Native and browser publication recheck
ownership around every awaited predicate, stop before later predicates after
retirement, and predicates never borrow a tool action's generation write lease.
The prepared object does not authorize a provider call or execution batch.
`ToolManager.invokeFunctionTools` now explicitly invokes a local batch in source
format-precedence and call order, retaining visible invocation/error/signature/
reasoning records and separate stealth names. It does not run eligibility gates.
Native execution strips inherited generation write leases and fences every await.
Native and browser batches display literal nonempty formatted progress before
each action and clear it on completion, failure or retirement. Native progress
requires an explicitly connected display and a mounted receipt; it remains until
dismissal or owned retirement, not a timeout. Failed/unknown display receipts stop
before execution without replay. Loss of ownership stops later calls. It does not
claim provider execution, persist rows, resume a generation or reuse provider consent.
Native VM-thrown errors preserve their source object and error subtype rather
than becoming generic unknown errors at the host boundary. Direct calls attach
the tool-name `cause`; standalone batches retain the same Error in `errors` and
use its `toString()` for visible failed invocations. Stealth failures remain
separate. Thrown plain objects do not acquire Error status. Approved provider
execution keeps bounded VM error messages in durable receipts and followups;
no stack, new authority or automatic retry is introduced.

Approved-browser `ToolManager.showToolCallError(errors)` also presents the source
five-second error toast and opens literal escaped cause/message details only on
click. Standalone and managed tool errors share the same owned notification
lifecycle; retirement removes pending toasts and prevents stale detail popups.
This display call executes nothing and never persists an invocation row.
Approved-browser `ToolManager.saveFunctionToolInvocations` stages one system row,
awaits `TOOL_CALLS_PERFORMED`, renders actual details, awaits `TOOL_CALLS_RENDERED`
and saves the complete snapshot through the existing revision-checked, no-replay
chat mutation bridge. Non-array/empty input is a no-op. Up to 128 detached JSON
invocations fit an aggregate 8 MiB input budget. Only the new row is mutable
during source hooks; existing rows remain frozen. Nested saves, active generation,
owner/snapshot/display changes and failed hooks prevent later publication. Tool
metadata is escaped literal text and never re-evaluated as macros. A successful
changed save requires fresh browser review; hooks and rendering do not grant
provider or execution authority. Native standalone persistence uses the separately
documented fenced chat writer, and native error details require connected display.
Native and approved-browser `ToolManager.tools` return registration-ordered captured
ToolDefinition views: `displayName`, `stealth`, `toFunctionOpenAI`, `invoke`,
`formatMessage` and `shouldRegister`. Retained views keep their original callbacks
after replacement or unregister, but cannot outlive their script/browser owner.
Explicit `invoke` passes the caller's object and returns raw action results;
formatter/predicate failures propagate instead of using the manager's fallback.
OpenAI schemas are detached and the HTML `toString` escapes metadata. Native
methods strip inherited generation leases; these views authorize no provider call,
batch claim, persistence or replay.
`ToolManager.registerFunctionToolsOpenAI(data)` returns definitions with the same
escaped `toString` renderer as each captured `toFunctionOpenAI()` view. Native
generation strips those presentation methods before strict schema validation and
provider dispatch. Captured optional `displayName` and `stealth` remain unchanged;
only display/query and persisted metadata use the source name/false fallback.
Native and approved-browser `ToolManager.initToolSlashCommands()` synchronously
register the four source `/tools-*` commands and `/tool-*` aliases again. This
restores overridden entries without changing unrelated commands or registered
tool definitions. Initialization executes no action, formatter or eligibility
predicate and grants no provider or tool-batch authority. A captured initializer
cannot change commands after its script/browser owner retires.


Eligible ordinary/source `Generate` rounds also use the browser registry: saved
`function_calling`, one reply, tool-preserving prompt processing and depth below
five gate fresh per-round snapshots. Dry/quiet/continue never snapshot callbacks.
OpenAI/Azure o1, OpenRouter `openai/o1` and GPT-5 Chat Latest on those three
sources still evaluate predicates but send no automatically registered tools.
Native Helper generation applies the same pre-override model filter, not to
explicit Helper catalogs.
Each provider dispatch needs separate trusted-parent consent. One durable
admission retains intermediate assistant replies and visible tool rows, then
rebuilds a normal prompt with fresh macros, World Info and source events.
Ordinary stealth stops with `undefined`, no invocation transcript row and no
followup; execution receipts remain durable. Live-chat approval is needed to
continue after partial publication; otherwise stop for review before actions.
Failures/cancellation/declined followups preserve partial commits without replay.
The browser also exposes source `/tools-list`, `/tools-register`, `/tools-invoke`
and `/tools-unregister` (plus `/tool-*` aliases) on the same registry. Listing
does not evaluate callbacks; explicit invocation ignores eligibility, formatting
and provider batches. Registration retains copied closure scopes and nested
`arg.<path>` variables within the approved realm. These commands require an
active owned Slash invocation and data approval, not inferred provider consent.
Native JS `Generate` and `GenerateRaw` also feed registered, eligible function-tool
snapshots into the same durable batch-claim, result-receipt and follow-up lifecycle;
this is covered for streaming/non-streaming calls and does not use browser notifications.
Source raw/quiet tool registration, remaining `ToolManager` lifecycle, full
`toolCalling` parity and full JSR parity remain unsupported. See
the [managed browser generation contract](api/v1/reference/tavern-helper.md#managed-browser-generation).


Helper model discovery retains the complete valid unique model catalog within its
2 MiB provider-response bound, including IDs beyond row 2000. The source-style
returned IDs remain sorted; oversized responses fail instead of publishing a
partial catalog. The saved-only HTTP discovery route shares this behavior, while
the separate provider-status check retains its own observation limits.

Raw Worldbook imports and native entry reads preserve valid sparse entries;
missing `content` remains absent until a Helper rewrite, while present content
and primary/secondary key arrays retain strict type checks.
Native preset before-change callbacks receive a detached, already-migrated
preset. Legacy media fields present before the callback still update their
mapped media control when edited; fields added by the callback are retained as
legacy metadata and do not become a second migration input.
The native proxy catalog has revision-checked metadata and explicit write-only
key endpoints under `/api/v1/proxy-presets`. `getProxyPresetNames` reads
its ordered names; both generation helpers resolve `custom_api.proxy_preset`
into the existing private URL/key snapshot. A match replaces both values; a
missing name retains the original explicit/saved connection before dispatch,
with a diagnostic as in source behavior. Catalog corruption fails closed.
Native storage is separate from browser proxy arrays; no browser import is
implied. See the [proxy contract](api/v1/reference/provider-credentials.md#managed-proxy-presets).

Raw generation resolves `chat_history`, `user_input` and `dialogue_examples`
positions case-insensitively, as the source's positional lookup does; ordinary
field keys retain their exact spelling. Empty custom role-prompt content is
skipped, while whitespace-only content remains literal. This applies to native
and managed-browser Helper requests and the shared HTTP raw plan.

Named-generation sampling conversion runs before final custom-option validation.
The six mapped named values replace caller values first; only the effective
configuration is admitted. Both streaming modes are exercised through actual
native saved scripts, including overwritten malformed caller values; an invalid
unreplaced field or connection source still fails before dispatch. Saved preset,
account sampling settings and transcript rows remain unchanged.
Named-preset generation also uses the source's strict numeric global order
`100001`, with no fallback to old `100000` or string IDs. Unclassified legacy
prompt rows have no projected content and therefore contribute neither provider
messages nor macro effects, matching `getPreset`. Both streaming modes are
covered through real native scripts; empty/legacy orders are checked against
actual resource reads and provider requests. Ordinary native Prompt Manager
legacy-order migration is unchanged.

Provider dispatch now applies the source `custom_prompt_post_processing` modes:
`merge`/legacy `claude`, `semi`, `strict`, `single` and the three `_tools` variants.
The active mode is captured with the admitted connection, including named-preset
`generate` and `generateRaw`; named conversion does not replace it. Source role
merging, name/group prefixes, configured placeholders and tool-row preservation
operate on a private clone after awaited settings-ready listeners, before
model-specific role normalization. Custom YAML message replacements keep the
source override ordering. Provider tests cover empty input, immutable caller data,
tool variants, group names, opaque media-block round trips, cancellation and later
settings changes. Actual saved native scripts exercise all three generation paths
in streaming and nonstreaming modes. Installed-package Chrome also exercises the
real source child exports and asynchronous source settings-ready listeners across
active, named and raw calls, asserting the resulting native provider bodies.
Stored presets/transcripts and preview messages are unchanged; tool execution remains
unsupported. Helper ordinary/named/raw generation accepts bounded nonempty `image`
arrays of at most 128 string references within 6 MiB JSON. Entries use the same raster
data URLs and authenticated no-follow account image paths as source quiet. Source
array processing keeps text first, preserves image order/bytes, bypasses media/model
probes and does not apply single-image compression. Quality defaults to `low` only
when the saved setting is absent or empty. Unreadable/invalid/remote entries reject
the whole invocation before input macro publication, rather than silently skipping
individual images as the browser source can. Raw ordering containing neither
`user_input` nor `chat_history` retains text-only input, as in the source. Falsy `image` values and
empty arrays are ignored. Native and approved browser Helper calls also normalize real raster
`File`/`Blob` values in `image` or its array entries into ordinary data URLs before
admission, including mutable requested-event replacements. Native scripts expose both constructors;
local reads are cancellation-aware and never admit a late provider call after stop/disposal.
Each file must have a supported BMP/GIF/JPEG/PNG/TIFF/WebP MIME type and contain
1 byte through 4 MiB; encoded image references share the 6 MiB budget and 128-entry
array limit. Empty or unsupported MIME values reject visibly; bytes remain validated
server-side. No file envelope or arbitrary URL fetch is admitted. Native and HTTP owner-bridge tests cover actual provider bytes,
settings callbacks, streaming, attached groups, unsafe/oversized rejection and
observation-only restoration.
Each file must have a supported BMP/GIF/JPEG/PNG/TIFF/WebP MIME type and contain
1 byte through 4 MiB; encoded image references share the 6 MiB budget and 128-entry
array limit. Empty or unsupported MIME values reject visibly; bytes remain validated
server-side. No file envelope or arbitrary URL fetch is admitted. Native and HTTP owner-bridge tests cover actual provider bytes,
settings callbacks, streaming, attached groups, unsafe/oversized rejection and
observation-only restoration. `overrides.chat_history.prompts` also accepts bounded
image references or real File/Blob values on Helper normal and raw calls. They attach
only to the matching replacement history row, follow the source model/inlining gate
and do not modify stored transcripts. Image bytes/references share the 6 MiB and
128-entry per-request limits; unsafe paths and malformed data URLs reject before
prompt effects or provider admission. Coverage is in `api-v1-tavern-helper-generation.test.js`.

Helper ordinary active-preset `generate` also accepts one bounded string image
reference, attached only to its temporary user input (including empty input).
It requires the active `media_inlining` setting and source model probe. The legacy
single-image field is projected into the retained engine's modern media shape;
stored history attachments are not enabled or changed. Named `generate` follows
the source's raw-plan conversion: named prompt order/sampling are used, but image
inlining and quality remain active settings. Like `generateRaw`, an explicit
`user_input` ordered placeholder adds the image without the media/model probe;
history-only input requires that probe, while filtered/absent history without
`user_input` ignores it.
Consumed singles use source conversion/compression and default `auto` quality
rather than the array's `low` fallback. BMP-to-JPEG integration, empty input,
replacement/clipped history, model/setting gating and unsafe-input rejection before
macro publication are exercised. These calls remain transient and do not save rows.

Helper prompt preparation also retains the source `getBiasStrings` precedence:
processed message helpers, the nearest relevant stored row when input is empty,
then the configured user prompt bias. Malformed Handlebars has no extracted bias;
whitespace-only extracted bias suppresses fallback without adding a prompt row.
Both source macro substitutions run before the started event, including raw/named
preparation, whose message plans do not consume the resulting assistant prefix.
Active generation uses the source Prompt Manager's bias collection. Ordinary HTTP
message-bias persistence remains separate.

Approved data-enabled source browser realms also expose synchronous `getBiasStrings`
over their complete canonical chat snapshot and inspected configured bias. Continue
and impersonate suppress all input reads; swipe ignores only the last stored row.
Configured-bias identity is compared before the two ordered macro substitutions,
whose variable effects use the existing owner-bound CAS queue. No-data/legacy
realms still reject unbound bias evaluation; these reads do not reload newer rows
or grant transcript-write authority.

Browser `{{isMobile}}` and `/is-mobile` share the source realm's parsed user-agent
detector with `RossAscends-mods.js:isMobile`, rather than the native frame's mobile
default. The command uses the existing owner-bound browser callback bridge.

Source browser `/popup` now opens the realm's real modal through that callback
bridge. Sanitized header/body HTML, source button labels, tooltip, scrolling and
adaptive size/transparency options are retained. The default result is the original
input; `result=true` exposes affirmative/negative numeric results and an empty pipe
for Escape. Browser `/input`/`/prompt` return entered text or an empty cancelled
pipe, distinguish accepted empty text from cancellation, and await only the
selected genuine owner-bound success/cancel closure. `/buttons` resolves chat
then global label variables, supports literal label JSON, and returns a single
label or multiple labels in toggle insertion order; cancelled multiple selection
returns `[]`. Real DOM result controls, focus and Enter completion use the
inspected source send-on-enter preference, including AUTO device detection and
the additional Ctrl requirement for multiline input. Blocking dialogs also expose
the source double-Escape force-close confirmation with the normal close veto and
cleanup if the original finishes first. Data-enabled browser `Popup.CROP` uses the
bundled source Cropper.js 1.5.13 and jQuery Cropper 1.0.1 with real resize controls,
default 2:3 or explicit aspect ratio, source `want_resize` preference, JPEG data-URL
results and null cancellation. Close vetoes retain the widget; final cleanup runs
after `onClose`. The installed-source Chrome workflow checks actual pointer resize,
JPEG pixels, negative/Escape results and widget lifetime. These libraries require
no CDN request and do not grant avatar/file mutation. Source styling/animation and other UI
Slash families remain separate gaps; these commands do not establish full Slash
or native UI parity.

Native runtime mode/start/reload admit the validated generation `nativeContext`
whitelist as an immutable, non-persisted owner snapshot. Native macro substitution
and Helper `generate`/`generateRaw` share it for character and group calls.
Source `/is-mobile` returns the admitted boolean string; missing device facts
reject instead of using the backend host or the macro runtime's legacy default.
Per-script reload and preset-scope handoff retain the snapshot; replacing the
whole owner without context clears it. This does not add live browser device or
composer synchronization to native scripts.

Approved source-browser `/echo` uses bundled toastr 2.1.4 (the preserved source
asset reports 2.1.3), source global timing/position defaults, HTML escaping or
sanitization, severity/title/color/classes, duplicate suppression, dismissal and
genuine owner-bound click closures. A click after root completion is a new
durable member admission with its own bounded budget and captured scope; it
never rewrites/replays the root receipt or revives cancelled/unknown owners.
Callback ACKs drain their own member calls, so dismissal cannot acknowledge a
parent before its asynchronous click closure has finished. Nested callbacks do
not wait on their parent task; handled member failures remain caller-owned.
Dialog transitions preserve the real toast container's top-layer placement.
Native `/echo` uses the connected display with literal text and bounded dismissal.
Its `raw` argument uses the shared source parser's quote-preservation rules:
omission or `true` preserves literal quotes; `false`, `0`, `off` and `no`
(case-insensitive) remove syntactic quotes. This pure parser option neither
requests a display surface nor grants toast or DOM authority.

The approved browser registry also supplies source `/reasoning-get` and
`/get-reasoning` over the live selected chat snapshot, including final-message
fallback and source numeric-prefix indexing. `/reasoning-parse` and
`/parse-reasoning` share the literal-template parser, strict/non-strict matching,
post-match trimming and authorized REASONING-only regex. Content returns bypass
regex. Missing delimiters preserve the input with a real warning; invalid or
omitted return types warn and default to reasoning. `/reasoning-format` and
`/format-reasoning` wrap the required reasoning argument with the active literal
prefix/suffix, then append the separator and optional content. Only template
parts expand source macros, in prefix/suffix/separator order; reasoning and content
remain literal and untrimmed regardless of `trim_spaces` or automatic parsing.
Empty content still retains the separator. Missing delimiters warn before an
empty reasoning argument, and both failures return an empty pipe. The source
`formatReasoning` export additionally accepts an explicit template and returns
unchanged content when reasoning or a delimiter is empty, without macro evaluation.
The bounded read-only settings projection includes `name` and `separator`; absent
fields use source defaults `Think XML`, `<think>`, `</think>` and a newline.
`/reasoning-template` (`/reasoning-formatting`, `/reasoning-preset`) reads the
stored current name when no name is supplied. A supplied nonempty name uses the
explicit owner-bound `reasoning.mutate` lifecycle below, with native exact/fuzzy
matching. Formatting otherwise uses stored active parts, not a catalog lookup
based on the name. Read-only adapters do not edit messages or replace settings;
no full Slash/reasoning capability is implied.
Macro-bearing templates require the approved data-enabled browser
macro binding; legacy/no-data realms reject them rather than leaving macros raw.

Native `parseReasoningFromString` is synchronous and applies no storage regex
or macro effects. It accepts literal overrides independently of automatic
parsing. `getReasoningTemplateByName` reads the public fields of an exact
catalog entry into a detached object, not a mutable shared preset.

Native `/reasoning-template` and its two aliases select bundled/user `reasoning`
presets with source case-insensitive exact and extended Fuse matching (threshold
0.2, ignoring location). No argument returns the stored name; a missing match
returns an empty pipe. `quiet` suppresses diagnostics. Even a same-name selection
reapplies only `prefix`, `suffix` and `separator`, preserving parsing/expansion
flags and unrelated settings. Selection checks file/active CAS after queued
settings flush and checks ownership again before publication. The named preset
API and client Presets page expose revision-checked reasoning template storage,
import/export and activation. Legacy template migration is not implied.

The native reasoning visibility commands use the same names, aliases and
range rules as the browser. They operate on mounted Display reasoning only,
not Stored reasoning or details inside a message. Missing blocks and invalid
ranges produce diagnostics instead of source toasts. No settings or chat
data changes and no history is fetched.

Browser `/reasoning-collapse`, `/reasoning-expand` and `/reasoning-toggle` (also
`/collapse-reasoning`, `/expand-reasoning` and `/toggle-reasoning`) act on real
reasoning `details` in the admitted chat document. They accept source message IDs
and inclusive ranges, default to the final message, warn on invalid ranges or
missing blocks, and never expand a block without visible content. Display and
redraw use the authorized reasoning formatting path and configured auto-expansion;
visibility changes do not persist transcript or settings. This static display
binding does not establish streaming ReasoningHandler or editor compatibility.

The on-message `.mes_reasoning_close_all` control closes all open reasoning
blocks in the admitted chat. Empty blocks close directly; content-bearing blocks
go through their reasoning headers, preserving source click listeners. The control
is visible on expanded content-bearing blocks outside the reasoning editor. It
does not toggle its containing header, save data, or survive owner retirement.
Appended, redrawn and older-message blocks use the same binding.

Native `/reasoning-get` (`/get-reasoning`) reads the complete bounded character or
attached-group transcript, not the browser's latest-500 display window. Headerless
group message zero and active-generation observation remain read-only. Native
`/reasoning-format` (`/format-reasoning`) uses the same template defaults, warning
precedence and ordered template expansion through the existing native macro
binding. Template macro effects use its owner-bound persistence; message rows and
the formatting template are not changed. Duplicate HTTP command observations never
repeat those effects. Native `/reasoning-parse` (`/parse-reasoning`) uses the bounded
worker's REASONING storage placement, never display/prompt flags or an extra macro
pass over untouched text. Only matched blocks trim. Content returns and
`regex=false` bypass regex effects; replacement macros retain source behavior.
Cancellation is rechecked before publication, local effects require an idle,
unchanged transcript, and global effects retain their variable CAS. Headerless
group rows remain intact when a local variable effect adds metadata.
Native `/reasoning-set` (`/set-reasoning`) changes only the selected row's
`extra.reasoning` and `extra.reasoning_type` (`manual`). Its `at` argument follows
source `Number` conversion, not the getter's `parseInt`: invalid numeric text uses
the final row, while missing numeric rows return an empty pipe. Empty reasoning
clears the text. Character and attached-group writes use the existing ownership,
idle-generation and transcript guards, preserve opaque metadata and swipe records,
and retain headerless group indexing. Headless `collapse` has no DOM effect.
Native writes await a connected display without emitting message events.
Browser realms reject this native fallback before any write: data approval does
not authorize replacing admitted source HTML or manufacturing an editor update.

Source-browser `/reasoning-set` and template selection instead use the explicit
durable `reasoning.mutate` operation, sharing the Slash invocation namespace and
observation/cancellation transport. A missing row or template is a non-retiring
empty-pipe no-op; an empty template name queries the current selection.
With explicit data and live-chat consent, `browser-v146` verifies the saved
manual reasoning change and transcript revision before closing an idle
reasoning draft, redrawing the visible message, applying transient collapse
and continuing. Main edits and staged drafts must finish first. A replaced row,
owner change or aborted request cannot authorize a stale redraw or a retry.

Template writes and non-live reasoning writes still require fresh approval.
The client destroys the old realm before further execution. A fresh document
uses `auto_expand`; selector notifications and success toasts are not simulated.
The three reasoning-template aliases also enumerate the managed bundled/user
catalog with the source enum type and preset icon, in ordinal filename order.
Suggestion names remain literal. A 512-entry/4 MiB bound and unreadable-entry
checks fail visibly; enumeration grants no selection or generation authority.

Source `SlashCommand` help renderers now build the source summary list item and
detailed fragment, with per-key clone caches, argument/default/enum/type markers,
aliases, extension provenance, raw-quote hints and STscript example highlighting.
Summary help strips markup; detailed descriptions/help retain approved source
HTML. Neither renderer calls commands or dynamic enum providers, reads account
data or writes settings/transcripts. Highlighter failure leaves details uncached.
This is not the upstream autocomplete keyboard/navigation UI.

The same data-enabled browser binding supplies `baseChatReplace` and
`parseMesExamples` with the source macro engine. Card preprocessing honors name
overrides (including empty names), disables recursive card-field replacement,
then collapses newlines before removing carriage returns. Example parsing expands
the configured separator exactly once, even for OpenAI/Instruct headings that
do not display it; example bodies remain literal. Variable effects share the
owner-bound CAS queue. Unbound legacy/no-data realms retain their explicit macro
rejection, and empty/non-string card fields still pass through without evaluation.

Data-enabled browser `getCharacterCardFields` evaluates the twelve source fields
in source order, including first/alternate greetings on every call.
`getCharacterCardFieldsLazy` defers and memoizes each field independently, including
the live approved Persona description. Catalog/chat snapshots retain truthy
metadata overrides, prompt/PHI preferences, optional-field results and explicit
`chid` reads without rebinding macro names. Version stays literal; other text
trims before source card preprocessing. Macro effects use the same CAS queue,
including chat-header variable saves, without changing cards or message rows.
Group fields use the source lazy object and its three group modes, disabled-member
filtering, joins and metadata overrides. Construction captures the source
character/temporary speaker and group overrides; individual fields expand on
first access and retain source memoization. Explicit `chid` and idle group reads
remain distinct. Updated canonical prompt metadata reaches fields and macros
without replacing private variable state. Retained getters remain owner/CAS-fenced
after cancellation or a failed commit. Legacy/no-data realms reject both getters;
this does not establish full group or rendering compatibility.

The source `/script.js:createRawPrompt` Chat Completion branch preserves original
array/message identity and evaluates macros in prefill → original rows → system
order. It prepends system and appends nonempty prefill only after original rows
are expanded. Strings trim into user rows; an empty array without truthy system
rejects before expansion. The actual source-browser proof feeds these messages
into managed Helper raw generation and verifies provider content and variable
effects. This synchronous constructor does not itself grant provider authority.

Approved data/generation browser realms bind source `/script.js` and context
`generateRawData`/`generateRaw` separately from the Helper APIs. Prepared messages
receive mutable prompt-ready and settings-ready callbacks before a journaled
one-shot Chat Completion request. Source data retains the actual redacted envelope
for OpenAI-compatible sources. Claude and Google instead use the source backend's
`choices` wrapper, retaining `content` or `responseContent` respectively. Claude
wrapper `choices` text is only the first block's `text`; raw/quiet message
extraction instead joins all Claude text blocks with two newlines. Google uses
the first candidate in array order and joins non-thought parts with two newlines.
These source projections do not alter native wire decoding. Source raw awaits
source cleanup; an empty cleaned result is unknown, while quiet may return an
empty string. Schema extraction bypasses cleanup, reads Claude tool input or
source-visible Google text, and retains the source invalid-JSON policy.
Both source raw methods also accept attached group chats. They retain idle
character identity, ordered member names and group macro scopes without choosing
a speaker or opening the source group wrapper/send controls. Only prepared text
messages reach the provider: no implicit card/history/World Info assembly or
message-row publication. Callback and private connection macro effects use the
shared group-chat admission and CAS boundaries; local variables may add a header
without changing existing rows. Exact group results restore observation-only.


Source callback macro writes carry the exact invocation/callback identity through
the owner-bound CAS queue. Prompt/settings listeners and output cleanup finish
their durable flush before ACK; cancellation and acknowledged/restored callbacks
cannot publish late local or global effects. Only the canonical running source
generation may cross its own chat fence, never another admission or unresolved
outcome. Exact rendered approval and observation-only save receipts still apply.

Quiet terminal results are persisted without transcript rows and recovered observation-only. Source main-stop cancellation,
late callback fencing and post-dispatch unknown outcomes do not replay provider
work. These calls do not clear the shared ephemeral-stop list or acquire Helper
stop-button bindings. Text-completion source dispatch remains unbound.

Source `/script.js` and context `generateQuietPrompt` bind character
and attached-group Chat Completion independently of Helper generation. Quiet
lifecycle events precede native card/Persona/history/World Info assembly;
instruction macros run before field/lore evaluation and published effects advance
callback snapshots. Mutable prompt/settings callbacks precede one provider request.
Quiet prompt bias comes from the nearest user/system/narrator row or configured
`user_prompt_bias`; an empty/whitespace bias stops historical lookup and falls
back to configuration. Bias expansion follows quiet instruction macros and
precedes card fields, publishing effects before callbacks. Its assistant
control prompt precedes the quiet system instruction without a transcript row
or textarea consumption.
Character `skipWIAN` suppresses depth/outlet lore, not normal lore or author notes.
Group quiet follows source swipe activation/first-member fallback without excluding
disabled members; numeric `forceChId` selects a global catalog index, even a
nonmember. Temporary character identity is visible before `group_member_drafted`
and restored before `group_wrapper_finished`; review binds all global cards.
The source group wrapper drops `quietToLoud`, `skipWIAN`, `quietName` and
`force_name2` before its nested generation, and cleanup retains that behavior.
The non-schema path preserves two message-cleanup passes and reasoning regex
before source unblock and wrapper sentence/reasoning cleanup. Schema extraction
skips those passes but retains wrapper flags. Empty output is valid. Unblock
flushes ephemeral stops without Helper stop ownership; cancellation, listener
failure and restored observations do not run deferred cleanup. Provider-backed
quiet results persist without message rows or automatic replay.

The public context also exposes `isToolCallingSupported` and `canPerformToolCalls`
in browser and native scripts, sharing the owner-fenced `ToolManager` queries;
neither query evaluates registration predicates or authorizes actions.
The browser public context's `groups` getter shares the authorized immutable
group-module catalog, including its unloaded, unapproved and retired-owner failures;
it exposes no additional group metadata or mutation authority.
Source ordinary chat-input Slash interruption clears ephemeral stopping strings
before acknowledgement and before the next drafted group member starts, even
without a control lock. Its unblock receipt does not repeat cleanup. Cancellation
and retired-owner late callbacks, including during control release, cannot flush.
Approved browser context state getters are enumerable for the installed source
iframe's object-spread export, preserving chat/character/group references and
selected conversation values. Their existing load, approval and owner checks still
apply. Opaque/unapproved contexts do not enumerate these fields. This change
requires fresh `browser-v102` approval.
Source context preset/model/settings entries (`getPresetManager`,
`getChatCompletionModel`, `chatCompletionSettings`, `powerUserSettings`) share the
existing safe module interfaces. Context-module startup loads the preset catalog,
and saved preset AFTER/CHANGED listeners observe refreshed settings through the
same public proxy. No private connection read or extra mutation authority is
introduced. Fresh `browser-v103` approval is required.
The same captured public settings proxy includes `preset_settings_openai`, with
the saved identity refreshed before AFTER/CHANGED callbacks. Reads retain literal
names (including an empty saved identity); invalid non-string, NUL or oversized
identities fail projection rather than coercing or exposing surrounding settings.
This is read-only identity observation, not selector DOM or activation authority.
Source unblocking also clears temporary `customDepthWI*` and `customWIOutlet_*`
prompt entries without running filters, replacing the registry or deleting other
prompts. Cancelled/retired owners cannot flush; retained results do not replay
cleanup. Fresh `browser-v104` approval is required.

Direct source `/script.js` `Generate('quiet', options, dryRun)` and context
`generate('quiet', options, dryRun)` also
bind this quiet worker, without aliasing `generateQuietPrompt`. The browser uses
`sourceOrdinary` with type `quiet` and source option names. Non-dry lifecycle
events preserve caller flags/omissions instead of the wrapper's forced name flag
and null defaults. Both source message cleanups and reasoning processing remain;
the wrapper's sentence trimming and default reasoning removal do not run. Schema
returns extracted JSON. Results use source method `Generate` in the journal and
remain observation-only; no ordinary command/input/consent callback or saved
assistant row is introduced. Generation/data approval and the existing explicit
group publication policy still apply. Direct quiet dry-runs instead use read-only
source assembly, ignore schema/depth and choose the group's first enabled existing
member with blank name, without admission, controls, output cleanup or provider.
Quiet ignores numeric `depth`, including nonzero values, without tool execution.

Provider-backed wrapper/direct quiet, including a selected group member, now await
source `GENERATE_AFTER_DATA({prompt},false)` between prompt-ready and stop/prefill
preparation/settings-ready. Async edits and replacements reach the provider after
bounded text/raster data-URL validation; tools and remote resources remain barred.
The wire permits only `prompt` and preserves the false dry-run flag. Macro effects
bind to the current live callback; duplicate ACKs cannot reapply them. Cancellation
after this await prevents settings/provider work and never replays the callback.
Already published macro effects are not rolled back.

Source quiet reasoning extraction follows each provider's visibility and nullish
field precedence, not the normalized stream decoder's concatenation. Claude and
Google thoughts join with two newlines before source reasoning regex; OpenAI and
Azure remain empty in this source helper. The journal independently retains
normalized provider reasoning, including hidden thoughts. Schema replies skip
the reasoning cleanup path.

Quiet images use the source media-inlining/model predicate and expanded control
prompt. Falsy images, disabled inlining, unsupported models and empty control
prompts are ignored; text generation remains available. Consumed images accept
bounded raster data URLs or no-follow account-local `/user/files/<filename>` and
`user/images/<path>` reads (optional leading slash). Image path segments decode
once; unsafe segments, traversal and links reject. No arbitrary URL fetching.
Images are at most 4 MiB/16 million pixels;
transfers are bounded to 8 MiB per preparation, prompts to 6 MiB/128 images.
Source JPEG conversion and large Google/Vertex/OpenRouter 2048px compression
rules apply; encoded bytes are not Canvas-identical. JPEG resizing fits the
EXIF-oriented bitmap rather than its stored pixel axes. Catalog-dependent probes
use a matching explicit provider-status model observation captured at admission,
never implicit discovery. General media capability flags remain false. Ordinary
and quiet history consume validated local audio/video (16 MiB/item, 128 items,
24 MiB encoded aggregate), with source list/gallery selection and legacy migration.
Google accepts inline AV; OpenAI/custom accept WAV/MP3 audio; OpenRouter additionally
accepts video when the observed model advertises it. Invalid containers, wrong
MIME/kind and unsupported adapters reject before dispatch. Stored rows stay unchanged.
Claude/Google system-role image control prompts become user turns; DeepSeek Vision
active-model preparation removes system/assistant images (including `quietImage`)
and resulting empty rows before public settings callbacks. Later reintroduction
still rejects before dispatch. OpenRouter wire conversion does not bypass the
settings/credential-bound, five-minute explicit model observation.
Existing extracted text attachments join current `extra.files` followed by legacy `extra.file`,
preferring nonempty inline text or
reading an authenticated no-follow `/user/files/<filename>.txt`. Strict UTF-8,
4 MiB/file and 8 MiB aggregate prefix bounds apply. Attachment prefixes bypass
message prompt regex, precede reasoning and World Info, and expand macros during
final history assembly. Empty files preserve two newlines; stale `fileLength`
never slices saved text, and stored rows/files stay unchanged. Hidden system
attachments are skipped unless enabled tool-invocation history includes that row.
Groups accept 0–32 members. A zero-member source quiet renders the real browser
system row, retains live chat/metadata and last-message macros, and does not append
that row to JSONL, clear textarea input or request a provider. The branch precedes
forced-index/provider validation and ignores `quietImage`. Outer sentence trim and
reasoning removal retain source `undefined`, empty-string and auto-parse
stringification results. Durable undefined markers restore the exact observation
without replaying browser presentation; uncertain rendering is `unknown`.
When group members exist but all cards are missing, source quiet instead publishes the real
host textarea as one user row, including an empty string. It never substitutes
`quietPrompt`, prepares provider credentials, validates an unused connection or
consumes ephemeral stopping strings. Quiet speaker selection runs once, including
source shuffle; descriptor, transcript or catalog drift before admission is a
conflict, not a second selection. No provider is dispatched. Existing history media/file metadata is
preserved without loading assets; new attachments remain unsupported. Source
bias/input regex/macros run before
the fenced write. Without separate `live-chat` permission, the durable generation
marks attempted/committed publication, requires fresh review and records
unperformed source message/wrapper events. The trusted client destroys stale
approved HTML before forwarding the receipt; only observation remains allowed.

Character-chat source quiet also uses these actual source controls: a private
`sourceControls` callback runs after admission and before prompt preparation,
acknowledges without a value, and is not rerun on duplicate observation. Quiet
cleanup hides Stop and emits non-awaited `generation_ended(chat.length)`;
failure, cancellation and realm revocation release only the invocation's controls.

For approved-browser member-backed source quiet generation, the actual mounted
source send controls show the stop button and `body.dataset.generating` before
`group_member_drafted`. Successful quiet unblock hides that control while the
temporary speaker and group-busy state remain active, preserving the source
non-awaited `generation_ended(chat.length)` notification before speaker restore
and `group_wrapper_finished`. Cancellation and realm revocation restore only
controls owned by the active quiet invocation; zero-member and no-activation
paths do not manufacture this lifecycle. This is source-browser presentation,
not Helper stop ownership or a native UI lock.
Indexed live manual messages replay no writes or reads: the confirmed row and
current transcript drive the normal reload notifications before the final render
event. Appending without a position retains the current display and emits no reload.

The optional, default-off `live-chat` permission requires `data`; manual Slash
messages need no other optional grant. This source-quiet append still
independently requires `generation`. It explicitly permits that exact committed append to remain in the same realm.
It updates source chat/metadata, awaits `message_sent`, renders the actual user
row, awaits `user_message_rendered`, clears the source textarea with an `input`
event, and completes source wrapper started/finished events. Newly appended
HTML may execute without per-message review under this approval. The journal
retains committed/rendered and performed lifecycle markers; duplicate callback
observations do not repeat effects. Cancellation, revocation, disposal and plan
drift fence awaited continuation; failed presentation preserves the committed
row as uncertain rather than replaying it. Unrelated plan changes still retire
the realm. This does not complete other source transcript mutation lifecycles.
Invalid forced indices
in nonempty groups, provider images, binary-document extraction and
non-Chat-Completion dispatch remain unsupported and reject before dispatch.
This does not establish complete source generation or Helper parity.
An entered source group wrapper finalizes once on live errors as well as success,
including invalid forced indices and provider/output failures. Cancellation,
revocation and review retirement fence callback execution; journal recovery never
replays those events.
Source group quiet now exposes its own busy flag through context `isGenerating()`
during wrapper/input and nested generation callbacks, clearing it before wrapper
finished and on cancellation/disposal. It does not set `is_send_press` or join
Helper stop bindings; clearing it preserves independently active native/Helper work.

Native Helper `getCurrentAudio` now reads source logical state independently from
the strict fresh device telemetry reader. Queued play/pause state is visible before
awaiting receipts and shared across scripts; current playlist edits determine the
title. Older polls/receipts cannot overwrite a newer pending command. The latest
receipt and subsequent unblocked polls update the observation; disconnect, lease
expiry or a different selection exposes empty logical state, not invented playback.
Real playback still requires explicit device connection and actual receipts.

Native audio metadata and the bounded client player also accept an attached
group/chat selection. The HTTP selection is exactly `{ groupId, chatId }` or
the unchanged `{ characterId, chatId }`, never both target fields; null/empty
placeholders and repeated/array query IDs reject. The selected group's exact
attachment and current transcript are validated in the authenticated data root.
Playlist revisions bind target kind, selected group identity/descriptor and the
whole transcript. Writes retain headerless group message zero and unrelated
metadata, and active/unresolved admissions fence every group sharing that chat
ID. A same-named character and group are distinct selections and cannot share
device ownership or revision tokens. Selection changes do not implicitly enable
or connect audio; explicit device connection, lease/owner guards, at-most-once
delivery and actual receipts remain required. This closes the selected-group
audio metadata/player contract only: it does not add provider audio/media
capabilities or establish full group runtime/lifecycle compatibility.

Network-approved source browser realms now bind their resource base to the server
origin captured by the trusted client at admission. Relative audio can load as a
real browser media resource without becoming a `data:`-relative URL; the opaque
origin and navigation restrictions remain. This does not create a media download
endpoint, authenticate media requests or grant networking without approval.
This iframe-local media loading is distinct from the explicitly connected native
client player and its browser `audio` capability; neither enables provider audio.

Data-enabled browser `cleanUpMessage` now also binds the canonical character/user
names, configured prompt bias and permanent custom stops. Object defaults and
legacy positional omissions remain distinct. Bias macros run before stop macros
and regex; continue/impersonate suppress bias. Wrong-name removal, escaped character
prefix stripping and impersonated user-prefix trimming follow source order.
Explicit stop arrays bypass configured stop evaluation. Empty/invalid JSON and
non-array settings yield the source empty stop list; macro/CAS failures reject.
Variable effects use the existing owner-bound queue and do not write transcripts.
Browser stop exports share a realm-local ephemeral list with source exact
deduplication and a 128-entry/64 KiB UTF-8 bound. Permanent stop macros precede
literal ephemeral entries, and positive limits apply after expansion. Managed
generation snapshots request/filter additions into journal identity, provider
stops and streamed cleanup; later edits cannot change the accepted snapshot.
The final stop-button-bound call flushes the list even on failure/cancellation;
silent calls and pre-conversion errors retain it. Group/non-OpenAI cleanup and
cross-worker reasoning-prefix state remain unbound; this is not full compatibility.
Actual source `#mes_stop` clicks also cancel configured stop-bound managed Helper
calls, without cancelling silent or requested-suspended calls. Helper ID-scoped
stopped notifications remain distinct from the source main stop's unscoped event.
Main stop aborts its initialized realm-local controller and returns true even
while idle or previously aborted. `setExternalAbortController` replaces only that
controller; null yields false without suppressing the stopped event. A visible
source stop button hides and emits `generation_ended` with the complete raw chat
length before stopped; an already hidden button does not repeat ended. Source
quiet replaces the controller after outer started listeners; group member stages
inherit its signal. Its private abort subscription cancels immediately even when
a stopped observer is suspended, and is removed at completion/retirement. Helper
ID-scoped stopped observations do not cancel quiet. A private synchronous main-stop
boundary covers stages before controller installation, even with an old aborted
or null controller; unscoped stopped events remain a fence as well. Cancelled
native admissions cannot revive after awaited hooks. Raw source calls retain their separate
every-stopped-event subscription. Programmatic main stop does not acquire Helper
controllers or authorize provider replay.
External setters transfer quiet's signal ownership after the initial reset and
until the provider captures it before settings-ready listeners. Direct aborts,
including already-aborted replacement signals, cancel without a stopped event;
null replacement cancels preparation. Settings-ready or later setters cannot
retarget the captured request, and completed-call controllers cannot cancel a
later invocation.


Native `/char-create` now creates source V2 PNGs with source field defaults,
sanitized names and occupied `Name1`/`Name2` allocation. Owned character/Persona PNGs
and source-converted or imported lorebooks are included in one fenced publication.
Concurrent claims reject without overwrite/retry; duplicate HTTP IDs only observe
the original card. Native selection defaults on for detached, idle global and
preset callers. Browser creation defaults to selecting the exact saved card for
fresh review after the previous realm stops. Neither path transfers approval.
Use `select=false` to skip selection.

Browser `selectCharacterById` uses the loaded catalog index and requests a
revision-checked runtime target after the old realm stops. It does not switch
upstream menus, pick a chat, or transfer the old approval.
Browser `/go`, `/char` and `/random` additionally resolve saved conversations;
`openCharacterChat` and `openGroupChat` accept explicit existing transcripts.
Cross-target navigation changes the next review, not the live script bindings
or saved chat pointers. No greeting or approval is created by navigation.

Native `/char-update` now publishes source text/tag/favorite/talkativeness/world/
depth-prompt edits over the inspected PNG, retaining V1/V2/V3 schema and opaque
data. Optional owned character/registered-Persona PNG inputs share that atomic
publication when crop is disabled. Source-shaped `character_edited` follows the
commit; cancellation/listener failure retains completed effects and duplicate
HTTP IDs never replay. Browser avatar prompts require files approval and
cropping uses the managed dialog. Native file picking and cropping remain unbound.

Native `/char-duplicate` and `/dupe` retain source PNG bytes and suffix naming,
exclusive destination admission and post-publication `character_duplicated` events.
They never copy chats/account tags, undo a listener's edit or repeat a copy for an
observed HTTP ID. Native `select=true` opens the exact published copy after
listeners. Browser selection verifies the saved digest after confirmed teardown
and selects the copy for review without creating a chat or running scripts.

Native `/char-delete` uses source character lookup and, unless `silent=true`, awaits
the explicitly connected native display's literal target-name confirmation. Only
an affirmative receipt permits deletion; Cancel/Escape returns `false` without writes.
It preserves chats by default and deletes them only for explicit `deleteChats=true`.
Revision, owner/cancellation and generation fences precede removal, including after
confirmation; drained settings retain unrelated fields while removing account tags.
Source-ordered `chat_deleted` events precede source-shaped `characterDeleted` after
persistence. Partial removal/failed settings publication produces uncertainty;
listener failures retain committed removal and duplicate HTTP IDs never delete a
recreated card or reopen its confirmation. Source chat closing/selection reset,
browser accountStorage alerts, UI refresh and isolated-browser fallback remain unbound.

Native `/member-get` (`/getmember`, `/memberget`) and `/member-count`
(`/countmember`, `/membercount`) read the explicit group without requiring a chat
or acquiring a mutation lease. Count retains missing/disabled members. Numeric
lookup uses the descriptor index; fuzzy lookup preserves the source quirk of
returning the global character index in both `id` and `index`. Missing cards and
invalid fields return an empty pipe with diagnostics, not an inferred speaker.
These queries remain available during another admission; they grant no group
editing or generation authority.

Native `/member-enable`, `/member-disable`, `/member-up` and `/member-down` now
persist the selected group's disabled-member list or adjacent member order with
their source aliases and the same numeric-prefix/fuzzy lookup. Missing-card
neighbors remain in order; endpoints do not wrap. Valid no-ops retain descriptor
bytes and still await `group_updated` without arguments. Owner/cancellation,
descriptor CAS and admissions for every attached shared chat fence publication.
Post-publication listener failure retains the completed edit; duplicate HTTP
IDs observe without replay. Settings, opaque group fields and transcripts remain
unchanged. Approved source-browser commands use the separate data-approved
`groups.member` bridge with durable observations and no replay. Real edits fence
other invocations, then await the argument-free saved `GROUP_UPDATED` callback
with macro writes already retired and no stale-plan refresh. Its acknowledgement
does not authorize later pipeline effects; fresh review loads the saved context.
Valid no-ops retain approval and deliver the ordinary event. Source group-panel/
paginator/avatar rendering remains unbound; isolated-browser native fallback rejects.

Native `/member-add` (`/addmember`, `/memberadd`) appends a catalog character
resolved by exact avatar or case-insensitive name, with no current-character
preference or group fuzzy lookup. It returns the name and updates group last-chat
time without rewriting message rows. Duplicate adds are diagnostic empty no-ops
without an event. `/member-remove` (`/removemember`, `/memberremove`) uses the
existing numeric-prefix/fuzzy lookup, removes the first matching avatar and
retains disabled-member entries, including when the last member is removed.
Remove returns an empty string and awaits the native `group_updated` event;
add does not manufacture the source panel reload. Both retain the same CAS,
owner/cancellation and attached/shared-chat fences. The data-approved
`groups.member` transport supports both actions with durable observations;
actual removal delivers its saved update under retired macro authority, then
retires browser approval before pipeline continuation. Add emits no update event.

Approved-browser `/member-peek` (`/peek`, `/memberpeek`, `/peekmember`) uses
read-only source member lookup and the inspected full card catalog to show a
real nonblocking definition view. Literal fields and raw opaque data never
execute card HTML or macros. Ephemeral source character bindings follow the
viewed member while the group/chat and persisted files remain unchanged.
Active group replies refuse viewing; asynchronous lookup rechecks identity and
activity. A successful view schedules the ordinary argument-free group event.

Native `/member-peek` and the same aliases now separately resolve members using
the `/member-get` numeric-prefix/fuzzy lookup and await a real explicitly
connected native display definition panel. The panel is nonblocking and read-
only, showing complete source fields, alternate greetings and opaque raw details
as literal textarea values. Success returns an empty pipe and awaits
`group_updated` without arguments only after mounting. Missing group/member or
active replies do not dispatch; operational failures stop later pipeline effects.
Native viewing never changes character selection, group/chat identity, saved
cards/settings/transcripts or generation state. Only the approved-browser path
above has ephemeral source character bindings. Upstream editable character
controls, tag selection and model token recount remain unsupported.

Approved-browser `/setinput` now uses the real source-realm script textarea and
returns its original text. The value changes before the synchronous bubbling
`input` event; markup stays literal. This does not send a message, save a draft,
change the transcript or supply an input surface to native-only execution.

Approved-browser `/gen` and `/genraw` now call the independently approved source
quiet/raw generation bridges rather than aliases to Helper `generate`. They
preserve source input clearing, chat/global variable coercion, temporary stops,
character lookup, output switches and pipe results. A real source stop control
and swipe visibility implement `lock=on`. All outcomes are journaled without
automatic replay; only a confirmed terminal provider error may continue with an
empty pipe. Cancellation, uncertainty and missing authority stop the command
pipeline. Native-only UI commands and unsupported generation modes remain gaps.

Native `/gen` and `/genraw` also use the source quiet/raw implementations through
a private runtime adapter, not Helper `generate` aliases. They clear the actual
approved native composer and acquire only their owned real send/Stop controls;
the exact durable generation ID supplies the account-and-selection-fenced Stop
target. Empty raw input returns without clearing input or admitting a generation.
Bounded workers preserve source raw prefill→prompt→system macro order and source
cleanup, while quiet retains its contextual source lifecycle and callbacks.
Active-member group quiet keeps the idle group selection and journals
`targetKind: group`, `characterId: groupId`. Zero-member and unresolved-member
quiet branches reject before source events/admission until actual source empty-row
rendering and user-input publication authority are available. Owner loss,
cancellation and display replacement fence awaited callbacks without automatic
replay. Control updates follow an advanced epoch only on the same connected,
same-selection surface; a disconnected or replaced composer is never rebound.
Definite provider rejections return an empty pipe only after the same connected
native surface acknowledges a literal, credential-redacted `API Error` toast.
Unknown output, cancellation, lost notification receipts and owner/view retirement
remain pipeline failures, never empty-success fallbacks or automatic retries.
This is not a fabricated native source UI.

Native `/sysgen` now composes source quiet generation, its mounted `Generating...`
notice, bounded Slash-command regex and the fenced narrator persistence path.
The notice is cleared before regex/macro publication; empty prompts only clear
the composer and acknowledge a warning. Narrator name/compact/insertion and return
sinks do not alter the admitted speaker. Saving refreshes the actual native
transcript and emits `user_message_rendered` only for a confirmed mounted
narrator row. Lost refresh is partial publication
with no replay. Definite provider rejection reports the redacted error and rejects
without saving a narrator, matching direct source quiet generation; cancellation
and uncertain provider output also remain errors.


Approved-browser `/stop` and `/generate-stop` invoke the actual realm-local
source main-stop controller, emit its unscoped event and return its Boolean
string. Existing idle/already-aborted controllers return true; explicit null
returns false without suppressing the event. This cancels the realm's source
raw/quiet listeners, not another native admission or unbound Helper controller.
Actual-package Chrome tests cover both aliases and prevent the interrupted
generation pipeline from continuing or replaying.

Native `/pm-render` refreshes a read-only Prompt Manager in the connected
conversation. It displays the saved global order, enabled states and expandable
prompt text. By default it also runs the existing normal preview for the saved
chat (selected preview member for groups), excluding the draft. The panel
reports the resulting message count, not token estimates. `refresh=false` skips
preview and removes the previous count. Neither mode edits prompts, submits a
generation or replaces the standalone editor. Success returns an empty string.

The connected view rejects busy or unavailable previews instead of waiting
indefinitely. Native preview does not supply upstream per-entry token counters.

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
The chat picker is the native equivalent of the upstream history popup;
neither command reintroduces the upstream settings drawers or SPA.

Native `/pick-icon` uses the connected display and the packaged Font Awesome
catalog. Search covers every alias, including icons not yet visible. Choosing
an icon returns its primary class, **No Icon** returns an empty string, and
cancellation returns the string `false`. The native `showIconPicker` action does
not accept custom lists. Lost ownership is not a user cancellation.

Approved-browser `/pick-icon` and default `showFontAwesomePicker()` now use the
packaged source Font Awesome CSS inventory and solid font offline. Alias search
returns the source rule's first class; **No Icon** is empty and utility cancellation
is `null` (`false` in the Slash pipe). Custom lists remain bounded and isolated.
This grants no clipboard, network, provider or saved-data authority and adds no
native-only synthetic UI result.

Source common enum providers now expose authorized variables/numbers, complete
message IDs and names, stored media indexes and saved injection descriptions.
Scope → local → global deduplication, exact-case speaker filtering and stable
case/accent-insensitive name ordering follow the source. Suggestions never
execute stored macros, write data or grant media playback. Persona suggestions
retain mapping order and optionally disambiguate exact duplicate names by avatar
key; World Info suggestions list all approved book names without loading content.
Character/group suggestions retain source directory order and distinct types;
group members retain indexes and duplicates, with missing cards failing visibly.
The common-enum module requires account-data approval for its bounded read-only
group catalog and tag/profile projection. Tag suggestions preserve definition order,
global assigned filtering and literal stored names. Entity-tag queries expand the
authorized source name macros, retain current-character/member preference and
avatar/group fallback, and do not persist missing assignments. Connection-profile
suggestions expose only ordered names with optional `<None>`, not configuration or
selection authority. Native and approved-browser `/profile-list` return a JSON array
pipe of ordered stored names, retaining duplicates without exposing profile fields
or selection authority. Native `/checkpoint-list` reads the selected character or
attached group transcript through the bounded strict snapshot path and returns JSON
message indexes; `links=true` returns truthy stored `extra.bookmark_link` values in
message order, retaining duplicates and opaque JSON values. Native `/checkpoint-get`
reads one selected message through the same snapshot, returns its stored link with
source nullish fallback, lets named `mesId` override unnamed or piped input, and
preserves the normal callback's empty-input coercion to message 0 (despite the
upstream help text claiming the last message). Invalid/missing message IDs return an
empty pipe with a diagnostic; malformed or detached transcripts fail closed.
Native `/checkpoint-go` and `/checkpoint-exit` switch the detached runtime's
selected transcript, not a connected display. The same scripts observe the
updated chat in their chat-change listeners and subsequent pipelines. Browser
execution remains bound to the reviewed chat.
In a data-approved browser, these commands and `/branch-create` can select
another chat for review after shutdown. Only a fresh successful root poll
can request the switch; the old approval and pipeline do not follow it.
Browser branches attach without rewriting the saved active chat.
Browser `/closechat` clears only the review target after shutdown; the old
document does not receive a new chat or resume its pipeline.
Browser `/tempchat` requests a new review for Assistant without a saved target.
The approved owner starts with a temporary system note. Messages, metadata,
local macros and receipt payloads disappear on stop. Data plus live-chat
approval permits message changes. Global and account effects are not temporary.
Browser `/newchat` and `/delchat` prepare the next idle character or group
chat and stop for review. Deletion requires a loaded replacement and an
unchanged predecessor. The old document does not receive the new chat's
greeting or deletion events.
Browser `/rename-char` migrates the selected character, bindings and group
references. Personal history updates require `chats=true`. No history rows
are sent to the old document; the renamed character requires fresh review.

Browser `/renamechat` moves the selected idle chat and updates its card or
group attachment. The new name requires fresh review. Only the detached
native runtime reloads the conversation and emits `chat_renamed`.
Native `/branch-create` saves a numbered sibling, appends to the source
message's branch list and opens the copy under the same navigation checks.
The new chat inherits the current swipe and the earlier checkpoint links.
`/checkpoint-parent` reads truthy `main_chat` metadata. Only character chats
fall back to the trimmed prefix before the last literal `Checkpoint #` in the
selected ID. Native and data-approved browser lookups neither persist inferred
metadata nor create, open or expand checkpoint links. `/checkpoint-create`
copies the selected prefix with new integrity and immediate parent metadata
before replacing the message link. A new group chat is attached without
switching the active chat. Names are create-only; no browser prompt cache or
dialog is copied. Browser writes require `data` and retire the reviewed plan.
Interrupted writes may leave an unlinked child; no automatic replay. Background
suggestions read only the current source DOM's `bg_example`/`bgfile` entries, retaining
order and duplicates and filtering missing or empty attributes. An empty browser picker
yields no suggestions; a host without a browser DOM rejects. This does not read
account files or implement a background catalog, preview, selection or image loading.

Source command-help containers (`autoComplete` and `autoComplete-details`) include
offline parameter/default/return separators, optional/multiple markers, readable
detail layout and STScript example colors. They remain readable at narrow widths;
the standalone `SlashCommandBrowser` virtual module additionally renders the
registered command catalog, source fuzzy/quoted search, toggleable help details
and Ctrl-F focus. Search preserves source any-term matching and case-sensitive
quoted strings and never runs commands or dynamic enum providers. Removal of its
host releases the global key listener, including outside chat; remounting retains
one listener. This does not implement inline autocomplete keyboard/navigation.

Native `SillyTavern.getContext()` also supports `SlashCommandParser.addCommandObject`
and the positional `addCommand` and `registerSlashCommand` forms. Commands and
aliases belong to the registering script instance. `SlashCommandEnumValue`
objects retain their metadata; scalar choices are wrapped and Boolean-only
arguments without choices offer `true` and `false`. The native catalog reports
scalar choices without calling dynamic providers.

The source `registerSlashCommand` export binds the same frame-owned registration
method as `SlashCommandParser.addCommand`. Its aliases, help and callbacks enter
the same catalog captured at managed Slash admission; reserved names still fail
before registration. Registration grants no additional account or generation
authority. Installed-package Chrome coverage executes a legacy alias through a
real Helper pipeline and verifies one callback without transcript/settings writes.
The positional `executeSlashCommands` export (also on `getContext()`) forwards
source error flags, scope, parser flags, abort controller and progress callback to
the same managed admission used by `executeSlashCommandsWithOptions`. It does not
introduce a second parser, callback runner or replay path. Unapproved frames still
reject execution. Parser failures remain explicit under the documented native
error contract rather than silently succeeding after an upstream toast.

Native scripts can inspect the live per-owner command table, parse and execute
verified closures and handle breakpoints in script code. Incomplete parsing is
inspection-only, not an autocomplete UI. `getFrontendVersion` aliases
`getTavernHelperVersion`. The native runtime reports `4.12.2-native` for both
Helper version getters and `headless` for `getTavernVersion`; it does not host the
source frontend `/version` endpoint. Native and approved browser Slash accept `/flushinjects`
and global `/world` selection. Injection deletion matches the exact ID, including
quoted whitespace; only an empty or omitted ID clears all entries.
Changed browser selections require fresh review;
`browser-v142` does not inherit earlier approvals. Native and data-approved
browser scripts can toggle Visual Novel Mode with `/vn` or reset saved panel
positions and the selected layout with `/resetpanels` (`/resetui`). `/movingui`
selects stored geometry by fuzzy name, without changing the Moving UI switch.
`/theme` returns the active name or selects a saved or packaged theme by
fuzzy name. Nonempty custom CSS is rejected. The isolated source frame
applies the supported color, sizing and body-class settings.
`/bgcol` generates and applies an account theme from an exact local background
or listed chat image. It uses source Oklch sampling with local raster resizing
instead of canvas. A matching existing theme requires `force=true`.
Reset and selection send one panel reset event after the layout is saved.
Browser writes require fresh review before further commands. Scripts
can read Persona fields and read or change stop strings, reply prefixes and
chat World Info timers. A preference change or timer publication requires
fresh review before the next command. Native sparse Worldbook
projections preserve absent fields; browser DTOs still normalize complete records.

`personas.getUserAvatar(id)` preserves the source's literal `User Avatars/` path
construction, including spaces and unencoded filename characters. It neither
loads the Persona catalog nor reads pixels. Browser media resolution remains
separate: only the explicitly included selected Persona resolves to PNG pixels;
other Persona paths still reject, and CSP does not grant local-file requests.

The browser `utils` module exposes source `debounceAsync` and
`debouncedThrottle` alongside `debounce`, `cancelDebounce`, `throttle` and
`Stopwatch`. Debounce/throttle callbacks retain the helper creation receiver;
async debounce shares one Promise until dispatch, adopts its callback result and
allows a new batch while that result is pending. Only synchronous debounce
registers with `cancelDebounce`. The combined helper preserves both source
timers (the standard 300 ms debounce and the requested limit), including a
pending debounce after an immediate call; it is not Lodash throttle. Synchronous
callback errors remain synchronous timer errors, not invented Promise rejections
or retries. Stopwatch retains source-coercible positive intervals, warns and uses
1 for invalid intervals, and advances its clock only after a successful action.
These are realm-local utilities, not persistence or provider dispatch authority.

`script.setGenerationProgress(value)` updates the actual isolated browser composer
with the source green percentage gradient and transition; falsy values clear both
inline properties. Percentages retain source behavior without clamping. The call
does not emit input events, change the draft or generation state, create stop
controls, dispatch requests or write transcripts. Unbound, disposed and outer
browser realms reject rather than reporting progress on a nonexistent composer.

`script.scrollChatToBottom()` uses the source auto-scroll and waifu preferences
from the inspected public snapshot. Immediate and animation-frame calls share
the same pending frame with message append/redraw; frame ID zero is cancelled
correctly. Waifu mode targets the last message's source jQuery position, falling
back to the bottom for an empty display. Disabled auto-scroll retains the current
position. The read-only `power_user` projection exposes both flags, and explicit
macro snapshot refresh updates them without variable writes. Pending frames are
cancelled on disposal and cannot scroll a detached/replaced chat. No transcript,
generation or native UI scrolling is changed.

Source-browser `/chat-jump`, `/chat-scrollto` and `/floor-teleport` navigate the
actual source chat container independently of the automatic-scroll preference.
They validate against the admitted complete chat snapshot, load an earlier prefix
through `script.showMoreMessages` when necessary, wait the source 100 ms debounce,
smoothly align the requested row and call `utils.flashHighlight` for 2000 ms.
Invalid and missing targets warn with an empty pipe, not a fallback target.
`script.getFirstDisplayedMessageId` retains source numeric/minimum semantics,
including `Infinity` for no numeric rows. A 500-row initial/redrawn window now
includes the real source Show More control; it prepends earlier formatted rows
without replacing existing roots/listeners or fetching a newer transcript.
Macro CAS finishes before insertion, then `MORE_MESSAGES_LOADED` is awaited;
later hook failure does not roll back displayed rows or retry the operation.
Overlapping loads/redraws and clear, replacement or retirement during preparation
cannot publish stale rows. Source flash classes, duration and opacity animation
are real browser effects; timers are retired with the realm. These calls do not
grant native display access, transcript writes or generation authority.

Source-browser `/chat-render [count]` shares that history loader, including source
count coercion and all-earlier default. `scroll=true` explicitly scrolls the
source chat to the top after successful loading. It returns an empty pipe;
standalone native execution does not borrow browser display authority.


`script.scrollOnMediaLoad()` scans images, video and audio inside displayed
message blocks. Complete images and media with current data count immediately;
other elements count source load/loadeddata/error events within the inclusive
one-second window. Counts retain the source event-based behavior rather than
deduplicating elements. Completion schedules the shared preference-aware scroll.
`printMessages()` starts this scan after the source 200 ms delay. Pending scans,
listeners and delays are cleaned up on disposal; a replaced chat cannot be
scrolled by stale callbacks. This does not implement attachment rendering or
grant media-file access, playback or transcript mutation.

Source `utils.copyText` uses the browser clipboard API when present and otherwise
the source temporary-textarea/`execCommand` path, including an open dialog. A
denied Clipboard API request is not retried through another mechanism. Displayed
message and reasoning copy controls read the admitted raw `mes` and `reasoning`,
never transformed display text. Empty reasoning is not copied; successful writes
show the source notification, and failures are reported without a success toast.
Handlers are removed on realm disposal and do not write transcripts. Browser
clipboard permissions are unchanged; this does not grant native clipboard access.

Browser `/clipboard-get` returns the browser Clipboard API's text unchanged. If
the API is absent, it warns and returns an empty pipe; a denied read logs the
source error, warns and returns an empty pipe without retrying. Browser
`/clipboard-set` passes the argument's source `toString()` value to `utils.copyText`,
awaits completion and returns an empty pipe. Write failures remain errors, not
successful empty results. Both commands remain browser-local: the opaque realm
receives no additional clipboard permission, and writes may require an actual
user gesture. They do not read or write native resources or transcripts.

`script.addCopyToCodeBlocks()` highlights every descendant `pre code` with the
bundled source highlighter and adds text-free, labelled copy controls. Initial
display, append, swipe replacement and redraw apply it to both message and
reasoning code. Copy reads the current highlighted code's text, not the Markdown
or canonical message, and also works on explicitly decorated code outside chat
rows. Repeated decoration retains source behavior without adding labels to copied
text. Denial and disposal use the same notification and isolation boundaries as
message copying; this adds no editor or transcript-write authority.

Displayed messages render source `extra.bias` separately from body and reasoning,
using the source empty-name/index-minus-one formatter context. Initial display,
append and redraw include the bias; swipe replacement retains an existing bias
for an explicitly empty string, as in source, and formats other values. Formatting
failure preserves the prior display. Failed avatar decoding replaces the image
with a labelled missing-avatar icon, without a fallback fetch, native write or
additional file authority. Disposed or non-owning realms ignore stale errors.
The standalone source `updateMessageElement` export shares the insertion/swipe
renderer. Default rows are detached; supplied same-document jQuery rows update
in place without swipe defaults, insertion, last-row reassignment or fabricated
rendered events. Format/highlight/avatar failures preserve existing rows, and
retired or foreign realms cannot update them. Media scroll behavior is explicit.


Source media representation utilities are available independently of rendering.
`ensureMessageMediaIsArray()` migrates a caller-owned legacy message in source
file/swipes/image/video order, including source URL-only deduplication and
pre-deduplication selected index. Its non-enumerable single-item accessors stay
live against the arrays. Canonical snapshots remain frozen: migration cannot
silently copy or persist them. `getMediaIndex()` preserves source coercion, and
`getMediaDisplay()` uses explicit message display then the inspected read-only
`power_user.media_display` preference, with source fallback to list. Refresh
updates the preference without variable writes. These utilities neither load
media nor establish attachment rendering, file download or playback support.

Approved source browsers also render attachment/file nodes through
`appendMediaToMessage`, initial display, append, swipe and redraw. Legacy migration
uses detached display projections when canonical extras are frozen, never a
transcript write. Image/video/audio nodes preserve source list/gallery selection,
load/error state, titles, inline-body visibility, file-size labels, playback state
and bounded scroll adjustment. Superseded renders and realm destruction fence
late results and remove media controls. Native account media reads use the named
data-approved `media.read` bridge, with safe regular-file snapshots, an 8 MiB file
limit and the existing 4 MiB raster-image bound. Browser-owned data/blob and
approved network URLs remain browser-owned.
File View contents uses a literal, copyable source TEXT popup. Truthy inline text
avoids a read; otherwise the data-approved `files.readText` bridge reads a stable,
no-follow flat account file up to 8 MiB with Response.text UTF-8 semantics.
Browser-owned URL reads omit credentials, reject redirects and share the byte cap.
Late reads and open viewers are retired with the row/realm. Reads themselves grant
neither file deletion nor transcript mutation.

Message **Download media** supports HTTP(S) attachments as well as bounded local
account media. It requires independent downloads approval; remote reads also
remain subject to the approved browser's network policy and CORS. Remote fetch
omits credentials/referrers and rejects redirects, unsupported media MIME types,
HTTP errors, empty bodies and declared/streamed responses above 8 MiB. A 10-second
deadline covers the body and filename preparation. Sanitized names use only the
URL path basename and a MIME-derived extension. Row replacement/removal and realm
retirement abort unfinished reads and fence late delivery. There is no backend
proxy, automatic replay or transcript write. Browser-owned blob/media-data URLs
use the same bounded fetch lifecycle and MIME validation, with generated names;
the separate network/download grants and opaque-origin ownership still apply.
Revoked/foreign blob URLs fail without a fallback or native read.
Attachment actions retain source classes and accessible labels but use wrapping
text-button geometry in the isolated surface; icon fonts cannot replace the labels
or constrain them to icon widths, and hidden controls remain out of layout.


Gallery arrows on admitted persisted rows now save real source selections through
the private durable `media.navigate` bridge. The browser captures the old index and
retained media array before awaiting local `IMAGE_SWIPED` listeners with the actual
jQuery row, direction and detached mutable complete raw message. Left/right
selection uses that captured index and the retained array's post-hook length;
callback-owned metadata and opaque fields survive validation and persistence.
One retained item means no write and no approval retirement. Native writes validate
the bounded complete candidate/index, replace only the admitted row atomically and
retain ownership, generation/admission, transcript-CAS and group/shared/headerless
fences. Row replacement, redraw, disposal and concurrent changes fence stale work;
failed/uncertain durable invocations never replay automatically. A changed row
destroys its old realm and needs fresh source inspection/approval before the saved
selection is displayed again. This does not implement general attachment mutation
or SD generation, and does not change the full feature flags. Image captioning is
provided separately by `.mes_img_caption`/`media.caption` (local title editing
only; the pinned package defines no callable caption provider or SD generation API).
Source image/video `fa-fade` animation state blocks arrows before the hook or save.

Source `.mes_media_list` (**Show gallery**) and `.mes_media_gallery` (**Show list**)
now persist both layout directions through durable `media.display`, taking only
`{invocationId,messageId,display:'gallery'|'list'}` and returning the exact target
string. The native operation initializes absent/nonobject extras and changes only
the selected raw row's `extra.media_display`, preserving indexes, attachment and
opaque metadata, other physical rows, settings and files. It emits no source event
and uses the same reviewed-data authority, owner/generation/CAS and selection
fences as navigation. A changed row returns `requiresReview:true` and destroys
the old realm; explicit fresh inspection/approval renders the saved list/gallery.
Unchanged rows may be no-op receipts without retirement. Actual installed-Helper
Chrome coverage exercises list to gallery to list, one publication per direction,
fresh approvals and real layout counts. `.mes_img_caption` now edits only the
selected raw media entry's `title` through data-approved `media.caption`: bounded
UTF-8 text stored verbatim with no HTML or macro evaluation, all other media
entries/message/header/opaque fields preserved, no-op receipts without retirement,
real changes returning `requiresReview:true` and destroying the old realm. The
control stays disabled unless the host provides the admitted callback. The pinned
package defines no callable caption provider or SD generation API, so no
`media.generate` operation exists. General attachment upload/link/delete,
provider-backed captioning, SD generation and uninterrupted post-save redraw
remain gaps; full compatibility flags remain false.

The source `/scripts/chats.js` `getFileAttachment` export uses this same reader
independently of the popup. Successful empty files return an empty string; failed
downloads show the source error toast and return `undefined`. Its stable import
survives redraw while pending old-epoch reads and late notifications are retired.
An import alone grants no account-file access or upstream authenticated fetch.
Its `appendFileContent` companion preserves source file order, truthy inline text,
empty/failed-file separators and UTF-16 `fileLength` on caller-owned metadata.
It does not make frozen canonical messages writable or run macros; retired reads
reject before further reads or late metadata publication.
The same approved module exposes source style encoding/decoding and entity/media
preference queries. Decoding reuses the formatter's CSS engine, selector prefix,
custom class names, nested import stripping and closing-tag escaping. Group ID
takes precedence over a character avatar; an allowed media override wins over
forbidden and global settings. This is a preference query, not media authority
or an HTML sanitizer, and it performs no remote fetch or settings write.
`hasPendingFileAttachment()` separately inspects the owning browser's current
file input, including replacement/clearing of its native `FileList`. It reads
no file bytes and performs no upload or draft write. Separately approved account
data/files mount the source composer picker with multiple selection, file
paste/drop, names/byte size and reset. Local validation enforces bounded UTF-8 for plain text;
selection does not upload. Serialized selections recheck ownership after reads.
The native picker immediately restores the last validated `FileList` while a new
selection is being checked; source UI and managed character/group generation
locks invalidate pending validation without losing the previous files. A late
picker change cannot replace files consumed by generation. Chat change,
clear-chat, reset and teardown prevent late publication. A live swipe or metadata
update in the same chat does not replace the picker. Manual `/send` consumes
mixed text and media (100 files/4 MiB combined in the picker) after validation.
Only one send or populate operation can consume the selection. Resetting the form
or choosing new files during upload cancels that handoff without replay. Reset
and generation handoff never wait for an abandoned read or converter. Ordinary generation
rejects media before any upload and can still consume text through the file bridge.

Source `formatCreatorNotes` uses the same converter, macro runtime and sanitizer
as the approved browser, with source notes-specific CSS scope rather than the
message formatting hooks/regex pipeline. Its global-style preference comes from
the actual account storage through a bounded enabled-avatar projection; absent
avatars stay scoped and unrelated account values remain private. This does not
expose account-storage writes or native attachment mutation.

The installed Helper's file exports now retain their source Response/string/bool
signatures in both native and approved browser execution. Uploads publish actual
bounded flat account file bytes, and source attachment text reads see those same
bytes. Native scripts no longer pass opaque-ID envelopes or caller revisions;
old `.native-file` data remains untouched for operator inspection/export.
Browser reads require data, while upload/replace/delete require a separate,
default-off files grant. Actual source fetch calls use named native operations,
with no legacy static routes or credential-bearing headers. Atomic file writes
and durable caller-key receipts retain unknown outcomes without automatic replay.
File CRUD is not attachment selection, captioning, automatic linking or downloads.
Source `chats.uploadFileAttachment` and `deleteFileFromServer` reuse that grant
and the permanent mutation receipts. Upload returns the source file path, usable
by `getFileAttachment`; successful deletion emits the original URL through
`FILE_ATTACHMENT_DELETED`. Source error/silent/false semantics are retained,
without retry after listener failure or late publication after realm retirement.
These file operations do not implement attachment linking or conversion.

Source `chats.deleteMediaFromServer(url, silent=false)` separately deletes owned
`user/images` files through `media.delete({url})`, without changing attachment
metadata or transcripts. It requires explicit data and files approval; the
grant now names account media deletion and `browser-v5` requires fresh review
of older plans. Safe nested paths share the display reader's single-decode
validation, with no-follow/identity/ownership fences, mutation locking and
synchronized permanent receipts. No payload bytes are read and display size
limits do not restrict deletion. True deletion awaits `MEDIA_ATTACHMENT_DELETED`
with the original URL; absence returns false, silently when requested. Listener
failures and lost/uncertain outcomes never repeat deletion, and retirement
prevents late events or success. The source message file/media unlink lifecycles
below use separate guarded publishers. Source message-embed controls support
bounded UTF-8 text upload-to-message as described below. MIME-selected Markdown
cleanup and HTML conversion use the source DOMPurify/Readability and fallback
selector pipeline; converter failure or cancellation never falls back to raw HTML.
Original and converted aggregate bytes are bounded independently. Data Bank
links and message media use the separate paths below. Local EPUB spine, PDF page
and server-office OOXML/OpenDocument text extraction are supported; caption lifecycles remain incomplete.
No legacy images route is restored.

Source `chats.hideChatMessageRange` and deprecated `hideChatMessage` /
`unhideChatMessage` now publish selected `is_system` flags through the
data-approved `messages.visibility` bridge. Inclusive bounds, falsey-end
fallback, skipped missing rows and exact untrimmed name filtering retain source
selection behavior. The native batch changes no other row fields and preserves
untouched raw lines, metadata, swipes and headerless groups. Real publication
uses transcript/group/owner/generation fences and durable receipts. A fresh
`browser-v147` grant with live chat allows verified `/hide` and `/unhide` ranges,
helpers and row buttons to update the source snapshot and controls in place.
Otherwise publication retires the realm for fresh review.
Empty and already equal batches retain approval; uncertain outcomes never
replay. This does not grant mutable chat state; conditional snapshot saves use
the separate owner-bound persistence contract below.

Approved data scripts read `/messages` (`/message`), `/message-name` and
`/message-role` from the current snapshot. Under `browser-v148`, sender edits
resolve Personas and characters on the server and require fresh review unless
live chat is also approved. Unlike upstream's final conditional save, live
edits persist before `message_edited`, mounted row replacement and
`message_updated`; listeners observe a frozen row, not an editable draft.

Browser-v153 binds Persona create, update, duplicate and delete commands to
account data. Source listeners observe the refreshed catalog and matching
lock removal before successor selection. Explicit deletion can be silent;
owned PNGs do not authorize remote images, file pickers or crop dialogs.

Browser-v152 routes explicit `/persona-set` and aliases through source Persona
selection. Temporary display names preserve the avatar and catalog names;
selecting the current avatar retains the alias without a second change event.
Neither operation enables automatic selection or provider access.

Browser-v180 registers an unbound current avatar on explicit lock when its
owned image is valid. The new name and empty descriptor are visible to
`PERSONA_CREATED` listeners before the lock changes. Losing the owner, image,
catalog or lock target stops the second write, not the completed registration.
Queries and unlocking do not create Personas.

Browser-v179 reports displaced character and group Persona connections even
with the panel open. Empty chat unlocks and missing connection lists do not
trigger unlock notices. Saved notification preferences still apply.

Browser-v151 supports explicit `/persona-lock` (`/lock`, `/bind`) and the
source Persona lock setters with account data. Chat metadata, character or
group connections and the default marker are visible to source queries before
the caller resumes. Locking does not start automatic selection. Both explicit
default setters toggle the marker for a registered Persona.

Browser-v150 supports source `/persona-sync` (`/sync`) on reviewed character and
group transcripts. The optional prompt belongs to the isolated realm, not
the native display. A live nonempty chat reloads after an acknowledged save
even with zero matching user rows. An empty chat or data-only save requires
fresh review. Failed post-save callbacks cannot replay the publication.

Browser-v149 binds source range and tail cuts to the reviewed conversation.
`/cut` and numeric `/del` preserve source order, tool association and pipe text.
Live callbacks load offscreen targets before publication and await deletion
events after saving. `/delname` reloads once after an exact match; removal of
all senders' rows requires fresh greeting review. Without live chat the full
selection saves atomically and retires the old plan. Plain `/del` opens source
checkbox selection; confirmation removes one tail and cancellation saves nothing.
These are not general live grants for `chat.delete` or `chat.save`.

Source message **Remove the file** now confirms, removes exactly the reviewed
file index from its persisted row, then deletes the derived account file through
the durable `messages.file.delete` operation. Both data and independent files
approval are required; no caller URL or replacement row is accepted. Source
empty-array/legacy normalization, opaque fields, raw siblings, swipes, full JSONL
size limits and character/group/shared/headerless ownership and generation
fences are retained. Cancel and stale confirmation perform no write. Metadata
and file deletion are ordered but not one transaction: partial failures remain
inspectable and non-replayable, without restoring a misleading attachment.

Default policy retires the realm before post-write events or DOM, requiring fresh
review. Under newly explicit `browser-v18` live-chat consent, data plus files can
retain this exact native removal: unchanged siblings/header/settings/catalog
and the full prepared plan are checked before the source snapshot continues,
`FILE_ATTACHMENT_DELETED(url)` runs once after verified physical deletion, and
remaining file controls receive their new indices. This file-only grant never
authorizes provider dispatch. Pending/unknown controls, failed receipts, callback
failure, cancellation and retirement do not redispatch deletion. Earlier
append-only and v7 file-only live-chat approvals require fresh review rather
than gaining broader attachment continuation.

Source image/video/audio message deletion now uses the source **Delete one** /
**Delete all** confirmation and default-checked server-file option. Cancel has
no effect; unchecking preserves the physical files. The source stages its
unlinked local row before sequential account media deletion and awaited
`MEDIA_ATTACHMENT_DELETED` callbacks, then saves canonical metadata through
`messages.media.unlink`. Selected-index clamping (including an emptied selected
gallery's `-1`), Delete all field removal, legacy projection, file attachments,
opaque metadata, swipes and untouched raw JSONL bytes are retained. The native
primitive requires data and never performs physical deletion; each optional
file deletion uses its existing independent files/data receipt. False source
helper/listener results still allow the later metadata save. Files and metadata
are ordered, not atomic: lost ownership, pending/uncertain outcomes and callback
or render replacement stop later work without replay or rollback. Explicit v10
data/files/live-chat approval is required for continuing controls and verified
row-local KEEP redraw/reindex; default metadata publication requires new review.
General attachment linking, provider-backed captioning and arbitrary mutable chat
saves remain incomplete (local image title captioning uses `media.caption`).

The approved browser's modern `setChatMessages`, `createChatMessages`,
`deleteChatMessages` and `rotateChatMessages` now use four explicit native
operations: `chat.set`, `chat.create`, `chat.delete` and `chat.rotate`. Account-data
consent includes these selected-chat edits; independent file or provider
permission is not inferred. Earlier approvals, including v10, require review of
the `browser-v18` plan. Native preparation is effect-free and publication rechecks
the whole plan, transcript revision, owner and shared-chat admission fences.
Opaque fields, swipes, headerless-group semantics and the full 8 MiB serialized
transcript limit remain native-owned. Durable receipts never replay a duplicate
or uncertain write. Actual publication destroys the old realm before source
callbacks or rendering, even with live-chat or refresh:none; a no-publication
no-op may continue. These facades return no value and do not make the source
snapshot mutable; conditional saving uses the separate full-snapshot boundary.

The separate `script.js.saveChat({chatData,withMetadata,mesId})` export now uses
`chat.save` for explicit full snapshots of the selected character conversation.
Raw ordered rows, swipes and opaque fields survive without macro/regex evaluation;
native persistence preserves the existing opaque header and replaces its metadata.
The browser shallow-merges `withMetadata` onto current metadata after pending
variable effects are flushed; explicit `chatData` wins over the inclusive `mesId`
prefix. Positional legacy arguments retain that ordering. Cross-chat names,
force-overwrite and source group `saveChat` reject before dispatch. Preparation
captures caller-owned JSON before awaits and rechecks the source snapshot after
the flush. Owner, reviewed-plan, raw-revision and generation fences apply at
publication. Deep-equal saves preserve bytes/mtime and may continue; actual writes
retire before successful continuation, including live-chat. Duplicate or uncertain
receipts never replay. The `browser-v28` plan needs fresh review. This boundary
does not enable mutable source globals or uninterrupted post-save events.

Source `saveChatConditional`, `saveMetadata` and `getContext().saveChat` dispatch
the complete selected character or attached group snapshot through `chat.save`.
The latter two delegate to the conditional dispatcher, as upstream. Conditional
calls ignore supplied arguments, serialize pending saves with a one-second wait
limit, flush variables before metadata capture and reject snapshot drift. A
timeout submits nothing and does not cancel the earlier save. Active-save errors
propagate to waiting callers without replay. Unlike upstream's logged/swallowed
save errors, failures remain visible to the script. Unbound/no-data frames reject
before transport; active stream drafts cannot be saved. Headerless groups retain
their native shape unless metadata needs a header. Group descriptors remain
unchanged. Display-only last-chat dates and IndexedDB token/prompt caches are not
installed. General mutable source state stays guarded.

Source `saveChatDebounced` and `cancelDebouncedChatSave` are separately exported
by `script.js`, not added as invented context aliases. Repeated calls replace the
one-second trailing timer; its callback captures the latest complete transcript
only if the original owner is still selected. Explicit conditional saves cancel
pending timers after waiting for an active save. Cancellation never aborts an
admitted write. Pagehide/freeze clear pending work. Delayed failures go to the
existing diagnostic channel once, without retry or an unhandled rejection.

The separate `extensions.js.saveMetadataDebounced` export and context alias use
the source's one-second relaxed delay. Its callback resolves the current context's
`saveMetadata` function when firing, saving the complete owner-bound snapshot,
not only variables. `extensions.js.cancelDebouncedMetadataSave` cancels only this
timer; explicit conditional saves do not cancel it. `clearChat`, pagehide and
freeze cancel both save timers without aborting admitted writes. Delayed metadata
failures use the same diagnostic channel without retry. Automatic macro-variable
CAS flushing remains independent of metadata timers and transcript save authority.

The deprecated source-browser `setChatMessage` has a separate `chat.set-legacy`
operation. It retains string shorthand, negative message indexes, current/future
swipe edits, source refresh modes and native macro expansion without edit regex.
Preparation is effect-free and full-output preflight precedes publication. Local
macro variables and the row publish atomically; global effects can precede a
failed transcript write and remain uncertain, not replayable. Missing messages
do not evaluate macros or write. Existing targets save even when equal, retiring
the realm before successful caller continuation under every refresh/live-chat
mode. No stale rendering or general mutable chat saves are authorized.

Approved source-browser `importRawChat` uses create-only `chat.import` for an
explicitly selected character, never an inferred group speaker. Strict raw
JSONL retains opaque rows, swipes and metadata without macro/regex evaluation;
the 8 MiB/10000-message boundary and native owner/card/storage/admission fences
remain. `importRawWorldbook` uses revision-bound `worldbooks.mutate` with
`import-raw`, preserving raw entry fields and discarding other top-level fields,
without modern/legacy Helper conversion. Effect-free preparation and final
whole-plan checks precede publication. Explicit `browser-v18` data approval names
these imports; older grants require review. Actual writes retire and reject the
old promise before successful continuation, even under live-chat. Local Worldbook
parse failures can return false before dispatch; uncertain writes never replay
or masquerade as false. Raw preset and character imports have their separate
managed lifecycles below; arbitrary mutable chat saves and uninterrupted
post-import editor/render lifecycles remain unsupported.

Approved source-browser modern Worldbook reads and CRUD now use account-scoped
`worldbooks.inspect` and `worldbooks.mutate`: `getWorldbook`, creation/upsert,
replacement/deletion, async `updateWorldbookWith` and entry creation/deletion.
The browser retains source callback execution and native `displayIndex` ordering,
implicit fields and RegExp keyword conversion; only keyword arrays transport
RegExp source/flags. An updater's inspected revision remains fixed across awaits.
Complete creation is one atomic native save, never an intermediate empty book.
Native book/catalog limits, no-follow storage and reference-protected deletion
remain; no file/provider grant or selected conversation is inferred from data.
Actual publication requires realm destruction and explicit new approval even with
live-chat; no-op existing creation/missing deletion may continue. Durable duplicate,
lost and unknown receipts never authorize replay. Earlier grants require explicit
`browser-v18` consent. These CRUD facades do not enable legacy ST World Info
writers, scanner execution or stale post-write events/editor rendering.
Legacy `createLorebook(name)` and `deleteLorebook(name)` share the managed
Worldbook create/delete operations: empty-book creation, no-op false results,
reference-protected deletion and fresh review after actual publication. They do
not run unmanaged ST writers or resume stale source callbacks.

Modern source-browser global, current-character and current-chat Worldbook
bindings use `worldbooks.bindings.inspect` and `worldbooks.bindings.mutate`.
Seven owner-bound writer facades cover `rebindGlobalWorldbooks`,
`rebindCharWorldbooks`, `rebindChatWorldbook`, `getOrCreateChatWorldbook`,
`setCurrentCharLorebooks`, `setChatLorebook` and `getOrCreateChatLorebook`;
the corresponding getters remain synchronous admitted-source snapshots.
`getChatLorebook` shares the managed chat read, and falsy legacy get-or-create
names retain source default naming behavior. The
managed chat getter returns null for absent or uncatalogued bindings without
clearing read-only metadata; no selected chat rejects. Global changes need no
selected target. Character edits need the explicitly selected card but no chat
and never infer a group member; chat edits retain shared-group admission fences
and all native rows.
A missing previously bound chat book does not prevent explicit rebinding to an
existing book, clearing the binding, or creating a replacement. Reads leave its
stored metadata intact; malformed or unsafe books still reject.
Opaque card/settings data, first-match additional bindings, primary unlink
semantics and native Worldbook validation remain. Full-document revisions and
whole-plan/owner checks fence publication. Unchanged bindings and an existing
chat book may continue without writes. Other publication retires the old realm
even with live-chat and requires explicit new review of `browser-v18`; earlier
v10 approvals are not extended. Primary-card/additional-settings and new-book/chat
binding writes are preflighted together but remain ordered multi-file operations:
partial or interrupted outcomes are unknown, inspectable and never replayed or
blindly rolled back. This does not bind private legacy Lorebook imports or
arbitrary upstream settings/metadata persistence.

Legacy browser Lorebook entry exports use the same owner-bound bridge:
`getLorebookEntries` reads native legacy fields in stored UID order, retaining
raw keyword strings, shared deprecated aliases and source filtering.
`replaceLorebookEntries`, `updateLorebookEntriesWith`, `setLorebookEntries`,
`createLorebookEntries`/`createLorebookEntry` and
`deleteLorebookEntries`/`deleteLorebookEntry` publish through `replace-legacy`.
Native conversion retains source UID collisions, display indexes, default reset
and dropping fields outside the legacy projection; browser callbacks remain
local and revision-bound. Every replacement retires before composite return
values, including a delete with no matching UID. This is not an arbitrary
`saveWorldInfo` path or uninterrupted upstream post-save lifecycle.

Approved source-browser `getLorebookSettings` reads a detached synchronous
snapshot initialized before package execution. Awaited `setLorebookSettings`
uses native shared preparation and whole-settings/book revisions, retaining
source scalar no-ops, explicit selection-array writes, ignored unknown fields,
opaque settings and duplicate character rows. Actual writes retire the old
realm before successful callbacks. Native scan/matching controls and
`context_percentage`, `budget_cap` and `overflow_alert` are editable through the
same revisioned native path. Finite budget numbers in `0..Number.MAX_SAFE_INTEGER`
retain fractions; cap `0` disables the additional cap. The scanner counts real
model tokens, and overflow alerts become preparation diagnostics. This does not
implement full prompt/history token fitting, browser overflow UI or general ST
settings saves.

Source `utils.download` is available only in the approved browser with a separate,
default-off `downloads` grant. It retains the source Blob, filename/MIME and
synchronous object-URL lifecycle. Account file write approval does not authorize
device downloads, and device download approval does not expose account data.
The browser can still refuse delivery; retirement/freeze rejects subsequent
calls, and no server fallback or automatic replay is supplied.

Source `chats.getDataBankAttachments` and `getDataBankAttachmentsForSource` now
query real global/chat/character attachment metadata with source defaults,
ordering, duplicates and strict disabled-URL matching. Temporary group speakers
use their own character scope; idle groups do not infer a member. Account
metadata is loaded once through the data-approved, 1 MiB-bounded
`attachments.snapshot` operation; current-chat metadata follows its existing
approved view. Returned entries are read-only, and queries never initialize or
save missing containers, read files or verify/delete orphaned attachments.
Restart to observe later account edits. Approved source Generate and message-embed
controls upload bounded UTF-8 text attachments through the account-file bridge;
exact `text/markdown` uploads apply the source whitespace normalizer, and exact
`text/html` uploads use bundled DOMPurify and Readability with the source fallback
selector when Readability declines the document or returns no article. Other text MIME types retain their bytes unless a matching source
converter is registered. Data Bank linking is described below.

Source `script.formatCharacterAvatar()` returns the literal `characters/` path.
`script.getCharacterAvatar()` reads that filename by the inspected catalog index,
using the source default for missing/none avatars; an omitted index does not mean
the selected character. `getCharacterSource()` defaults to the current character
(including a temporary group speaker), preserving source origin precedence and
raw return values. These synchronous helpers neither fetch links or images nor
grant pixel access; rendering still requires the existing approved avatar map.

The separate `nativeDisplay` adapter now uses the running script's selected
character or exact attached group/chat, including headerless group message zero,
instead of rejecting group owners while the HTTP transport accepts them. A
surface remains exclusive to its target kind and group ID even when another
group shares the transcript. Selection changes and disposal revoke pending
access; this does not implement source DOM/jQuery helpers in headless mode.

`nativeDisplay.showCharacter(surface,characterId)` returns `Promise<void>` only
after the real read-only definition panel mounts. The HTTP `showCharacter` action
requires only the stable safe `characterId` plus standard request identity,
rejecting text, format, HTML and caller-provided cards. The server hydrates
`character: {avatar,name,card}`, retaining `characterId`; `card` is JSON text of
the entire raw stored card, not a projected or truncated definition. Invalid or
missing cards and raw JSON above 4 MiB UTF-8 fail. The client independently
validates the object-only card and byte bound and uses literal read-only values,
never HTML or macro evaluation. It replaces a single nonmodal panel and confirms
exactly `{shown:true}` after mounting. Ordinary eight-second deadlines, original
owner/account/chat/transcript guards, exact duplicate receipts and no redelivery
apply; there is no dialog ID or modal heartbeat. View replacement, disconnect
and owner invalidation retire the panel. This adds neither provider/storage
authority nor a full upstream editor or any full-parity compatibility flag.

Raw preset import retains the native Chat Completion JSON rather than the Helper
projection, including opaque public fields, then selects the saved name through
the existing preset-before callback and runtime scope handoff. Credential and
connection-consent boundaries still apply. Known parsing/validation failures
before publication return false; a save followed by failed or uncertain activation
is inspectable and never automatically replayed. The browser uses the managed
`presets.mutate` invocation protocol under newly reviewed `browser-v18` data
consent and retires before source continuation after publication. This does not
claim an uninterrupted upstream editor or replacement-script lifecycle.

Raw character import now takes the source `(name,Blob)` signature and returns a
native `Response`, replacing the old JSON-envelope overload. The shared bounded
PNG/APNG pipeline prepares raw schema-preserving output without Helper projection,
then publishes extracted Risu sprites, the create-or-replace card, a pristine
explicitly selected nongroup greeting, and the source-gated embedded Worldbook
in that order. Requested avatar and actual backend basename remain distinct;
existing sprites and native/private fields retain their managed boundaries.
The browser uses durable `characters.import-raw` under explicitly reviewed
`browser-v18` account-data consent, retiring before successful continuation or
replacement-script execution. Partial publication is unknown and never replayed.
This does not claim a completed upstream character editor or DOM-render lifecycle.

Source-browser `importRawTavernRegex` retains synchronous parse/false/true behavior;
`true` means local acceptance, not durable success. Same-turn rules receive fresh
IDs and supplied names, update the detached source projection, and coalesce into
revision-bound `regex.import-raw`. Another bridge call drains the batch first.
Native publication preserves raw opaque input, existing private fields, enabled
state and scope grants behind the 512-rule/1 MiB boundary and permanent receipts.
New credential values reject; character/preset scopes are not inferred. Explicit
`browser-v18` data review is required. Publication or uncertainty retires before
unmanaged source rerender/`CHAT_CHANGED`; errors never trigger automatic replay.

Managed source-browser Regex editing also covers modern global, character and
preset targets plus legacy scope partitioning. The source synchronous getter
uses initialized detached snapshots; replacement and async updater use
`regex.inspect`/`regex.replace` with target-bound native revisions. Updaters run
once, option changes cannot retarget awaited work, missing named presets are
not created, and source empty-name/macro-substitution conversion is retained.
New `browser-v18` data approval covers rule edits, not execution-scope grants.
Publication retires before source continuation, including live-chat; uncertain
multi-resource effects require inspection, not replay. This does not establish
full scoped-regex editor or rendered-event parity.

`browser-v63` additionally binds raw source `saveScriptsByType` for global,
selected character and selected preset rules. Global/character targets use
`regex.source.inspect`/`regex.source.save` with selection-bound native revisions;
preset targets reuse the existing PresetManager extension write for active and
named data without selection callbacks. Unlike Helper conversion, these writes
retain raw names, IDs, placement `0`, find-macro substitution and bounded public
opaque input; empty arrays clear the target. Private inputs, sparse/accessor
JSON and native limit violations reject before effects. Existing enabled state,
scope grants and unrelated native/private values remain protected. Fresh or
uncertain publication retires the realm and never replays. Adding scope grants,
nonbrowser source saves and the complete upstream editor remain unsupported.

`browser-v64` binds source `disallowScopedScripts` and `disallowPresetScripts`
as synchronous, removal-only operations. Permission reads change immediately;
the managed `regex.source.revoke` barrier persists against the admitted Regex
revision and leaves scripts, enabled state, other grants and private settings
unchanged. Missing membership is a no-op; only the first duplicate is removed.
Actual changes retire the realm; uncertain receipts never replay. Ordinary data
approval cannot call source `allow*` functions or create new execution authority.

`browser-v65` connects source `setExtensionPrompt` and its shared mutable
`extension_prompts` registry to the existing native collection barrier under
independent data plus generation approval. Each collection captures the raw
entries, resolves predicates once in sorted-key order and drains Helper
registrations queued by those predicates before acknowledging its watermark.
Only bounded data crosses the bridge; raw keys, positions, depths, roles and WI
scan flags remain intact. Source replacements/deletions affect the next
collection without account writes or stale retention. Native Slash and persistent
Helper injections coexist with their existing precedence. Cancellation or lost
ownership stops later predicates and discards late results. This is the managed
filter contract, not full upstream DOM query or raw-provider lifecycle parity.

`browser-v66` exposes source `getExtensionPromptByName` and
`getExtensionPromptMaxDepth` through `/script.js`. The maximum is the source
constant 10000. A named query awaits its predicate, preserves source truthiness
and the original entry as `this`, expands the current untrimmed value, and
returns `''` for missing/excluded entries. Predicate failures propagate;
ownership loss prevents subsequent macro evaluation. Managed collection also
retains the original predicate receiver, while its data remains the pre-await
snapshot. These are local queries, not provider dispatch or registry persistence.

`browser-v67` adds source `getExtensionPrompt(position?,depth?,separator?,role?,wrap?)`.
Sorted keys, position/depth/role selection, trimmed current values, separator
edges/wrapping and one final macro expansion follow the source query shape.
Selected predicates are awaited in order, retaining the original entry as
`this`; false omits and rejection fails before macro effects. This deliberately
does not preserve upstream's `Array.filter(async ...)` bug, which ignores false
results and detaches rejection. Ownership is checked before query effects,
after predicates and before macros. Empty results skip macros; separators are
strings up to 65536 UTF-16 units and joined input is bounded to 1 MiB UTF-8.
These queries do not dispatch providers or persist registry entries.

## Source-browser Prompt Manager collections

Approved browser data realms expose `openai.js`'s
`promptManager.getPromptCollection(generationType?)` through both the source
module and the installed Helper `builtin`. The realm's safe active-preset
startup snapshot supplies global order `100001`; ordering, generation-type
normalization, injection triggers, missing-prompt skips and disabled/non-triggering
empty `main` follow source `PromptManager.js`. Returned objects use the same
`Prompt` and `PromptCollection` constructors exported by the source module.
Nested trigger data and local collection edits are detached from saved settings.
Content uses the existing source browser macro adapter and durable effect
lifecycle; empty/disabled content does not evaluate macros. Group overrides
include all stored member-avatar basenames, including missing/disabled members.
Retired or replaced browser owners reject before caller coercion and around
macro preparation. This is not a settings refresh, native effective-marker
normalization or editor lifecycle.

Native scripts and the approved browser Helper read `builtin.promptManager.messages`
as the most recently packed collection for this conversation, initially `null`.
The source root retains sparse order, empty entries, history groups and non-dry
system squashing. It is available before prompt-ready listeners, independently
of their edits and the provider request. Packing costs do not count text tokens
or report provider usage.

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

Evidence: `client-extension-openai.test.js`, `client-extension-script.test.js`
and the actual installed-Helper quiet-generation Chrome workflow in
`client-browser.test.js`.

Both native and source-browser `builtin.promptManager.preparePrompt(prompt,
original?)` prepare one caller-owned partial prompt synchronously, independent
of active order, enables and triggers. They construct the source `Prompt`,
retain its nested caller-field references without changing input content, and
use the owning macro context and all-member group basename override. Only a
string original enables the one-shot original macro, including an empty string;
other values are not coerced. Empty content does not invoke macro callbacks.
Native variable persistence retains the active/unresolved generation fences;
browser calls reject retired/replaced owners around caller access and macros.
Direct preparation does not refresh remote settings or open an editor.
Evidence additionally includes native-VM direct preparation under both macro
engines in `api-v1-tavern-helper-prompt-collection.test.js` and direct original
replacement through the installed Helper in the same real-Chrome workflow.

The browser singleton also supplies source read queries: `getPromptById`,
`getPromptIndexById`, `getPromptOrderForCharacter`, `getPromptOrderEntry`,
`getPromptsForCharacter`, `isPromptDisabledForActiveCharacter` and
`getActiveGroupCharacters`. They preserve exact prompt IDs, source missing-value returns, strict enabled-only filtering, stored order
and duplicate occurrences without macro evaluation or remote settings refresh.
Prompt and order references share the realm's immutable safe snapshot, not
upstream mutable service settings; result arrays and group basenames are local.
Ownership is checked before caller getters and after queries. Evidence includes
query edge cases in `client-extension-openai.test.js` and the actual installed
Helper quiet-generation Chrome workflow. Native builtin exposes those seven queries plus the source
`isPromptInspectionAllowed`, `isPromptDeletionAllowed`, `isPromptEditAllowed`,
`isPromptToggleAllowed`, `isValidName` and `sanitizeName` helpers through the
guarded prompt-manager facade. The permission helpers preserve source behavior:
inspection is always allowed; deletion is forbidden only for system prompts;
editing is allowed for forced-edit source prompts or unmarked prompts; toggling
follows the source marker exclusions and default empty `toggleDisabled` list.
The name helpers retain the upstream ASCII
identifier policy (1–64 letters, digits or `_`) and replacement/truncation
behavior. Native settings queries use fresh detached
effective settings snapshots, retaining source
filtering and per-call duplicate identity but not sharing objects across calls.
Global native order includes dynamic markers/legacy migration; other character
orders remain stored values. Group queries do not read transcript rows; modern
descriptors do not load member cards, while legacy names retain normal catalog
resolution without a storage rewrite. All queries remain read-only with unresolved generation.
Native runtime tests cover changed settings, raw macros, strict enables and
headerless/corrupt transcript isolation. Local returned edits never save settings.

## Source-browser image cost estimates

The source `/scripts/openai.js` `Message.getImageTokenCost(image, quality)` is
available without generation authority. `low` returns `Message.tokensPerImage`
without decoding; `auto` returns that value only when both dimensions are at most
512. Other images retain source shortest-side scaling, intermediate rounding and
512-pixel tile counting, even where the source algorithm differs from its comment.
The existing browser image decoder accepts local data/blob images only and rejects
remote URLs before loading. Decode failures propagate. Estimates do not mutate
message content or token totals, send media, or represent provider-reported usage.

Native `builtin.getImageTokenCost(image, quality)` likewise returns 85 immediately
for exact `low`, including absent, malformed, remote or oversized input: this
branch does not read the image or grant file/network access. Exact `auto` uses
the 512px threshold; every other quality value follows source high-quality
scaling. All decoding branches retain the native bounded local raster data-URL
and MIME/byte validation; remote URLs and oversized images still reject before
decoding. These are estimates, not media admission or provider usage.

`Message.compressImage` uses the initialized safe source-settings snapshot and
the browser's local `utils.createThumbnail`. OpenRouter, AI Studio, Mistral and
Vertex images whose source encoded-length estimate exceeds 2 MiB are converted
to JPEG with a 2048-pixel bound; other sources keep safe JPEG/PNG/WebP values
unchanged. Other MIME types convert to JPEG without resizing. The utility retains
source orientation-based rounded dimensions, no upscaling, white transparency
fill, high smoothing and optional output format. Raw base64 is accepted as a JPEG
input; remote URLs are never fetched. Decode and canvas failures reject without
retry. These local transformations do not mutate messages, admit generations
or establish provider media support.

`Message.addImage`, `addVideo` and `addAudio` assemble caller-owned browser message
objects in source order. They convert existing text to a content array before
loading, retain existing parts, compress images and append the source media URL
records. Image/video quality comes from the safe settings snapshot with the
source `auto` default. Non-data inputs use the realm's existing network-gated
`fetch` and browser Blob/FileReader conversion; a failed fetch logs and skips
the media without replay. No native provider key or additional permission is
introduced. Image conversion errors reject before append; token-estimation
failures retain the appended part and use the source fallback estimate.

`utils.getVideoDurationFromDataURL` and `getAudioDurationFromDataURL` read local
data/blob metadata without playback, then release their detached media elements.
Remote inputs reject before loading. Video/audio estimates use the source
ceiling and per-second rates, not provider usage or track validation. These
methods mutate only the caller's `Message`; they do not publish a transcript,
admit generation, or independently authorize managed video/audio input.

## Source-browser streaming diagnostics

`openai.tryParseStreamingError` displays source error/message/detail toasts,
moderation reasons and flagged text, and the bundled source quota-credit popup.
`quiet` suppresses all three UI paths. As in the source, parsing and synchronous
diagnostic failures are swallowed; the function returns `undefined` even for an
error payload. It does not validate a terminal stream or turn an HTTP failure
into success. Managed generation keeps its separate validation, redaction,
journaling and unknown-outcome rules. The helper does not consume the response
body, fetch a template, send a request or grant provider access.

## Native connected-client eventless chat reload

Native `builtin.reloadChatWithoutEvents()` flushes queued script settings and
awaits the selected connected character chat's `nativeDisplay.refresh` receipt.
It returns `true` only for a confirmed committed client view, or `false` without
a selected character chat (including idle groups). Missing/mismatched display
connections and owner/account/selection changes reject without replay. It does
not write transcript rows or synthesize rendered events. Native mutations are
already managed/persisted; it does not save a source mutable chat array.
`builtin.reloadAndRenderChatWithoutEvents()` additionally emits for only the
confirmed mounted nodes, in view order, using string bus message IDs (the source
Helper `eventOn` wrapper coerces them to integers before its callback). It preserves
the source attribute-truthiness quirk: normalized DOM `is_user="true"` and
`is_user="false"` both select `USER_MESSAGE_RENDERED`, including assistant/system
rows. It resolves without a value. Native emission awaits listeners serially,
checking the owner and confirmed surface/epoch around every awaited callback;
failure or view change stops remaining events without replay or rollback of
earlier listener effects. Empty views emit nothing. Offscreen disk rows never
produce events. This is a committed native-view equivalent, not full source DOM
or message-template lifecycle parity; browser Helper behavior is unchanged.

## Native connected-client clipboard writes

Native `builtin.copyText(text)` now uses the same selected-conversation,
account/owner/epoch-bound client connection as `nativeDisplay`. The explicit
display connection also permits `nativeDisplay.copyText(surface, text)` and the
HTTP `copyText` display action. Text, including an empty string, is bounded to
65536 UTF-16 code units and remains literal. Clipboard reads require the separate
per-operation confirmation below.

The native Promise awaits a validated `{ copied: true }` receipt. This differs
from the source browser helper's fire-and-forget Clipboard API Promise and does
not fabricate success while a client action is pending. Browser permission
denial rejects without fallback or retry; an absent Clipboard API may use a
temporary textarea and `execCommand('copy')`, with explicit failure and cleanup.
The existing display lifecycle and transcript checks remain in force. Lost
delivered receipts are uncertain and never automatically replayed. This path
does not alter source-browser clipboard permissions or provider/transcript data.

Native `/clipboard-set` now follows the source command's literal string
conversion and empty return value through this confirmed write transport.
Empty text and 65536 UTF-16-unit text are supported. Oversized text and missing
or mismatched native displays fail before delivery. Cancellation, owner loss,
client refusal and uncertain delivered outcomes stop later pipeline effects;
duplicate HTTP command IDs never copy again. Source-browser commands cannot
inherit this native display grant. Source-browser clipboard permissions remain separate.
See the focused clipboard cases in `api-v1-slash-native-commands.test.js` and
`api-v1-tavern-helper-slash.test.js`.

## Native individually confirmed clipboard reads

Native `/clipboard-get` and `nativeDisplay.readClipboard(surface)` now use the
connected client's actual Clipboard API, only after a fresh sensitive-data
confirmation. Cancel is the default focus. No clipboard content is read or
previewed before the **Read clipboard** click; each read needs a new gesture.
The HTTP action is `readClipboard`, with no node, text or generic dialog options.
Success is exactly `{ read: true, text }`; explicit Cancel/Escape is exactly
`{ read: false }` and never reads. The method returns the literal string or
`null`; Slash maps deliberate cancellation to an empty pipe.

Text is bounded to 65536 UTF-16 code units, including empty, whitespace and
Unicode. Permission/API failure and oversized output reject without truncation,
fallback or retry; this is intentionally stricter than the source browser
command's warning-and-empty error fallback. Modal lease heartbeats, original
account/chat/view/owner checks and no-replay rules apply. Late text after
cancellation or ownership changes is discarded. Repeated command IDs observe
the original decision without prompting or reading again; display connection
or an earlier approval never grants unattended reads.


## Native connected-client message navigation

Native scripts can await `printMessages()` on `SillyTavern` or its context
to redraw the latest saved page without firing chat events. The page honors
`chat_truncation` up to 500 rows. `scrollChatToBottom({ waitForFrame: true })`
scrolls the mounted tail without replacing the page. Neither method waits
for subsequent media loads. Both honor the saved auto-scroll preference.

Native `/chat-render` expands the confirmed client page up to 500 rows,
optionally scrolls to the top and emits `MORE_MESSAGES_LOADED`. It does
not switch to a disjoint older page or run the jump highlight animation.

Source `/chat-jump` and aliases `/chat-scrollto` and `/floor-teleport` now use an
explicit native display connection. Zero-based message IDs retain the transcript's
real header offset. A visible target requires no data reload; a paged-out target
loads one bounded native page and awaits its committed epoch before scrolling
the actual row smoothly and highlighting it for two seconds. It does not load
unbounded history or claim the source browser's complete DOM equivalence.

`nativeDisplay.revealMessage(surface,messageId)` returns the confirmed surface
handle. The HTTP action takes required integer `messageId` 0..10000, no text,
selectors, callbacks or generation options, and returns exactly `{revealed:true}`.
Success requires the target in the committed receipt, unchanged transcript
revision/header and the original account/chat/owner. Page replacement invalidates
old handles and queued old-view operations. Invalid Slash indices report a
diagnostic and return empty without delivery; operational failures reject and
prevent later pipeline effects. Delivered uncertainty is never replayed.
Composer drafts, transcript and provider state remain unchanged. Approved browser
Slash keeps its separate source history-loading/DOM callback; it cannot borrow a
native display grant. See the focused native command, display HTTP/client and
real Chrome navigation tests.

## Native connected-client composer input

The explicit native display connection permits `nativeDisplay.readInput(surface)`
and `writeInput(surface,text,focus?)` against the actual selected client's mounted React
composer. Literal/empty text is bounded to 65536 UTF-16 code units; writes update
the controlled draft rather than an imitation textarea. Native `/setinput` waits
for that write receipt and returns its text pipe without changing focus. QuickReply
draft replacement explicitly requests focus; that receipt requires the same real
textarea to remain current and focused. Only `writeInput` accepts the optional
boolean `focus`; omission/false preserves focus. Missing/disabled/stale inputs,
ownership/selection changes and cancellation fail visibly. Delivered uncertainty
and immutable request IDs prevent replay over a newer draft. No send or generation
is implied. Source-browser `/setinput` retains its separate reviewed realm callback.

`nativeDisplay.sendInput(surface, text)` is separate from draft replacement. Each invocation requires
an unspoofable client confirmation with a literal preview and Cancel focused by default. The current
mounted draft must exactly match the approved text through admission. It returns `{ sent: false }` on
decline, or `{ sent: true, requestId }` after the existing managed client admits one normal or continue generation.
The transport derives read-only `generationType` from the canonical issued transcript and captured settings.
Only exactly empty character-chat input with enabled continue-on-send and a final character response
selects continue; whitespace input never does. Continue has its own fixed confirmation wording and updates
the selected assistant swipe without appending a new user message. Changing account settings while the
confirmation is open does not change that displayed intent, and duplicate requests never recompute it.
The durable local caller key is written before POST; a lost response leaves that key for inspection,
never a replay. Confirmed admission is not successful provider completion. Disconnects after submission
may leave a billable unknown outcome. This native surface does not authorize source-browser sending.

## Caller-owned Source QuickReply automatic handler

The original `/scripts/extensions/quick-reply/src/AutoExecuteHandler.js` module
is importable inside an approved browser realm. It consumes caller-supplied
settings and reply objects, preserving global → chat → character order, repeated
links and hidden replies. The seven event methods use Source's corresponding
flags; World Info activation uses exact truthy automation IDs without multiplying
replies for duplicate activated IDs. Each selected reply is awaited with
`{ isAutoExecute: true }`. Failures warn and continue, and the public prevention
stack is unwound in `finally`. Only its last flag gates nested event handlers;
direct `performAutoExecute` retains Source's separate ungated behavior. Settings
and reply objects remain live rather than being cloned or normalized.

Importing or constructing this class does not load account QuickReply settings,
subscribe to events, authorize native startup or grant send/provider permission.
Caller-owned callbacks can use the existing approved Slash transport; those
native effects retain its ownership, graph, receipt and review fences. This module
does not initialize the account-backed source extension. Its explicit
`bindLifecycle()` subscription bridge is described below; account settings loading
and complete settings/button UI initialization remain separate boundaries.

## Explicitly approved native QuickReply startup

An active native runtime, including one with zero JavaScript scripts, can execute
one reviewed startup batch and optionally retain approval for native automatic
events. Review and arm use `/api/v1/tavern-helper/runtime/quick-reply-automation`;
source QuickReply enablement is also required. Starting the runtime, importing
sets, connecting a display and emitting `APP_READY` never arm execution.

The source-derived selector retains global → chat → character occurrence order,
repeated links and labels, hidden replies, legacy defaults and prevention flags.
Approval binds the exact bounded snapshot and selected account/conversation, not
a later label lookup. Revisions and previous-controller IDs fence stale approvals.
Execution is serial; per-reply failures are diagnosed and later replies continue.
Automatic replies never inject the existing draft. Native Slash work shares the
existing command budgets, deferred ownership and cancellation boundaries. Plain
text still requires a real connected display and individual exact-text send consent;
startup authorization alone is not permission to bill a provider.

The native client's conversation has **QuickReply startup controls** after display
connection, with exact literal reply review, an initially unchecked authorization
and explicit stop. Runtime-panel review does not create a display connection.
Lost arm responses require observation/review, not replay. Duplicate activation IDs
are observation only; at most 128 IDs are retained without eviction per runtime
lifetime. Stop, replacement, runtime shutdown or selection change cancels owned
work, but does not undo published variables or separately admitted generations.

Seven optional event approvals are off by default: rendered user/AI, chat-change,
group-member draft, new-chat, before-generation and World Info automation IDs.
The plan includes every exact ordered bucket and WI ID under one bounded digest.
After startup, selected controllers remain `listening`; repeated events execute
the approved frozen occurrences, while duplicate arms remain observation only.
Nested prevention is scoped to the causal asynchronous execution and unwound on
failure. Independent events serialize; nested awaited events do not deadlock.
Automatic handlers retain their source registration position before ordinary
script listeners for all seven families. Later `eventMakeFirst` listeners can
precede them; moving that callback with `eventMakeLast` puts it after them again.
Each emission snapshots listener order before awaiting callbacks. AI `...`
placeholders and before-generation dry runs are skipped. Source pre-wrapper group
suppression also applies to native idle groups: a chat ID, catalog member or
stored speaker does not select a current character. Script event listeners still
receive the event; public option fields cannot impersonate a member phase. Stop also revokes idle
listening owners. Native HTTP event admissions and existing source quiet/group
hooks can invoke these callbacks; this does not synthesize rendered events from
persisted rows or install the upstream QuickReply source-browser subscriptions.
The native client now reports affected rows from its own successful committed
normal/regenerate/continue generation only after a visible rendered DOM commit.
It captures execution/conversation before admission and consumes the publication
ticket before ordered user/AI requests; bound event IDs reject stale targets and
observe duplicates without replay. Initial history, raw mode, page/reload/locale
changes, quiet/failed output and recovery never synthesize these notifications.
Native atomic user/AI publication means the user callback is post-provider,
unlike the upstream pre-provider user-render phase. Complete navigation/new-chat
and streaming producer parity and complete account-backed source settings/button
UI initialization remain separate work; full compatibility flags remain false.

The remaining automatic-trigger gap is producer/lifecycle parity, not absence of
the seven native trigger selectors or the caller-owned source handler. Native
conversation navigation does not change the separately selected runtime or carry
its reviewed QuickReply plan into another chat. Merely fetching history or
creating a chat therefore cannot authorize callbacks against that new target.
Native `/newchat` uses the detached navigation lifecycle and emits character
or group creation events. It does not transfer QuickReply authorization.
Only `delete=true` requests deletion after reload; stale or shared previous
transcripts remain intact. Source-browser navigation needs its own approval.

## Native echo notifications

Native `/echo` presents literal or sanitized text/title and explicit severity through the
connected client, awaiting mounting or requested dismissal before returning the pipe.
`raw` keeps source quote handling. Empty text returns before inspecting options
or requiring a display. Invalid severity mounts a literal warning first, then
the original text as info; both receipts must succeed before returning. Failed,
cancelled or disconnected warning delivery cannot continue to the second toast.
Missing display and browser-only options still reject nonempty text. Notifications
retain bounded capacity, view fencing and no replay. Native timing defaults to
4000 ms initially and 10000 ms after hover. Set both timers to zero for manual
dismissal. Consecutive duplicate suppression can share a visible toast and its
dismissal. A native `onClick` closure retains its Slash scope after the pipe
returns. The message button fires it once; Dismiss and timer expiry do not.
Awaited receipts and retained click actions have a five-minute deadline.
Native `color` sets only the CSS background color. `cssClass` selects reviewed
width, muted text and toast color rules without installing script classes on
host elements. Each is limited to 256 characters.
Opting into HTML applies the fixed native tag-only policy and returns the sanitized message, not full browser markup or styling. The internal
data-only browser fallback still uses diagnostics and cannot inherit native UI
authority.


## Active logit bias conversion

Saved active bias presets now produce real offline-tokenizer maps before native
and source-browser final settings callbacks, including ordinary/named/raw Helper
calls and source raw/quiet generation. The frontend selection and backend model
normalization follow source ordering; explicit numeric arrays preserve Uint32Array
coercion and later entries win. OpenRouter's recognized architecture comes only
from a fresh explicitly checked settings/vault-bound model catalog; otherwise the
source model-name fallback applies. Captured calls retain that choice. Unsupported
provider formats and source initial-map model exclusions remain excluded.

Callbacks own the final validated public map and deletion, before source-ordered
private custom YAML. They cannot change captured connection/key or authorize tools.
Inputs are bounded to 1024 entries/1 MiB text and maps to 65536 unsigned token IDs,
with finite -100..100 bias. Tokenization runs in the bounded prompt worker with
real packaged tiktoken/SentencePiece/model-file assets and SHA-256/provenance pins;
missing/invalid models fail visibly without fallback estimates, runtime downloads
or replay. This adds no local prompt fitting/trimming or full preset flags.

Active preset reads preserve the source's Boolean conversion for `request_thoughts`,
including legacy truthy `show_thoughts` values such as the string `"false"`.
The installed browser getter and managed read/update/replacement paths agree;
round trips do not change provider connections or native-only preset fields.

## Initial attachments and deferred message scrolling

Initial source messages retain working image/audio/video attachments and file-view
controls on their mounted message rows. Formatting, highlighting and macro-save
failures leave the prior display intact and do not start attachment reads for an
unpublished initial page. Show More also waits for macro publication and rechecks
the current page and owner before starting attachment reads. Removing a displayed
row retires its media and controls.
Ordinary and swipe insertion honor `scroll`: enabled scrolling compensates for
attachment height changes after delayed media loading; disabled scrolling does not.
These display operations do not mutate the canonical transcript or grant file,
gallery-mutation or provider permissions.

Source `click_to_edit` now uses the same data-approved message edit control for
body/reasoning text, including nested content. It preserves text-selection and
existing-editor suppression, focuses reasoning drafts on reasoning clicks and
removes its listener at retirement. The typed preference follows explicit saved
values or the source legacy document-style default. Reads do not write settings.
Entering or leaving document mode preserves the previous effective preference
across refresh and restart. Scripts can read it through `power_user.click_to_edit`.
Opening never commits a draft or evaluates edit macros. Unit coverage and the
installed-Helper Chrome message-editor workflows exercise these boundaries.

## Source message editor copy and deletion

The data-approved `browser-v33` editor binds `.mes_edit_copy` and
`.mes_edit_delete` against the preserved source `script.js` handlers. Copy confirms
and inserts a complete clone with the raw trimmed-or-untrimmed draft and a new
numeric timestamp, preserving opaque/swipe fields without running the edit
pipeline. Delete supports source confirmation preferences, whole-message deletion
with preceding system tool rows, and the final assistant's selected-swipe branch.
It restores surviving swipe timing/extra and awaits source deletion/swipe hooks.
Both use existing revision/owner-fenced `chat.save`, stop after real publication
and retain failed drafts without replay. Managed whole-message deletion awaits
the durable save after its hook rather than leaving the source debounce pending.
Data-approved scripts read `power_user.confirm_message_delete` and `power_user.trim_spaces`
from the same refreshed settings as the editor. Reasoning-only hosts retain their
own trim setting; a failed editor read never falls back to an older value.
Complete editor lifecycle parity remains outside this contract.
Source `deleteMessage` and `deleteSwipe` exports share the same lifecycle without
opening editor UI. Explicit non-current swipe deletion preserves visible fields
and adjusts only the selected index; unmounted swipe targets are supported.
Whole-message deletion retains the source displayed-row requirement and exposes
the `deleteToolCalls:false` option. A different active editor must be closed first;
an uncertain write blocks further deletion calls in that realm.

`browser-v45` binds the approved counter's swipe history, literal expand/copy,
token/date metadata, confirmed deletion and existing-alternative jump on the last
eligible message. Historical selected alternatives cannot be deleted from this
dialog. Selection synchronizes outgoing raw text/timing/extra, restores the chosen
swipe, awaits `MESSAGE_SWIPED` then saves without taint or generation. Cancellation
and selecting the current swipe are read-only. All awaited work is owner-fenced;
uncertain writes block replay, and publication retires the realm for review.
Branch creation remains explicitly unavailable pending its managed creation,
navigation and itemized-prompt lifecycle; this is not complete swipe-picker parity.
History projects the current live text outside pristine greetings and current
timing/extra metadata without modifying the inspected snapshot. Legacy ST dates
use source timestamp parsing. Malformed swipe slots are normalized in a saved
selection only, not by inspection or cancellation.

`browser-v46` provides the source `scripts/swipe-picker.js` module's three exports:
read-only history/jump eligibility queries and idempotent delegated-control
initialization. The import propagates required chat/settings startup snapshots and
`data` approval. Historical inspection is separate from current-tail jump
eligibility; generation, active editors and retired realms cannot gain jump
authority through the module. This does not add the unavailable Branch lifecycle.

`browser-v47` matches source mobile counter long-press timing (500 ms), movement/end/
cancel cancellation and synthetic-click suppression. Repeated initialization and
realm exit clear delegated touch handlers and pending timers. Snapshot/row/generation
fences apply again at hold completion; desktop and keyboard activation remain.

## Source reasoning editors

`browser-v34` binds data-approved raw reasoning edit/save/cancel/add and
confirmed deletion against preserved `scripts/reasoning.js`. Manual Save
expands macros before edit regex and retains whitespace; prior truthy types
become `edited`, otherwise `manual`. Reasoning-only writes preserve visible
text, swipes and metadata without taint. Delete retains display overrides and
opaque extra fields while clearing reasoning/type/duration. Auto-save uses raw
edit regex without macros and the shared debounce; cancelling does not undo
already-applied automatic values. Add opens absent/hidden reasoning and awaits
the unchanged source save.

Same-row main/reasoning drafts share one owner and one serialized Save instead
of reproducing asynchronous cross-editor clicks. Main Cancel closes both;
reasoning Cancel retains the main draft. Other rows and structural mutations
require reasoning to finish/cancel. Main hooks precede persistence; reasoning
redraw and its edited/deleted event follow only a verified unchanged receipt.
Actual publication retires the realm even with live-chat approval, so no stale
post-save event runs; fresh review renders saved state. Failures retain copyable
drafts and never replay. Row/container/snapshot/generation/owner fences remain.
This adds no native DOM endpoint or complete editor compatibility claim.

`browser-v35` adds source `closeMessageEditor` modes and editor Escape.
Message/all cancellation closes both same-row drafts; reasoning cancellation
retains main text. Escape cancels with auto-save off; with it on, a main editor
finishes through the shared save, while standalone reasoning closes with its
already-applied values and pending debounce intact. Composition, prevented
events and open source popups are ignored. Accepted Escape focuses the script
composer; busy/failed/stale owners remain copyable without dismissal or replay.
Teardown removes the handler; old approvals cannot gain this behavior.

`browser-v36` adds the separately data/files-approved source composer text picker,
textarea paste, composer drop, selection metadata and remove/reset controls.
Selection is serialized and locally UTF-8-validated without upload; reset, chat
changes, clear and teardown discard late reads, and generation locks selection.
Earlier browser approvals require fresh review. Actual installed-package headed
Chrome coverage exercises the picker, paste/drop/reset and chat-change read fence
before two group members receive the same attached text. Media in the current
picker is for manual sends only.

`browser-v37` adds the caller-owned QuickReply `ButtonUi` bar/popout module.
Reviewed scripts must provide its settings and visible links; the adapter does
not read QuickReply account configuration or grant send authority. It mounts a
bar only into the owning document's `#send_form`; popout drag saves use the
`qr--popout` geometry key and the existing revision/owner fences. Data approval
is required, and earlier browser plans need fresh review. The native client renders a revision-checked QuickReply button row in its selected conversation and refreshes it when the matching runtime becomes active or stops. Replies execute only through the active native runtime and connected display. This does not install the upstream browser ButtonUi/popout or movable window; source `ButtonUi` still requires caller-supplied settings and visible links.
The popout uses visible native buttons rather than depending on upstream icon
fonts for hit targets. Saved numeric coordinates restore as pixels; CSS-valued
coordinates keep their units.
`browser-v38` adds desktop moving-UI resizing at the popout's bottom-right grip,
bounded to the viewport. Resize emits source `resizeUI` and persists width/height
through the same revision-bound geometry write. Hide/refresh removes active
gesture listeners and observers; mobile, disabled moving UI and missing geometry
authority do not enable resizing. Earlier approvals require fresh review.
`browser-v69` fences ButtonUi rendering and mode controls to the original document,
root, parent and active approved owner. Pagehide/freeze removes views and active
gestures. Replaced owners reject rendering; stale retained controls cannot switch
or save settings after hide/refresh. Caller-rendered reply handlers remain caller
code, not a native execution or send grant.
`browser-v70` shares that owner lifetime with ContextMenu/SubMenu and their menu
items. Hidden retained nodes cannot execute or expand; retirement removes active
menus, blocks cached or new render/show calls and discards deferred placement.
Normal hide/reopen remains supported. Direct caller callback invocation is caller
code, not a native UI or execution grant.

`browser-v71` adds owner-bound `getOneCharacter(avatar)` over the existing native
catalog. An exact data-authorized read refreshes only the named slot, retaining
the read-only source array identity and frozen old row objects. Names use source
DOMPurify; native selected-chat/no-chat binding is retained. Macro card reads
observe a private catalog revision, avoiding repeated full copies when unchanged;
selected scoped regex updates retain existing grants. No card write, transcript
change, redraw or navigation occurs. Unknown/new avatars and catalog order or
membership changes require reload; changed approved code or rendered plans still
require fresh review. `browser-v211` adds approved-browser `/script.js:getCharacters()`:
it re-reads the complete bounded catalog and attached group membership, installs
an immutable replacement snapshot, preserves selected avatar/chat identity across
catalog reorder, and refreshes selected scoped regex data. Missing active cards,
changed owners and malformed receipts fail without replacing the prior view.
This does not implement source menu rendering or conversation navigation. It is
distinct from the native Helper `getCharacters()` described below, which re-reads
native character/group snapshots without menu rendering or chat navigation.

`browser-v212` adds approved-browser Office conversion and
`utils.extractTextFromOffice(blob)` for OOXML (DOCX, XLSX, PPTX) and
OpenDocument (ODT, ODS, ODP) files through the source server-plugin bridge.
The browser probes `POST /api/plugins/office/probe` and posts the bounded
source base64 data URL `{data}` payload to `POST /api/plugins/office/parse`
through the loaded in-process plugin; response text receives the source `postProcessText(false)`
rules. Probe failure rejects before parse; built-in conversion takes precedence
over registered converters; failed or cancelled conversion never uploads raw
input. Input and converted UTF-8 text are bounded to 4 MiB. Earlier browser
approvals require fresh review.

`browser-v39` adds the explicit native bridge extension
`new AutoExecuteHandler(callerSettings).bindLifecycle()`. It returns
`{ ready: Promise<void>, dispose() }`; repeated binding on the same handler is
idempotent, and a disposed handler needs a new instance to bind again. Browser
data approval and an initialized source chat context are required. Startup
executes once before queued events. Source user/AI rendered, chat-change,
group-member draft, new-chat, World Info activation and after-commands events
select the caller's live replies in global/chat/character order. AI `...`
placeholders, dry-run and the pre-wrapper group before-generation event are
skipped. User/AI listeners run first, as in the source extension.

Startup queues are bounded to 128 events; an event flow is bounded to 32 nested
events and 4096 reply occurrences. Explicit disposal, pagehide or freeze removes
subscriptions and queued work and prevents subsequent occurrences. Already
running caller code is not rolled back or represented as cancelled. The bridge
does not load account settings, refresh caller scope links on chat change, grant
native composer/send authority or replace full QuickReply UI initialization.
Earlier browser approvals need fresh review.

`browser-v40` adds caller-owned QuickReply `ContextMenu`, `MenuItem`, `MenuHeader`
and `SubMenu` virtual modules under `/scripts/extensions/quick-reply/src/ui/ctx/`.
Menu construction preserves source context-set ordering, own-set hidden/icon
filtering, chained messages, parent-label substitution and set-cycle exclusion.
Execution clones the caller's reply with its prototype before calling the
caller-provided set executor; it neither mutates the stored reply nor grants
sends. Trees are bounded to 32 levels and 4096 nodes. Menus use literal
labels without requiring upstream CSS/icon fonts, fit within the viewport and
retire on outside click, Escape, pagehide and freeze. Native submenu toggle
corrects the upstream reversed open/close branch; hiding resets descendant menus.
Earlier browser plans require fresh review. Account settings initialization and
the complete source settings/editor UI remain separate contracts.

`browser-v41` restores source offline early return for ordinary, quiet and group
`Generate`: after awaited after-commands listeners, the owning browser observes
its current `online_status`. Disconnected work returns `undefined` before input
handoff, attachments, prompt assembly, provider consent and admission. Dry-runs
ignore the connection status. Nested group turns recheck after their own hooks;
disconnected members do not consume input or dispatch. Earlier group commits are
retained. This observation grants no dispatch authority and does not alter native
HTTP generation. The private `sourceConnection` callback accepts one boolean and
never grants macro persistence authority; repeated acknowledgements are receipts,
not new observations. Earlier browser plans require fresh review.

`browser-v55` connects all five source managers'
`PresetManager.savePreset(name,preset,{skipUpdate:true})` calls to owner-bound
named-file persistence. Supplied public JSON replaces the inspected file; stored
private leaves remain native. Nullish input uses the source active serializer,
including OpenAI's empty object. File and active revisions fence publication;
null file revision asserts creation, which inherits no secrets. Active settings
are untouched even for the selected name. Publication consumes the browser realm
and requires fresh review before changed scripts can execute; unknown outcomes
never authorize replay. This replaces the former Helper-only save.

`browser-v56` adds four advanced managers' default save-and-select in one
revision-bound `presets.source.save` operation. Context/instruct bind both
same-name file and active revisions; sysprompt/reasoning bind their own. All are
checked before saving; the newly saved file is selected through native template
rules, including same-name reload, explicit Instruct mode and reasoning's
delimiter-only update. File publication followed by activation failure is an
unknown outcome, retains the saved file and never authorizes replay. Success
retires the old realm instead of fabricating source UI/list/events.

`browser-v57` adds OpenAI default save-and-select through the existing managed
preset invocation and filtered BEFORE callback lifecycle. The inspected file
and active revisions fence saving; the saved file revision and original active
revision remain bound across awaited preparation. Callback edits affect active
settings, not the saved public source JSON. Connection consent and source-plan
checks remain enforced. A post-publication failure retains the file, reports
unknown and retires the realm without replay or executing incoming scripts.
Active-memory store saves and the complete source settings panel lifecycle remain
unbound.

`browser-v58` binds the source Instruct embedded-system-prompt confirmation.
Yes saves/selects `[Migrated] <name>` before saving instruct; No discards the
embedded field without changing the active sysprompt. This ordering also applies
with `skipUpdate:true`, which skips only instruct selection. One revision-bound
`presets.source.save` carries the explicit `systemPromptMigration` decision and,
for Yes, the inspected migrated sysprompt file/active revisions. All affected
revisions and public data are preflighted. Partial publication is unknown,
retained and never replayable; raw embedded prompts cannot bypass confirmation
by omitting the decision. The old realm retires before source continuation.

`browser-v59` binds the source manager's `updatePreset(options)` and
`savePresetAs()` to the same revision-bound save lifecycle. Update uses the
selected name and current-settings serializer, preserving `skipUpdate`. Save As
uses the actual source input popup and selected-name default; cancellation or
empty input writes nothing. Confirmation saves current settings under the
entered name, rather than copying a named file. Staged BEFORE callbacks and
late confirmation after realm revocation cannot publish. Default saves retain
the existing activation, partial-failure and fresh-review boundaries.

`browser-v60` binds the five source `PresetManager.deletePreset(name?)` managers.
Explicit names remove the file/option without loading fallback settings; implicit
deletion selects the first remaining option before removal, or leaves settings
unchanged if none remains. OpenAI follows JavaScript object-key enumeration;
advanced templates retain inspected array order and bound context/instruct checks.
Complete catalog, target and active revisions fence publication. Advanced deletes
use `presets.source.delete`; OpenAI uses the managed `delete-source` preset action
and filtered BEFORE lifecycle. Per-account built-in visibility prevents deleting
shared defaults or revealing a shadowed template. Successful and uncertain writes
retire the old realm without replay; missing targets reject. Replacement scripts
and source after-change UI remain outside that retired realm.

`browser-v61` binds `PresetManager.renamePreset(newName)` for all five managers.
Source order is save current settings → select replacement → delete old selected
file/option, not Helper rename or an old-file copy. Occupied targets overwrite
against their inspected revision, retaining only the destination's private leaves.
Case/accent-equivalent names reject with the source normalization. Advanced
`presets.source.rename` and managed OpenAI `rename-source` bind the full catalog,
old/replacement/active revisions and applicable context/instruct pairing. OpenAI
BEFORE sees the saved replacement; admitted callback saves update final revision
checks. Implicit Instruct rename preserves embedded system prompts without the
explicit-save migration popup. Success or partial publication retires the old
realm, preserves uncertain files/settings and never authorizes replay.

`browser-v62` binds source `PresetManager.updateList(name,preset):void` across all
five managers. The local option/selection changes synchronously, preserving
OpenAI numeric slots; active settings publish through the native lifecycle.
Named files are unchanged or remain absent. Advanced `presets.source.update-list`
and OpenAI managed `update-list-source` bind the exact inspected catalog, nullable
target revision, active revision and applicable paired selections. A 128-row
catalog can stage one new transient local row. Filtered OpenAI BEFORE retains
the incoming object across admitted explicit callback saves; those saves alone
can create named files. The detached OpenAI preset view handed to BEFORE and
returned by the list update is migrated once, so legacy image/video keys in a
stored preset cannot re-enter live settings through callback overrides.
Pending writes are excluded, async failures are observed
and sanitized, and settings/partial effects require fresh review without replay.
This does not claim full PresetManager or JS-Slash-Runner compatibility.

`browser-v43` adds the optional source Helper audio bridge, off by default and
requiring explicit `audio` and `data` approval. Startup `audio.snapshot` observes
settings, the selected-chat playlist and logical state without playback. Settings
saves carry their inspected revision; playlist saves bind the selected character
or group chat/transcript revisions and return `requiresReview:true`, retiring the
realm. `audio.command` accepts play/select/load/pause/resume/seek on bgm/ambient and waits for the
separately connected matching native player's real acknowledgement. Source
`audioSelect` matches only by URL, preserving same-title entries; `playAudio`
retains source title-or-URL replacement and synchronously fills the caller's
track title before dispatch. A later rejected receipt does not undo that caller
mutation. Invalid source `audioMode` values are no-ops without a settings write. A play
command may include source `audioImport`'s ordered `importTracks`; the bridge
filters duplicate/current-playlist URLs, appends every remaining track in one
revision-checked metadata write and dispatches the first new track. An import
with no new URLs does not dispatch. A play that adds or replaces playlist
metadata has the same review boundary. Durable duplicate request IDs and player
receipts only observe prior outcomes, never replay. This does not grant provider
audio, clipboard or persistent browser storage.

Browser settings setters share one ordered queue across channels, master settings
and `audioMode`, carrying forward each successful receipt revision even if a
player reply replaces the local snapshot. Source `setAudioSettings` ignores
unknown/undefined fields and skips empty patches. Failed/uncertain writes fence
queued settings until a fresh realm; no conflict refresh or automatic replay is
performed.
The native Helper setter also ignores empty, unknown-only and undefined-only
channel patches without materializing defaults, changing the saved settings
revision or publishing a new device configuration. Native management edits keep
their separate inspected-revision contract.
Late player/snapshot observations cannot roll back newer acknowledged settings;
retired realms reject the reply before publishing any local snapshot.

`getCurrentAudio` remains synchronous and detached. Reading it activates a
single-flight, at-most-once-per-second read-only telemetry observation window;
after five seconds without another read, observation stops. Progress, natural
completion and automatic track changes become visible without issuing another
playback command. Background observations update playback only, never inspected
settings/playlist revisions. A command or explicit snapshot started after an
observation fences that observation's reply. Failed observation stops polling
and the getter reports the failure instead of silently returning stale playback;
a later getter can request another read, never replay a command. Pagehide,
freeze and disposal stop timers and discard late replies.

Worldbook projection treats a missing or disabled native `useProbability` switch
as source probability 100, regardless of the inactive stored probability value.
An identity update cannot turn such an unconditional entry into a probability-0
entry; explicitly enabled probability 0 remains 0.

Successful native `replaceTavernRegexes` and `updateTavernRegexesWith` writes
coalesce for one second before emitting source `CHAT_CHANGED` with the current
chat ID. A connected display first redraws the latest page with existing
regex grants. Confirmed mounted rows receive rendered callbacks before
chat-change listeners and admitted automation. Detached scripts receive
only the chat change. No character or preset regex authority is granted.
Failed/no-op publications do not schedule an event, and realm cleanup cancels
the deferred notification.

Native and data-approved browser `/api` and `/model` query saved selectors
without connecting. Source aliases and the OpenRouter website selector are
preserved. The browser needs fresh `browser-v129` approval. Native HTTP can
approve one exact, revision-bound saved Chat Completion selector change via
`connectionApproval`. No browser or script self-approval, provider connection,
option discovery or fuzzy model matching is implied.
Native `/wi-get-timed-effect` and `/wi-set-timed-effect` use chat-local sticky
and cooldown state in character and group chats. System messages do not count.
Delay remains a scan condition, not a manually selectable timer.

Native `/stop-strings` and `/start-reply-with` read and persist the account's
generation preferences. Forced clearing differs from an empty query. Neither
command grants browser writes or modifies a generation already admitted.

Native `/api-url` (`/server`) handles only the fixed public Z.AI, MiniMax,
SiliconFlow and Pollinations selectors. Saving requires `connect=false` and
approval of the exact source and option. URLs, Vertex regions, automatic
connections and isolated browser calls remain unavailable.
Native `SillyTavern.getContext()` exposes live `mainApi` and
`getChatCompletionModel(settings?)` without exposing provider settings. Context
model lookup includes Azure and maps the OpenRouter website sentinel to null.
Native `extractMessageFromData` reads script-supplied backend response shapes
only. Managed dispatch and Helper generation keep their own decoding rules.
Native context chat and group IDs, character index, user and speaker names,
`getCurrentChatId()`, `eventSource` and `eventTypes` share live selection and
listener ownership with the script. Navigation does not restart listeners.
`event_types` aliases `eventTypes`. Direct listeners receive raw arguments;
Helper message-ID conversion and listener cleanup remain separate.
`getCharacterSource` resolves import provenance by selection or catalog index.
`getThumbnailUrl` returns a source avatar identifier, not the browser sandbox's
approved image data. Native scripts also have `uuidv4` and `humanizedDateTime`.

Native `/delchat` selects the newest remaining character chat or last
remaining group attachment, creating a chat if needed. Unlike the menu
handler, it waits for a successful reload before deleting the original
and emitting the corresponding deletion event. It does not time out to a
successful pipe or prompt for confirmation.

Native `/closechat` requires an idle detached global or preset script. It
retires character scripts and clears the runtime selection, not the saved
chat. Unlike a menu click it awaits `CHAT_CHANGED(undefined)`.

Native `/rename-char` moves an idle detached character from a global or preset
script. It rebinds Helper enablement and rotates character owners before the
rename notification, unlike the SPA's intermediate old selection. Group
avatar updates and optional personal history changes await past-chat hooks.
Neither mode moves sprite folders or prompts for a new name.

Native `/renamechat` moves a detached idle transcript, updates its owner,
reloads and emits `CHAT_RENAMED`. Conflicts are command errors rather than
popups. Shared group filenames cannot be renamed or reused.

Native `/go` and `/char` match characters before groups. Group switches
retire character scripts and require an attached active chat. Only repeat
character selections reload. No browser menu or account startup preference
is changed.

Native `/random` matches assigned tags by exact name, prefix, then substring
and draws only existing characters. A repeat draw reloads. Unlike the SPA,
an empty result does not deselect the group or show a toast.
For a runtime bound only to the selected character, `/go`, `/char` and
`/random` open its saved chat or create the greeting without switching owners.

Native script `replaceCharacter` and existing-card `createOrReplaceCharacter`
support immediate, one-second debounced (default) and no greeting render.
`updateCharacterWith` shares the script's debounce across cards. Saving
another card in debounced mode cancels the pending greeting without changing
the current chat. Only the current untainted empty
or single-assistant chat is eligible. Headless saves before notifying
listeners and awaits a connected display before the rendered event; it
does not rebuild upstream sidebars or execute scripts supplied by an edit.

Native scripts can use the managed context directly on `SillyTavern`, as
in JS-Slash-Runner's iframe predefinition. Direct and `getContext()` reads
share live selection, the same command owner and Helper `writeExtensionField`.
Use `SillyTavern.constants.unset` or `ctx.constants.unset` for deletion.
Native `writeExtensionFieldBulk` targets explicit avatars or the managed catalog,
checks optional stored-card paths and returns per-card outcomes. Both writers
support recursive object merges and `__@@UNSET@@__` deletion. Native nested paths
edit objects, not array indexes. This does not grant browser bulk editing.
Native context `updateChatMetadata` shallowly merges or resets the draft root
without saving. `deactivateSendButtons` and `activateSendButtons` queue the
script's connected send/swipe lock and release without changing generation.

`chat` and `chatMetadata` share a per-script draft. Native context
`saveChat`, `saveChatConditional` and `saveMetadata` commit the complete draft
under its selection and revision. Chat and metadata debounces are separate
one-second timers. Staged greetings and redacted transcripts are read-only.
The JSON draft is not shared between scripts or with Helper message reads before
publication. The source `ctx.symbols.ignore` flag is an exception: it is shared
transiently between scripts for the same stored message, never serialized by
chat saves. Truthy flags suppress provider history, retaining source indexes and
macro history. Ordinary generation retains World Info scan inputs; Helper
raw/named uses converted visible history for scanning and filters ignored rows
before `max_chat_history`, as in the source. False/deletion restores history; chat
reload, navigation, runtime replacement and stale message identities clear marks.
Browser source snapshots expose the same symbol without permitting arbitrary
snapshot edits. Prepared source raw messages and explicit history replacements
are unaffected. `characters` and `groups` remain detached copies. Active chat
pointers reflect the native selection. No catalog mutation or group navigation
is implied by editing these copies.
Native World Info context calls use fresh managed names and raw book drafts,
not the Helper entry-array projection. Saving an existing file requires its
loaded draft. Immediate and one-second debounced saves emit `worldinfo_updated`
after publication. Helper Worldbook replacement/update APIs also accept the
source `{ render: 'immediate' | 'debounced' }` option and request the connected
native World Info editor refresh after publication. Legacy Lorebook entry writes
request the source's debounced refresh after publication. Pending saves are script-owned;
there is no native editor DOM.
Native `convertCharacterBook` retains original card data. `getWorldInfoPrompt`
scans caller-ordered text and optional global fields against the active books.
It returns source partitions without chat assembly. Dry runs retain scan hooks
but skip final activation and scanner writes. A live scan rechecks script, chat
and variable ownership before publishing effects.
The native catalog loads full cards. Awaiting `unshallowCharacter` or
`unshallowGroupMembers` checks the requested records, skipping missing members.
Group hydration matches strings exactly and numbers to the first numerically
equal catalog ID without selecting that group.
Native `getContext().renameChat(oldFileName, newName)` and its direct
`SillyTavern.renameChat` alias reuse guarded native chat renaming. They can
rename another owned/attached chat without selecting it, preserve unrelated
saved pointers and reload the current conversation before `CHAT_RENAMED`.
The existing shared-file, revision, generation and detached-navigation fences
remain in force. No browser grant or upstream static route is added.
The approved source browser also exposes `/script.js:renameChat` and the context
alias through durable `chats.rename` invocations. Filenames are data, never Slash
code. Renaming another chat preserves the reviewed selection; any successful
publication retires the realm before further execution and requires a fresh review.
Browser rename events and continuation are not run in the retiring document.
`browser-v204` requires fresh exact-code approval.
Native `getCharacterCardFields` resolves the active or indexed card and chat
overrides in the current macro context. Greetings are evaluated eagerly, with
the same variable publication rules as native macro substitution.
Live script macro registrations follow the frame into nested fields without
exporting callbacks to prompt workers or inheriting per-call overrides.
Native Helper `getOneCharacter` checks the requested avatar only. Native Helper
`getCharacters()` re-reads characters and groups without menu rendering or chat
navigation. Removing the active card causes a conflict instead of a page reload.
Native `getPresetManager('openai')` exposes the raw selector, detached public
lists and named/default reads, awaitable selection, saves and deletion. Omit
the name on deletion for fallback activation. The generic OpenAI serializer
returns an empty object; pass explicit save data. No selector DOM is exposed.
Native context, instruct, sysprompt and reasoning managers use names as
option values and serialize their own current settings. They support cross-API
reads, selection, saves, extension fields, rename, deletion and temporary lists.
Binding checks both template revisions. An embedded Instruct system prompt
requires a separate native display decision; dismissal cancels the save.
`savePresetAs()` uses the connected native input dialog. Cancellation, empty
input and stale confirmations do not publish. Confirmation saves the empty
OpenAI serializer, selects it and awaits the success notification.
Native `updateList` stages a detached option for the calling manager and runs
the revision-checked selection lifecycle asynchronously. The temporary view
is not file authority. Unsaved names have no Helper preset scope; explicit
callback saves are separate writes. Inspect diagnostics on failure.
Implicit file edits require a saved selection, never a fallback option.
Manager `writePresetExtensionField` updates named and selected active data
independently. `renamePreset` uses the empty OpenAI serializer before selection
and removal, unlike the Helper preset copy API. Inspect partial publications.
Native `selectCharacterById` checks the same card without reloading. Global
and preset scripts may switch an idle detached runtime to another character's
saved or newly greeted chat. Index and card revision are rechecked before
publication. Only approved character scripts start. No edit menu is opened.
Detached `openCharacterChat` and `openGroupChat` stay within the selected
character or group. They save the chat pointer and await reload; character
targets must exist and group targets must be attached. A separate event
cannot use a suspended Slash pipeline's permission to change chats.
An idle chat switch keeps script functions live but releases conversation-scoped
injections. Pending model queries and generation callbacks block navigation.
Native `setExtensionPrompt`, `extensionPrompts` and `injectPrompts` share one
conversation registry and asynchronous predicates. Replace or delete complete entries; reads
are copies, not mutable UI objects. Injection IDs are nonempty, at most 128 characters and
contain no control characters; registration and removal each accept at most 128 IDs per call.
Switching conversations clears the registry.
Native `timestampToMoment` and `window.moment` use script-local objects and locales.
The admitted time zone does not override Moment's server-local clock.
`tags` and `tagMap` expose detached account definitions and assignments.
Use Slash for mutations. No live tag editor or active folder selection is implied.
Script-provided locale data supports `addLocaleData`, `translate` and tagged
`t` for the current activation, without loading the upstream UI dictionary.
Native `isMobile()` and automatic `shouldSendOnEnter()` require explicit device
facts. `getCurrentLocale()` reads the lower-case admitted locale, not the server locale.
Native `onlineStatus` and Chat Completion `getTokenizerModel()` observe existing
provider checks only. OpenRouter architecture hints require the current account,
matching configuration and unexpired successful check.
The native `chatCompletionSettings` and `powerUserSettings` properties return
allowlisted public snapshots, not writable bindings to stored configuration.
Native `extensionSettings` projects public variables, global regexes and grants,
disabled extension IDs, note scanning, Quick Reply combination and the calling
global script's public data. It does not expose the full account registry.
Native `getExtensionManifest` uses the source name matching of `/extension-exists`,
not Helper's suffix match. Its detached public metadata includes disabled entries,
not backend package fields. It never loads code or changes activation.
`SillyTavern.maxContext` reads the general slider, whereas `{{maxContext}}`,
`{{maxResponse}}` and `{{maxPrompt}}` use the active backend limits. NovelAI
model caps exclude online subscription-specific reductions.
Direct deletion confirmations and reloads follow the invoking Slash command's
cancellation without disposing the script's shared display.

Native `getContext().getTokenCountAsync` uses the same offline Chat Completion
counting as `/tokens`, including the saved-padding estimate when requested.
The source `tokenizers` IDs are available independently of backend support.
Native synchronous `getTokenCount` uses those Chat Completion rules, while
`getTextTokens` returns offline IDs and non-enumerable chunks without message
overhead. Remote and NerdStash encoders remain unavailable. These operations
do not enable provider calls or change the browser extension runtime.

Native `/flat` (`/default`), `/bubble` (`/bubbles`) and `/single` (`/story`)
save the account layout without changing click editing. They return an empty
pipe and do not send DOM events to another client. Approved browser commands
still require the displayed snapshot revision.

Native source Slash calls now use the same bounded parser/executor and native command registry as `triggerSlash`, with per-script command registration and source-style options/positional arguments. Parser errors remain explicit native results instead of browser toast presentation. HTTP `connectionApproval` is rejected, and browser autocomplete/debug presentation remains unavailable.
Native source controllers preserve a single abort notification and the original
quiet result across pre-abort, progress cancellation and deferred work. Legacy
null parser flags are supported without relaxing HTTP validation.
Native `substituteParams` (options or positional) and `substituteParamsExtended`
share the Helper macro engines and variable effects. During fresh group Persona
hooks, history macros and message ranges see the same pending rows as Helper
reads. Variable macros update the pending maps for subsequent hooks and
greetings, not the transcript on disk during the callback.
`registerMacro` and `unregisterMacro` bind names to live script owners for
native context, Helper and Slash substitution, independently of regex-based
`registerMacroLike`. Prompt workers do not execute these callbacks.
The experimental engine also accepts script-owned `macros.register` definitions
and aliases. Built-in metadata is readable without exporting handlers or the
process registry. The legacy engine ignores modern definitions.
With the new engine, named registrations appear in the same case-insensitive
registry as modern definitions. Both removal APIs enforce script ownership.
Nested arguments honor `delayArgResolution` before evaluating any variable
effects. The script may resolve selected branches only during the handler.
Modern lookups see changes made by earlier calls in the same text without
exposing registered callbacks in per-call dynamic options.
The native macro registry resolves primary names and filters visible or all
aliases after merging script overrides with built-ins.
Native `ctx.variables.local` and `ctx.variables.global` share these scopes
and pending greeting values. Their seven synchronous operations support
indexed JSON, numeric coercion and array addition. Temporary locals stay
in the active temporary chat, not the previous transcript.

Native `ctx.accountStorage` supports string reads, writes, removal and detached
snapshots across chats. Only the account's `TavernHelper:` keys participate;
host approvals and browser migration are excluded. Writes save immediately
rather than using the upstream settings debounce.

## Native error wrappers

`TavernHelper.errorCatched` and the iframe-bound global `errorCatched` preserve
the original thrown value or rejection. Both record diagnostics; only the bound
wrapper adds a script log and prefixes the title with the iframe name. The
connected display gets literal text and script-local frames instead of browser
HTML or a server stack. Notification failure cannot replace the exception.

## Remaining closure checklist

This subsection records the audited status of every currently open row against
the pinned JS-Slash-Runner 4.12.2 package and the current adapter files.
A row is `implemented` only with the listed test evidence; `explicit-unsupported`
names the exact source absence or security boundary.

| Row | Pinned source symbol(s) | Adapter file(s) | Status | Evidence |
| --- | --- | --- | --- | --- |
| Media caption editing | `src/function/chat_message.ts`, `displayed_message.ts`, `dist/index.js`: no caption API; only host `.mes_img_caption` control | `extension-runtime/media.ts` (`bindImageCaption`), `extension-runtime/script.ts` (`drawMedia` `caption` navigation, `createMedia` `setMediaCaption` passthrough), `extension-host.ts` (`setMediaCaption`), `tavern-helper-browser-slash.ts` (`media.caption`), `tavern-helper-chat-api.ts` (`publishNativeBrowserMediaCaption`), `tavern-helper-browser-slash-bootstrap.ts` (`setMediaCaption`) | implemented (data-approved local title write; `browser-v213`) | unit/HTTP: `tests/client-extension-media.test.js` caption controls; `tests/headless-tavern-helper-browser-slash-bootstrap.test.js` source image caption transport; `tests/api-v1-tavern-helper-browser.test.js` `media.caption` cases. Real Chrome + installed package (`JS_SLASH_RUNNER_DIR=data/default-user/extensions/JS-Slash-Runner`, headless Chrome on Windows): `tests/client-browser.test.js` "persists actual source image caption editing once per fresh browser review" exercises the `.mes_img_caption` button, popup input, `media.caption` receipt (`requiresReview:true`), realm stop and fresh approval rendering the saved title |
| Provider captioning / SD image generation | no callable symbol in pinned `src/**` or `dist/index.js` | none | explicit-unsupported (no source API; no provider path invented) | no `media.generate` bridge operation; ledger notes below |
| Source `PromptManager` / preset selectors | `src/function/preset.ts` (`PromptManager`, `PresetManager`, `updateOriginalPresetData`), `src/function/builtin.ts`; no pinned `PromptManager.js`/`preset-manager` source | `extension-runtime/presets.ts`, `extension-runtime/openai.ts`, `tavern-helper-browser-presets.ts`, `prompt-editor.ts` (`applyPromptManagerOperations`), `prompt-manager.ts` (`editPromptManager`), `presets.ts` (`editPresetPrompts`) | partially implemented: server-owned revision-checked edit/add/remove/reorder/toggle prompt operations on the active document (`POST /prompt-manager/operations`) and on the active `in_use`/named Chat Completion preset (`POST /presets/chat-completion/{name}/prompts`) through the existing write paths. Browser DOM editable Prompt Manager editor, remaining source selector UI and the pinned upstream extension settings/QuickReply DOM init have no callable source module in this checkout (source `PromptManager.js`/`preset-manager` absent; only host call sites); the read-only Prompt Manager refresh and source preset selector projection remain as recorded | `tests/api-v1-prompt-manager.test.js` (operations); `tests/api-v1-active-preset.test.js` (preset prompt editor operations); `tests/client-extension-openai.test.js`, `tests/client-extension-presets.test.js`, `tests/headless-tavern-helper-browser-presets.test.js` (read/refresh/selector) |
| Source `ToolManager` lifecycle | `compat-source/upstream/scripts/openai.js` call sites (`registerFunctionTool`, `invokeFunctionTools`, `RECURSE_LIMIT`, `showToolCallError`); the pinned `tool-calling.js` implementation is absent | `tavern-helper-function-tools.ts` (`setRecurseLimit`/`resetRecurseLimit`, per-owner override), `extension-host.ts` (`ToolManager` setter, `functionToolErrorRecord`), `tavern-helper-native-tools.ts` (`ToolManager` setter, `toolErrorText`) | implemented on both facades: every symbol named by pinned call sites exists; `RECURSE_LIMIT` assignment is validated process-local state reset with the owner; plain `{cause,name,message}` and string errors render without dropping name/message. Source raw/quiet tool registration stays explicit-unsupported (no source-defined lease path; `source-function-tools.ts` excludes quiet/continue/impersonate), so `features.toolCalling` remains false | `tests/client-extension-function-tools.test.js` (setter validation/owner reset, plain error records), `tests/headless-tavern-helper-native-tools.test.js` (source capability matrix incl. 25 sources, native setter, plain error records), `tests/headless-tavern-helper-function-tools.test.js` |
| Source send/live DOM streaming | `src/function/generate/generate.ts`, `src/slash_command/*` | `extension-runtime/script.ts`, `extension-websocket-contract.ts`, `tavern-helper-browser.ts` | open | native `/trigger` and managed browser sends retain durable admission |
| Remaining provider/group boundaries | `src/function/generate/*` | `provider.ts`, `group-management.ts`, `tavern-helper-browser-generation.ts` | open where ledger rows name provider/group gaps | keep capability flags unchanged |

## Remaining contract gaps

### `extension-websocket` typed IPC foundation (`ipc-v1`)

`src/headless/extension-websocket-contract.ts` now defines the versioned operation catalog and bounded request/receipt schemas for the four currently server-initiated client operations: `initAuthorsNote`, `printMessages`, `reloadCurrentChat`, and `setSendButtonsEnabled`. Requests bind operation ID, monotonic operation sequence, owner, execution, surface epoch, grant revision and selected conversation; receipts bind the same identity and expose only `applied`, `rejected`, `stale`, `cancelled` or `unknown` terminal states. Payloads and observations are bounded; accepted observations are frozen; duplicate or stale receipts are rejected without replay. `src/headless/extension-websocket.ts` uses a 16-request pending bound, ten-second deadlines, connection cleanup and typed receipt validation. `client/components/extension-ui-host.tsx` returns the typed receipts. Focused proof: `tests/api-v1-extension-websocket-contract.test.js` and the full `tests/api-v1-extension-websocket.test.js` suite, including invalid authentication, out-of-order sequence rejection, unknown operations, stale epochs, deadline bounds, oversized observations/frames, queue exhaustion bounds, disconnect cleanup and duplicate receipt rejection.

This closes only the IPC schema/dispatch foundation for those four internal operations. `reloadCurrentChat` requires a selected conversation and an empty payload; the server VM routes it to the connected client, waits for its applied receipt, then refreshes `chat.snapshot` and emits the source chat change events. The connected client also deduplicates exact operation identities without re-executing callbacks and aborts pending operations on pagehide/freeze before closing its socket. It does not establish the complete source-browser operation catalog, browser DOM parity, mutation receipts with durable revision/receipt keys, or full JS-Slash-Runner integration; broad capability flags remain unchanged.

Every source family above has an explicit native boundary; callable names alone are not completion evidence. The following contracts are still missing and must not be marked supported by the full feature flags:

Native VM tools have a separate explicit executor: scripts register through
`SillyTavern.getContext()`, and eligible Helper calls capture definitions under the
saved source function-calling gates. Durable ordinary character and group generation now
also accepts the explicit `nativeToolRuntimeExecutionId` UUID opt-in on
`POST /api/v1/generations` and `POST /api/v1/groups/{groupId}/chats/{chatId}/generations`.
It requires a live native runtime in the same account with exactly the selected
character or group and chat throughout the turn. Only normal/default and regenerate
accept it; quiet, continue, rawPrompt, promptOverrides and nonempty manual tools
reject. The UUID remains part of durable caller-key identity; omission preserves
existing behavior. Preview rejects the field with `422` without runtime callbacks
or registration predicates.
Native HTTP group draft listeners, registration predicates and approved tool
callbacks share the current speaker's global card index, name, raw card,
async character read, avatar path, worldbook bindings and macro fields.
Character history, World Info scanning, Regex reads and formatting, reasoning
parsing and named Regex invocation use the same speaker. Reading a rule does
not authorize execution; character rules still require the avatar grant.
Ordinary member prompts and tool followups scan each speaker's own primary
and additional World Info books, without selecting a character chat.
Independent events still see the idle group. The temporary speaker does not
become a character write target.
World Info callbacks retain the submitting turn's speaker across worker reuse.
Approval checks cover the complete chat file, including metadata and opaque
headers. Generation-owned macro and approved local-variable saves advance the
expected revision before followups.

The HTTP opt-in admits sourceOrdinary-style partial publications and bounded
provider followups under one durable admission, not action execution. User and
nonempty intermediary assistant rows can publish before execution approval.
Fresh registry snapshots and `shouldRegister` evaluation apply each eligible round
under saved `function_calling`, single-reply and source provider/model/tool-history
post-processing gates, with at most five executed tool rounds per speaker and no registrations
at depth five. Every call still requires an authenticated explicit POST to
`/api/v1/tavern-helper/runtime/generations/{requestId}/tool-batches/{batchId}/execute`
with `runtimeExecutionId`, `expectedRevision`, `catalogRevision`, `executionId`,
`callId` and `attemptId`. Durable claims precede actions and receipts precede
visible invocation rows and the normal prompt rebuild with fresh macros and World
Info. Any stealth call yields `sourceOrdinaryUndefined`, retaining receipts but
adding no batch invocation rows or followup. Cancellation/failure retains partial
commits and outcomes; changed code/owners conflict and interrupted attempts never
resume. Explicit catalogs retain external execution outside this opt-in.

Freshly approved native `formatMessage`/`action` callbacks may update only their
generation's selected chat through chat-scoped variable APIs such as
`replaceVariables` and `insertOrAssignVariables`, or `substitudeMacros` variable
effects. Both ordinary HTTP and transient native `generate`/`generateRaw` support
this for the same selected chat. Writes preserve live transcript rows and update
active metadata used by ordinary followup prompt rebuilds and later commits.
Transient Helper followups retain their admitted prompt without rerunning macros;
later generations read the saved variables. Awaited nested tool
invocations inherit permission; `shouldRegister` and direct calls outside approval
do not. Detached work after callback return, cancellation, catalog invalidation
or owner loss cannot write, even after generation completion or when the chat is
idle. Other generations and message/history edits remain fenced. No additional
request field or full compatibility flag is introduced.

This tool HTTP path remains separate from native JS source `Generate` and does
not complete the remaining source `ToolManager` methods/lifecycle; approved-browser
notifications are separate, and full `toolCalling` stays false. Native `/tools-*` (and
`/tool-*`) share these registrations. Captured STScript callbacks keep source
scope/argument mapping, fresh bounded deadlines and independent frames.
Cancellation/owner cleanup aborts suspended closures before later commands;
direct recursion is bounded. Direct invocations never approve a provider batch.

Approved browser message rows honor the saved `timestamp_model_icon` preference:
original packaged API SVGs appear after timestamps and before reasoning titles,
including initial display, redraw and swipe replacement. Reasoning icons retain
the source default hidden style. `/script.js:createModelIcon` returns an offline
image with the source API/model tooltip; unknown API names load no resource.
Artwork is embedded in the approved realm and companion bundle, not served by
upstream `/img` routes. Display and icon creation never modify chat metadata.

Source Data Bank `uploadFileAttachmentToServer` links bounded converted text to
global, character or selected character/group-chat attachment metadata through
separate `data` and `files` approval. Source timestamp/hash names, display names,
converted sizes and refreshed catalog/metadata views are retained. Durable
inspection/link revisions cover raw containers and the complete transcript;
ownership, selected group member and shared generation fences prevent stale
publication. Duplicate receipts never append twice. Upload/link are not atomic:
failure can leave a file for inspection, without automatic retry. HTML/Markdown
and local EPUB 2/3, PDF and OOXML/OpenDocument conversion work through built-ins
or the loaded server office plugin. Other
document MIME types can use an explicitly registered converter. Under `data`
and `files` approval, `chats.registerFileConverter` adds realm-local converters
after built-ins, using first-match exact or trailing-star MIME prefix order.
The original File is converted only on upload, not at selection. Composer,
message and Data Bank paths reject invalid, failed or late conversions without
uploading raw bytes; message media still uses its dedicated path. `browser-v107`
requires fresh exact-code approval. Full attachment and rendering parity remains open.

Native file-enabled scripts can use `/list-gallery` (`/lg`) to read a character
or group gallery in source sort order. The result lists images and videos,
not audio or thumbnails. Reviewed browser scripts with data and files approval
also have this command and the read-only `/show-gallery` (`/sg`) viewer. Automatic
Quick Replies gain no native file grant. Drag/drop, gallery management and
the full upstream movable window are not covered.

Native file-enabled scripts and the approved source browser support `/db-list`,
`/db-get`, `/db-add`, `/db-enable`, `/db-disable`, `/db-delete`, `/db-update` and
their `databank-` and `data-bank-` aliases. Reads include
disabled entries and prefer URL matches to names. The browser uses its own
catalog and file grants; `browser-v110` requires fresh approval. Native reads
are local only. Update deletes before uploading and linking a replacement.
Unlink, file deletion, upload and link are separate and never automatically retried.

Only the approved browser opens the Data Bank via `/db`, `/databank` or
`/data-bank`. The manager supports scoped search, sort, text viewing, downloads,
uploads, notes, edit, move and individual or bulk enable, disable and delete.
Opening it never prunes missing links. Sort lasts for the browser session;
drag-and-drop and scraper imports are not provided. Disabling is idempotent.
The source `deleteAttachment` callback requires a live owner and is skipped on
cancel. The browser needs data approval, plus files for writes or downloads
approval for device exports.



| Contract | Current behavior | Required completion boundary |
| --- | --- | --- |
| Complete Slash command library | `triggerSlash` and its alias execute bounded native STScript over an inspected per-script command catalog; HTTP provides ID-bound admission, observation and cancellation. `/run` and its aliases resolve actual named QuickReply slash scripts with source link ordering and isolated argument scopes. QuickReply set/reply/context commands manage account files; explicit native display grants allow draft reads, source input injection and `disableSend` replacement without sending. Native ordinary sends require fresh confirmation for every exact draft and use the actual client's durable normal/continue admission, not direct provider calls. Approved source-browser plain sends separately hand off one inspected literal draft to durable normal/continue admission, without inheriting native composer authority. Native and approved-browser QuickReply automation bind the full source trigger set (startup, user, AI, chat change, group-member draft, new chat, before-generation and World Info activation), preserve exact duplicate occurrences and source event ordering; native execution requires independent revision-bound approval. These connections also support popup/toast return sinks and source-result `/popup`, `/buttons`, and `/input`/`/prompt`, with cancellation, ownership and immutable receipts. Native `/echo` awaits literal or sanitized title/text/severity notification mounting or requested dismissal and preserves source raw parsing. `/preset` uses source exact/Fuse matching and revision-checked connection consent. `/stop`/`generate-stop` cancel actual work in the exact selected character or group chat, including non-Helper admissions, and distinguish idle/already-stopping work without changing terminal uncertainty or replaying against a later admission. Native variable/injection lists support exact-case object, pipe, console and none output plus guarded, durable `chat-text` and fixed-policy `chat-html` generic rows without evaluating stored values. Approved browser lists use sanitized popups/toasts and durable generic chat rows that require fresh review; browser `/echo` supplies real toasts and retained click closures. | Full source-browser send preparation/hook parity remains incomplete. Isolated browser callbacks cannot inherit native composer or send authority. Other source UI/provider/guest-extension callbacks are not installed in the native registry. Popup/toast output and result dialogs require an explicit connected native display and do not grant source DOM authority. Native `/echo` uses a stricter HTML policy and maps only reviewed styling, not arbitrary browser classes; `/preset` does not reconnect a browser. Parser errors are explicit rather than toast-only empty success. The approved-browser `/stop` is implemented through its separate realm-local source controller, not native chat admissions; exhaustive upstream `StreamingProcessor` finalization parity is not established. A parser and command subset do not establish complete browser command parity. |
| Tool-call provider families | Bounded text/proposal/schema adapters cover all nine Helper source IDs: openai, custom, claude, makersuite, openrouter, deepseek, xai, azure_openai and vertexai. Source quiet and Helper arrays/singles also admit the bounded raster image parts described above, including typed browser File/Blob normalization. Azure deployment/version and Vertex Express/service-account JWT/OAuth remain privately captured. OpenRouter encrypted details retain bounded redacted reasoning/tool signatures. Schema-forcing Claude tools return JSON text, not execution proposals. Managed dispatch keeps explicit terminal validation and unknown-outcome journals. Approved browser function-tool registration participates in explicit Helper execution and eligible ordinary Generate rounds with durable claims/results; its source `/tools-*` commands share that registry. Native VM registrations participate in eligible transient Helper calls and explicit HTTP ordinary `nativeToolRuntimeExecutionId` opt-ins through the separate per-call execution endpoint above. Native and approved-browser ToolManager expose bounded capability queries, caller-owned stream projection, request-catalog preparation, captured ToolDefinition methods and explicit standalone batch calls independently of provider execution authority. Approved-browser `showToolCallError` shares managed literal-error details and retirement cleanup; native `showToolCallError` separately awaits a connected native display's mounted error notification with literal click-through details and owner/view retirement. Browser `saveFunctionToolInvocations` stages the actual system row, awaits source performed/rendered hooks and saves through the no-replay chat bridge. Native `saveFunctionToolInvocations` separately awaits performed hooks and atomically saves bounded detached invocation records in idle character/group chats, preserving headerless groups and emitting no synthetic DOM-rendered event. | Explicit catalogs return proposals unless client execution is selected. Ordinary browser generation rebuilds prompts per round under one admission and independent provider consent; the native HTTP opt-in instead explicitly admits bounded followups and partial publications, never automatic actions. Both retain partial transcript publications and stop on stealth. Dry/quiet/continue/impersonate, unsupported provider/model/post-processing profiles and depth five exclude registration. Browser impersonation also rejects catalog, tool-round and transcript-publication callbacks, including within an attached group wrapper; it never acquires normal-send authority. The isolated prompt-runtime ToolManager remains non-executing. Native JS source `Generate` uses the separately consented display and HTTP tool-execution lifecycle described below. Native notifications require an explicit connected display and do not provide browser toastr/DOM equivalence. Full `toolCalling`, provider audio/video and all-ST-provider compatibility remain unsupported. |
| Displayed messages and iframe message context | Native scripts can await a read-only safe HTML preview or refresh one saved row on a connected display. `getCurrentMessageId()` rejects script frames with the same error as `getMessageId(getIframeName())`. A numeric result requires a rendered message frame in the browser. The installed-package Chrome workflow separately verifies source message IDs, parent DOM, real jQuery, `retrieveDisplayedMessage`, initial source body formatting/highlighting before rendered events, explicit refresh and preservation of existing DOM when formatting fails. Browser formatting uses source Showdown/regex/MessageFormatter/DOMPurify and owner-bound macro CAS; reviewed initial HTML remains native-safe-showdown-v1. Browser rows render normalized image/video/audio attachments, gallery selection/counters and file labels through an explicit data-authorized media bridge. Participant tag attributes use the bounded approved tag catalog and displayed avatar file identity, preserving source assignment order, duplicates and normalized names; initial draw, append/swipe, redraw and Show More clear stale tag attributes before projection without changing transcript rows. Source avatar clicks toggle real zoom windows, with Persona/system/character images, magnification, movingUI drag/resize and close/retirement cleanup; literal participant names have no separate source click action. Participant headers retain the source flex/baseline containers and direct message-button sibling; avatar metadata follows avatar, message ID, timer, token count order. Gallery arrows on admitted persisted rows await source `IMAGE_SWIPED` hooks with detached complete raw messages and actual jQuery rows, preserve opaque hook edits and save selections with durable owner/transcript fencing; changed rows require fresh browser review. Loaded images and image/video controls open source DISPLAY popups with image zoom, literal copyable titles and playback cleanup on close or retirement. Image/audio/video attachments expose `Download media` with independent downloads approval: local bytes require data approval and use the already loaded, bounded `media.read` data URL; HTTP(S), browser-owned blob and media-data reads use the approved browser's credential-free, redirect-rejecting fetch with MIME validation, 8 MiB/10-second limits and owner/row abort fences. Browser reads remain network-grant/CSP-bound; HTTP(S) remains CORS-bound, and revoked/foreign blobs fail. Message file removal and media Delete one/Delete all use separately guarded file-deletion and metadata publications; explicit data/files/live-chat approval permits only verified row-local continuation. The separately approved `.mes_embed` control uploads bounded UTF-8 text and signature-validated image/audio/video media, awaits `MESSAGE_FILE_EMBEDDED` with only the target temporarily mutable, renders with keep-scroll semantics and saves through the full snapshot fence; publication retires the realm. `populateFileAttachment` separately appends caller-owned text/media descriptors without emitting or saving. Message/reasoning/code copying uses the browser clipboard lifecycle. Native rendered pages carry separate fixed-policy safe HTML plus unchanged text, same-source byte revision and actual header offset. Separate `nativeDisplay`/HTTP grants lease real client nodes for plain-text query/read/write and exact-commit latest-page refresh with account/chat/epoch checks. | Additional attachment conversion formats beyond the linked Data Bank subset, captioning and remaining rendered-event/message-template lifecycle remain open. Browser verification does not provide DOM equivalence in the headless helper; global script identities do not imply a message index. |
| Full preset generation/editing | Managed named prompt plans and non-connection active edits are bounded. Source writes assign fresh IDs to copied normal prompts and retain private leaves by unique native IDs. Whole-prompt deletion removes its private leaves. Helper renames capture the normalized source projection before removal callbacks, retaining native write-only leaves; HTTP resource renames remain byte-preserving. Active rename/delete use lifecycle-bound fallback selection, including callback-owned catalog additions without blessing unrelated writers. Built-in edits create per-user overrides. BEFORE callbacks edit current public settings and detached incoming fields, with atomic owner/revision fencing and bound native/browser `savePreset`. An owner-lifetime mutable control table supports deletion, ordering and safe empty-selector aliasing; nested saves capture it synchronously. Source postprocessing modes affect future ordinary/named/raw provider admissions. Approved-browser activation settles real saved AFTER then PRESET_CHANGED callbacks with refreshed read-only settings/catalog snapshots, exact acknowledgements and no replay, without renewing old script or macro authority. Exact applied public controls project source input metadata, fixed selectors track catalog changes and an already mounted read-only Prompt Manager refreshes saved order before AFTER without dry runs. | Remaining active-preset sampling/provider-format behavior, media admission outside bounded Helper arrays/singles/source quiet and media generation (media-setting metadata is preserved), rebinding private prompt data to another identity, private array/URL replacement, arbitrary selectors/connection input handlers, full editable Prompt Manager and remaining approved-browser post-selection DOM lifecycle and full source model token/context semantics. Connection controls never grant connection authority; the local UTF-8 token fallback is only a guesstimate. Saved-event settlement does not enable incoming preset scripts. Keep full `promptManagerPresets` false. |
| Automatic Persona selection and chat locks | Metadata/avatar CRUD, independent defaults, source connection metadata edits, source-ordered deletion fallback and scoped lock cleanup work. Native `/persona-set` and explicit browser selection apply configured locks in character or attached group chats; source `character` connections bind a group ID in group context. The separately approved `persona-auto` browser lifecycle inspects one-use decisions, renders source multi-connection choices and applies source notifications. Explicit selection uses its own data-authorized awaited start/poll/ack/cancel lifecycle. Both paths retain durable identity/lock writes across cancellation without replay, and reload precisely the attached group conversation. Fresh group greetings share invocation-local character mutations and staged macro state; historical, header-only and tainted transcripts are not regenerated. With live approval each member's receive/render callbacks precede the next selection and final save. `personaContext` resolves chat lock → source-ordered connections → default/current without writes, then explicitly applies an inspected choice. | Native chat entry only resolves; it never silently selects, imports arbitrary avatars or grants a permanent context lease. Without auto-lock, successful explicit choice is remembered only in the current client view. Automatic selection and live transcript publication require separate browser approvals; neither grants provider dispatch or unrelated native UI automation. |
| Attached group generation contexts | HTTP raw plans support character normal/regenerate/continue/quiet plus group normal/regenerate/continue and read-only member previews. Group batch assembly consumes submitted input once, replaces regeneration batches only on successful commit and preserves completed replies after a later failure. Separately, native and approved-browser Helper ordinary/named/raw calls use one transient invocation with idle group macros, headerless history and variable metadata effects, accepting bounded Helper image arrays/singles and typed browser File/Blob normalization; source quiet selects one temporary character with the source swipe/fallback/global-force rules and accepts bounded raster images. Zero-member source quiet renders the real browser system row without persistence or dispatch. Missing-card-only quiet publishes the actual host textarea once without provider dispatch; default policy retires approval, while explicit `live-chat` permits source events, textarea clearing and new HTML execution after an exact append. Shared-chat admissions, browser review and callback cancellation remain fenced; ordinary Helper calls never commit transcript message rows. Approved ordinary browser group turns handle visible and stealth member tools with separate provider consent and member-local depth. Native HTTP normal/regenerate group turns can opt in to registration with the exact runtime UUID, independent depth per member and explicit execution per call. Shared-chat aliases cannot borrow the selection. Silent proposals do not replace an old batch. See `api-v1-tavern-helper-generation.test.js` and `api-v1-tavern-helper-browser-generation.test.js`. | Audio/video, text-completion branches and the complete group generation/render lifecycle remain open. Keep full group compatibility false. |

Source stream publication adopts the saved suffix without detaching unchanged
rendered rows, preserving message iframe documents and their listeners. A changed
saved display replaces the draft; cancellation before publication restores the
previous canonical tail. Final metadata remains the persisted receipt, not the
mutable browser draft.

Native `SillyTavern` and `getContext()` also expose the three source media
representation helpers. Explicit migration changes only the supplied message;
chat saves serialize its arrays, not the live legacy properties. This does not
grant access to file contents. New empty Worldbook creation persists the book
without reloading the editor, matching the source's no-entry branch; replacements
and nonempty creates reload after persistence according to the render option.
`reloadWorldInfoEditor` targets the connected editor with the same selection and
dirty-draft rules as `builtin.reloadEditor`.

Native `SillyTavern` and `getContext()` expose `builtin.addOneMessage` by
identity and `updateMessageBlock` for mounted safe Markdown bodies. An empty
display override clears a redraw but falls back to raw text on addition.
Redraws do not initialize swipe fields or rebuild media or reasoning.

Approved-browser `/script.js:updateMessageBlock` redraws mounted text, canonical
reasoning, code controls and media without saving or emitting rendered events.
Empty display overrides remain empty; `rerenderMessage:false` retains text.
Preparation failures retain the mounted display, and retired realms reject.
Hidden-message `.mes_ghost` and literal `.mes_bookmark` indicators track the row
projection. Saved canonical checkpoint flags use the reviewed conversation-selection
bridge described below; projection-only flags remain read-only. Canonical saved
rows expose `.mes_create_branch`, using the managed native branch lifecycle and
fresh parent conversation review, independently of script command replacements.
Repeated clicks or uncertain replies do not replay it; projection-only, temporary,
detached and retired rows cannot branch. Checkpoint creation/replacement follows
the reviewed row dialog described below; provider-backed captioning remains unimplemented.

Approved-browser `/scripts/openai.js` additionally exposes source
`getPresetApplicationPromise()`: actual managed OpenAI BEFORE lifecycles,
including active rename/delete fallback and Slash selection, are observable with
stable promise identity. Validated invocation completion settles the observation
after saved AFTER/PRESET_CHANGED callback settlement; failed receipts and teardown
reject. Missing names and file-only writes leave it unchanged. Observation neither
replays a mutation nor extends a retired realm's authority.
Managed `/preset` shares the saved-event transport with Helper mutations. Its
retired plan rejects later native commands, custom browser command callbacks and
argument macro expansion, while the two saved events may still settle once.
Exact applied public control operations update existing sampling inputs in source order and emit
`input` with `{source:'preset'}` before AFTER. Empty selectors, deleted rows,
connection fields and absent incoming values do not generate operations. Fixed
preset selectors project staged names/options, and an already mounted read-only
Prompt Manager refreshes saved order without macros, dry runs or incoming scripts.
Programmatic manager selection and Helper `loadPreset` share one incoming-option
jQuery `change` and one managed application. Missing names emit no change and
admit no mutation. Reentrant selection cannot replay the request, and failed
applications restore the inspected view. Requested DOM state is not persisted
native settings. The upstream editable Prompt Manager and remaining selector UI
lifecycle remain outside this contract.

Approved-browser `/trigger` now uses source unlock waiting, bubbling input clearing
and delayed ordinary generation, with default detached versus `await=true`
completion. It retains source group member resolution without enabling group
ordinary generation. Per-call provider consent and durable generation admission
remain independent; timeout warns without clearing, and cancellation/document
replacement/retirement fence deferred work. Detached failures are observed, not
replayed. Native `/trigger` also owns deferred unlock waiting, real composer
clearing, group member resolution and durable ordinary generation. Awaited calls
settle only after terminal generation and actual refresh; every provider call
requires fresh display confirmation, and native tool execution remains separately
authorized. Empty groups use the fixed local display hint, never a fabricated
saved transcript row. Native output remains bounded with final refresh; complete
source send/live DOM streaming parity remains open.
Native `/ask` uses the same ordinary generation authority, not quiet generation.
An optional prompt is committed to the original character chat before consent.
The borrowed card supplies prompt context, reply name and output cleanup only;
it does not rebind script selection, chat identity or the journal. A group or
unknown speaker clears the composer and shows a notice without dispatch.
Native VM `SillyTavern.getContext().generate(type, options, dryRun)` now directly
uses the shared source ordinary/quiet runtimes for normal/default, regenerate,
continue, swipe, quiet and impersonate. It retains source options and ordinary
boxed-string return metadata without Slash preclear/delay or `/gen` defaults.
Dry runs resolve to `undefined` without provider dispatch or input consumption.
Authenticated API startup, an approved connected display and fresh consent for
each provider call remain required; function tools retain separate HTTP execution
claims. Abort signals, unscoped stop events, selection changes and owner retirement
fence continuation, and uncertain outcomes never replay. This does not supply
browser DOM/streaming equivalence to the native display.
The native main `stopGeneration()` aborts direct Generate calls across scripts
in the same runtime before any stop listener runs. Each call returns true and
emits one unscoped stop even when idle. ID-tagged Helper stops, independent
Slash commands and external HTTP admissions remain separate.

Native `/continue` and `/cont` share that durable adapter but use source
continuation, not a fresh normal reply: unlock precedes composer clearing,
nonempty trimmed prompt becomes `quiet_prompt`/`quietToLoud`, and the selected
reply is replaced only after successful cleanup. Default detached and awaited
completion preserve separate per-provider consent and refresh receipts. Busy
timeout warns and rejects the awaited continuation without input consumption;
unknown/cancelled/retired operations cannot continue the pipe or replay. Attached
groups target their historical speaker without changing idle script selection.

Approved-browser `/continue` and `/cont` use source unlock waiting, bubbling
textarea clearing, optional trimmed quiet instructions and ordinary continuation.
They share the owned cancellation/realm fences of `/trigger`, but reject busy
timeouts and omit trigger's extra dispatch delay. Default returns an empty pipe;
`await=true` waits for completion. Parent-owned per-dispatch consent remains
mandatory, and committed transcript changes retain the reviewed-realm boundary.

Native `/regenerate` and `/regen` defer ordinary regeneration without clearing
the character composer. Group speaker selection sees history with the trailing
generation batch removed, but disk rows remain until the first replacement
commits atomically; later failures retain completed replacements. No activated
member means no deletion. This deliberately retains the native persistence
invariant rather than upstream's eager destructive pre-dispatch deletion.
Direct source `Generate('regenerate')` keeps its separate group wrapper behavior.
Approved-browser `/regenerate`, `/regen` and source `regenerateGroup()` now use
that same atomic group replacement invariant through a distinct fixed normal
wrapper. Character regeneration preserves the composer. Deferred/awaited modes,
busy timeout, owner/cancellation fences and fresh parent consent remain active.
Live-chat publication verifies the native batch-replacement suffix before each
saved-member lifecycle; direct `Generate('regenerate')` remains unchanged.
Both native and approved-browser reviewed generation Slash callbacks receive a
separate bounded ten-minute external wait, without extending ordinary command,
popup or debugger budgets. Cancellation/retirement still interrupt pending
generation; a timeout never authorizes replay or later pipeline effects.

Native and approved-browser `/impersonate` and `/imp` now share source unlock,
composer clearing, deferred/awaited scheduling and optional quiet-prompt handling.
The common impersonation pipeline uses the user control prompt, streams cleaned
balanced text into the real composer, awaits `impersonate_ready`, and completes
without a reply row. Streaming returns/events retain raw bounded text separately
from the cleaned chunk and final input. Group wrappers draft one random available
member including muted members, with no automatic continuation. Provider consent
is fresh per call; cancellation and lost composer/event receipts never replay.
`browser-v93` requires renewed exact-code approval. An observed runtime terminal
event releases browser send controls without a second `generation_ended`; public
source control release retains its own event behavior. Separately authorized function
tools may persist invocation rows and recurse into normal generation; this does
not authorize an impersonated transcript reply.

The approved source browser handles Escape in its own document: message edits
follow `auto_save_msg_edits`, reasoning editors close through their existing
source lifecycle, and focus returns to the composer. Outside an editor, Escape
clicks the visible source Stop control and restores the previous swipe when a
pending swipe occupies the last alternative. Composition and retired owners do
not trigger these actions. This grants neither native composer authority nor
permission to dispatch or replay a provider request.





Approved-browser `/sysgen` uses source quiet cleanup and Slash-placement regex
before a durable narrator publication (`name`, `at`, `compact`), preserving the
source narrator metadata and macro effects. Empty prompts warn without dispatch;
cancelled or retired work cannot publish. Without `live-chat` the `MESSAGE_SENT`
callback is awaited once under its retiring owner without refreshing the obsolete
plan. Macro evaluation and variable writes are fenced before listeners run; old
pipe commands and rendered events cannot run against unreviewed content.
Fresh transcript review remains required; native `/sysgen` uses its independently
connected display and can return through that display's acknowledged lifecycle.
Without live chat, chat return modes reject before clearing the draft or generating.

Approved-browser `/sys` and alias `/nar` publish source-shaped narrator rows through
the same reviewed, durable message boundary as `/sysgen`; they preserve literal
input, `name`, `at` and `compact`. Without `live-chat`, chat returns reject before
the first write. For other return modes without `live-chat`,
publication retires the browser realm and requires fresh transcript review.
The source `sendNarratorMessage` module export shares the `/sys` callback and
rejects invalid return modes before writing. `/sys` and `/nar` honor Slash
cancellation at admission and while awaiting the publication receipt. Cancellation
does not undo a saved row; inspect the transcript rather than replaying the command.

Approved-browser `/comment` saves a hidden `Note` with the source comment avatar,
position and compact flag. Without `live-chat` the saved-index listener runs with macros retired.
`/sysname` changes only the future narrator name and resets to `System` on empty
input. Neither command requests generation. Without `live-chat`, `/sysname`
requires new review after saving. With it, the verified name reaches the existing
metadata view without a message or redraw. Cancelling never repeats the write.

Approved source-browser `/chat-reload` uses the same saved nonempty chat and
event order as `reloadCurrentChat()`. Browser reload does not create empty-chat
greetings or open another chat. In both runtimes an existing one-row character
chat also gets both `first_message` callbacks; a saved group does not.

Native `saveReply` stores script-supplied text and swipe metadata without
provider dispatch, including append, continue and final replacement. Automatic
parsing filters primary reasoning before additional swipe content. Explicit
reasoning and streaming suppress parsing of the primary reply only.
Legacy decimal-string selections are saved as numbers. Sparse `swipe_info`
objects retain sibling entries and gaps when extending a reply or adding
alternatives; new metadata follows the corresponding text index.
This does not provide a streaming processor, new group speaker selection,
image processing or statistics updates.

Native `sendSystemMessage` publishes `generic`, `empty` and native help rows
synchronously with optional bias, swipeable and small-system preferences.
`/?` and `/help` resolve source topic aliases and numbers to text pages with
live command and macro lists rather than interactive SPA browsers. The adapter does not render
browser templates, synthesize display events or accept tool invocation data.
An attached display refreshes asynchronously for system notes. Script replies
wait for a matching receipt and emit render events only for mounted rows.
Native action loaders share script-owned handles across `ctx.loader` and
`/loader-show`, `/loader-hide`, `/loader-stop` and `/loader-wrap`. Displayed text is
literal. Blocking is scoped to transcript interaction; custom DOM overlays
and page-wide locks are not granted. A view change drops the handles without
calling script callbacks.
Approved browser loaders share one modal across blocking handles and use
the local toastr layer. `/scripts/action-loader.js`, `/scripts/loader.js`, the
source context and the four Slash commands use the same realm registry.
Legacy hide releases only its own handle. Stop callbacks retain Slash scope,
and a retired realm cannot hide or stop another realm's work.
Browser `/?` and `/help` publish a typed system page, with command and macro
lists from the approved frame. A live receipt must match both topic and text;
otherwise a saved row requires review before rendering. `/css-var` applies
temporary custom properties to the existing source chat, background, gallery
or zoomed avatars, not to the client shell.


Native `SillyTavern.deleteMessage` and `deleteLastMessage` also work through
`getContext()`. Indexed deletion uses mounted rows when connected and saved
rows offline. Explicit confirmation requires the connected display. Unlike
`/delswipe`, direct swipe indices are zero-based and may target an earlier row.
Last-only deletion neither taints the history nor collects preceding tool rows.
Native deletion persists immediately, then awaits the corresponding display
and event lifecycle. It does not manipulate source DOM or itemized prompt UI.

Native `/chat-reload`, `SillyTavern.reloadCurrentChat()` and Helper message
mutations with `refresh: 'all'` share the selected-chat lifecycle. Native reload
can seed an empty character history or fresh group file, waits for a connected
display, then notifies listeners. Standalone `nativeDisplay.refresh` remains eventless.
Cancelling a Slash invocation stops delayed Helper formatting, message edits
and pending display callbacks without undoing already published rows.

Native and data-approved browser Slash support `/bg` for the global filename and matching account or local
chat images. `/lockbg` and `/unlockbg` manage the saved chat override, without
a DOM click or browser rendering. Browser changes retire approval. `/autobg` uses managed quiet generation
over account image titles, not chat-only images or a browser folder filter.
Native requires an approved connected display and does not clear its draft.
Browser scripts require account data and managed generation approval. A late
choice cannot overwrite a changed catalog, lock or global selection.

Native `/tempchat` opens Assistant after the detached close event. Reload
retains messages, local variables, notes and Worldbook links in memory.
Scans, Regex and reasoning commands use this conversation. No persisted
chat, generation target or source import/export controls are created.
`getCurrentCharacterName()` follows `name2`, including `Assistant` and the
unselected `SillyTavern System`. An empty idle-group name becomes `null`.
The name alone never implies a selected avatar.

Native message edits with `refresh: 'none'` save silently. Default affected edits
await a connected display, then use its confirmed mounted IDs for rendered
events. Batch creation uses actual saved indexes, not source DOM offsets.
Detached scripts still receive creation events, not fabricated render receipts.
`refreshOneMessage(id)` requires an explicit display connection and a saved
nonnegative ID. It redraws without saving and does not accept source DOM targets.
Native `await formatAsDisplayedMessage(text, options)` uses the selected
saved message's native display rules, including historical group speakers.
It returns safe HTML without a surface or variable writes. `message_id` accepts
`last`, `last_user`, `last_char`, zero-based IDs and negative offsets. Native
formatting syntax-highlights code blocks up to 64 KiB with recognized, preserved
`language-*` hints or the bundled common highlight.js grammars; only recognized
language classes and generated `hljs-*` classes survive sanitization. Larger
blocks and code recognized by the source's frontend-HTML filter remain plain.
Browser formatting remains synchronous and includes its own
hooks and DOM highlighter. Numeric offsets count unfinished swipes, while last
selectors skip them.
At least one completed row is required. Saved-role formatting applies the same
greeting, bias and sanitized system HTML rules as explicit roles.

Use `await ctx.messageFormatting(text, name, isSystem, isUser, id, {}, isReasoning)`
for explicit roles. Native calls use fixed safe HTML and saved speaker grants;
`-1` has no depth or narrator assignment. Browser sanitizer options do not apply.

With data approval, `/single` (`/story`), `/bubble` (`/bubbles`) and `/flat`
(`/default`) persist the account chat layout. The source browser changes the
existing rows' appearance without replacing their DOM nodes. A stale display
revision cannot overwrite a different saved layout.

The approved browser can apply last-message Slash swipes to the selected character
or group conversation. Inactive branches update counters without rerunning HTML;
active changes redraw before source callbacks. Only deletion taints metadata.
Without live chat a saved branch requires review. This does not authorize
overswipe generation or change the separate swipe picker save contract.

Approved-browser `/reroll-pick` saves the selected character or group chat's
seed under data approval. With `live-chat` the same pipeline can use the
updated experimental `{{pick}}` immediately. The legacy macro engine is unchanged.
Without live chat, saving retires the current approval.

With explicit `live-chat` approval, `/sys`, `/nar`, `/sysgen` and `/comment`
deliver `MESSAGE_SENT` against the saved array and previous DOM. After ACK,
the source renders the row and awaits `USER_MESSAGE_RENDERED` before returning
to the pipeline. `/sysgen` still needs independent generation approval.

With separate files approval, browser /send consumes pending file uploads once.
Only confirmed, unchanged uploads in this execution can be linked to a saved
user row. /sendas, /comment and /sys leave the file picker alone. A failed
message may leave an account upload without a chat reference.

Approved-browser `/send` and `/sendas` use the native manual-message writer and
do not generate a reply. The saved index reaches `MESSAGE_SENT` for user rows
and `MESSAGE_RECEIVED` with source `command` for character rows. Only with
`live-chat` approval can the source render the saved row, await
`USER_MESSAGE_RENDERED` or `CHARACTER_MESSAGE_RENDERED`, and continue. Explicit
positions redraw the visible transcript rather than reopening the conversation.
Unlike an upstream assistant append, persistence precedes both callbacks, so a
listener failure cannot lose a saved row. The exported `sendMessageAs` uses
the same boundary. The missing-name warning is scoped to the reviewed browser
realm rather than persisted across accounts or sessions.
With live chat, message commands may append a separate generic system row after
the rendered event for `chat-html` or `chat-text`. This uses the saved message text
and a fresh ownership and generation check. It does not repeat the original
message, dispatch another provider request or emit new message events. If the
return fails or is cancelled, the original message stays saved.


Client tool batch claims require the executor's current `catalogRevision` to
match the inspected batch digest before dispatch authorization; the digest
identifies definitions and does not itself grant execution authority.

The ordinary source `/script.js` `Generate` adapter now binds character
normal/regenerate/continue/swipe to durable native generation. Prompt/settings hooks
remain awaited; the actual installed Prompt Viewer cancels in final settings
before provider consent or dispatch. Async message counting uses the native
offline model tokenizer with four active calls and a bounded FIFO. The same real
source dialog additionally exercises regex search, role exclusion,
expand/collapse-all and search clearing against the emitted prompt. Real pointer
clicks also copy a single message and all prompts through the browser clipboard;
copy-all includes the complete prompt even while search hides nonmatches. A refresh
produces another cancelled, uncommitted journal record without provider
consent/dispatch or transcript writes. Uncancelled requests require
parent-only per-provider consent, independently of code-plan
approval. Without separate live-chat approval, committed transcript HTML requires fresh browser review; verified live-chat publication follows the frozen-suffix boundary described below. Swipe retains
the full raw macro frame and its prompt trigger but removes the last eligible
history row after system/tool filtering, before regex, file reads, titles and WI.
Direct source calls do not advance `swipe_id`: non-user indexed targets reserve
one slot and write the selected index, leaving an unused trailing JSON null unless
the caller had already selected the pending slot. User targets and targets without
an index append an assistant; system swipe targets retain their name/role.
Nonstream fallback emits `message_received` as normal; streams retain swipe.
Native HTTP alternative creation is unchanged. Saved rows/alternatives survive
decline, cancellation and provider errors; dry-run uses the same filtered omission.
Each completed stream refreshes its swipe counter after the rendered event,
including intermediate tool-call replies. Intermediate completion keeps send
controls locked; only final completion unlocks them. Counter refresh does not
start another generation or reuse provider consent.

Ordinary history preparation resolves modern `extra.files[]` and then legacy
`extra.file`, matching source load-time migration order, using bounded no-follow
reads from the account's owned text-file directory. Both owned source URL aliases,
`/user/files/` and upload receipts under `/users/files/`, retain the same validation.
File text precedes
prompt-regexed message text; attachment titles follow it. Continue's raw stream
return and cleaned final message use this prepared history, including its file
prefix. Dry-run previews read files without changing metadata.
An omitted generation type uses normal input/send-if-empty and durable publication
while preserving `undefined` in the source started/after-commands event arguments.
Non-dry normal/default/continue await started listeners before source
`processCommands` reads the actual textarea. Slash-leading input runs through
approved chat-input STScript with source clearing/progress controls; its pipe or
handled error result is discarded. A boolean `sourceOrdinaryCommands` ACK
interrupts Generate before after-commands, ordinary prompt effects, admission,
provider consent or transcript publication. Explicit Slash effects retain their
own authorization and persistence. Plain input proceeds through after-commands
before the separate normal/continue handoff clears it with a bubbling input event.
Parent consent and durable assembly use that post-hook literal; slash-looking
text newly introduced at after-commands is not executed. Manual normal sends and
nonempty manual continue can upload pending UTF-8 text files through the independently
approved account-file bridge, bounded to 100 files and 4 MiB total per send.
Exact `text/markdown` uploads use source Markdown whitespace normalization, and
exact `text/html` uploads use sanitized Readability extraction before storage.
Original filename/size metadata is retained; original and converted aggregate
bytes each have a 4 MiB bound. Without a matching converter, other UTF-8 MIME
types keep their original bytes, including `.md`/`.html` files without their
converter MIME. Failed or cancelled conversion rejects without a raw-data
fallback. Local EPUB 2/3 extracts inert body text in source spine order without
fetching external resources. ZIP entry/path and expansion checks precede inflation;
input/output each have a 4 MiB bound, expanded archives 32 MiB and 2048 entries.
Local PDF text extraction uses bundled PDF.js 4.7.76 (the inspected source version),
loaded lazily with its offline module Worker. Source item/page order and whitespace
normalization are preserved. Input and extracted UTF-8 text each have a 4 MiB bound;
documents are limited to 2048 pages and a 10-second deadline. Realm retirement,
failure or timeout destroys the parser; no binary fallback or automatic retry occurs.
`utils.extractTextFromPDF` shares the same converter as composer, message and Data Bank
uploads. No upstream library route is restored; `browser-v199` requires fresh approval.
OOXML/OpenDocument extraction uses the source server-plugin bridge in the
approved browser: DOCX, XLSX, PPTX, ODT, ODS and ODP files probe and parse
through `POST /api/plugins/office/probe` and `/parse` via the loaded server
plugin, with `{data}` carrying the bounded source base64 data URL and output
normalized by source `postProcessText(false)`. Approved-browser bridge operations are owner-checked
and recheck the plan after awaiting the plugin. Extension VM resource readers
expose the same in-process probe/parse bridge without loopback HTTP. No local
parser or network access is used; `browser-v212` requires fresh approval.
Modern `extra.files` metadata is staged with the user row and its completion;
decline/cancellation/provider failure leaves the uploaded account file available
for inspection but never publishes or replays the staged row. Upload attempts
reset the file form, including failures; cancellation preserves the textarea
until its input handoff completes. Automatic turns and empty continue leave
pending files untouched. Bias-only normal input also leaves files pending while
staging its source system message; continue skips that bias test. File-only user
input suppresses `send_if_empty`. A draft edited during an awaited upload or
publication remains available for the next turn. Ordinary Generate remains
text-only; the separate `.mes_embed` and `populateFileAttachment` paths accept
only the bounded signature-validated media formats described above, not binary
document conversion.
Manual nonempty continue input stages a source
regex/macro-prepared user row, then appends the completion to that same row,
preserving its name/role. It is not also a quiet instruction. Its raw stream
prefix is the prepared user text; the observation's message identifies that
target and the generated delta. Existing user/system targets also retain their
roles under explicit source continue. Native HTTP continuation retains its
assistant-only validation. These input rows remain atomic with completion.
Nonrecursive source regenerate retains an unanswered user tail and appends the
assistant reply; it removes a non-user tail before preparation, including a
system row. Dry-run keeps both kinds of tail. Only successful completion publishes
the replacement/appended reply; cancellation, decline and failure retain the
original transcript. Native HTTP regenerate remains assistant-target-only.
`automatic_trigger` consumes post-hook input but never saves a user
row, including the normal empty-input fallback. Prompt Manager retains its
independent prompt-only `send_if_empty` replacement for assistant-ended history.
Regenerate, swipe and dry-runs never consume the textarea; a later
decline/cancellation does not restore a consumed draft or publish a transcript row.
Positive `depth` also leaves the textarea and commands untouched, stages no user
or `send_if_empty` row and preserves regenerate's existing reply in provider/macro
history before appending the new reply. Continue still updates the selected reply;
swipe retains its direct-call index/save behavior. Parent consent remains required
with empty consumed input. This flag does not grant tools or resume interrupted
work; the independent prompt-only `send_if_empty` behavior remains in effect.
Ordinary bias selection and its two macro expansions precede input transforms
and card fields, after the quiet instruction. Saved user messages retain message
bias with cleaned text; bias-only input stages a hidden generic system row.
The prompt uses the second expansion. Continue skips bias entirely; automatic
turns select it without staging an input row, and dry-runs use historical bias
without publishing assembly effects. Both staged row shapes remain atomic with
the final reply and never survive declined/cancelled/failed requests.
Character dry-runs use read-only prompt assembly with awaited started/after-commands,
World Info loaded/scan-done, prompt-ready and after-data hooks. They ignore textarea
commands, preserve regenerate history and retain swipe macro context, without
controls, settings-ready, provider dispatch/consent or a generation admission.
Assembly macro/timed effects are discarded, not explicit listener-requested writes.
Group dry-runs choose the first enabled existing member in descriptor order,
retain its card with blank character name, and do not emit group wrapper/drafting
events or consume input. No available member returns after the first two events.
The approved browser retains this source selection without generation controls.
Ordinary `quiet_prompt` expands before card fields, participates in WI scanning
and reaches the final quiet instruction without becoming a saved user message.
`skipWIAN` skips only WI depth/outlet injections, retaining scans, before/after
entries and unrelated extension prompts; both options also apply to dry-runs.
Chat Completion accepts source text-formatting options `force_name2`, `quietName`
and ordinary `quietToLoud` without changing its messages or output. `force_chid`
is ignored for character chats and group dry-runs; dry group selection remains
the first enabled existing member, not the forced index. Started/after-commands
preserve supplied flags except `quietName`, `jsonSchema` and `depth`, as in source.
Dry-runs also ignore schema/depth because they return before provider schema
validation and recursion. Ignored name/schema macros do not run; none of these
options grants dispatch consent. Non-dry ordinary schema is captured with the
admitted provider connection and follows the effective streaming mode. Nonstream
schema returns the source-extracted JSON string before output cleanup or assistant
publication: the journal is done/uncommitted and retains `sourceRawResult`, while
the saved user/assistant rows remain unchanged. Ordinary input/prompt preparation,
callback variable effects and independent parent consent still apply. Schema
definitions are bounded to 1 MiB and do not expand macros; settings cannot replace
them. Invalid JSON uses source `{}`/`returnInvalid` semantics without local schema
validation. Owned controls unblock and ephemeral stops clear once; observation
does not replay cleanup, callbacks or provider work. Streaming schema uses the
ordinary durable reply/atomic transcript lifecycle, not JSON extraction. Successful
ordinary streams retain the raw source return separately from saved/transformed assistant text.
Only continue prepends its prompt-prepared history, after initial lifecycle hooks
and prompt regex but without the added reasoning prefix. Later prompt-event edits
do not replace this prefix; the original stored reply is not the return snapshot.
The approved source cleanup computes `messageChunk` from the delta with the
correct `isContinue` flag. Its cancellable callback runs before transcript commit.
The canonical `sourceOrdinaryResult` survives observation/recovery without
replaying cleanup or dispatch. Managed terminal metadata lets the browser adapter
reconstruct a boxed `String` with source `messageChunk`/`fromStream` descriptors.
Nonstream ordinary replies without schema also return a boxed `String`, with
`messageChunk` but no `fromStream` property. Source cleanup runs independently on
the delta and the complete prefixed text before commit, with source reasoning
processing between those cleanups. The final callback carries reasoning extracted
using admitted provider/show-thoughts settings. Both values survive observation-only
recovery. The first ACK is a string and the final ACK is `{text,reasoning}`; processed
reasoning is stored without repeating source regex or macro effects.
Streams also run final full-text cleanup after `messageChunk`, using
`sourceOutput.streamFinal:true`, explicit source stopping strings and a string ACK.
Canonical text uses the source-cleaned full result in both modes, without a further
native AI-output regex/macro pass. Managed output hooks remain active. Continue
replaces the selected row with its cleaned full result. Cancellation/failure at any
cleanup stage cannot publish a reply or
a successful result.
Unexpected SSE on a nonstream call remains unknown without cleanup or publication,
retaining its bounded raw journal observation and never replaying the paid request.
Noncancelled dispatched failures unblock source controls and flush ephemeral stops
once through the owned terminal marker, without turning failure into a successful reply.
Without `live-chat`, the trusted client destroys retired post-commit realms before
terminal delivery. With explicit `browser-v19` approval, the verified native suffix
is published back into the same source realm before post-commit callbacks; later
generations still need fresh parent consent. Failed post-save presentation fences
continuation without replay. This remains short of full source lifecycle parity.
Direct quiet schema follows its separate quiet contract above.
Ordinary source normal/regenerate/swipe captures the active supported-provider
reply count, retains at most 128 choices within the aggregate 8 MiB output bound,
and source-cleans indexed alternatives before the final main-text cleanup. Alternate callbacks
carry `swipeStream:true` (stream) or `false` (nonstream) and require string ACKs.
Swipes publish atomically with source reasoning auto-parse metadata, without copied
primary token/reasoning metadata. Unsupported alternate tool proposals never execute;
malformed/interrupted alternatives remain unknown with bounded redacted journal
`sourceOrdinaryChoices`. Complete snapshots retain `sourceSwipes`; recovery never
replays cleanup or dispatch. Live-chat streams separately provide staged reasoning,
swipe parsing and actual DOM updates through their owned callbacks.

Perplexity is a native saved source (not a new Helper `custom_api.source` ID).
It uses its fixed official URL and separate vault key, strict text-only messages
and source schema conversion. Schema JSON extraction removes a complete leading
reasoning block only when the admitted configurable auto-parse settings enable it;
literal markers and trim settings are retained across later settings changes.
Invalid/falsy JSON with `returnInvalid` preserves the original response text,
including reasoning. Output cleanup/macros and transcript publication remain
skipped. Its provider-status catalog check rejects before network dispatch.
Source ordinary and quiet history now append legacy and modern attachment titles
after prompt regex and before World Info/reasoning, preserving source truthiness,
legacy-first order, duplicate titles and all gallery captions even without media
inlining. Preparation does not change saved text/opaque metadata; source dry-runs
discard effects. Continue's raw stream prefix includes these prepared titles, but
its cleaned delta does not. Nonstream continuation saves the cleaned full result,
including its prepared prefix. This does not authorize attachment fetches or new HTML.
Ordinary user rows count storage-regex/macro-expanded text with source padding
`0` when message token counting is enabled, before bias removal and attachments.
The isolated async token lane retains zero for empty text; these counts are not
provider usage. Registered current Personas lock canonical thumbnail identities.
Unregistered avatars and bias-only generic system rows remain unlocked. Character
and active group-member preparation share this behavior; cancellation, owner loss
and changed conversations fence late counts before staged publication.

Ordinary source `Generate` uses the same bounded source-image pipeline as quiet
generation: stored-history images and `quietImage` on the final quiet control
instruction follow saved media/model support. An absent/empty expanded
`quiet_prompt`, disabled inlining or unsupported image model ignores even
malformed `quietImage`. Consumed values require validated raster data URLs or
authenticated no-follow `user/files`/`user/images` paths, never remote URLs.
Source quality/compression and the shared 4 MiB/16 million pixel, 128-read and
6 MiB aggregate local-image bounds apply; ordinary invocation JSON is at most
6 MiB. Dry-run preparation discards effects and needs neither admission nor
provider consent. Persistent image turns retain the ordinary trusted-parent
decision and cancellation/commit fences. Audio/video uses the shared bounded path.
Saved Gemini `request_images` settings reach the source-supported image models
with text/image modalities, source system/tool exclusions and Gemini 3 imageSize.
Native and browser source `chatCompletionSettings` expose the saved resolution
and aspect ratio as read-only public settings. Helper's source-shaped preset
settings retain the upstream type, which does not include those two controls.
Image-only/mixed completions retain validated raster observations and signatures;
thought images stay hidden. Successful ordinary character/group publication stores
source API image attachments for later history. Quiet never publishes them, and
cancelled/interrupted output remains journal observation without transcript commit.
Ordinary non-dry group `Generate` uses the source nested wrapper with durable
ordered admission, numeric member drafts, independent consent per provider call,
ordinary source output processing, canonical live suffix receipts and retained
partial commits. Eligible tool catalogs are sampled per member and recursive
round. A stealth proposal ends that member's tool loop, not the group wrapper;
without a saved reply the member is skipped rather than assigned a prior row.
Nested swipe accepts its historical speaker in both streaming
and saved-message callbacks; nested continuation cleanup uses the member turn's
type rather than the outer regenerate wrapper. Empty/no-activation paths retain
their separate source UI and append boundaries. This does not establish full
group/source generation parity.

The 32 SillyTavern source-authority files named by the macro, prompt and World Info compatibility manifests are restored under `compat-source/upstream/` from the documented sibling `SillyTavern-upstream-release` checkout. CRLF is normalized to LF; every restored file must match its existing SHA-256 pin. This is a reference-only subset, not a restored browser SPA or a complete upstream asset tree, and does not itself implement the remaining formatter/DOM/slash contracts. The installed JS-Slash-Runner source above remains the authority for its exported API. Persona creation without a supplied avatar uses the packaged `default/content/companion-user.png`, also included in Android companion bundles; it does not require upstream browser assets.

Saved-message checkpoint flags now open their linked character or group chat through
the reviewed native conversation-selection bridge. Mouse and keyboard activation
are bound to the canonical mounted row; duplicate activation, retired owners,
detached/projection-only rows and stale links cannot navigate. Selection retires
the old approval and requires inspection of the destination. Shift-click checkpoint
creation/replacement is also bound in `browser-v195`: `.mes_create_bookmark` and
Shift-click on the flag share one name dialog, including the replacement warning
and unused-name suggestion. Cancel leaves storage untouched and permits reopening.
Confirmation publishes through the native checkpoint lifecycle, retains the old
child and current conversation, and retires the realm for fresh review. Names are
transported as literal scope data, not parsed commands or executable macros.
Duplicate, detached, projection-only, temporary and retired row actions cannot
publish; unknown publication outcomes are not replayed.

Source ToolManager registration treats non-function optional `formatMessage` and
`shouldRegister` values as absent, including explicit `null`. The native and
reviewed-browser registries now use the default progress message and catalog
eligibility in that case, without invoking the action during catalog preparation.
Required actions, schema/catalog bounds and managed execution authorization are
unchanged.

Natural group activation uses the same saved-card projection for source wrappers
and HTTP generation. Versioned cards read `data.extensions.talkativeness`, retaining
zero and explicit null as numeric zero; an absent value uses the source default
rather than a stale legacy field. V1 cards retain their top-level value. Selection
does not rewrite the PNG or group descriptor.

Azure requests apply the source fixed effort for supported fixed-effort models
even when the active preference is automatic or omitted. Non-fixed models still
omit an absent effort, and unsupported models receive no effort field. An explicit
public settings callback remains validated before the single provider dispatch;
no saved preset, connection or credential is changed.

## Source generation media and text-backend boundary

The current source-generation contract supersedes earlier unsupported media and
host `Generate` text-backend notes above; see the
[source Text Completion reference](api/v1/reference/tavern-helper.md#source-text-completion-generation).
Ordinary/quiet character and group calls support bounded account-local selected
audio/video and exact-model Gemini image output. Text backends use saved
connections and real context/Instruct strings, not Chat Completion surrogates.
Text-backend group turns never stage the Chat Completion `send_if_empty` fallback.
String history retains message text and enabled captions without reading historical
image/audio/video URLs; the presence of those attachments does not reject a turn.
Source `quietImage` is ignored on text backends, including malformed values and
previews; Helper image inputs still require a Chat Completion backend.
Unproven Novel streaming termination remains unknown, and broad compatibility
flags are not promoted by these bounded adapters.

Under `browser-v200`, QuickReply sends use the same Generate pre-hooks,
post-hook trusted-parent consent and one-time input/attachment commitment.
Text Completion output cleanup receives bounded context/Instruct stopping fields
and the single-line switch through its public settings snapshot, with source
text defaults when absent. Cleanup applies source switch defaults consistently
in browser and native output processing. Text paths emit mutable
`generate_after_data`, not the Chat Completion-only settings-ready event, while
retaining ordinary dispatch consent and stream startup.
Text streaming publishes credential-redacted cumulative packets and retained
alternate replies to the source renderer before final publication. Cancelling
from a progress observer prevents later frames in the same network chunk from
being accepted.
It does not read unbound browser power-user fields;
private prompt/connection fields remain outside that projection.
Old detached-send routes are removed. Actual installed-source iframe lifecycle
proof covers rebuild and streaming separately from minimal bridge fixtures.
Source display reads accept WebM Info/Tracks before media clusters and use the
same bounded track/block parser as generation input. Empty timecode-only clusters
and truncated containers are rejected instead of being exposed as playable media.
MP4 display and upload inspection accept standard 64-bit box lengths and a final
box extending to EOF, matching the generation input length rules. Truncated,
undersized and out-of-file boxes still reject; successful reads preserve all bytes.

Native `textCompletionSettings` reads the saved Text Generation WebUI sampling,
model and structured generation options into a fresh bounded snapshot even when
another backend is active. It excludes connection URLs, credentials, private
extensions and unlisted fields. Mutating the returned data does not save it.
The `browser-v202` context exposes this projection through the existing owned
macro snapshot with independent data approval and the combined 1 MiB context
limit. Refresh replaces its private snapshot without invalidating detached drafts;
failed or retired owners cannot read it. Prior grants do not authorize the expansion.

The `browser-v201` source scope bridge preserves indexed JSON-null object values,
ignores non-string conversion types and retains callback closures without coercing
or executing them. Scope ownership, graph bounds and no-replay rules are unchanged.
Native VM `getTextTokens` accepts the source `NERD` and `NERD2` IDs using the
bundled NerdStash models, including raw token IDs and non-enumerable SentencePiece
`chunks`. Explicit families do not follow the active Chat Completion model.
Empty text and UTF-8 input use the same encoder as the source endpoints; the
1 MiB input and 65,536-ID output limits still apply without remote dispatch.
Data-approved browser `getContext().getCharacterSource` shares the source script
reader under `browser-v206`. Its time and device context bindings also share the
existing module functions: `timestampToMoment`, `humanizedDateTime`, `isMobile`
and `shouldSendOnEnter`. Native default lookup follows the owned drafted group
member only inside its callback chain; unrelated and finished group callbacks have
no default card. Truthy non-string explicit source values retain their detached,
credential-redacted shape instead of falling through to another provenance field.
Neither reader fetches the returned source.

`browser-v208` also binds context and tokenizer-module `getTokenizerModel()` to
the shared native selector via the initialized/refreshed macro snapshot. Matching
OpenRouter architecture observations remain account/connection-bound. Synchronous
reads do not dispatch requests; failed or retired snapshots reject. This is model
selection only, not browser token encoding or a change to estimated sync counts.
Explicit Text Completion OpenRouter checks now also retain bounded recognized
architecture metadata. Source priority is OpenAI/Azure/DeepSeek, then the active
OpenRouter catalog and saved Chat Completion OpenRouter name fallback, then the
remaining Chat Completion selectors. Account, settings, vault, failure and expiry
fences apply to both catalog kinds without implicit requests.

Native VM synchronous `getTokenCount` also uses the saved offline Text Completion
selector for Kobold, Horde, NovelAI and Text Generation WebUI. Raw family counts
add explicit padding without Chat Completion overhead or its shadow-count switch.
Live model/selector changes apply to the next call; remote API tokenizers require
the async API and never silently fall back to an estimate. Empty/non-string text
still returns zero, and the existing UTF-8 and bounded-worker limits apply.

`setChatMessages` now keeps `swipe_info` in its original array representation
when editing only the selected message's `extra`; it updates that swipe's
metadata without converting the full field to an object. Missing arrays are
materialized only when needed, retaining sibling swipe metadata and the source
projection across reloads.

Native macro-like explicit removal follows the source's first `regex.source`
match regardless of flags or which live script registered it. Returned handles
also perform a fresh source lookup: an ignored duplicate can remove the first
registration, and an older handle can remove a later re-registration. Calls from
retired owners remain fenced. Automatic script cleanup stays owner-scoped and
does not invoke this global explicit-removal behavior.

Native script-file import follows source Toolbar identity and enablement semantics:
all roots and folder children get fresh IDs, roots are disabled, child enablement
is retained, and repeated/colliding inputs create independent copies. Legacy
`buttons` documents convert to the current script shape. Native import retains
opaque script fields and enters a revision-checked draft rather than starting code.
Whole-scope JSON restore is separate and preserves original IDs and switches.

Chat Completion activation migrates legacy provider/model names, post-processing,
media and system-prompt flags, and OpenRouter catalog preferences before Helper
before-change callbacks. HTTP activation uses the same migration. Named preset
bytes remain unchanged; callback edits still win and connection changes still
require consent. Migration retains the source's ordered deletion: repeated old
keys are not alternative cases (for example, `image_inlining:true` alone does not
set `media_inlining`, and non-alphabetical legacy OpenRouter sorting is removed
without replacing the current sort preference).

Approved-browser source token-budget queries now also consume the shared text
macro snapshot for Kobold, Horde, Text Generation WebUI and NovelAI. Model caps,
Erato's ten-token reservation and a currently observed Kayra tier 1 limit are
preserved without implicit provider checks. Explicit refresh updates both limits;
retirement and failed refreshes fence later reads. Chat Completion still reads
its live preset limits. Source response overrides, negative budgets and unknown
backend 1487/0 fallbacks are unchanged. This does not establish exact tokenization
or the remaining full preset/Prompt Manager semantics.
Native and approved-browser `ctx.maxContext` separately expose the raw context
slider. Novel model/subscription caps and Erato reservation apply to budget queries
and macros, not that field; browser refresh and retirement still fence the read.

Raw Helper depth World Info entries are emitted once even when the source scanner
also exposes them as `customDepthWI` extension prompts. This preserves the
`generateRaw` behavior expected by JS-Slash-Runner 4.12.2+ and avoids duplicating
selected lore at its configured depth; `with_depth_entries:false` still suppresses
that insertion. Source `RolePrompt.image` arrays on replacement history rows also
retain their order and attach every bounded validated image in active and raw
Helper calls without persisting the transient rows. The end-to-end regression is
covered by `api-v1-tavern-helper-generation.test.js`.

