import type { Request } from 'express';
import type { HeadlessSession } from './session.js';
import type { HelperSelection } from './tavern-helper-runtime-types.js';
import type { TavernHelperPresetControls, TavernHelperPresetControlTable } from './tavern-helper-preset-controls.js';
import type { NativeMacroContext } from './generation-input.js';
import type { GenerationRecord } from './generation-store.js';
import type { StagedHook } from './source-group-reload.js';

type NativePresetSelector = (name: string, activate: () => void) => Promise<void>;

/** Live account/conversation access. Async adapters must recheck ownership after awaits. */
export type NativeHelperHost = {
    session(): HeadlessSession;
    request?: Request;
    readonly nativeContext?: Readonly<NativeMacroContext>;
    presetControls?: TavernHelperPresetControls;
    selection(): HelperSelection;
    /** Read-only speaker, never a selected character or a scope for writes. */
    draftedSpeaker?(): { index: number; avatar: string; name: string } | undefined;
    /** Native scripts share a live selection, never the browser's fixed review. */
    readonly runtimeSelection?: Readonly<HelperSelection>;
    openSlashCheckpoint?(target: string, verifySource: () => void, createBranch?: () => void, command?: 'checkpoint-go' | 'checkpoint-exit'): Promise<boolean>;
    newChat?(deleteCurrent: boolean, signal: AbortSignal): Promise<void>;
    randomChat?(tag: string, signal: AbortSignal): Promise<string>;
    goToChat?(name: string, signal: AbortSignal): Promise<string>;
    prepareCharacterSelection?(signal: AbortSignal): {
        check(): void;
        open(avatar: string, revision: string): Promise<void>;
    };
    renameChat?(name: string, signal: AbortSignal): Promise<void>;
    renameCharacter?(name: string, chats: boolean, signal: AbortSignal): Promise<boolean>;
    closeChat?(signal: AbortSignal): Promise<void>;
    openTemporaryChat?(signal: AbortSignal): Promise<void>;
    temporaryChat?(): import('./tavern-helper-chat-api.js').TemporaryChat | undefined;
    /** Shared by native script and Slash navigation for this execution only. */
    swipeState?: { active: boolean };
    deleteCurrentChat?(signal: AbortSignal): Promise<void>;
    /** Only a live script can own delayed greeting publication after a card edit. */
    prepareCharacterRender?(characterId: string, mode: 'immediate' | 'debounced' | 'none'): (revision: string) => Promise<void>;
    /** A full Helper refresh publishes its prepared edit under the same reload guard. */
    reloadCurrentChat?(options?: { signal?: AbortSignal; publish?: () => void }): Promise<void>;
    /** Only a matching connected display can attest to mounted message IDs. */
    refreshChatView?(expected?: { raw: string } | { revision: string }): Promise<{
        revision: string; nodes: readonly { messageId: number }[]; assertCurrent(): void;
    }> | undefined;
    assertActive(): void;
    /** Private host lease, present only inside a freshly approved native tool callback. */
    generationOwner?(): GenerationRecord | undefined;
    /** Register lifecycle cleanup for deferred host observations. */
    own?(dispose: () => void): unknown;
    emit(event: string, args: unknown[], staged?: StagedHook, assertCurrent?: () => void): Promise<void>;
    /** In-memory group greeting rows visible only during their lifecycle event callbacks. */
    readStagedChatMessages?(): readonly Record<string, unknown>[] | undefined;
    /** Transient source chat indices, excluding the storage metadata row. Grants no write authority. */
    readIgnoredMessages?(): number[];
    diagnostic(message: string): void;
    applyMacroLike(text: string, context: Record<string, unknown>): string;
    selectPreset?: NativePresetSelector;
    selectUnsavedPreset?: NativePresetSelector;
    mutatePreset?(operation: (select: NativePresetSelector) => Promise<boolean>): Promise<boolean>;
    /** Observe applied public controls for display only, after successful publication. */
    presetControlsApplied?(preset: Record<string, unknown>, controls: TavernHelperPresetControlTable): void;
    /** Refresh the active native Prompt Manager after a committed Helper preset edit. */
    renderPresetManager?(debounced: boolean): void;
    readPresetScope?(): { presetName: string; scopeId: string; data: Record<string, unknown> } | undefined;
    readPresetCatalogOrder?(): string[];
    updatePresetCatalogOrder?(update: (names: string[]) => string[]): void;
    commitPresetScope?(presetName: string, expectedScopeId: string | null, commit: () => { result: Record<string, unknown>; data: Record<string, unknown> }): Promise<Record<string, unknown>>;
    flushSettings?(): Promise<void>;
    /** Refresh the selected native World Info editor after a committed book write. */
    reloadWorldInfoEditor?(file: string, loadIfNotSelected: boolean, debounced: boolean): void;
    /** Observe a synchronous managed publication; this hook grants no write authority. */
    publishNativeEffect?(publish: () => void): void;
    /** Serialize a checkpoint and its parent link under a reviewed browser plan. */
    publishSlashCheckpoint?(publish: () => void): Promise<void>;
    /** Publish only the native last-row branch change before dispatching its events. */
    publishSlashSwipe?(index: number, message: Record<string, unknown>, deleted: boolean, selected: boolean, publish: () => void): Promise<void>;
    slashPersonaCatalog?: {
        prepareAvatar(avatar: string, crop: boolean, revision: string): Promise<string | null>;
        confirm(name: string, id: string): Promise<boolean>;
        publish(action: 'register' | 'create' | 'update' | 'duplicate' | 'delete', id: string, revision: string, publish: () => void): Promise<string>;
        select(id: string, revision: string): Promise<void>;
    };
    slashPersonaSync?: {
        confirm(text: string): Promise<boolean>;
        publish(ids: number[], length: number, name: string, avatar: string, publish: () => void): Promise<void>;
    };
    /** Browser cuts publish each source step only while live presentation is approved. */
    slashDeletion?: {
        live: boolean;
        open(deleteToolCalls: boolean): Promise<void>;
        publish(ids: number[], length: number, name: string | undefined, publish: () => void): Promise<void>;
    };
};
