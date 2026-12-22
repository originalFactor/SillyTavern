# Characters and personas

## On this page

- [GET /api/v1/characters](#ep-get-api-v1-characters)
- [POST /api/v1/characters](#ep-post-api-v1-characters)
- [GET /api/v1/characters/{characterId}](#ep-get-api-v1-characters-characterid)
- [PUT /api/v1/characters/{characterId}](#ep-put-api-v1-characters-characterid)
- [DELETE /api/v1/characters/{characterId}](#ep-delete-api-v1-characters-characterid)
- [PUT /api/v1/characters/{characterId}/avatar](#ep-put-api-v1-characters-characterid-avatar)
- [GET /api/v1/characters/{characterId}/chats/history-brief](#ep-get-api-v1-characters-characterid-chats-history-brief)
- [GET /api/v1/characters/{characterId}/chats](#ep-get-api-v1-characters-characterid-chats)
- [POST /api/v1/characters/{characterId}/chats](#ep-post-api-v1-characters-characterid-chats)
- [GET /api/v1/characters/{characterId}/export](#ep-get-api-v1-characters-characterid-export)
- [POST /api/v1/characters/import](#ep-post-api-v1-characters-import)
- [GET /api/v1/personas](#ep-get-api-v1-personas)
- [POST /api/v1/personas/context/resolve](#ep-post-api-v1-personas-context-resolve)
- [POST /api/v1/personas/context/activate](#ep-post-api-v1-personas-context-activate)
- [GET /api/v1/personas/chat-lock](#ep-get-api-v1-personas-chat-lock)
- [DELETE /api/v1/personas/chat-lock](#ep-delete-api-v1-personas-chat-lock)
- [PUT /api/v1/personas/{personaId}](#ep-put-api-v1-personas-personaid)
- [DELETE /api/v1/personas/{personaId}](#ep-delete-api-v1-personas-personaid)
- [POST /api/v1/personas/{personaId}/select](#ep-post-api-v1-personas-personaid-select)

<a id="ep-get-api-v1-characters"></a>

## GET /api/v1/characters

**METHOD**: `GET`

**ENDPOINT**: `/api/v1/characters`

List characters using stable filename-based identifiers.

**PARAMS**
- None.

**HEADERS**
- No endpoint-specific headers. Apply the [global authentication and content-type rules](../chapters/global-concepts.md).

**BODY**
- None.

**RETURN**
- See the HTTP status and response schema in OpenAPI.

<a id="ep-post-api-v1-characters"></a>

## POST /api/v1/characters

**METHOD**: `POST`

**ENDPOINT**: `/api/v1/characters`

Create a V1/V2/V3 character card without rewriting its schema or unknown fields.

**PARAMS**
- None.

**HEADERS**
- No endpoint-specific headers. Apply the [global authentication and content-type rules](../chapters/global-concepts.md).

**BODY**
- Required `application/json`
  - `characterId` (string, required)
  - `card` (object, required)

**RETURN**
- `201`: Card created with its revision digest.
- `409`: ID already exists or an active generation fences this character.

<a id="ep-get-api-v1-characters-characterid"></a>

## GET /api/v1/characters/{characterId}

**METHOD**: `GET`

**ENDPOINT**: `/api/v1/characters/{characterId}`

Read a normalized character card.

**PARAMS**
- `characterId` (path, required; string): Character avatar filename without `.png`.

**HEADERS**
- No endpoint-specific headers. Apply the [global authentication and content-type rules](../chapters/global-concepts.md).

**BODY**
- None.

**RETURN**
- See the HTTP status and response schema in OpenAPI.

<a id="ep-put-api-v1-characters-characterid"></a>

## PUT /api/v1/characters/{characterId}

**METHOD**: `PUT`

**ENDPOINT**: `/api/v1/characters/{characterId}`

Replace the exact inspected card revision, preserving its existing PNG image.

**PARAMS**
- `characterId` (path, required; string): Character avatar filename without `.png`.

**HEADERS**
- No endpoint-specific headers. Apply the [global authentication and content-type rules](../chapters/global-concepts.md).

**BODY**
- Required `application/json`
  - `card` (object, required)
  - `expectedRevision` (string, required)

**RETURN**
- `200`: Updated card document with new revision.
- `409`: Stale revision or character has an active generation.

<a id="ep-delete-api-v1-characters-characterid"></a>

## DELETE /api/v1/characters/{characterId}

**METHOD**: `DELETE`

**ENDPOINT**: `/api/v1/characters/{characterId}`

Delete a revision-checked character; associated chat deletion requires an explicit flag.

**PARAMS**
- `characterId` (path, required; string): Character avatar filename without `.png`.
- `expectedRevision` (query, required; string)
- `deleteChats` (query; boolean)

**HEADERS**
- No endpoint-specific headers. Apply the [global authentication and content-type rules](../chapters/global-concepts.md).

**BODY**
- None.

**RETURN**
- `200`: Character deleted.
- `409`: Stale revision

<a id="ep-put-api-v1-characters-characterid-avatar"></a>

## PUT /api/v1/characters/{characterId}/avatar

**METHOD**: `PUT`

**ENDPOINT**: `/api/v1/characters/{characterId}/avatar`

Replace the PNG avatar while retaining the card and checking its revision.

**PARAMS**
- `characterId` (path, required; string): Character avatar filename without `.png`.

**HEADERS**
- No endpoint-specific headers. Apply the [global authentication and content-type rules](../chapters/global-concepts.md).

**BODY**
- Required `application/json`
  - `expectedRevision` (string, required)
  - `dataBase64` (string, required): Canonical base64 PNG or APNG bounded to 4 MiB.

**RETURN**
- `200`: Updated card document and revision.
- `409`: Stale revision or active generation.
- `422`: Invalid PNG image.

<a id="ep-get-api-v1-characters-characterid-chats"></a>

## GET /api/v1/characters/{characterId}/chats

**METHOD**: `GET`

**ENDPOINT**: `/api/v1/characters/{characterId}/chats`

List JSONL chats for a character.

**PARAMS**
- `characterId` (path, required; string): Character avatar filename without `.png`.

**HEADERS**
- No endpoint-specific headers. Apply the [global authentication and content-type rules](../chapters/global-concepts.md).

**BODY**
- None.

**RETURN**
- See the HTTP status and response schema in OpenAPI.

<a id="ep-get-api-v1-characters-characterid-chats-history-brief"></a>

## GET /api/v1/characters/{characterId}/chats/history-brief

**METHOD**: `GET`

**ENDPOINT**: `/api/v1/characters/{characterId}/chats/history-brief`

Read source-format character chat summaries, sorted by filename descending. This read-only endpoint supports native JS-Slash-Runner `getPastCharacterChats(index)`; the native VM resolves the source catalog index against its inspected character snapshot before requesting the matching character ID.

Summaries omit Helper-specific `ch_name` and `avatar_url`. Reads are bounded to 512 files, 8 MiB per file, 10000 messages per file and 32 MiB total. Unsafe, corrupt or oversized files fail rather than returning partial results. Responses use `Cache-Control: no-store`.

**PARAMS**
- `characterId` (path, required; string): Character avatar filename without `.png`.

**RETURN**
- `200`: Source-format summary array; no chat or metadata writes.
- `404`: Character not found.
- `413`: A history bound was exceeded.
- `422`: A transcript is unsafe or malformed.

<a id="ep-post-api-v1-characters-characterid-chats"></a>

## POST /api/v1/characters/{characterId}/chats

**METHOD**: `POST`

**ENDPOINT**: `/api/v1/characters/{characterId}/chats`

Create a new chat, optionally seeded with the character greeting.

**PARAMS**
- `characterId` (path, required; string): Character avatar filename without `.png`.

**HEADERS**
- No endpoint-specific headers. Apply the [global authentication and content-type rules](../chapters/global-concepts.md).

**BODY**
- Required `application/json`
  - `chatId` (string, required)
  - `firstMessage` (string): A nonempty override supplies one greeting. Omitted or empty uses the card's `first_mes` and `alternate_greetings` as ordered swipes. Macros and AI-output regex run in order. If the processed main greeting is empty, the first alternate becomes current. An existing chat ID is rejected before evaluation. Global variable changes can precede transcript publication.
  - `nativeContext` (object): Optional device and UI facts used during preparation. Preview does not save variable changes; a generation can save them before provider completion. Arbitrary script injection is not accepted.
    - `input` (string): Current composer draft, including when requesting regenerate/continue.
    - `locale` (string): Valid BCP-47 device locale.
    - `timeZone` (string): Valid IANA device time-zone identifier.
    - `isMobile` (boolean)
    - `firstDisplayedMessageId` (integer): Zero-based visible transcript message, excluding the JSONL metadata header.
    - `lastGenerationType` (string): Previously observed generation type for preview; actual dispatch uses its accepted type.

**RETURN**
- `201`: Chat created.
- `409`: Chat already exists.

<a id="ep-get-api-v1-characters-characterid-export"></a>

## GET /api/v1/characters/{characterId}/export

**METHOD**: `GET`

**ENDPOINT**: `/api/v1/characters/{characterId}/export`

Export the current character as JSON, PNG or a bounded CHARX archive.

**PARAMS**
- `characterId` (path, required; string): Character avatar filename without `.png`.
- `format` (query; string, json | png | charx)

**HEADERS**
- No endpoint-specific headers. Apply the [global authentication and content-type rules](../chapters/global-concepts.md).

**BODY**
- None.

**RETURN**
- `200`: Native file-picker envelope.
  - `application/json` response
    - `fileName` (string, required)
    - `mimeType` (string, required)
    - `dataBase64` (string, required)

<a id="ep-post-api-v1-characters-import"></a>

## POST /api/v1/characters/import

**METHOD**: `POST`

**ENDPOINT**: `/api/v1/characters/import`

Import one JSON, PNG/APNG or CHARX card using a caller-owned character ID.

**PARAMS**
- None.

**HEADERS**
- No endpoint-specific headers. Apply the [global authentication and content-type rules](../chapters/global-concepts.md).

**BODY**
- Required `application/json`
  - `characterId` (string, required)
  - `format` (string, required)
  - `dataBase64` (string, required)

**RETURN**
- `201`: Imported card document with revision.
- `413`: Card or image exceeds the documented size limit.
- `422`: Malformed or unsupported card format.

<a id="ep-get-api-v1-personas"></a>

## GET /api/v1/personas

**METHOD**: `GET`

**ENDPOINT**: `/api/v1/personas`

Read a persona-only catalog with independent selectedId/defaultId and a revision independent of provider settings.

**PARAMS**
- None.

**HEADERS**
- No endpoint-specific headers. Apply the [global authentication and content-type rules](../chapters/global-concepts.md).

**BODY**
- None.

**RETURN**
- `200`: Persona catalog with `revision`, `selectedId`, `defaultId`, `username` and `personas`. `defaultId` is the configured default avatar ID, or an empty string when unset; reading never selects it or rewrites an orphaned marker.
  `username` is the active chat display name from native settings (default `User`),
  not the authenticated handle and not inferred from the selected descriptor's
  name. It is covered by the Persona revision and also returned by successful
  save/select/delete operations. Reads do not rewrite settings. No unrelated
  settings or credentials are returned.
  Each entry includes its source-shaped `connections` metadata (an empty array
  when absent). Reading connections never resolves targets or activates a Persona.

<a id="ep-post-api-v1-personas-context-resolve"></a>

## POST /api/v1/personas/context/resolve

Advertised by `resources.personaContext`. A read-only resolution; POST places
the explicit context in the body, not the URL. Global authentication applies.

**BODY**
```json
{ "selection": { "kind": "character", "id": "ada", "chatId": "conversation" } }
```
`kind` is `character` or `group`. Both IDs are safe native identifiers within
240 UTF-8 bytes. Group chats must be attached to the inspected group.

**RETURN**
- `200`: `{ selection, revision, personaRevision, chatRevision, selectedId,
  proposedId, reason, choices, autoLock, lockedId, warnings, needsApply }`.
  Revisions are SHA-256 strings. The combined `revision` is scoped to the
  authenticated account, data root, target, complete transcript, Persona state,
  automatic-lock/multi-connection policies and avatar availability. Provider-only
  changes do not invalidate Persona decisions. No provider data is returned.
- If the current avatar is unavailable, propose repair from available registered
  image files in filename order. With auto-lock, this repair takes precedence
  over an existing chat lock, connections and the default. Otherwise, use the
  valid chat lock → connected Personas → valid default → current or repaired
  Persona. Activation is explicit even when auto-lock is on. Unavailable
  references produce warnings; resolution never repairs them, selects a Persona
  or writes a lock. This does not import the source browser's arbitrary-avatar
  inventory or regenerate existing first messages.
- Connection candidates retain source descriptor order. As in the source's
  automatic-selection helper, matching compares the connection `id` to the
  character avatar or group ID, independently of its `type`. Metadata is not an
  authorization grant. Only registered Personas with available regular avatar
  files are candidates; arbitrary avatar files are not imported automatically.
- `reason` is `chat`, `connection`, `default`, `current`, `choice` or `none`.
  When multiple candidates exist and `persona_allow_multi_connections` is true,
  `reason: "choice"` returns unique `{ id, name }` choices without preselecting
  one. `autoLock` reports `persona_auto_lock`; it does not authorize a write.
- `400`: invalid context; `404`: missing target/attached chat; `409`: changed
  inspection; `413`: native catalog limits or chat above 8 MiB/10000 rows;
  `422`: malformed/unsafe storage, avatar or policy. Responses are `no-store`.

<a id="ep-post-api-v1-personas-context-activate"></a>

## POST /api/v1/personas/context/activate

Explicitly apply the inspected decision. The body contains `selection` and
`expectedRevision` from the resolver. For `reason: "choice"`, also provide
`personaId`: one returned candidate, or `""` to decline connected Personas and
fall back to default/current. Omitting a required choice returns
`409 confirmation_required`; supplying a choice in any other case is invalid.

Activation rechecks the combined token, target membership, request lifetime,
data-root ownership and active/unresolved generation fences. It preserves other
settings and transcript fields. Selecting a different Persona can apply the
configured auto-lock only to the selected chat's `chat_metadata.persona`;
merely retaining the current identity does not create a lock. A legacy `null`
lock is treated as unlocked. Headerless group history gets one metadata header
only if needed. Orphaned chat/default references are cleaned only on this
explicit action. No other chats are scanned. Unchanged active identity retains
its current display-name alias. A no-op does not rewrite files.

`200` returns `{ context, catalog, greeting? }`: the fresh resolver document and
the normal Persona catalog. A real character-chat identity switch also returns
`greeting: { refreshed, chatRevision, warnings }`. Its revision matches the
returned context; warnings contain `macroWarnings`, `regexWarnings` and
`macroStateChanges: { local, global }`.

Following the source Persona trigger, only an untainted chat containing exactly
one non-user, non-system message can rebuild its greeting. The newly saved
Persona is used for the main and alternate greetings through the native macro
and regex worker. A nonempty result replaces the entire old message, including
old swipes and reasoning, while preserving the metadata header and unrelated
chat metadata. Macro effects are staged across greetings; global effects precede
the atomic transcript/local-variable publication. Owner, Persona, card, chat and
generation fences are rechecked after awaits. A skipped refresh returns
`refreshed: false`. Group activation and an unchanged identity do not invoke this
path. Ordinary Persona selection/saves do not implicitly scan a chat.

The client reloads the transcript after a successful activation without discarding
the composer draft. With auto-lock disabled, a fresh resolver can still report
multiple choices after selection: no persistent context lease was created.
Clients may remember successful approval only for their current view; explicit
reload or a new chat entry resolves again. This is not browser automatic
selection, a card-editor form submission, or a group reload.

Read errors above apply. `409` also rejects stale revisions, unavailable owners,
active/unresolved admissions and missing required choice. Settings/chat publication
is **not transactional**. A later failure reports nonretryable `unknown`, not
success: inspect both resources before deciding a new action. Neither network
failure nor cancellation proves a submitted activation was rolled back. Never
automatically replay it.

<a id="ep-get-api-v1-personas-chat-lock"></a>

## GET /api/v1/personas/chat-lock

Inspect the legacy `chat_metadata.persona` lock for one explicit character chat.
Advertised by `resources.personaChatLockCleanup`; no automatic selection is implied.

**PARAMS**
- `characterId`, `chatId` (query, required; strings).

**HEADERS / BODY**
- Global authentication rules apply; no body. Responses are `Cache-Control: no-store`.

**RETURN**
- `200`: `{ characterId, chatId, revision, personaId }`. Empty `personaId` means no lock. The revision is scoped to the account and chat and covers the complete transcript, not just the lock. Reads never alter settings or chat data.
- `400`: Missing/invalid context; `404`: missing chat; `413`: more than 8 MiB or 10000 messages; `422`: unsafe storage, malformed UTF-8/JSONL/header or invalid lock ID.

<a id="ep-delete-api-v1-personas-chat-lock"></a>

## DELETE /api/v1/personas/chat-lock

Clear only the inspected legacy lock, including an orphaned ID after partial deletion.

**PARAMS**
- `characterId`, `chatId`, `expectedRevision` (query, required; strings). Use the revision from the lock read above.

**HEADERS / BODY**
- Global authentication rules apply; no body.

**RETURN**
- `200`: Updated lock document. All other header/metadata fields and message data survive. An absent lock is a no-op; legacy headerless history stays headerless. The Persona catalog/selection is unchanged.
- Read errors above also apply. `409` rejects stale/missing revisions, active or unresolved generations, and unavailable data-root ownership. Reload and inspect; never automatically replay a mutation.

<a id="ep-put-api-v1-personas-personaid"></a>

## PUT /api/v1/personas/{personaId}

**METHOD**: `PUT`

**ENDPOINT**: `/api/v1/personas/{personaId}`

Save a persona using standard SillyTavern name/description/placement settings. A missing avatar file is initialized from the packaged default user PNG; existing avatar bytes remain unchanged.

**PARAMS**
- `personaId` (path, required; string)

**HEADERS**
- No endpoint-specific headers. Apply the [global authentication and content-type rules](../chapters/global-concepts.md).

**BODY**
- Required `application/json`
  - `expectedRevision` (string, required)
  - `name` (string, required)
  - `description` (string, required)
  - `title` (string)
  - `position` (integer)
  - `depth` (integer)
  - `role` (integer)
  - `lorebook` (string): Existing native book name; empty clears the Persona binding.
  - `select` (boolean)
  - `isDefault` (boolean): `true` sets this Persona as default. `false` clears the marker only if this Persona is currently the default; another Persona's default marker is preserved. Omitting the field leaves it unchanged. This does not change the selected Persona unless `select: true` is also supplied. Advertised by `resources.personaDefaults`.
  - `connections` (array): At most 512 `{ type: "character" | "group", id: string }` records. IDs must be non-blank, at most 1024 characters and contain no control characters. Omission retains the existing list; `[]` clears it. Order, duplicates and additional JSON fields are retained. Referenced resources need not exist. These are source connection IDs, not an authorization grant or an automatic selection request. Advertised by `resources.personaConnections`.

**RETURN**
- `200`: Updated persona catalog. Unknown descriptor fields are preserved.
- `400`: Invalid name, description, title, `isDefault` flag or connections.
- `409`: Persona revision changed.
- `413`: Persona catalog exceeds 128 registered names, 128 descriptors (including orphans), or 4 MiB of descriptor JSON. Creation, selection and World Info binding validate the planned catalog before publishing settings, avatar bytes, chat locks or a new book; orphan descriptors are never silently removed.
- `422`: Persona placement/role/depth is invalid.

Connection edits participate in the same Persona revision and data-root owner
fence as other metadata edits. Unrelated descriptors, provider settings and
stored history are preserved. Automatic Persona selection across character/group
chat changes and new lock persistence remain separate compatibility gaps.

<a id="ep-delete-api-v1-personas-personaid"></a>

## DELETE /api/v1/personas/{personaId}

**METHOD**: `DELETE`

**ENDPOINT**: `/api/v1/personas/{personaId}`

Remove a persona and its avatar while preserving existing chat messages.

**PARAMS**
- `personaId` (path, required; string)
- `expectedRevision` (query, required; string)
- `characterId`, `chatId`, `expectedChatRevision` (query, optional together): Inspect `/personas/chat-lock` first. Only this chat's lock is cleared, and only when its stored avatar ID equals the deleted Persona. Omitting all three fields leaves every chat unchanged; no global scan occurs.

**HEADERS**
- No endpoint-specific headers. Apply the [global authentication and content-type rules](../chapters/global-concepts.md).

**BODY**
- None.

**RETURN**
- `200`: Updated Persona catalog. Deleting the selected Persona activates the first remaining descriptor in catalog order, not the configured default. With no descriptors left, selection is cleared and the active name becomes `User`. Deleting an unselected Persona does not change the active selection or name. Only the deleted Persona's own default marker is cleared.
- `400`: Invalid target/successor ID or incomplete chat context.
- `404`: Persona or explicitly selected chat not found.
- `409`: Stale Persona/chat revision, active/unresolved generation or unavailable data-root owner prevents publication. A distinct `error.code: "unknown"` means a later avatar/lock cleanup failed after catalog publication; inspect the catalog, avatar and selected chat before retrying. No multi-file transaction or automatic rollback/retry is promised. The standalone lock-clear endpoint can remove an orphaned lock after inspection.
- `413`: Explicitly selected chat exceeds the complete-snapshot limits.
- `422`: Invalid successor placement or unsafe/malformed selected chat; deletion is not published.

<a id="ep-post-api-v1-personas-personaid-select"></a>

## POST /api/v1/personas/{personaId}/select

**METHOD**: `POST`

**ENDPOINT**: `/api/v1/personas/{personaId}/select`

Select the persona for subsequent generation requests without rewriting existing history.

**PARAMS**
- `personaId` (path, required; string)

**HEADERS**
- No endpoint-specific headers. Apply the [global authentication and content-type rules](../chapters/global-concepts.md).

**BODY**
- Required `application/json`
  - `expectedRevision` (string, required)

**RETURN**
- `200`: Updated persona catalog.
