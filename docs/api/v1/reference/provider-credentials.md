# Provider credentials

## On this page

- [GET /api/v1/provider-credentials](#ep-get-api-v1-provider-credentials)
- [POST /api/v1/provider-models](#ep-post-api-v1-provider-models)
- [GET /api/v1/provider-status](#ep-get-api-v1-provider-status)
- [POST /api/v1/provider-status/check](#ep-post-api-v1-provider-status-check)
- [PUT /api/v1/provider-credentials](#ep-put-api-v1-provider-credentials)
- [DELETE /api/v1/provider-credentials/{provider}](#ep-delete-api-v1-provider-credentials-provider)
- [Managed proxy presets](#managed-proxy-presets)

<a id="ep-get-api-v1-provider-credentials"></a>

## GET /api/v1/provider-credentials

**METHOD**: `GET`

**ENDPOINT**: `/api/v1/provider-credentials`

Read presence only: `openaiConfigured`, `customConfigured`, `claudeConfigured`, `makersuiteConfigured`, `openrouterConfigured`, `deepseekConfigured`, `xaiConfigured`, `azureOpenaiConfigured`, `vertexaiConfigured`, `vertexaiServiceAccountConfigured` and `perplexityConfigured`. No credential values are returned.

**PARAMS**
- None.

**HEADERS**
- No endpoint-specific headers. Apply the [global authentication and content-type rules](../chapters/global-concepts.md).

**BODY**
- None.

**RETURN**
- `200`: Credential presence flags.

<a id="ep-post-api-v1-provider-models"></a>

## POST /api/v1/provider-models

**METHOD**: `POST`

**ENDPOINT**: `/api/v1/provider-models`

Read model IDs from the saved OpenAI-compatible endpoint's `/models` path. The backend uses the matching saved custom-provider key and returns model IDs, display names, and optional context/output limits. The request body must be `{}`; callers cannot select a URL, key, headers, or proxy.

**BODY**
- Required `application/json` empty object: `{}`.

**BEHAVIOR**
- Requires both a saved custom provider URL and its matching saved credential.
- Appends `/models` to the saved URL and performs one bounded GET without following redirects.
- The request times out after 10 seconds; the complete provider response is limited to 2 MiB. All valid unique model entries within that response are returned, without a row-count cutoff. Oversized responses fail instead of returning a partial catalog.
- Provider credentials and arbitrary response fields are never returned.

**RETURN**
- `200`: `{ "models": [{ "id": "...", "name": "..." }] }`.
- `400`: Request body is not empty.
- `409`: Custom provider credential is not configured.
- `422`: Saved custom URL is missing or invalid.
- `502`: The provider returned an error or malformed model list.

This HTTP route remains saved-connection-only. Native Tavern Helper scripts may separately use the isolated `getModelList({ apiurl, key? })` adapter; it never inherits a saved key at an explicit URL and does not change this route's request schema.
<a id="ep-get-api-v1-provider-status"></a>

## GET /api/v1/provider-status

Authenticated observation, advertised by `resources.providerStatus`, with
`Cache-Control: no-store`. This GET never contacts a provider. Returns exactly:

```json
{"onlineStatus":"no_connection","state":"unchecked","checkedAt":null}
```

`state` is `unchecked`, `checking`, `valid` or `failed`. Only `valid` maps to
`onlineStatus: "Valid"`. Completed checks contain `checkedAt` in Unix epoch
milliseconds; unchecked/checking states contain `null`. A valid result means
access to a bounded model catalog, not successful generation or model support.
Key presence, unrelated `/provider-models` discovery and completed generations
never establish this status.

Observations are private to the authenticated user's directory and current
process, bound internally to provider settings and the matching vault key. They
expire after five minutes and reset on process restart, settings PATCH or
credential writes. Direct/preset configuration changes are detected on subsequent
reads and before accepting a check result. The bounded cache retains at most 128
user observations/checks and may evict idle entries. An absent/expired/invalidated
entry returns unchecked. No URLs, credentials, private fingerprints, arbitrary
provider fields or model rows are returned or persisted.

<a id="ep-post-api-v1-provider-status-check"></a>

## POST /api/v1/provider-status/check

Explicit action with body `{}`. Uses saved `main_api: "openai"`, one of the nine
catalog-capable sources below, and its captured URL and matching vault or reverse-proxy credential.
Caller-supplied URLs, sources, keys and headers are rejected. One catalog GET is
bounded to ten seconds, 2 MiB and 2000 entries, without redirects or retries.
Google AI Studio uses `/v1beta/models` (or configured `gemini.apiVersion`), Vertex
uses `/v1/publishers/google/models`, and Azure uses `/openai/models?api-version=...`.
Azure never probes a deployment with a potentially billable completion. Vertex
full authentication performs one bounded OAuth exchange before that GET; merely
reading status never exchanges a token. No generation/tool call occurs.
Perplexity has no source-supported catalog check: it returns `422` before any
network request, rather than probing a billable completion or inventing success.

While pending, observation is checking/no_connection. Success returns the same
status document with valid/Valid. Provider HTTP, malformed/interrupted/oversized
or timed-out responses return `502` and leave failed/no_connection; error details
are credential-redacted. Invalid configuration/source returns `422`; missing keys,
concurrent checks, exhausted capacity or configuration changes during a check
return `409`. Invalid nonempty bodies return `400`. A stale completion cannot
replace a newer observation or restore a discarded success. Responses, including
failures, use `Cache-Control: no-store`.

The client exposes this action as **Check provider connection** in API settings,
disabled while local model/key drafts are unsaved. Extension frames only receive
the named read-only `provider.status` observation; they cannot request a check.

<a id="ep-put-api-v1-provider-credentials"></a>

## PUT /api/v1/provider-credentials

**METHOD**: `PUT`

**ENDPOINT**: `/api/v1/provider-credentials`

Store a source-specific credential in the server-side vault. The ten source IDs below accept API keys within 4096 characters; `vertexai-service-account` accepts the complete service-account JSON within 65536 characters and validates its project, email and RSA private key. Reads expose presence only. Deletion clears every stored key for the source; deleting `vertexai` also clears its service-account credential. Deleting `vertexai-service-account` alone preserves the Express key. Sources supporting `reverse_proxy` use its own `proxy_password`, never an implicitly forwarded official vault key. Perplexity uses its fixed official endpoint and ignores reverse-proxy settings.

**PARAMS**
- None.

**HEADERS**
- No endpoint-specific headers. Apply the [global authentication and content-type rules](../chapters/global-concepts.md).

**BODY**
- Required `application/json`
  - `provider` (string, required): openai, custom, claude, makersuite, openrouter, deepseek, xai, azure_openai, vertexai, perplexity or vertexai-service-account
  - `apiKey` (string, required): API key or complete service-account JSON

**RETURN**
- `200`: Credential stored; response contains no secret value.

<a id="ep-delete-api-v1-provider-credentials-provider"></a>

## DELETE /api/v1/provider-credentials/{provider}

**METHOD**: `DELETE`

**ENDPOINT**: `/api/v1/provider-credentials/{provider}`

Delete all stored keys for the selected supported provider.

**PARAMS**
- `provider` (path, required; string)

**HEADERS**
- No endpoint-specific headers. Apply the [global authentication and content-type rules](../chapters/global-concepts.md).

**BODY**
- None.

**RETURN**
- `200`: Credential deleted.

## Managed provider protocols

All ten native sources use `main_api: "openai"` and `oai_settings.chat_completion_source`.

| Source | Model field | Saved connection |
| --- | --- | --- |
| `openai` | `openai_model` | `https://api.openai.com/v1`, or reverse proxy |
| `custom` | `custom_model` | `custom_url` |
| `claude` | `claude_model` | `https://api.anthropic.com/v1`, or reverse proxy |
| `makersuite` | `google_model` | `https://generativelanguage.googleapis.com`, or reverse proxy |
| `openrouter` | `openrouter_model` | `https://openrouter.ai/api/v1` |
| `deepseek` | `deepseek_model` | `https://api.deepseek.com/beta`, or reverse proxy |
| `xai` | `xai_model` | `https://api.x.ai/v1`, or reverse proxy |
| `azure_openai` | `azure_openai_model` | `azure_base_url`, `azure_deployment_name`, `azure_api_version` |
| `vertexai` | `vertexai_model` | `vertexai_auth_mode`, `vertexai_region`, optional Express project or reverse proxy |
| `perplexity` | `perplexity_model` | `https://api.perplexity.ai`; no reverse proxy |

Google AI Studio appends `gemini.apiVersion` (default `v1beta`). Azure replaces
the base path with `/openai/deployments/{deployment}/chat/completions` and uses
`api-version` (default `2024-02-15-preview`) plus the `api-key` header; the selected
deployment, not a body `model`, controls routing.

Vertex defaults to Express authentication and `us-central1`. Express uses
`x-goog-api-key`; optional `vertexai_express_project_id` selects a project/location
publisher path. Full mode reads the separate service-account JSON, signs an
RS256 one-hour JWT for the fixed Google OAuth audience and exchanges it once.
The exchange is bounded to ten seconds/64 KiB and does not follow redirects,
refresh or retry. Tokens remain private to the captured connection. A Vertex
proxy/explicit Helper URL uses a supplied bearer credential instead of exchanging
service-account tokens. Every generation dispatch is bounded and never replayed.
Credentials travel only in headers, never in URLs.

Anthropic Messages validates indexed blocks, tool JSON and the complete
`message_delta`/`message_stop` sequence. Google GenerateContent validates the
primary candidate and an explicit recognized finish reason; usage-only tail packets
are allowed. An interrupted or malformed result remains unknown with its partial
text and numeric usage retained, without a transcript commit.

Helper generation accepts the original nine source IDs in `custom_api.source`,
not `perplexity`. Perplexity is selected through the saved native connection,
including source `Generate` and quiet generation. An explicit trusted provider
`apiurl` snapshots only the supplied `key`, never saved vault/proxy credentials.
OpenRouter converts encrypted reasoning/tool signatures and preserves configured
provider order, fallbacks, quantizations, middle-out transforms and sampling.
DeepSeek applies tool-preserving role merging, assistant prefix and reasoning
history rules; its schema request uses JSON-object mode plus a schema instruction.
xAI maps reasoning effort to high/low and normalizes named assistant/examples.
Azure and OpenRouter retain native JSON schema. Claude and Google convert
text/system/tool history and source tool-choice/schema options to their native
wire formats. Claude's forced schema tool returns JSON text, not a callable tool
proposal; Fable 5.1 uses native JSON output. Ordinary proposals remain observation
only unless separately admitted through the client tool-batch lifecycle.

Perplexity uses strict text-only message postprocessing, source sampling and
reasoning-effort fields, without stop strings. Its JSON schema wire object contains
only `schema`, not a schema name, description or strict flag. Nonstream source
schema extraction uses the captured `power_user.reasoning.auto_parse`, literal
prefix/suffix and `trim_spaces` settings to remove the first complete leading
reasoning block before JSON parsing. Missing, incomplete or nonleading blocks
remain unchanged. With `returnInvalid`, invalid or falsy parsed values return the
original text, including reasoning. Extraction does not execute output macros,
format output or publish transcript rows. Streaming retains its ordinary journal
and transcript lifecycle. These adapters do not authorize new tool execution or
Perplexity media input.

The journal exposes a bounded, credential-redacted `reasoningSignature`; Helper
object results use source `reasoning_signature`. Individual tool signatures retain
`thought_signature`. These are provider continuation data, not execution grants.
Missing token counts remain absent; native usage fields are numeric metadata.
Input/output media and other unimplemented source IDs still reject. These adapters
do not establish full preset, group, tool-execution or all-ST-provider compatibility.

## Managed proxy presets

Advertised by `resources.proxyPresets`. This is a native, per-profile catalog;
browser proxy arrays are not automatically imported. All catalog responses use
`Cache-Control: no-store`; reads do not contact providers. A fresh catalog is
`{ "revision": "absent", "presets": [] }`.

| Method | Endpoint | Request body |
| --- | --- | --- |
| GET | `/api/v1/proxy-presets` | None |
| PUT | `/api/v1/proxy-presets/{presetId}` | `{ expectedRevision, name, url }` |
| DELETE | `/api/v1/proxy-presets/{presetId}` | `{ expectedRevision }` |
| PUT | `/api/v1/proxy-presets/{presetId}/credentials` | `{ expectedRevision, key }` |
| DELETE | `/api/v1/proxy-presets/{presetId}/credentials` | `{ expectedRevision }` |

Successful operations return `{ revision, presets: [{ id, name, url, hasKey }] }`.
Each mutation checks the inspected catalog revision. Keep the draft and reload
on `409`; concurrent edits cannot overwrite each other. IDs follow the native
safe-identifier rules (240 UTF-8 bytes); names are trimmed, unique, single-line
strings within 200 characters. URLs are HTTP(S) base URLs within 8192 characters,
without user information, query or fragment; trailing slashes are normalized.
The catalog supports at most 128 entries and 1 MiB of private serialized data.
Invalid input returns `400`; an unknown mutation target returns `404`.

Credentials are separate, explicit write/delete operations: keys are nonempty,
single-line strings within 8192 characters. No key, masked prefix or old key is
returned. Renaming preserves the key; changing the URL atomically clears it so
an old key cannot travel to a new endpoint. Removing or replacing a key
removes obsolete catalog key values from the vault. Deleting the final proxy
retains a new revision tombstone rather than resetting to `absent`.

The catalog is stored as one atomic document in the existing secrets vault,
not in settings, helper events, provider-status observations or journals.
Unrelated provider keys and settings remain unchanged. Unreadable/corrupt state
fails with `500`, without returning secret-bearing parse details or substituting
an empty catalog. Storage failures are not successful publication receipts.

V1 vault mutations honor the same data-root owner fence as settings writes.
An active or unverifiable foreign owner returns `409` without modifying keys;
read-only catalog and credential-presence observations remain available.

Native helper `getProxyPresetNames()` returns names in catalog order.
`generate` and `generateRaw` resolve `custom_api.proxy_preset` by trimmed,
case-sensitive name. A match replaces both per-call URL and key, including an
empty key for an unauthenticated proxy; no saved vault key is copied.
An empty key adds no default Authorization header. Existing custom-provider
header/body rules still apply when callers explicitly choose the custom source:
saved custom fields are eligible only at the identical saved endpoint.
A missing name warns and retains the explicit or saved connection, matching the
source's pre-dispatch selection behavior, not retrying a failed request.
The resolved URL/key pair is captured privately before awaited prompt filters.
Later catalog edits/deletion cannot redirect an already accepted call; subsequent
calls resolve the current catalog. Browsing the catalog grants no extra script
access to keys, headers, or provider transport settings.
