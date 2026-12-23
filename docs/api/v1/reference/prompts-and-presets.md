# Prompts and presets

## On this page

- [PUT /api/v1/instruct-mode](#ep-put-api-v1-instruct-mode)
- [GET /api/v1/preset-settings/{kind}](#ep-get-api-v1-preset-settings-kind)
- [PUT /api/v1/preset-settings/{kind}](#ep-put-api-v1-preset-settings-kind)
- [GET /api/v1/presets/{kind}](#ep-get-api-v1-presets-kind)
- [GET /api/v1/presets/{kind}/{name}](#ep-get-api-v1-presets-kind-name)
- [GET /api/v1/presets/{kind}/{name}/default](#ep-get-api-v1-presets-kind-name-default)
- [PUT /api/v1/presets/{kind}/{name}](#ep-put-api-v1-presets-kind-name)
- [DELETE /api/v1/presets/{kind}/{name}](#ep-delete-api-v1-presets-kind-name)
- [POST /api/v1/presets/chat-completion/{name}/prompts](#ep-post-api-v1-presets-chat-completion-name-prompts)
- [POST /api/v1/presets/{kind}/{name}/activate](#ep-post-api-v1-presets-kind-name-activate)
- [GET /api/v1/presets/{kind}/{name}/export](#ep-get-api-v1-presets-kind-name-export)
- [GET /api/v1/prompt-manager](#ep-get-api-v1-prompt-manager)
- [PUT /api/v1/prompt-manager](#ep-put-api-v1-prompt-manager)
- [POST /api/v1/prompt-manager/operations](#ep-post-api-v1-prompt-manager-operations)

<a id="ep-put-api-v1-instruct-mode"></a>

## PUT /api/v1/instruct-mode

**METHOD**: `PUT`

**ENDPOINT**: `/api/v1/instruct-mode`

Set text-completion Instruct formatting against the active settings revision.

**PARAMS**
- None.

**HEADERS**
- No endpoint-specific headers. Apply the [global authentication and content-type rules](../chapters/global-concepts.md).

**BODY**
- Required `application/json`
  - `expectedRevision` (string, required)
  - `enabled` (boolean, required)

**RETURN**
- `200`: Updated active Instruct preset document.
- `400`: Invalid input.
- `409`: Active Instruct settings changed.

<a id="ep-get-api-v1-preset-settings-kind"></a>

## GET /api/v1/preset-settings/{kind}

**METHOD**: `GET`

**ENDPOINT**: `/api/v1/preset-settings/{kind}`

Snapshot active settings with preset field names and no credentials.

**PARAMS**
- `kind` (path, required; string)

**HEADERS**
- No endpoint-specific headers. Apply the [global authentication and content-type rules](../chapters/global-concepts.md).

**BODY**
- None.

**RETURN**
- `200`: Active kind

<a id="ep-put-api-v1-preset-settings-kind"></a>

## PUT /api/v1/preset-settings/{kind}

Patch active Chat Completion preset data without saving a named file or changing the selected preset, provider, model, URL, custom body/headers or credentials. Advertised by `resources.activeChatCompletionPreset`; this does not enable full `promptManagerPresets` compatibility.

**METHOD**: `PUT`

**ENDPOINT**: `/api/v1/preset-settings/{kind}`

**PARAMS**: `kind` (path, required; only `chat-completion` is writable).

**HEADERS**: Apply the [global authentication and content-type rules](../chapters/global-concepts.md).

**BODY**: `{ "expectedRevision": "<inspected active revision>", "preset": { "temperature": 0.7 } }`.

- Only `kind=chat-completion` is writable. Fields use the preset names returned by GET, not internal settings aliases.
- The patch is at most 1 MiB serialized JSON. Unspecified settings and unrelated enclosing fields remain unchanged. Credentials and connection fields are rejected even if the value matches the stored configuration.
- To change prompts or enablement, supply both `prompts` and `prompt_order`. Exactly one order with `character_id: 100001` is required. Other character orders are retained; supplied copies must match the stored values.
- Public fields in `prompts` and `extensions` remain editable around stored private leaves. Omitted private leaves on retained objects keep their stored values, never returned by GET. Prompts are matched by unique native identifiers, not array position: reordering retains private leaves, while explicitly removing a whole prompt removes its private leaves too. A new public prompt never inherits the removed prompt's private leaves. Rebinding masked credentials to another identifier rejects. Replacing a private containing object, an unidentified private array or a credential-bearing URL rejects, as do new or changed credentials.
- No generation, provider request, file activation, named-file save or browser rendering occurs.
- A saved nonnegative safe-integer `seed`, including `0`, is sent on subsequent supported OpenAI/custom Chat Completions requests; other values omit the provider field. Saving settings does not itself dispatch a request.
- Saved `reasoning_effort` and `verbosity` are mapped on subsequent OpenAI/custom requests using the retained source model tables. `auto` and models outside the relevant table omit the mapped field; min/max effort mappings, fixed-effort models and custom `koboldcpp/<model>` handling follow source rules. Helper `custom_api.model` overrides follow active-model control conversion; final backend model gates still apply before sending. Public settings-ready callbacks run before private custom body inclusion and root exclusion. On custom endpoints, mapped nonempty controls and nonempty stopping strings override custom body inclusion; when omitted, explicitly included custom values remain. Root-key exclusion still applies afterward, without changing saved settings. This does not enable additional provider wire formats.
- Requests also follow the retained source model sampling rules: OpenAI o-series and GPT-5/GPT-6-Astra select `max_completion_tokens` for the base limit; unsupported sampling fields are omitted for the matching active model/effort combination. Custom endpoints retain their OpenAI-named model sampling, except the source's Claude Fable/Opus-5/Sonnet-5 exclusions. Helper per-call model and sampling fields apply after that conversion. Its literal `max_tokens` override does not replace a converted `max_completion_tokens`; `"unset"` deletes only `max_tokens`. OpenAI o1 projects system messages as user messages on dispatch without rewriting saved prompts or transcripts. Custom include/exclude processing retains its later override order.
- The source's exact OpenAI `o1` and `o1-2024-12-17` models disable provider streaming. Other o1-family names and custom endpoints with the same model name retain their requested/default stream mode; no second provider call is attempted.
- The legacy Helper `wrap_in_quotes` flag is also readable and writable as boolean metadata. It maps to Helper `settings.wrap_user_messages_in_quotes`, without changing the upstream alias table or enabling media edits. Storage compatibility does not claim that native generation adds quotation marks.

**RETURN**: `200` with the updated active snapshot; `400` for an invalid/oversized patch or read-only field; `409` for missing/stale revision; `422` for an unsupported kind or unsafe changes to protected fields or prompt identities. On conflict, preserve the draft and reload explicitly; never automatically retry.

<a id="ep-get-api-v1-presets-kind"></a>

## GET /api/v1/presets/{kind}

**METHOD**: `GET`

**ENDPOINT**: `/api/v1/presets/{kind}`

List bundled/user templates, file revisions and the active configuration revision.

**PARAMS**
- `kind` (path, required; string, chat-completion | context | instruct | sysprompt | reasoning)

**HEADERS**
- No endpoint-specific headers. Apply the [global authentication and content-type rules](../chapters/global-concepts.md).

**BODY**
- None.

**RETURN**
- `200`: Preset catalog with activeName

<a id="ep-get-api-v1-presets-kind-name"></a>

## GET /api/v1/presets/{kind}/{name}

**METHOD**: `GET`

**ENDPOINT**: `/api/v1/presets/{kind}/{name}`

Inspect a preset, its revision and connection changes before selection.

**PARAMS**
- `kind` (path, required; string)
- `name` (path, required; string)

**HEADERS**
- No endpoint-specific headers. Apply the [global authentication and content-type rules](../chapters/global-concepts.md).

**BODY**
- None.

**RETURN**
- `200`: Preset document with origin
- `404`: Preset not found.

<a id="ep-get-api-v1-presets-kind-name-default"></a>

## GET /api/v1/presets/{kind}/{name}/default

Read the packaged original without restoring, saving or activating it. User
overrides and hidden-template catalog entries do not affect the result.

**PARAMS**: `kind` is `chat-completion`, `context`, `instruct`, `sysprompt` or
`reasoning`; `name` uses the same bounded safe name as named-preset inspection.

**HEADERS**: Apply the [global authentication rules](../chapters/global-concepts.md).

**BODY**: None.

**RETURN**: `200` with `{isDefault:true,preset}` for a packaged original, or
`{isDefault:false,preset:{}}` when none exists. Reads are bounded to a 1 MiB JSON
object and credentials are redacted. Invalid names/kinds or malformed/unsafe
packaged files fail with `400`; they never become a false absent result.
No user-file revision or overwrite authority is granted by this read. To restore
a draft, inspect the current target and use its revision with the normal save
endpoint; activation remains a separate explicit operation.

<a id="ep-put-api-v1-presets-kind-name"></a>

## PUT /api/v1/presets/{kind}/{name}

**METHOD**: `PUT`

**ENDPOINT**: `/api/v1/presets/{kind}/{name}`

Create a named preset or replace the inspected revision (maximum 1 MiB JSON).

This is also the JSON import endpoint. Parse the uploaded UTF-8 file as a JSON
object and send it as `preset`; multipart uploads and export envelopes are not
accepted here. Retain unknown fields. Omit `expectedRevision` only when creating
a new name. For editing or intentionally replacing a name (including a bundled
preset override), inspect that exact target first and send its revision. Renaming
an edited document creates a copy; do not reuse the original name's revision.

Saving/importing never selects the preset or changes active provider settings.
Activate separately after reviewing connection changes. On conflict, keep the
local draft and require an explicit reload; do not fetch a new revision and
automatically retry an overwrite. Credentials and custom headers are rejected,
and must be configured through their dedicated endpoints.

Reasoning templates require string `prefix`, `suffix` and `separator` fields;
empty strings are valid. The Presets client page supports this kind with the
same import, revision-checked save and explicit activation workflow.

**PARAMS**
- `kind` (path, required; string)
- `name` (path, required; string)

**HEADERS**
- No endpoint-specific headers. Apply the [global authentication and content-type rules](../chapters/global-concepts.md).

**BODY**
- Required `application/json`
  - `preset` (object, required)
  - `expectedRevision` (string)

**RETURN**
- `200`: Saved document with new revision.
- `400`: Invalid
- `409`: Existing name or stale revision.

<a id="ep-delete-api-v1-presets-kind-name"></a>

## DELETE /api/v1/presets/{kind}/{name}

**METHOD**: `DELETE`

**ENDPOINT**: `/api/v1/presets/{kind}/{name}`

Delete an inspected inactive user preset, revealing any bundled original.

**PARAMS**
- `kind` (path, required; string)
- `name` (path, required; string)
- `expectedRevision` (query, required; string)

**HEADERS**
- No endpoint-specific headers. Apply the [global authentication and content-type rules](../chapters/global-concepts.md).

**BODY**
- None.

**RETURN**
- `200`: User preset removed.
- `409`: Revision conflict

<a id="ep-post-api-v1-presets-kind-name-activate"></a>

## POST /api/v1/presets/{kind}/{name}/activate

**METHOD**: `POST`

**ENDPOINT**: `/api/v1/presets/{kind}/{name}/activate`

Select the inspected preset with active-configuration conflict checking.

For Chat Completion, activation replaces the active preset's `extensions` instead
of inheriting the previous preset's scripts, variables or regex entries. An
omitted `extensions` value becomes `{}`; other omitted preset settings retain
their current values. Account-wide `extension_settings` and the named preset
file are unchanged.

Chat Completion activation first migrates legacy provider/model names,
post-processing, media/system-prompt flags and OpenRouter preferences on a
copy, using the source's ordered deletion rules. For example, `palm` becomes
`makersuite`, legacy `claude` post-processing becomes `merge`, and
`image_inlining:false` becomes `media_inlining:false`. Repeated old keys are not
alternative cases: `image_inlining:true` alone does not enable media, and legacy
non-alphabetical OpenRouter sorting does not replace the current sort preference.
Migrated connection changes still require `allowConnectionChanges:true`.

For `reasoning`, activation sets only `power_user.reasoning.name`, `prefix`,
`suffix` and `separator`. Existing parsing/expansion flags and opaque settings
are preserved; flags and unknown fields in the template remain stored in the
file but are not applied. Both file and active revisions are required, including
when selecting the current name again. No provider request or transcript write
occurs. This does not implement the source UI's legacy-template migration.

**PARAMS**
- `kind` (path, required; string)
- `name` (path, required; string)

**HEADERS**
- No endpoint-specific headers. Apply the [global authentication and content-type rules](../chapters/global-concepts.md).

**BODY**
- Required `application/json`
  - `expectedRevision` (string, required)
  - `expectedActiveRevision` (string, required)
  - `allowConnectionChanges` (boolean)

**RETURN**
- `200`: Updated preset catalog.
- `409`: Revision conflict or explicit connection-change confirmation required.
- `422`: Unsupported provider source.

<a id="ep-get-api-v1-presets-kind-name-export"></a>

## GET /api/v1/presets/{kind}/{name}/export

**METHOD**: `GET`

**ENDPOINT**: `/api/v1/presets/{kind}/{name}/export`

Export portable JSON without credentials.

**PARAMS**
- `kind` (path, required; string)
- `name` (path, required; string)

**HEADERS**
- No endpoint-specific headers. Apply the [global authentication and content-type rules](../chapters/global-concepts.md).

**BODY**
- None.

**RETURN**
- `200`: File envelope with fileName

<a id="ep-get-api-v1-prompt-manager"></a>

## GET /api/v1/prompt-manager

**METHOD**: `GET`

**ENDPOINT**: `/api/v1/prompt-manager`

Read the active global Chat Completion prompt configuration and revision.

**PARAMS**
- None.

**HEADERS**
- No endpoint-specific headers. Apply the [global authentication and content-type rules](../chapters/global-concepts.md).

**BODY**
- None.

**RETURN**
- `200`: Scoped configuration, with other prompt/order fields preserved.
  - `application/json` response
    - `revision` (string, required)
    - `prompts` (array of object, required)
    - `order` (array of object, required)

<a id="ep-put-api-v1-prompt-manager"></a>

## PUT /api/v1/prompt-manager

**METHOD**: `PUT`

**ENDPOINT**: `/api/v1/prompt-manager`

Replace the inspected active prompt configuration without changing provider settings.

**PARAMS**
- None.

**HEADERS**
- No endpoint-specific headers. Apply the [global authentication and content-type rules](../chapters/global-concepts.md).

**BODY**
- Required `application/json`
  - `expectedRevision` (string, required)
  - `prompts` (array of object, required)
  - `order` (array of object, required)

**RETURN**
- `200`: Saved configuration with new revision.
- `400`: Malformed or oversized prompt configuration.
- `409`: Configuration changed; reload before saving.

<a id="ep-post-api-v1-prompt-manager-operations"></a>

## POST /api/v1/prompt-manager/operations

**METHOD**: `POST`

**ENDPOINT**: `/api/v1/prompt-manager/operations`

Apply bounded Prompt Manager edit operations against the inspected active document revision.

**PARAMS**
- None.

**HEADERS**
- No endpoint-specific headers. Apply the [global authentication and content-type rules](../chapters/global-concepts.md).

**BODY**
- Required `application/json`
  - `expectedRevision` (string, required)
  - `operations` (array of 1..256 objects, required). Each operation is one of `edit {identifier, content?, name?, role?, enabled?, injection_position?, injection_depth?, injection_order?, injection_trigger?}`, `add {identifier?, name, content?, role?, enabled?, position?, depth?, order?, insertion_index?}`, `remove {identifier}`, `reorder {identifier, index}` or `toggle {identifier, enabled}`. Unknown fields and marker removal reject before writing.

**RETURN**
- `200`: Saved Prompt Manager document with new revision; opaque prompt/order fields and unrelated settings preserved.
- `400`: Malformed operation list or invalid operation value.
- `409`: Stale revision or duplicate prompt identifier.

<a id="ep-post-api-v1-presets-chat-completion-name-prompts"></a>

## POST /api/v1/presets/chat-completion/{name}/prompts

**METHOD**: `POST`

**ENDPOINT**: `/api/v1/presets/chat-completion/{name}/prompts`

Apply the same Prompt Manager edit operations to the active (`in_use`) or a named Chat Completion preset.

**PARAMS**
- `name` (path, required): `in_use` or an existing Chat Completion preset name.

**HEADERS**
- No endpoint-specific headers. Apply the [global authentication and content-type rules](../chapters/global-concepts.md).

**BODY**
- Required `application/json`
  - `expectedRevision` (string, required): active Helper preset revision for `in_use`, or the inspected preset file revision for a named preset.
  - `operations` (array of 1..256 objects, required): same operation schema as `POST /api/v1/prompt-manager/operations`.

**RETURN**
- `200`: Updated preset document (for `in_use`: `{prompts, prompt_order, revision}`). Private leaves, unknown fields, aliases, other character prompt orders and connection consent rules stay enforced; response credentials remain redacted.
- `400`: Malformed operation list or invalid operation value.
- `409`: Stale revision or duplicate prompt identifier.
- `422`: Private leaf or identity retention failure.
