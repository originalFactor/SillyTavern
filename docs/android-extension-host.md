# Android extension host

This document describes Android work that is still needed to host extensions
in Messenger. It is a design and verification guide, not a claim that the
extension WebView is already implemented. Desktop is outside its scope.

## Contents

- [Companion connection](#companion-connection)
- [WebView design](#webview-design)
- [Compatibility shown to users](#compatibility-shown-to-users)
- [Verification before release](#verification-before-release)

## Companion connection

The companion provides authenticated `GET /compat/extensions` and `/compat/ws`
endpoints. The native app keeps the bearer capability in memory and authenticates
the WebSocket connection with it. Extension JavaScript must never receive the
capability.

The client sends version 1 RPC requests with a unique `id`, increasing `seq`,
HTTP `method`, versioned API `path`, optional JSON `body`, and bounded
`deadlineMs`. It matches each response by both ID and sequence number. Frames
are limited to 1 MiB and deadlines to 30 seconds. Credential routes are not
available. There are no automatic retries: a timeout, socket loss, or process
restart can leave a mutation's result unknown.

The companion-side probe, `scripts/compat-min-client.mjs`, demonstrates this
boundary. It accepts the capability in its constructor; its plugin-facing
`call()` method accepts only an API method, path, body, and deadline. It does
not return or log the capability.

## WebView design

1. Add a dedicated Android extension screen. Load a Messenger-owned shell from
   an app-owned HTTPS asset origin, with each extension under its own asset
   path. Do not load the archived upstream `index.html`.
2. Keep extension module loading, upstream API adapters and virtual DOM ownership
   in the companion server. The WebView loads only a trusted projection shell;
   extension JavaScript and upstream SPA assets must not be loaded into it.
3. Render the server's HTML/CSS snapshots as inert content. Strip executable
   elements, event handlers and resource/navigation URLs and enforce the same
   restrictive CSP as the Next.js projection. Block popups, downloads,
   file/content access, service workers and arbitrary network requests.
4. Run a dedicated dispatcher thread or coroutine for the authenticated
   WebSocket. It owns request IDs, sequence numbers, response matching,
   deadlines, disconnect errors, and lifecycle events. Never persist the
   capability or expose it in JavaScript messages.
5. Synchronous guest calls block only the companion's extension worker. The
   WebView answers named layout/browser requests asynchronously over the socket;
   do not block the UI thread or socket dispatcher. Do not expose arbitrary
   Android objects, reflection or evaluation methods.
6. Project DOM/CSS, capture input and perform real browser layout in the WebView.
   JavaScript event listeners, mutable extension state and upstream API adapters
   stay in the server VM. Relay documented resize observations as well as input.
   Return explicit errors for unsupported browser operations.
   Snapshot references are optional: advertise `snapshotReferences: true` in
   the initial `open` frame only after the WebView tracks applied snapshot keys,
   applies full snapshots before layout, and echoes the key in each browser
   reply. Otherwise the server includes the full snapshot with each browser
   request.
7. When the user navigates away, changes extensions, or destroys the WebView or
   activity, invalidate pending bridge calls and close the host session. Never
   replay pending mutations after reconnect.

## Compatibility shown to users

The extension settings screen should show each manifest's adapter status,
required and supported capabilities, and diagnostics from
`GET /compat/extensions`. Built-in adapters should list only methods covered
by compatibility tests. Extensions without adapter metadata can be shown as
best-effort, with missing-method warnings before activation.

Preset activation may authorize that preset's SPreset regex rules. Importing or
viewing a preset does not grant execution authority.

## Verification before release

- Check the local asset origin and per-extension path isolation. Confirm that
  external navigation, popups, file URLs, and undeclared remote scripts are
  rejected.
- Exercise bridge timeout and disconnect behavior while confirming the
  independent dispatcher still receives RPC results.
- Check event delivery, increasing sequence numbers, payload limits, duplicate
  IDs, unsupported methods, and the absence of mutation replay.
- Confirm the capability never appears in JavaScript globals, the DOM, URLs,
  logs, crash reports, or plugin-facing RPC results.
- Build and run on an Android emulator with the standalone companion. Confirm
  that API and WebSocket connections stay on loopback and require the
  capability.
- Try the reference preset, SPreset rules, Tavern Helper menu, and each bundled
  extension package. Keep unsupported methods explicit and actionable.
# Server VM and client DOM projection

Extension execution now lives on the companion server in a QuickJS WASM VM,
with one worker and temporary DOM/storage per explicitly opened interface.
Native clients can implement `/api/v1/extensions/runtime/ws` using the same
first-frame bearer authentication and sequenced protocol as the Next.js client.
The old `/compat/ws` HTTP RPC protocol remains separate and unchanged.

Treat `dom.html` and `dom.css` as untrusted display data. Never execute scripts,
inline event handlers, navigation or remote asset URLs supplied in snapshots.
Render stable `data-st-node` IDs, send input events back, and answer browser
requests by ID. `rect`/`computed-style` replies resume a synchronous guest call;
only the worker blocks, with a ten-second timeout. The reply must describe the
attached snapshot so pending mutations are visible before layout is measured.
Snapshots can include recursive `frames: [{ node, snapshot }]` records for
server-side virtual iframes. Child snapshots use globally unique node IDs and
independent version counters/document identities. Apply the full tree before
answering layout requests, including requests from a child document. Remove
script nodes and iframe sources; never execute them. The web client uses shadow
DOM containers for these children, which does not reproduce native iframe
viewport or document stylesheet semantics. A client must report unsupported
rendering/layout explicitly instead of silently dropping child snapshots.

Virtual iframe scripts, including Blob and inline module scripts, run in
separate QuickJS contexts with guest-only parent references. The loader permits
packaged library identities, not arbitrary CDN downloads. Frame removal or
navigation dispatches `pagehide` and clears timers. Each connection permits 64
cumulative child contexts at depth 16, within 128 MiB WASM memory. Execution
turns have a five-second budget (startup: 15 seconds).

Disconnect terminates the VM and cancels host reads. It must not reconnect or
retry writes automatically. Native Android rendering/integration remains to be
verified in the external Android consumer.

Reference reviewed: sibling `SillyTavern-upstream-release`, upstream release
commit `82b64a45c34facbc98ff4b9f33c067d3ccab6a17`, particularly
`public/scripts/extensions.js` (module loading, jQuery initialization, templates)
and `public/scripts/st-context.js` (host context). These files remain reference
material and are never served as a backend SPA. Existing API adapters still
reject unsupported operations; a virtual DOM does not itself supply every
upstream host function or browser service.
