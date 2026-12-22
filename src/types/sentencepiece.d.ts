declare module '@agnai/sentencepiece-js' {
    export class SentencePieceProcessor {
        load(path: string): Promise<void>;
        encodeIds(text: string): number[];
        encodePieces(text: string): string[];
        decodeIds(ids: number[]): string;
        processor: { delete(): void };
    }
}
