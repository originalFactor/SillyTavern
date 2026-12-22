# SillyTavern plugin compatibility runtime specification

**Status:** design specification  
**Scope:** a general runtime for unmodified SillyTavern browser extensions/plugins in the Headless server and its separate client, independent of the first-party JS-Slash-Runner native implementation.  
**Compatibility baseline:** an explicitly pinned upstream SillyTavern release and commit. The upstream authority is absent from this checkout, so no new implementation may claim complete parity until the authority is restored or otherwise made available and the baseline is recorded.

This track completes the existing compatibility runtime. It must not be reduced to a Tavern Helper adapter, a synthetic sample, or successful rendering of a settings panel. The native Tavern Helper implementation is specified separately in [the native extension specification](js-slash-runner-native.md).

## Goals and definition of complete

“Complete compatibility” means that, for the pinned upstream baseline, an unmodified extension can execute through its supported public extension APIs and produce the same observable lifecycle, data, event, generation, persistence, and UI behavior as it does under that upstream host, subject to the explicit Headless product boundary below. A module that imports successfully but returns placeholders or silently skips operations is not compatible.

The compatibility claim must name the tested upstream version, extension inventory, and supported capability matrix. It applies to the public extension host contract and the tested extension ecosystem; it does not claim implementation of the entire SillyTavern SPA or pixel identity for every browser and extension.

## Product boundary

- The backend remains a Headless authenticated API server. It must not restore, serve, or bundle the upstream browser SPA.
- The client is the native product UI and browser-rendering surface. The server owns extension lifecycle, host APIs, persistent state, and integration with generation/resources. The client provides the actual browser capabilities that require a browser engine.
- Client and server are components of the same trusted host and operate with the same effective authenticated-user permissions. This specification does not introduce an extension sandbox or per-operation permission model.
- Existing application-level ownership, data validation, revisions, cancellation, generation journaling, credential handling, and persistence rules remain authoritative. Compatibility adapters must call the native owners rather than creating parallel stores or bypass paths.

## Required runtime contract

### Extension discovery and lifecycle

- Read the pinned upstream manifest schema and honor declared entry modules, CSS, templates, dependencies, extension identity, loading order, and activation behavior.
- Support deterministic discovery, dependency resolution, initialization, ready events, activation, disable, unload, reload, chat/preset/character context changes, and orderly host shutdown.
- Give each extension a stable host context and deterministic teardown for event handlers, timers, observers, dialogs, pending browser requests, and resource subscriptions.
- Preserve upstream event ordering, once/off semantics, settings initialization, and failure behavior. A failure in one extension must be reported without leaving partial registrations or blocking unrelated extensions unless the baseline specifies a shared failure.

### JavaScript and module host

- Implement the version-pinned public modules and exports used by ST extensions, including static/dynamic import forms supported by that baseline, re-exports, virtual module identities, templates, i18n, shared utilities, and extension-provided local modules.
- Resolve dependencies according to upstream extension identity and declared dependency rules. Do not silently resolve missing or computed imports to an empty module.
- Preserve JavaScript promise/microtask semantics, exception propagation, module caching, and extension-level global state for the lifetime of the extension session.
- Implement the ST extension host objects and public `getContext`/async context contracts, settings helpers, event source, slash-command and macro registration, prompt/generation hooks, and documented resource APIs to the pinned baseline.
- Calls that need host data or native mutation use typed asynchronous host operations. Existing upstream synchronous APIs that require immediate browser facts must have defined compatibility behavior using a responsive client bridge; do not replace their return types with Promises silently.

### Browser and UI behavior

The client must provide a real browser rendering/layout surface for extension UI, not a server-side DOM serialization presented as full browser parity. The combined runtime/client must cover, as required by the pinned public contract and acceptance inventory:

- DOM construction, mutation, selectors, event propagation, forms, focus, keyboard/pointer input, and teardown;
- CSS loading/cascade, stylesheets, computed style, layout measurements, resize/visibility observation, viewport facts, and dialogs/notifications;
- extension templates, images/fonts/media assets, relative resource resolution, and iframe behavior where upstream extensions use it;
- the browser APIs required by the pinned extension inventory, with explicit implementations and observable error semantics.

