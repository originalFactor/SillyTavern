# Discovery

## On this page

- [GET /api/v1/capabilities](#ep-get-api-v1-capabilities)
- [GET /api/v1/companion/health](#ep-get-api-v1-companion-health)

<a id="ep-get-api-v1-capabilities"></a>

## GET /api/v1/capabilities

**METHOD**: `GET`

**ENDPOINT**: `/api/v1/capabilities`

List supported API v1 capabilities.

**PARAMS**
- None.

**HEADERS**
- No endpoint-specific headers. Apply the [global authentication and content-type rules](../chapters/global-concepts.md).

**BODY**
- None.

**RETURN**
- `200`: Capability document.
  - `application/json` response

`resources.promptFieldOverrides` describes seven bounded temporary text fields for
ordinary character generation and preview. `resources.promptHistoryOverrides`
additionally exposes replacement history, World Info depth control and temporary
author-note text on normal character turns only. Neither implies group support or
full preset compatibility; see [generations](generations.md).

<a id="ep-get-api-v1-companion-health"></a>

## GET /api/v1/companion/health

**METHOD**: `GET`

**ENDPOINT**: `/api/v1/companion/health`

Readiness probe for the loopback-only native companion entry.

**PARAMS**
- None.

**HEADERS**
- No endpoint-specific headers. Apply the [global authentication and content-type rules](../chapters/global-concepts.md).

**BODY**
- None.

**RETURN**
- `200`: Companion is ready.
  - `application/json` response
    - `ok` (boolean)
    - `service` (string)
    - `version` (integer)
    - `headless` (boolean)
- `401`: Missing or invalid capability.
