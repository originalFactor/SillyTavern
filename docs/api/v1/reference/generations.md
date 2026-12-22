# Generations

## On this page

- [GET /api/v1/generations](#ep-get-api-v1-generations)
- [POST /api/v1/generations](#ep-post-api-v1-generations)
- [GET /api/v1/generations/{requestId}](#ep-get-api-v1-generations-requestid)
- [POST /api/v1/generations/{requestId}/acknowledge](#ep-post-api-v1-generations-requestid-acknowledge)
- [POST /api/v1/generations/{requestId}/cancel](#ep-post-api-v1-generations-requestid-cancel)
- [GET /api/v1/generations/{requestId}/events](#ep-get-api-v1-generations-requestid-events)
- [POST /api/v1/generations/{requestId}/tool-batches/{batchId}/{action}](#ep-post-api-v1-generations-requestid-tool-batches-batchid-action)
- [GET /api/v1/generations/by-client/{clientRequestId}](#ep-get-api-v1-generations-by-client-clientrequestid)
- [POST /api/v1/generations/by-client/{clientRequestId}/abandon](#ep-post-api-v1-generations-by-client-clientrequestid-abandon)
- [POST /api/v1/generations/preview](#ep-post-api-v1-generations-preview)

<a id="ep-get-api-v1-generations"></a>

## GET /api/v1/generations

**METHOD**: `GET`

**ENDPOINT**: `/api/v1/generations`

Discover scoped active, uncertain and historical request identities without replay.

**PARAMS**
- `characterId` (query, required; string)
- `chatId` (query, required; string)
- `targetKind` (query; string, character | group)
- `limit` (query; integer)
- `before` (query; string)
- `unresolvedOnly` (query; boolean)

**HEADERS**
- No endpoint-specific headers. Apply the [global authentication and content-type rules](../chapters/global-concepts.md).

**BODY**
- None.

**RETURN**
- `200`: Page of matching generation records, including older records.
  - `application/json` response
    - `generations` (array of object, required)
    - `hasMore` (boolean, required)
    - `nextBefore` (string or null, required)
- `503`: Journal integrity or synchronization could not be verified.

<a id="ep-post-api-v1-generations"></a>

## POST /api/v1/generations

**METHOD**: `POST`

**ENDPOINT**: `/api/v1/generations`

Start an idempotent generation.

Supported text protocols: Chat Completions (`openai`, `custom`, `openrouter`,
`deepseek`, `xai`, `azure_openai`), Anthropic Messages (`claude`) and Google
GenerateContent (`makersuite`, `vertexai`). They share durable admission, single
dispatch and unknown-outcome handling. See [provider protocol configuration](provider-credentials.md#managed-provider-protocols).
Bounded redacted `reasoningSignature` is retained in observations and, when its
reasoning remains unchanged, in the committed message's `extra.reasoning_signature`.
Regeneration retains old swipe signatures; a new unsigned replacement or continuation
does not inherit an obsolete signature.

The admitted active Chat Completion `custom_prompt_post_processing` setting
formats the private provider messages for both OpenAI and custom connections.
`merge` (also legacy `claude`) joins adjacent roles; `semi` also converts later
system messages to user messages; `strict` additionally inserts the configured
prompt placeholder where required. `single` produces one user message with source
speaker labels. The `_tools` variants of merge/semi/strict preserve tool calls and
individual tool-result rows; the other modes remove call metadata and convert
tool-result roles as in the source. These modes do not authorize any tool execution.
Unknown or empty modes leave messages unchanged.

Formatting follows awaited `chat_completion_settings_ready` listeners and precedes
model-specific role normalization. A custom YAML `messages` replacement keeps the
source override ordering and is not formatted again. Later settings changes do not
alter an admitted generation's mode. Stored transcripts and prompt previews remain
pre-wire; this transformation neither writes transcript rows nor adds token fitting.

The admitted `power_user.request_token_probabilities` switch requests five token
alternatives (`logprobs:true`, `top_logprobs:5`) from compatible Chat Completions.
OpenAI vision, GPT-4.5, o1/o3/o4, GPT-5 and GPT-6 Astra model restrictions suppress
that default; custom endpoints retain the source custom-provider behavior.
Custom body inclusion/exclusion and validated public settings-ready edits retain
their normal ordering. This does not add probability UI or token accounting.
Source-browser `generateRawData` preserves returned probabilities in its actual
one-shot envelope; ordinary generation retains its existing normalized result.

For saved custom connections, body/include, root-exclude and header YAML expand
native macros in source order before public settings-ready callbacks. Expansion
uses the admitted settings snapshot plus the current character/chat macro frame;
variable effects publish before dispatch under the generation fence. Private
connection strings never enter the prompt worker, callbacks or journal. Tool
follow-ups reuse that expansion; each selected group speaker prepares its own
frame. Preview and duplicate/restored observation never repeat these effects.
Macro-limit errors fail before dispatch without exposing the private text.

**PARAMS**
- None.

**HEADERS**
- No endpoint-specific headers. Apply the [global authentication and content-type rules](../chapters/global-concepts.md).

**BODY**
- Required `application/json` (`GenerationInput` schema)
  - `characterId` (string, required)
  - `chatId` (string, required)
  - `clientRequestId` (string, required)
  - `type` (string)
  - `input` (string)
  - `maxChatHistory` (integer, 0..10000): Maximum stored conversation messages. The current normal-turn input is additional; zero excludes stored history.
  - `rawPrompt` (object): Preset-independent ordered prompt plan, advertised by `resources.rawPromptLifecycle`, for all four character generation types and their previews. Cannot be combined with `promptOverrides`. Group normal/regenerate/continue plans and member previews are separately advertised by `resources.groupChatRawPrompt`; group quiet remains unsupported. This is native lifecycle support, not additional helper `generateRaw` configuration fields.
    - `ordered_prompts`: At most 128 source placeholders or literal `{ role: "system" | "user" | "assistant", content: string }` rows. The positional `chat_history`, `user_input` and `dialogue_examples` slots accept mixed case; other field keys remain exact. Empty custom content is skipped, but whitespace-only content is retained. Raw assembly does not apply saved Prompt Manager ordering or token fitting. See the `GenerationInput` OpenAPI schema for supported fields and shared UTF-8 limits.
    - `max_chat_history`: A number in `0..10000` or `"all"`; clips automatic stored history only. Explicit `overrides.chat_history.prompts` replace automatic history without changing saved transcript rows.
    - `quiet` returns its observed output with `committed:false`, never a transcript row. `regenerate` removes the selected reply only in memory and preserves its swipe alternatives on success. Cancellation, failure and interrupted SSE never commit replacements or staged user rows.
    - `continue` uses the actual last stored assistant reply as a separate control tail after caller ordering and depth injections. Neither clipping nor replacement history can remove/replace that target. The configured `continue_nudge_prompt` follows it with `lastChatMessage` expansion unless `continue_prefill` is enabled; prefill leaves the assistant target last. No empty user slot or `send_if_empty` filler is inserted for empty continuation input. Successful output extends only the selected swipe. Missing/user/system/tool-invocation targets reject before provider dispatch.
    - The same durable caller-key identity and restart observation apply to raw plans. Changing a plan under the same key returns `409`; re-observation never replays provider work. Preparation may persist macro metadata at the documented pre-dispatch boundary, including quiet requests; preview never persists it.
  - `promptOverrides` (object): Temporary fields for ordinary character prompt assembly, advertised by `resources.promptFieldOverrides`. Its seven text fields support normal, quiet, regenerate and continue; retains active Prompt Manager order, roles, enablement and card main/PHI overrides. Does not edit saved cards, Persona settings or presets. Each string is limited to 262144 UTF-8 bytes and the complete serialized object to 1 MiB. Empty strings suppress fields; omitted fields keep their saved values. Included in caller-key identity, so changing an override with the same `clientRequestId` returns `409` without redispatch. Cannot be combined with `rawPrompt`; group requests are unsupported.
    - `world_info_before`, `world_info_after` (string): Replace the corresponding World Info text after scanning.
    - `persona_description`, `char_description`, `char_personality`, `scenario` (string): Replace the corresponding prompt and World Info scan fields. Existing Persona placement rules still apply.
    - `dialogue_examples` (string): Replace character dialogue examples; an empty string also suppresses World Info examples.
    - `chat_history` (object): Advertised separately by `resources.promptHistoryOverrides`; normal character generation/preview only. Other turn types return `422` before admission. Replaces prompt history, never the stored transcript.
      - `prompts` (array, at most 10000): Chronological `{ role: "system" | "user" | "assistant", content: string }` rows. Contents expand macros without stored-message regex. Omission keeps automatic history; explicit replacements bypass `maxChatHistory` clipping and retain the current submitted input separately. An empty array suppresses stored history and automatic character-depth, author-note and Persona-depth injections. Replacement conversation rows, excluding system rows, drive World Info scanning.
      - `with_depth_entries` (boolean): Defaults to true. False suppresses World Info depth injections, not ordinary before/after text or other injections.
      - `author_note` (string): Temporary text using native author-note placement; empty suppresses stored note text. Does not change persistent note metadata, even when macro variables are saved.
  - `tools` (array of object): OpenAI function definitions within 256 KiB. Requires enabled Chat Completion function calling, a supported OpenAI-compatible Chat Completion provider, and character normal/regenerate generation. Anthropic Messages, Google GenerateContent and Perplexity are unsupported for client tools. Catalogs never authorize execution.
  - `stream` (boolean)
  - `nativeContext` (object): Optional device and UI facts used during preparation. Preview does not save variable changes; a generation can save them before provider completion. Arbitrary script injection is not accepted.
    - `input` (string): Current composer draft, including when requesting regenerate/continue.
    - `locale` (string): Valid BCP-47 device locale.
    - `timeZone` (string): Valid IANA device time-zone identifier.
    - `isMobile` (boolean)
    - `firstDisplayedMessageId` (integer): Zero-based visible transcript message, excluding the JSONL metadata header.
    - `lastGenerationType` (string): Previously observed generation type for preview; actual dispatch uses its accepted type.
  - `overrides` (object): Per-request sampling overrides. Never exposes credentials or base URLs.
    - `model` (string)
    - `temperature` (number)
    - `maxTokens` (integer)
    - `frequencyPenalty` (number)
    - `presencePenalty` (number)
    - `topP` (number)
    - `stop` (array of string)

**RETURN**
- `202`: Generation accepted.
  - `application/json` response (`GenerationAccepted` schema)
    - `requestId` (string, required)
    - `status` (string, required)
    - `seq` (integer, required)
    - `idempotent` (boolean, required)
    - `snapshotUrl` (string, required)
    - `eventUrl` (string, required)
    - `cancelUrl` (string, required)

<a id="ep-get-api-v1-generations-requestid"></a>

## GET /api/v1/generations/{requestId}

**METHOD**: `GET`

**ENDPOINT**: `/api/v1/generations/{requestId}`

Poll the current generation snapshot after a disconnected SSE stream.

**PARAMS**
- `requestId` (path, required; string)

**HEADERS**
- No endpoint-specific headers. Apply the [global authentication and content-type rules](../chapters/global-concepts.md).

**BODY**
- None.

**RETURN**
- `200`: Current or restored snapshot; interrupted work is unknown and never replayed.
  - `application/json` response (`GenerationSnapshot` schema)
  - Claude hosted web-search responses may include up to 128 credential-redacted `citations` (256 KiB aggregate UTF-8) with HTTP(S) `url`, optional `title` and `citedText`, and optional character offsets. These are observation metadata; the API does not insert citation markers into saved transcript text.
- `404`: Request is not owned by this authenticated user.
- `503`: Snapshot could not be verified.

<a id="ep-post-api-v1-generations-requestid-acknowledge"></a>

## POST /api/v1/generations/{requestId}/acknowledge

**METHOD**: `POST`

**ENDPOINT**: `/api/v1/generations/{requestId}/acknowledge`

Confirm an inspected uncertain result after local processing has stopped.

**PARAMS**
- `requestId` (path, required; string)

**HEADERS**
- No endpoint-specific headers. Apply the [global authentication and content-type rules](../chapters/global-concepts.md).

**BODY**
- Required `application/json`
  - `expectedSeq` (integer, required)

**RETURN**
- `200`: Acknowledged snapshot; the old request is never replayed.
  - `application/json` response (`GenerationSnapshot` schema)
- `409`: The state changed or local processing is still active.
- `503`: Acknowledgement could not be synchronized.

<a id="ep-post-api-v1-generations-requestid-cancel"></a>

## POST /api/v1/generations/{requestId}/cancel

**METHOD**: `POST`

**ENDPOINT**: `/api/v1/generations/{requestId}/cancel`

Request cancellation; draining work remains cancelling and terminal races may be unknown.

**PARAMS**
- `requestId` (path, required; string)

**HEADERS**
- No endpoint-specific headers. Apply the [global authentication and content-type rules](../chapters/global-concepts.md).

**BODY**
- None.

**RETURN**
- `202`: Cancellation requested. Check the snapshot for the final result; the provider may still have completed the request.

<a id="ep-get-api-v1-generations-requestid-events"></a>

## GET /api/v1/generations/{requestId}/events

**METHOD**: `GET`

**ENDPOINT**: `/api/v1/generations/{requestId}/events`

Subscribe to SSE events. Clients should not automatically replay a generation.

**PARAMS**
- `requestId` (path, required; string)
- `afterSeq` (query; integer)

**HEADERS**
- No endpoint-specific headers. Apply the [global authentication and content-type rules](../chapters/global-concepts.md).

**BODY**
- None.

**RETURN**
- `200`: SSE event stream.
  - `text/event-stream` response

<a id="ep-post-api-v1-generations-requestid-tool-batches-batchid-action"></a>

## POST /api/v1/generations/{requestId}/tool-batches/{batchId}/{action}

**METHOD**: `POST`

**ENDPOINT**: `/api/v1/generations/{requestId}/tool-batches/{batchId}/{action}`

Batch claim, decline or complete result submission. A batch claim establishes ownership only; each call requires a durable per-call attempt before dispatch.

**PARAMS**
- `requestId` (path, required; string)
- `batchId` (path, required; string)
- `action` (path, required; string, claim | decline | results)

**HEADERS**
- No endpoint-specific headers. Apply the [global authentication and content-type rules](../chapters/global-concepts.md).

**BODY**
- Required `application/json`
  - `expectedRevision` (string, required)
  - `catalogRevision` (string, required for claim; lowercase SHA-256 digest of ECMAScript `JSON.stringify` over the current executor catalog, matching the inspected batch)
  - `executionId` (string)
  - `results` (array of object): Complete ordered result set within 1 MiB; every call must already have its own durable attempt.
    - Each item: `id` (string), `attemptId` (string), `result` (string), `isError` (boolean), all required.

Batch claims bind an execution owner but never authorize dispatch. Each call's
fresh attempt authorizes its one dispatch. Exact per-call result retries are
idempotent; the provider conversation continues only once every call has a
persisted result. A restarted worker cannot resume tool or provider execution.

**RETURN**
- `200`: Batch and idempotent status. Batch claims include `batchAuthorized`; only a fresh per-call attempt returns `dispatchAuthorized: true`.
- `400`: Invalid identity, malformed catalogRevision, or incomplete, oversized or incorrectly ordered results.
- `404`: Request, batch, call or action unavailable.
- `409`: Stale revision, catalog mismatch, missing/duplicate attempt, conflicting receipt, or absent live worker.
<a id="ep-post-api-v1-generations-requestid-tool-batches-batchid-calls-action"></a>

## POST /api/v1/generations/{requestId}/tool-batches/{batchId}/calls/{action}

**METHOD**: `POST`

**ENDPOINT**: `/api/v1/generations/{requestId}/tool-batches/{batchId}/calls/{action}`

Create an individual durable dispatch attempt or submit its durable result.

**PARAMS**
- `requestId` (path, required; string)
- `batchId` (path, required; string)
- `action` (path, required; string, `attempt` | `result`)

**BODY**
- Required `application/json`
  - `expectedRevision` (string, required)
  - `executionId` (string, required; must match the batch owner)
  - `callId` (string, required; exact inspected call)
  - `attemptId` (string, required; unique to this attempt)
  - `result` (string, required for `result`; bounded to 1 MiB per batch)
  - `isError` (boolean, required for `result`)

Only a fresh `attempt` response returns `dispatchAuthorized: true`. Repeated
attempts are observation only. Exact result repeats are idempotent; changed
attempts/results conflict. Provider continuation waits for durable results for
all calls. Restarted workers cannot resume execution.

**RETURN**
- `200`: Per-call attempt or result status.
- `400`: Invalid identity or oversized result.
- `404`: Request, batch, call or action unavailable.
- `409`: Stale revision, missing/duplicate attempt, conflicting receipt, or absent live worker.


<a id="ep-get-api-v1-generations-by-client-clientrequestid"></a>

## GET /api/v1/generations/by-client/{clientRequestId}

**METHOD**: `GET`

**ENDPOINT**: `/api/v1/generations/by-client/{clientRequestId}`

Resolve unconfirmed acceptance through the permanent caller-key index.

**PARAMS**
- `clientRequestId` (path, required; string)

**HEADERS**
- No endpoint-specific headers. Apply the [global authentication and content-type rules](../chapters/global-concepts.md).

**BODY**
- None.

**RETURN**
- `200`: Existing canonical snapshot; no provider is contacted.
  - `application/json` response (`GenerationSnapshot` schema)
- `404`: No admission is visible at this lookup.
- `503`: Storage could not be verified; do not infer absence or replay.

<a id="ep-post-api-v1-generations-by-client-clientrequestid-abandon"></a>

## POST /api/v1/generations/by-client/{clientRequestId}/abandon

**METHOD**: `POST`

**ENDPOINT**: `/api/v1/generations/by-client/{clientRequestId}/abandon`

Cancel the admitted task or permanently reserve a not-yet-admitted key against late execution.

**PARAMS**
- `clientRequestId` (path, required; string)

**HEADERS**
- No endpoint-specific headers. Apply the [global authentication and content-type rules](../chapters/global-concepts.md).

**BODY**
- Required `application/json`
  - `characterId` (string, required)
  - `chatId` (string, required)
  - `targetKind` (string)

**RETURN**
- `200`: Snapshot of the original task or a no-dispatch cancelled tombstone.
  - `application/json` response (`GenerationSnapshot` schema)
- `409`: Caller identity belongs to a different chat.
- `503`: Reservation could not be made durable.

<a id="ep-post-api-v1-generations-preview"></a>

## POST /api/v1/generations/preview

**METHOD**: `POST`

**ENDPOINT**: `/api/v1/generations/preview`

Assemble a prompt without contacting a model provider.

**PARAMS**
- None.

**HEADERS**
- No endpoint-specific headers. Apply the [global authentication and content-type rules](../chapters/global-concepts.md).

**BODY**
- Required `application/json` (`GenerationInput` schema)
  - `characterId` (string, required)
  - `chatId` (string, required)
  - `clientRequestId` (string, required)
  - `type` (string)
  - `input` (string)
  - `maxChatHistory` (integer, 0..10000): Same stored-history limit as generation.
  - `promptOverrides` (object): Same text fields, normal-turn history controls and size/combination limits as [generation](#ep-post-api-v1-generations). Preview keeps saved cards, settings, transcript and variables unchanged and does not reserve a caller key or contact the provider.
  - `tools` (array of object): OpenAI function definitions within 256 KiB. Requires enabled Chat Completion function calling and character normal/regenerate generation. Catalogs never authorize execution.
  - `stream` (boolean)
  - `nativeContext` (object): Optional device and UI facts used during preparation. Preview does not save variable changes; a generation can save them before provider completion. Arbitrary script injection is not accepted.
    - `input` (string): Current composer draft, including when requesting regenerate/continue.
    - `locale` (string): Valid BCP-47 device locale.
    - `timeZone` (string): Valid IANA device time-zone identifier.
    - `isMobile` (boolean)
    - `firstDisplayedMessageId` (integer): Zero-based visible transcript message, excluding the JSONL metadata header.
    - `lastGenerationType` (string): Previously observed generation type for preview; actual dispatch uses its accepted type.
  - `overrides` (object): Per-request sampling overrides. Never exposes credentials or base URLs.
    - `model` (string)
    - `temperature` (number)
    - `maxTokens` (integer)
    - `frequencyPenalty` (number)
    - `presencePenalty` (number)
    - `topP` (number)
    - `stop` (array of string)

**RETURN**
- `200`: Prompt messages or a text-completion prompt string, segments, warnings and provider request. Chat Completion profiles populate messages. Text-completion profiles populate prompt.
