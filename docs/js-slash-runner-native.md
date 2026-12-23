# JS-Slash-Runner native Headless extension specification

**Status:** complete — native extension implemented and verified; current per-export boundaries are recorded in [the compatibility inventory](js-slash-runner-native-compatibility.md).  
**Scope:** a first-party, native Headless implementation of JS-Slash-Runner (Tavern Helper), independent of the legacy ST browser-extension adapter.  
**Compatibility baseline:** the repository's inspected JS-Slash-Runner 4.12.2 checkout; pin and record its exact source revision for every acceptance run.

This track adds a native implementation of Tavern Helper's user-facing and script-host behavior. It does not replace, narrow, or gate the separate ST plugin compatibility runtime in [the ST plugin runtime specification](st-plugin-runtime.md).

## Goals

- Provide a native client interface for managing Tavern Helper settings, scripts, variables, and runtime status. Do not render the legacy Vue settings panel to achieve native support.
- Preserve existing Tavern Helper script data, identifiers, enabled states, source precedence, button definitions, and export/import behavior.
- Preserve the published `TavernHelper` API names and data contracts wherever the native host can implement their behavior.
- Run enabled scripts and their subscriptions in a persistent, lifecycle-aware runtime rather than a new disposable worker per hook.
- Reuse Headless generation, resource, persistence, and observation services. Do not create a second provider or transcript pipeline.
- Keep the native runtime and legacy browser adapter independently selectable. Enabling both for the same Tavern Helper installation must not execute the same script twice.

## Non-goals

- Reimplementing the complete SillyTavern browser SPA or its DOM as the native UI.
- Making this track a prerequisite for, or a substitute for, unmodified third-party ST plugin compatibility.
- Copying JS-Slash-Runner implementation code into this repository. Match observable behavior and API contracts; keep source/license review separate from behavioral implementation.
- Claiming that an API is compatible because its name exists. Each exposed operation must have behavior and acceptance coverage.

## Trust and authority model

The native application and this first-party extension run as trusted components of the same host and authenticated user, with the same effective permissions. Do not add a plugin sandbox, per-method permission prompts, or a second authorization model as part of this work. The extension still acts on the selected authenticated user's data and must use existing host ownership, revision, cancellation, and generation lifecycle checks so concurrent edits and interrupted work do not corrupt state or replay generation.

## Architecture

### Native UI

Implement a first-party Tavern Helper page/panel in `client/`, backed by typed client APIs. It must cover:

- global, preset, and character script trees; folders; names; source; enabled state; script data; buttons and visibility;
- script editor, import/export, diagnostics, and per-script execution/reload state;
- variable inspection/editing and registered schema information;
- audio settings and playlist controls where the backend/device has the corresponding media capability;
- explicit selection of the active execution mode (native or legacy adapter), with a conflict error rather than dual activation.

The UI uses existing native character, chat, preset, macro, World Info, regex, and settings surfaces when available. It must not silently emulate unsupported native operations with inert controls.

### Runtime service

Add a long-lived Tavern Helper runtime service with explicit account, conversation, and script lifecycles. The service must:

1. Load validated script trees from the existing native persistence model and preserve source order: global, active preset, active character. Any finer upstream ordering or enablement rule comes from the pinned acceptance baseline.
2. Start, stop, reload, and dispose scripts deterministically. Preserve script IDs and per-script data across reloads. Navigation, preset changes, character changes, configuration reload, and host shutdown have explicit lifecycle events.
3. Keep event handlers and registered macros/slash commands associated with their owning script so reload/disable/disposal removes exactly those registrations.
4. Expose a stable `TavernHelper` host object and established legacy API spellings (including compatibility aliases) to scripts. Preserve promise behavior, return values, errors, and mutation semantics from the baseline.
5. Use an async-capable runtime boundary for host operations. UI and server event loops must not be blocked while a host read/write or generation is pending. Synchronous browser-only behavior is not fabricated in this native API.
6. Associate every script-triggered generation with the existing generation admission, caller key, journal, cancellation, and terminal-state behavior. A script cannot bypass admission or start a second provider path.
7. Keep long-running tasks and subscriptions alive while their owning host session is active, and release timers, callbacks, and resources on disable, reload, navigation, or shutdown.

