import { ApiError } from './contract.js';
import type { NativeQuickReply } from './tavern-helper-quick-replies.js';

export type NativeQuickReplyComposer = {
    readInput(): Promise<string>;
    substituteInput?(text: string): Promise<string>;
    writeInput(text: string, focus?: boolean): Promise<void>;
    sendInput?(text: string): Promise<void>;
};
export type NativeQuickReplyExecutionContext = {
    assertActive(): void;
    executeScript(input: string, namedScope: boolean, source: string | null): Promise<string>;
    substitute(input: string): string | Promise<string>;
    withChatInput?(operation: () => Promise<string>): Promise<string>;
    withComposer(operation: (composer: NativeQuickReplyComposer) => Promise<string>): Promise<string>;
};

/** One executor per registry/owner: only source chat-input (indexed) execution is non-reentrant. */
export function createNativeQuickReplyExecutor() {
    let executingIndexedQuickReply = false;
    return async (
        reply: NativeQuickReply & { injectInput?: boolean; placeBeforeInput?: boolean },
        mode: 'named' | 'indexed' | 'automatic',
        context: NativeQuickReplyExecutionContext,
    ): Promise<string> => {
        context.assertActive();
        // QuickReply.execute() ignores empty messages; indexed onExecute() deliberately does not.
        if (mode !== 'indexed' && !reply.message) return '';
        const executeScript = async (input: string, namedScope: boolean, source: string | null, clear?: NativeQuickReplyComposer) => {
            context.assertActive();
            if (!namedScope && executingIndexedQuickReply) return '';
            if (!namedScope) executingIndexedQuickReply = true;
            try {
                const run = async () => {
                    context.assertActive();
                    if (clear) {
                        await clear.writeInput('');
                        context.assertActive();
                    }
                    const result = await context.executeScript(input, namedScope, source);
                    context.assertActive();
                    return result;
                };
                return !namedScope && context.withChatInput ? await context.withChatInput(run) : await run();
            } finally { if (!namedScope) executingIndexedQuickReply = false; }
        };
        const executeInput = async (input: string, composer?: NativeQuickReplyComposer) => {
            context.assertActive();
            if (!reply.disableSend && input.startsWith('/')) return executeScript(input, mode !== 'indexed', `${reply.setName}.${reply.label}`);
            // An isolated source composer must never borrow the native client's send authority.
            if (!reply.disableSend && !composer?.sendInput) throw new ApiError(422, 'unsupported', `Quick Reply "${reply.setName}.${reply.label}" requires its reviewed source sending callback.`);
            // Source composer substitution ignores named argument macros and never parses disableSend text.
            const text = composer?.substituteInput ? await composer.substituteInput(input) : await context.substitute(input);
            context.assertActive();
            await composer!.writeInput(text, true);
            context.assertActive();
            if (!reply.disableSend && !executingIndexedQuickReply) {
                if (text.trim().startsWith('/')) {
                    // A busy chat input suppresses the send click, including its clear event.
                    await executeScript(text, false, null, composer);
                } else await composer!.sendInput!(text);
                context.assertActive();
            }
            // Source textarea sending discards slash results and does not await provider completion.
            return '';
        };
        const inject = mode === 'indexed' && reply.injectInput;
        if (reply.disableSend || inject || !reply.message.startsWith('/')) {
            return context.withComposer(async composer => {
                const draft = inject ? await composer.readInput() : '';
                context.assertActive();
                const input = draft.length ? reply.placeBeforeInput ? `${reply.message} ${draft}` : `${draft} ${reply.message}` : `${reply.message} `;
                return executeInput(input, composer);
            });
        }
        return executeInput(`${reply.message} `);
    };
}
