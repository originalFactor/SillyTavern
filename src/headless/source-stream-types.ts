/** Native-only receipt of an atomically published conversation suffix. */
export type SourceOrdinaryTranscriptPublication = {
    from: number;
    messages: Record<string, any>[];
    metadata: Record<string, unknown>;
    messageIndex: number;
    type: 'normal' | 'regenerate' | 'continue' | 'swipe';
    fromStream: boolean;
    intermediate?: true;
    replacesGroupBatch?: true;
};

export type SourceStreamPrefix = {
    prefixReasoning: string;
    prefixReasoningFormatted: string;
    prefixDuration: number | null;
    prefixIncomplete: boolean;
};

/** Private owned-callback transport; never a public transcript mutation API. */
export type SourceStreamCallback =
    | { phase: 'start'; type: 'normal' | 'regenerate' | 'continue' | 'swipe'; from: number; messages: Record<string, any>[]; timeStarted: number; createdAt: number; continuationPrefix: string; promptReasoning: SourceStreamPrefix }
    | { phase: 'packet'; text: string; reasoning: string; swipes: string[]; receivedAt: number }
    | { phase: 'finish'; text: string; swipes: string[]; reasoningSignature?: string; intermediate?: true };

export type SourceStreamResult = {
    text: string;
    reasoning: string;
    reasoningDuration: number | null;
    timeToFirstToken: number | null;
    reasoningType?: 'model' | 'parsed' | 'manual' | 'edited';
    tokenCount?: number;
    swipes: { text: string; extra?: { reasoning?: string; reasoning_duration?: number | null; reasoning_type?: 'model' | 'parsed' | 'manual' | 'edited' } }[];
};