The bridge must not deadlock: the server-side extension runtime may await a browser result, while the client and transport dispatcher remain able to process that request. DOM updates are batched before layout queries when semantics permit; layout/computed-style queries may be batched or property-scoped only when return values remain equivalent. Provide explicit asynchronous variants for new code, but preserve existing synchronous API contracts where upstream requires them.

### State, resources, and generation

- Extension settings use upstream namespaces, defaulting, merge, persistence, and load events. Persist through native settings ownership while preserving unrelated fields and the established extension data shape.
- Chat, character, group, Persona, preset, World Info, regex, macro, and other public ST resource APIs map to existing native resource owners. Implement the reads, writes, revisions, deletion/link checks, and scoped context rules visible in the pinned API.
- Generation hooks execute at their upstream lifecycle points and receive the matching prompt, chat, character/group, and generation context. Prompt/output changes flow through the existing prompt assembler and generation coordinator.
- Generation requests, stop/cancel operations, and tool-related APIs use the existing admissions, provider dispatch, journal, and cancellation lifecycle. Never automatically replay a provider request or turn an interrupted/unknown result into success.
- Preserve upstream message representations and opaque fields. ST owns JSONL transcript persistence; extensions do not mutate files directly.

### Client/server protocol

Define and version the host bridge used by the server runtime and native client. It must provide:

- typed operations for DOM input/output, browser facts, UI actions, host resource reads/writes, and lifecycle events;
- correlation IDs, per-session sequence ordering where required, bounded payloads, deadlines, cancellation, and explicit errors;
- snapshot/version acknowledgement so layout results refer to the DOM state that has actually been applied;
- batched DOM patches and batched layout queries without changing observable ordering;
- explicit session replacement/disconnect behavior: dispose pending work, report unknown mutation outcomes where appropriate, and never replay a mutation after reconnect.

Transport details may evolve, but the runtime contract must not depend on a particular Next.js component or desktop-only browser. Native clients implement the same documented protocol and conformance suite.

## Compatibility inventory and reporting

Maintain a machine-readable, versioned compatibility inventory generated from the pinned upstream public exports and a curated set of unmodified extensions. For every module, function, browser operation, and lifecycle event, record:

- upstream signature and observable semantics;
- native implementation and owning subsystem;
- sync/async behavior and side effects;
- test identifier and current status;
- unsupported status with an actionable diagnostic, if any.

Discovery and UI must distinguish fully implemented, partially implemented, and unsupported behavior. Do not advertise a capability as complete if any required member used by its declared target is missing. “Complete” is reached only when all required public API members and acceptance extensions pass; temporary gaps remain visible rather than being represented as no-ops.

## Acceptance criteria

1. Restore or locate and pin the upstream source authority; record release and commit. Do not infer parity from this fork's current adapters.
2. Generate an exhaustive API/export inventory from that authority and review it against the unmodified target-extension inventory.
3. Run unmodified extensions without source patches or synthetic shims that alter behavior. Include settings-only, conversation-bound, generation-hook, resource-mutation, and browser-layout-dependent examples.
4. Test module resolution, dependency/load order, lifecycle teardown, events, settings round trips, all declared host APIs, errors, and browser operations against the pinned upstream baseline.
5. Verify actual rendered UI and input/layout on the native client. Backend-only tests cannot establish browser compatibility.
6. Verify host reads/writes through native APIs, with revision conflicts and generation/cancellation outcomes asserted at callers.
7. Run the focused backend and client suites for changed behavior, plus the unmodified-extension browser acceptance suite. No full-suite substitute is needed when focused suites directly cover each contract.
8. Publish the versioned compatibility matrix and retain failing/unimplemented cases as explicit blockers; do not label the runtime “full” until the matrix is complete.

## Relationship to the native Tavern Helper track

The native Tavern Helper runtime and this compatibility runtime may share native resource services, generation coordination, and data contracts. They have separate activation paths and UI surfaces. They must not both activate the same Tavern Helper scripts or duplicate event/generation effects. Improvements to one track do not count as acceptance evidence for the other.