The existing `plugin-runtime.ts` one-shot hooks remain suitable for short generation hooks; they are not the runtime lifecycle implementation for user scripts.

### API and feature coverage

The API inventory in `data/default-user/extensions/JS-Slash-Runner/src/function/index.ts` is the starting compatibility manifest. The native runtime must implement and test the observable behavior of all exported families, including:

- script trees, script metadata/data, script buttons, and execution;
- variables and schemas; macros and macro-like registration;
- slash commands and event subscription/emission, including event ordering and listener cleanup;
- chat messages, displayed-message projections, chat/character/persona reads and mutations;
- World Info books, entries, bindings, and settings; preset operations; regex operations;
- raw import/export, extension-scoped settings, and file operations;
- prompt injection, generation, generation cancellation, and generation results;
- audio settings, playlists, and playback operations when supported by the device contract;
- version, identity, installation-status, and integration helpers.

For APIs that fundamentally represent a browser surface (for example DOM element access or viewport state), define a native equivalent only where there is a concrete product behavior. Otherwise keep that API out of the native contract and report a migration diagnostic; do not return success-shaped placeholders. The legacy adapter remains available for code that requires the browser surface.

Use `/api/v1` and existing native management modules for persisted characters, chats, personas, prompts, presets, World Info, variables, regex, and generation. Do not let browser-compatible helper aliases write source files or JSONL directly. Mutations retain existing revision checks, chat/generation fences, atomic publication, and opaque-field preservation.

## Data migration and mode selection

- Read existing Tavern Helper script trees and settings without changing their meaning. Preserve unknown fields on import/export and round-trip tests.
- Migration is explicit, revision-checked, and idempotent. A failed migration leaves the original data intact and returns actionable diagnostics.
- The native and legacy modes share the same underlying script/config data but have separate runtime ownership. A single authoritative mode is recorded for each extension installation; a stale or conflicting mode blocks activation rather than starting both.
- Switching modes stops the old runtime before starting the new one. It must not rewrite script content or discard unrecognized fields.
- Rollback to legacy mode remains possible without a reverse data migration.

## Acceptance criteria

1. Pin the exact JS-Slash-Runner revision and produce an API/behavior inventory from that source. Review licensing before any code reuse.
2. Import representative existing global, preset, and character script trees and verify IDs, order, unknown data, disabled states, folders, buttons, and exports survive round trips.
3. Run unmodified representative user scripts through native APIs: registered events, macros, slash commands, buttons, variables, prompt insertion, and host resource operations. Compare observable outcomes against the pinned legacy baseline where both modes support the operation.
4. Verify reload, disable, character/preset/chat navigation, runtime replacement, and server shutdown remove owned handlers and do not duplicate callbacks.
5. Exercise concurrent edits and stale revisions; verify conflict responses preserve newer data.
6. Exercise generation success, cancellation, timeout, and uncertain provider outcome; verify the standard journal and no automatic replay.
7. Run native client checks for the changed page and focused backend behavior tests for every changed runtime/API path. Legacy-browser compatibility tests remain separate and continue to pass.
8. Every advertised native capability maps to a passing behavior test. Unsupported browser-only behavior is visible and never reported as native success.

## Delivery sequence

1. Pin baseline and publish API/data compatibility inventory.
2. Implement native persistence/API adapters and migration without activating scripts.
3. Implement the long-lived runtime lifecycle and a focused representative script set.
4. Implement native management UI, diagnostics, mode selection, and end-to-end tests.
5. Expand API coverage by inventory; switch the default only after acceptance passes. Keep the legacy adapter independently testable throughout.
