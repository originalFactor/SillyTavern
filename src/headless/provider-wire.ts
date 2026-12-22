import { ApiError } from './contract.js';

/** Codecs produce bounded Chat Completion packets; the shared reducer owns secrets and persistence. */
export type ProviderPacketSink = (packet: Record<string, any>) => void;
export type ProviderWireOptions = { jsonSchema?: { name: string; description?: string; value: Record<string, unknown>; strict?: boolean }; showThoughts?: boolean; enableWebSearch?: boolean; reasoningEffort?: string; useSystemPrompt?: boolean; assistantPrefill?: string; verbosity?: string; userName?: string; charName?: string; groupNames?: string[]; schemaViaTool?: boolean; sourceSettings?: Record<string, any> };
export interface ProviderWireDecoder {
    push(text: string, flush?: boolean): void;
    oneShot(value: unknown): void;
}

export function wireError(message: string): never {
    throw new ApiError(502, 'unknown', `Provider ${message}; the generation outcome is unknown. Do not replay automatically.`);
}

/** UTF-8 transport decoding and aggregate response bounds remain in the parent. */
export class ProviderEventStream {
    private buffer = '';
    constructor(private readonly receive: (packet: Record<string, any>) => void, private readonly maxEventLength = 1_048_576) {}
    push(text: string, flush = false): void {
        this.buffer += text;
        const frames = this.buffer.split(/\r\n\r\n|\n\n|\r\r/);
        this.buffer = frames.pop() ?? '';
        if (flush && this.buffer.trim()) { frames.push(this.buffer); this.buffer = ''; }
        if (this.buffer.length > this.maxEventLength || frames.some(frame => frame.length > this.maxEventLength)) wireError('SSE event exceeded its size limit');
        for (const frame of frames) {
            const data = frame.split(/\r\n|\r|\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
            if (!data) continue;
            let value: unknown;
            try { value = JSON.parse(data); } catch { wireError('returned malformed SSE data'); }
            if (!value || typeof value !== 'object' || Array.isArray(value)) wireError('returned malformed SSE data');
            this.receive(value as Record<string, any>);
        }
    }
}

/** Resolve local references without preserving unsupported provider schema metadata. */
export function providerSchema(value: Record<string, unknown>, google = false): Record<string, unknown> {
    const dropped: Record<string, true> = google ? { $schema: true, $defs: true, default: true, additionalProperties: true, exclusiveMinimum: true, propertyNames: true } : { $schema: true, $defs: true };
    let nodes = 0;
    const visit = (node: unknown, refs: Set<string>, depth: number, properties = false): any => {
        if (++nodes > 50_000 || depth > 64) throw new ApiError(400, 'validation', 'Provider schema exceeds its reference expansion limit.');
        if (Array.isArray(node)) return node.map(child => visit(child, refs, depth + 1));
        if (!node || typeof node !== 'object') return node;
        const object = node as Record<string, unknown>;
        if (!properties && typeof object.$ref === 'string' && object.$ref.startsWith('#/')) {
            if (refs.has(object.$ref)) return {};
            let target: unknown = value;
            for (const key of object.$ref.slice(2).split('/').map(part => part.replace(/~1/g, '/').replace(/~0/g, '~'))) target = target && typeof target === 'object' ? Object.getOwnPropertyDescriptor(target, key)?.value : undefined;
            if (!target) return {};
            const next = new Set(refs); next.add(object.$ref);
            return visit(target, next, depth + 1);
        }
        return Object.fromEntries(Object.entries(object).filter(([key]) => properties || !Object.hasOwn(dropped, key)).map(([key, child]) => [key, !properties && (key === 'const' || key === 'enum') ? child : visit(child, refs, depth + 1, !properties && (key === 'properties' || key === 'patternProperties'))]));
    };
    return visit(value, new Set(), 0);
}
